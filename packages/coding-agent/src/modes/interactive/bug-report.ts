import * as path from "node:path";
import { type Container, type EditorComponent, hyperlink, type TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import {
	BUG_REPORT_CUSTOM_ENTRY_TYPE,
	type BugReportBundle,
	type BugReportSessionEntryData,
	bugReportArchiveFileName,
	collectBugReportDiagnostics,
	collectBugReportMetadata,
	writeBugReportArchive,
} from "../../core/bug-report.ts";
import {
	BUG_REPORT_REPOSITORY,
	checkGitHubAccess,
	createBugReportIssue,
	draftBugReportIssue,
	formatBugReportIssue,
	parseBugReportIssue,
} from "../../core/bug-report-issue.ts";
import { clearCrashLog, readCrashLog } from "../../core/crash-log.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { serializeSessionBranch } from "../../core/session-export.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { createShareTrailingEntries } from "./session-share.ts";
import { theme } from "./theme/theme.ts";

interface BugReportContext {
	session: AgentSession;
	ui: TUI;
	editorContainer: Container;
	editor: EditorComponent;
	keybindings: KeybindingsManager;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
}

/** What the user has put into the report so far. */
interface BugReportParts {
	hint?: string;
	summary?: string;
	/** Reviewed text of an issue that could not be created or was not wanted after all. */
	issueDraft?: string;
}

type Overlay = Container & { dispose?: () => void };

const CREATE_ISSUE = "Create public issue";
const BACK_TO_TEXT = "Back to the text";
const EXPORT_ZIP = "Export full report as Zip";
const CANCEL = "Cancel";
const WITHOUT_CRASH = "Leave it out";

const INTRO = `You can turn this into a public GitHub issue in ${BUG_REPORT_REPOSITORY}, or into a full report as a zip on this machine. Nothing is sent to GitHub before you have reviewed and confirmed it.`;
const PUBLIC_NOTE = `This issue will be PUBLIC: anyone can read it at github.com/${BUG_REPORT_REPOSITORY}.`;
/** Enough of a crash message to recognize it, short enough to keep the choices on the screen. */
const CRASH_PREVIEW_LENGTH = 300;
const TRANSCRIPT_NOTE =
	"The transcript contains your messages, model output, tool calls and their results, including file contents and command output read during this session.";

/** Run the `/bug` flow: description, then a public GitHub issue or a zip on disk. */
export async function reportBug(context: BugReportContext, initialHint?: string): Promise<void> {
	const hint = await input(context, "Report a bug", `${INTRO}\n\nWhat went wrong? (optional)`, initialHint);
	if (hint === null) return reportCancelled(context);
	const parts: BugReportParts = { hint: hint.trim() || undefined };

	const { model } = context.session;
	const draftWithSummary = `Draft a public GitHub issue with a summary by ${model?.name}`;
	const destinations = ["Draft a public GitHub issue", ...(model ? [draftWithSummary] : []), EXPORT_ZIP, CANCEL];
	let destination: string | undefined;
	do {
		destination = await choose(
			context,
			"Bug report",
			destinations,
			`Issue: your description, Pi version, OS, model and extension names. You review the text first.\nSummary: sends the transcript to ${model?.provider ?? "your provider"} with your credentials and tokens, and adds the answer to the draft. It can quote the session.\nZip: also settings, error diagnostics and, if you want, the transcript. It is written to the current directory and not sent.`,
		);
		if (!destination || destination === CANCEL) return reportCancelled(context);
		// Without a zip, come back here, so that the description isn't lost.
		if (destination === EXPORT_ZIP && (await exportZip(context, parts))) return;
	} while (destination === EXPORT_ZIP);
	await reportAsIssue(context, parts, destination === draftWithSummary);
}

/** Draft, review and create the issue. Only the user's confirmation of the shown text sends anything to GitHub. */
async function reportAsIssue(context: BugReportContext, parts: BugReportParts, withSummary: boolean): Promise<void> {
	// Find out that gh can't be used before the user writes, or pays for, anything more.
	const access = await runCancellable(context, "Checking GitHub access...", checkGitHubAccess);
	if (access.status === "cancelled") return reportCancelled(context);
	if (access.status === "failed") {
		// Only a written zip or the user's own choice ends the report, so that a failure doesn't lose the description.
		while (true) {
			const fallback = await choose(context, "Can't create a GitHub issue", [EXPORT_ZIP, CANCEL], access.message);
			if (fallback !== EXPORT_ZIP) return reportCancelled(context);
			if (await exportZip(context, parts)) return;
		}
	}

	// A crash can quote a provider's answer or name any folder, so it goes in only if the user says so.
	// A lost terminal is recorded as a crash, but it is not a Pi bug.
	let crash = readCrashLog().findLast((record) => record.kind !== "terminal_lost");
	if (crash) {
		const { message } = crash;
		const preview = message.replace(/\s+/g, " ").slice(0, CRASH_PREVIEW_LENGTH);
		const choice = await choose(
			context,
			"Add the last crash to the issue?",
			[WITHOUT_CRASH, "Add its message and stack"],
			`${new Date(crash.timestamp).toLocaleString()}: ${preview}${message.length > CRASH_PREVIEW_LENGTH ? "…" : ""}\n\nMessage and stack can contain private paths and text. If you add them, read them in the review. The zip always holds all recorded crashes.`,
		);
		if (!choice) return reportCancelled(context);
		if (choice === WITHOUT_CRASH) crash = undefined;
	}

	// The draft is worth having without a summary, so a failed one is only mentioned.
	let notice: string | undefined;
	if (withSummary) {
		const summary = await writeSummary(context, parts.hint);
		if (summary.status === "cancelled") return reportCancelled(context);
		if (summary.status === "failed") notice = `The summary failed: ${summary.message}`;
		else parts.summary = summary.value;
	}

	const draft = draftBugReportIssue({
		...parts,
		model: context.session.model,
		extensions: context.session.resourceLoader.getExtensions().extensions,
		crash,
	});

	// Every way out of here is the user's choice. Failures come back to the review with the text intact.
	let text = formatBugReportIssue(draft);
	while (true) {
		// The review is an editor, because it scrolls: a long text in a plain dialog pushes the choices off the screen.
		// Normalize first, so that what is shown is what would be sent.
		const reviewed = await input(
			context,
			"Review the issue",
			[
				notice,
				`${PUBLIC_NOTE} Exactly this text is sent, after you confirm it in the next step. The first line is the title.`,
			]
				.filter(Boolean)
				.join("\n\n"),
			formatBugReportIssue(parseBugReportIssue(text)),
			"start",
		);
		if (reviewed === null) return reportCancelled(context);
		const issue = parseBugReportIssue(reviewed);
		text = formatBugReportIssue(issue);
		notice = undefined;
		if (!issue.title) {
			notice = "The issue needs a title.";
			continue;
		}

		// Creating is not the first choice, so that a stray Enter doesn't publish anything.
		const action = await choose(
			context,
			"Create this public issue?",
			[BACK_TO_TEXT, CREATE_ISSUE, EXPORT_ZIP, CANCEL],
			`Title: ${issue.title}\nText: ${issue.body.split("\n").length} lines, as shown in the review\n\n${PUBLIC_NOTE}`,
		);
		if (action === CREATE_ISSUE) {
			// Not cancellable: once gh runs, nobody could promise that nothing was sent.
			const loader = showLoader(context, "Creating GitHub issue...", { cancellable: false });
			let url: string;
			try {
				url = await createBugReportIssue(issue);
			} catch (error: unknown) {
				notice = `The issue was not confirmed. ${errorMessage(error)}`;
				continue;
			} finally {
				restoreEditor(context, loader);
			}
			recordInSession(context.session, { delivery: "issue", createdAt: new Date().toISOString(), url });
			context.showStatus(`GitHub issue created: ${hyperlink(url, url)}`);
			return;
		} else if (action === EXPORT_ZIP) {
			if (await exportZip(context, { ...parts, issueDraft: text })) return;
		} else if (action !== BACK_TO_TEXT) {
			return reportCancelled(context);
		}
	}
}

/**
 * Write the full report to the current directory, after asking whether the transcript goes in.
 * Returns false when the user cancelled or it failed; a failure is already shown.
 */
async function exportZip(context: BugReportContext, parts: BugReportParts): Promise<boolean> {
	const transcript = await choose(
		context,
		"Include the session transcript?",
		["Yes, include the transcript", "No"],
		TRANSCRIPT_NOTE,
	);
	if (!transcript) return false;
	const includeSession = transcript !== "No";

	// Without the transcript, a summary is the next best account of what happened.
	let { summary } = parts;
	const { model } = context.session;
	if (!includeSession && summary === undefined && model) {
		const choice = await choose(
			context,
			`Attach a summary written by ${model.name} instead?`,
			["Yes, generate a summary", "No"],
			`The transcript is sent to ${model.provider} with your credentials and tokens. Only the generated summary goes into the zip.`,
		);
		if (!choice) return false;
		if (choice !== "No") {
			const written = await writeSummary(context, parts.hint);
			if (written.status === "cancelled") return false;
			if (written.status === "failed") {
				context.showError(`Failed to write bug report summary: ${written.message}`);
				return false;
			}
			summary = written.value;
		}
	}

	try {
		const bundle = buildBundle(context.session, { ...parts, summary }, includeSession);
		const { id, createdAt, hint } = bundle.metadata;
		const archivePath = path.join(process.cwd(), bugReportArchiveFileName(id));
		await writeBugReportArchive(bundle, archivePath);
		recordInSession(context.session, {
			delivery: "zip",
			id,
			createdAt,
			hint,
			sessionIncluded: includeSession,
			summaryIncluded: summary !== undefined,
			path: archivePath,
		});
		if (bundle.diagnostics.crashes.length > 0) clearCrashLog();
		context.showStatus(`Bug report exported to: ${archivePath}\nReport ID: ${id}`);
		return true;
	} catch (error: unknown) {
		context.showError(`Failed to export bug report: ${errorMessage(error)}`);
		return false;
	}
}

function buildBundle(session: AgentSession, parts: BugReportParts, includeSession: boolean): BugReportBundle {
	const extensions = session.resourceLoader.getExtensions();
	return {
		metadata: collectBugReportMetadata({
			hint: parts.hint,
			sessionId: session.sessionId,
			cwd: session.sessionManager.getCwd(),
			includeSession,
			includeSummary: parts.summary !== undefined,
			messageCount: session.messages.length,
			model: session.model,
			modelRuntime: session.modelRuntime,
			thinkingLevel: session.thinkingLevel,
			extensions: extensions.extensions,
			extensionErrors: extensions.errors,
			globalSettings: session.settingsManager.getGlobalSettings(),
			projectSettings: session.settingsManager.getProjectSettings(),
		}),
		diagnostics: collectBugReportDiagnostics(session.sessionManager, readCrashLog()),
		summary: parts.summary,
		issueDraft: parts.issueDraft,
		sessionJsonl: includeSession
			? serializeSessionBranch(session.sessionManager, (parentId, timestamp) =>
					createShareTrailingEntries(session, parentId, timestamp),
				)
			: undefined,
	};
}

function recordInSession(session: AgentSession, data: BugReportSessionEntryData): void {
	session.sessionManager.appendCustomEntry(BUG_REPORT_CUSTOM_ENTRY_TYPE, data);
}

function reportCancelled(context: BugReportContext): void {
	context.showStatus("Bug report cancelled");
}

type CancellableResult<T> =
	| { status: "done"; value: T }
	| { status: "failed"; message: string }
	| { status: "cancelled" };

function writeSummary(context: BugReportContext, hint: string | undefined): Promise<CancellableResult<string>> {
	return runCancellable(
		context,
		`Writing summary with ${context.session.model?.name ?? "the current model"}...`,
		(signal) => context.session.summarizeForBugReport({ hint, signal }),
	);
}

/** Run a task behind a loader that Escape cancels. */
async function runCancellable<T>(
	context: BugReportContext,
	message: string,
	task: (signal: AbortSignal) => Promise<T>,
): Promise<CancellableResult<T>> {
	const loader = showLoader(context, message);
	try {
		const value = await task(loader.signal);
		return loader.signal.aborted ? { status: "cancelled" } : { status: "done", value };
	} catch (error: unknown) {
		return loader.signal.aborted ? { status: "cancelled" } : { status: "failed", message: errorMessage(error) };
	} finally {
		restoreEditor(context, loader);
	}
}

function input(
	context: BugReportContext,
	title: string,
	description: string,
	initialValue?: string,
	cursorPlacement?: "start" | "end",
): Promise<string | null> {
	return new Promise((resolve) => {
		let component: ExtensionEditorComponent;
		const finish = (value: string | null) => {
			restoreEditor(context, component);
			resolve(value);
		};
		component = new ExtensionEditorComponent(
			context.ui,
			context.keybindings,
			title,
			initialValue,
			(value) => finish(value),
			() => finish(null),
			// Pastes stay readable: a collapsed one would hide text that is about to become public.
			{ description, cursorPlacement, collapsePastes: false },
			context.session.settingsManager.getExternalEditorCommand(),
		);
		showOverlay(context, component);
	});
}

function choose(
	context: BugReportContext,
	title: string,
	options: string[],
	description?: string,
): Promise<string | undefined> {
	return new Promise((resolve) => {
		let component: ExtensionSelectorComponent;
		const finish = (value?: string) => {
			restoreEditor(context, component);
			resolve(value);
		};
		component = new ExtensionSelectorComponent(title, options, finish, () => finish(), {
			tui: context.ui,
			description,
		});
		showOverlay(context, component);
	});
}

function showLoader(context: BugReportContext, message: string, options?: { cancellable: boolean }): BorderedLoader {
	const loader = new BorderedLoader(context.ui, theme, message, options);
	showOverlay(context, loader);
	return loader;
}

function showOverlay(context: BugReportContext, component: Overlay): void {
	context.editorContainer.clear();
	context.editorContainer.addChild(component);
	context.ui.setFocus(component);
	context.ui.requestRender();
}

function restoreEditor(context: BugReportContext, component: Overlay): void {
	component.dispose?.();
	context.editorContainer.clear();
	context.editorContainer.addChild(context.editor);
	context.ui.setFocus(context.editor);
	context.ui.requestRender();
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : "Unknown error";
}
