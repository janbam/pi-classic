import { homedir, release } from "node:os";
import { basename, dirname, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import { VERSION } from "../config.ts";
import { stripAnsi } from "../utils/ansi.ts";
import { parseGitUrl } from "../utils/git.ts";
import type { CrashRecord } from "./crash-log.ts";
import { execCommand } from "./exec.ts";
import type { Extension } from "./extensions/types.ts";
import { BUILTIN_PATH_PREFIX } from "./source-info.ts";

/** Public repository that receives `/bug` issues. */
export const BUG_REPORT_REPOSITORY = "janbam/pi-classic";
const ISSUES_URL = `https://github.com/${BUG_REPORT_REPOSITORY}/issues`;

const CHECK_TIMEOUT_MS = 15_000;
const CREATE_TIMEOUT_MS = 60_000;
const MAX_DEFAULT_TITLE_LENGTH = 80;

export interface BugReportIssue {
	title: string;
	body: string;
}

interface BugReportIssueOptions {
	hint?: string;
	/** Written by the model at the user's request; may quote the session. */
	summary?: string;
	model?: Pick<Model<Api>, "provider" | "id">;
	extensions: ReadonlyArray<Pick<Extension, "path" | "sourceInfo">>;
	/** Chosen by the user; its message and stack can quote anything. */
	crash?: CrashRecord;
}

/** Replace the home folder with `~` anywhere in a text, also in `file:` URLs. */
export function shortenHomeInText(text: string, home: string = homedir()): string {
	const variants = new Set([home, home.replace(/\\/g, "/"), pathToFileURL(home).pathname]);
	let result = text;
	for (const variant of variants) {
		if (variant.length <= 1) continue;
		// Don't match inside a longer name: /home/jan is not the start of /home/janet.
		const pattern = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		result = result.replace(new RegExp(`${pattern}(?!\\w)`, "g"), "~");
	}
	return result;
}

/** Name an extension without telling where it is installed. */
function extensionName({ path, sourceInfo }: Pick<Extension, "path" | "sourceInfo">): string {
	if (sourceInfo.origin === "package") {
		if (sourceInfo.source.startsWith("npm:")) return sourceInfo.source.slice("npm:".length);
		return basename(parseGitUrl(sourceInfo.source)?.path ?? sourceInfo.source);
	}
	return /^index\.[cm]?[jt]s$/.test(basename(path)) ? basename(dirname(path)) : basename(path);
}

/** A crash as a section of the issue, with the home folder shortened. */
function formatCrash({ timestamp, version, message, stack }: CrashRecord): string {
	const details = stack?.includes(message) ? stack : [message, stack].filter(Boolean).join("\n");
	return `## Crash on ${timestamp} (Pi ${version})\n\n\`\`\`\`text\n${shortenHomeInText(details)}\n\`\`\`\``;
}

/** Name a model without its folder: local models can have their file path as id. */
function modelName(id: string): string {
	// The win32 rules know both separators and drive letters. An id like `org/model` is a name, not a path.
	return win32.isAbsolute(id) || /^(?:~|\.{1,2})[\\/]/.test(id) ? win32.basename(id) : id;
}

/**
 * Draft the public issue. This is the allowlist of what may enter it by itself: everything else about
 * the session (transcript, tool output, settings, paths, provider errors) belongs only in the zip.
 * `summary` and `crash` can quote such things, so pass them only when the user asked for them.
 */
export function draftBugReportIssue(options: BugReportIssueOptions): BugReportIssue {
	const { hint, model, crash } = options;

	const headline = (hint ?? (crash ? `Crash: ${shortenHomeInText(crash.message)}` : "Bug report"))
		.trim()
		.split("\n", 1)[0];
	const title =
		headline.length > MAX_DEFAULT_TITLE_LENGTH ? `${headline.slice(0, MAX_DEFAULT_TITLE_LENGTH - 1)}…` : headline;

	const extensions = new Set(
		options.extensions.filter(({ path }) => !path.startsWith(BUILTIN_PATH_PREFIX)).map(extensionName),
	);
	const environment = [
		`- Pi: ${VERSION}`,
		`- OS: ${process.platform} ${release()} (${process.arch})`,
		`- Model: ${model ? `${model.provider}/${modelName(model.id)}` : "none"}`,
		// Code spans keep npm scopes from mentioning GitHub users.
		`- Extensions: ${[...extensions].map((name) => `\`${name}\``).join(", ") || "none"}`,
	];

	const sections = [
		hint,
		options.summary && shortenHomeInText(options.summary),
		`## Environment\n\n${environment.join("\n")}`,
		crash && formatCrash(crash),
	];
	return { title, body: sections.filter(Boolean).join("\n\n") };
}

/** One editable text for both parts: the first line is the title, the rest is the body. */
export function formatBugReportIssue(issue: BugReportIssue): string {
	return `${issue.title}\n\n${issue.body}`;
}

/** Counterpart of `formatBugReportIssue`. Strips terminal sequences, so that nothing is sent that a preview can't show. */
export function parseBugReportIssue(text: string): BugReportIssue {
	const [title, ...body] = stripAnsi(text).trim().split("\n");
	return { title: title.trim(), body: body.join("\n").trim() };
}

/** Run gh without a shell and return its output, or throw an error that says what to do about it. */
async function runGh(args: string[], timeout: number, signal?: AbortSignal): Promise<string> {
	// gh needs no project here, and the session's folder may be gone.
	const result = await execCommand("gh", args, homedir(), { timeout, signal });
	if (result.code === 0) return result.stdout.trim();

	const detail = result.stderr.trim();
	if (result.killed) throw new Error(`GitHub CLI did not finish within ${timeout / 1000} seconds.`);
	if (detail === "spawn gh ENOENT") {
		throw new Error("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
	}
	// gh exits with 4 when it has no login; a revoked login only shows in GitHub's answer.
	if (result.code === 4 || detail.includes("HTTP 401")) {
		throw new Error("GitHub CLI is not logged in. Run 'gh auth login' first.");
	}
	throw new Error(`GitHub CLI could not reach ${BUG_REPORT_REPOSITORY}: ${detail || `exit code ${result.code}`}`);
}

/** Throw unless gh is installed, logged in and online, before the user puts work into an issue. */
export async function checkGitHubAccess(signal: AbortSignal): Promise<void> {
	if (process.env.PI_OFFLINE)
		throw new Error("Pi is in offline mode (PI_OFFLINE), so it can't create a GitHub issue.");
	await runGh(
		["api", "--hostname", "github.com", `repos/${BUG_REPORT_REPOSITORY}`, "--silent"],
		CHECK_TIMEOUT_MS,
		signal,
	);
}

/** Create the public issue and return its URL. Call only with a text the user has seen and confirmed. */
export async function createBugReportIssue(issue: BugReportIssue): Promise<string> {
	// The host is spelled out, because GH_HOST could point gh at another server.
	const args = ["issue", "create", "--repo", `github.com/${BUG_REPORT_REPOSITORY}`];
	try {
		return await runGh([...args, `--title=${issue.title}`, `--body=${issue.body}`], CREATE_TIMEOUT_MS);
	} catch (error) {
		// The connection can break after GitHub took the issue, so don't invite a blind second try.
		throw new Error(
			`${error instanceof Error ? error.message : String(error)}\nBefore you try again, check that the issue is not there already: ${ISSUES_URL}`,
			{ cause: error },
		);
	}
}
