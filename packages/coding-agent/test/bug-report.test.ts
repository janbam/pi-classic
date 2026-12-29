import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
	Container,
	Editor,
	getKeybindings,
	setKeybindings,
	stripTerminalSequences,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { redactJsonValue, redactUrl } from "../src/core/bug-report.ts";
import { draftBugReportIssue, shortenHomeInText } from "../src/core/bug-report-issue.ts";
import { readCrashLog, recordCrash } from "../src/core/crash-log.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { reportBug } from "../src/modes/interactive/bug-report.ts";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));

const HOME = homedir();
const SECRET = "private-session-content";
const ISSUE_URL = "https://github.com/janbam/pi-classic/issues/1";

/** An extension in a folder whose name must stay private. */
function localExtension(path: string) {
	return { path, sourceInfo: { path, source: "auto", scope: "user", origin: "top-level" } } as const;
}

describe("bug report flow", () => {
	const previousKeybindings = getKeybindings();
	let dir: string;
	let ghLog: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-bug-"));
		ghLog = join(dir, "gh.log");
		// Only the fake gh is on PATH, so no test can reach the real one.
		vi.stubEnv("PATH", dir);
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		vi.stubEnv("PI_OFFLINE", "");
		vi.spyOn(process, "cwd").mockReturnValue(dir);
	});
	afterEach(() => {
		setKeybindings(previousKeybindings);
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Install a gh that logs its arguments one per line and runs `create` for `gh issue create`. */
	function fakeGh(create = `echo ${ISSUE_URL}`, check = "exit 0"): void {
		const path = join(dir, "gh");
		writeFileSync(
			path,
			`#!/bin/sh\nprintf '%s\\n' "$@" >> '${ghLog}'\nif [ "$1" = issue ]; then\n${create}\nelse\n${check}\nfi\n`,
		);
		chmodSync(path, 0o755);
	}
	const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "");

	function start(hint?: string) {
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		// Tall enough that the review shows the whole text without scrolling.
		const ui = new TuiMainScreen(new VirtualTerminal(120, 200));
		const editorContainer = new Container();
		const editor = new Editor(ui, getEditorTheme());
		const showStatus = vi.fn();
		const showError = vi.fn();
		const summarizeForBugReport = vi.fn(async () => "## What went wrong\nIt broke.");
		const appendCustomEntry = vi.fn();
		const session = {
			sessionId: "s1",
			messages: [],
			thinkingLevel: "off",
			model: { provider: "acme", id: "m1", name: "Model One", baseUrl: "https://example.com" },
			modelRuntime: { getProvider: () => undefined },
			resourceLoader: { getExtensions: () => ({ extensions: [localExtension("/srv/x/my-ext.ts")], errors: [] }) },
			settingsManager: {
				getExternalEditorCommand: () => "nano",
				getGlobalSettings: () => ({ defaultProvider: SECRET }),
				getProjectSettings: () => ({}),
			},
			sessionManager: {
				getCwd: () => `/srv/${SECRET}`,
				getSessionId: () => "s1",
				getEntries: () => [
					{
						type: "message",
						id: "e1",
						timestamp: "t",
						message: { role: "assistant", stopReason: "error", errorMessage: SECRET },
					},
				],
				appendCustomEntry,
			},
			summarizeForBugReport,
		} as unknown as AgentSession;
		const done = reportBug({ session, ui, editorContainer, editor, keybindings, showStatus, showError }, hint);

		/** Wait for the dialog that shows `text`, and return its rendered lines as one string. */
		const screen = async (text: string) => {
			let shown = "";
			await vi.waitFor(() => {
				const component = editorContainer.children[0];
				const isDialog =
					component instanceof ExtensionEditorComponent || component instanceof ExtensionSelectorComponent;
				shown = isDialog ? component.render(120).map(stripTerminalSequences).join("\n") : "";
				expect(shown).toContain(text);
			});
			return shown;
		};
		const press = (key: string) => editorContainer.children[0].handleInput?.(key);
		/** Pick an option of the selector on screen by its label. */
		const pick = async (label: string) => {
			await screen(label);
			for (let i = 0; i < 10; i++) press("k");
			for (let i = 0; i < 10 && !(await screen(label)).includes(`→ ${label}`); i++) press("j");
			expect(await screen(label)).toContain(`→ ${label}`);
			press("\r");
		};
		/** Get to the review of an issue. */
		const review = async (crashChoice?: string) => {
			await screen("What went wrong?");
			press("\r");
			await pick("Draft a public GitHub issue");
			if (crashChoice) await pick(crashChoice);
			return screen("Review the issue");
		};
		return { done, screen, press, pick, review, showStatus, showError, summarizeForBugReport, appendCustomEntry };
	}

	it("sends exactly the reviewed text, only after confirmation, and nothing private by itself", async () => {
		fakeGh();
		const flow = start("It broke; $(touch pwned)\nsecond line");

		const shown = await flow.review();
		expect(shown).toContain("It broke; $(touch pwned)");
		expect(shown).toContain("second line");
		expect(shown).toContain("acme/m1");
		expect(shown).toContain("my-ext.ts");
		expect(shown).toContain("PUBLIC");
		expect(shown).not.toContain(SECRET);
		expect(shown).not.toContain(HOME);
		expect(flow.summarizeForBugReport).not.toHaveBeenCalled();
		expect(ghCalls()).not.toContain("issue");

		flow.press("\r");
		const confirmation = await flow.screen("Create this public issue?");
		expect(confirmation).toContain("→ Back to the text");
		expect(confirmation).toContain("PUBLIC");
		expect(ghCalls()).not.toContain("issue");
		await flow.pick("Create public issue");
		await flow.done;
		const sent = ghCalls();
		expect(sent).toContain("issue\ncreate\n--repo\ngithub.com/janbam/pi-classic\n--title=It broke; $(touch pwned)\n");
		expect(sent).toContain("--body=It broke; $(touch pwned)\nsecond line\n");
		expect(sent).not.toContain(SECRET);
		expect(readdirSync(dir)).not.toContain("pwned");
		expect(flow.showStatus).toHaveBeenLastCalledWith(expect.stringContaining(ISSUE_URL));
		expect(flow.appendCustomEntry).toHaveBeenCalledWith(
			"pi.bug-report",
			expect.objectContaining({ delivery: "issue", url: ISSUE_URL }),
		);
	});

	it("leaves a crash out unless the user adds it, and offers only the newest", async () => {
		fakeGh();
		recordCrash({ kind: "fatal_error", error: new Error("old crash"), cwd: dir });
		recordCrash({ kind: "fatal_error", error: new Error(SECRET), cwd: dir });
		recordCrash({ kind: "terminal_lost", error: new Error("write EPIPE"), cwd: dir });

		// Enter alone takes the preselected choice.
		const without = start();
		await without.screen("What went wrong?");
		without.press("\r");
		await without.pick("Draft a public GitHub issue");
		expect(await without.screen("Add the last crash")).toContain(SECRET);
		without.press("\r");
		const shown = await without.screen("Review the issue");
		expect(shown).toContain("Bug report");
		expect(shown).not.toContain(SECRET);
		without.press("\r");
		await without.pick("Create public issue");
		await without.done;
		expect(ghCalls()).toContain("--title=Bug report");
		expect(ghCalls()).not.toContain(SECRET);
		expect(readCrashLog()).toHaveLength(3);

		const added = start();
		const withCrash = await added.review("Add its message and stack");
		expect(withCrash).toContain(`Crash: ${SECRET}`);
		expect(withCrash).toContain(`Error: ${SECRET}`);
		expect(withCrash).not.toMatch(/old crash|EPIPE/);
		added.press("\x1b");
		await added.done;
	});

	it("shows a long paste in the review as it is sent", async () => {
		fakeGh();
		const lines = Array.from({ length: 30 }, (_, i) => `pasted line ${i}`);
		const flow = start("It broke");
		await flow.review();
		flow.press(`\x1b[200~${lines.join("\n")}\n\x1b[201~`);
		const shown = await flow.screen("Review the issue");
		for (const line of lines) expect(shown).toContain(line);
		expect(shown).not.toContain("[paste #");
		flow.press("\r");
		await flow.pick("Create public issue");
		await flow.done;
		expect(ghCalls()).toContain(lines.slice(1).join("\n"));
	});

	it("keeps the description when the zip can't be written after gh was not available", async () => {
		const flow = start("It broke");
		await flow.screen("What went wrong?");
		flow.press("\r");
		await flow.pick("Draft a public GitHub issue");
		await flow.pick("Export full report as Zip");
		vi.mocked(process.cwd).mockReturnValue(join(dir, "gone"));
		await flow.pick("Yes, include the transcript");
		await flow.screen("Can't create a GitHub issue");
		expect(flow.showError).toHaveBeenCalledOnce();

		vi.mocked(process.cwd).mockReturnValue(dir);
		await flow.pick("Export full report as Zip");
		await flow.pick("No");
		await flow.pick("No");
		await flow.done;
		const files = readZip(join(dir, readdirSync(dir).find((name) => name.endsWith(".zip"))!));
		expect(JSON.parse(files["report.json"]).hint).toBe("It broke");
	});

	it.each([
		["Escape in the review", async (flow: ReturnType<typeof start>) => flow.press("\x1b")],
		[
			"Cancel at the confirmation",
			async (flow: ReturnType<typeof start>) => {
				flow.press("\r");
				await flow.pick("Cancel");
			},
		],
		[
			"Escape at the confirmation",
			async (flow: ReturnType<typeof start>) => {
				flow.press("\r");
				await flow.screen("Create this public issue?");
				flow.press("\x1b");
			},
		],
	])("creates nothing after %s", async (_name, leave) => {
		fakeGh();
		const flow = start("It broke");
		await flow.review();
		await leave(flow);
		await flow.done;
		expect(ghCalls()).not.toContain("issue");
		expect(flow.showStatus).toHaveBeenLastCalledWith("Bug report cancelled");
	});

	it("sends an edited text, and lets the user go back to it first", async () => {
		fakeGh();
		const flow = start("It broke");
		await flow.review();
		flow.press("\x1b[200~My title\n\x1b[201~");
		flow.press("\r");
		await flow.pick("Back to the text");
		expect(await flow.screen("Review the issue")).toContain("My title");
		flow.press("\r");
		expect(ghCalls()).not.toContain("issue");
		await flow.pick("Create public issue");
		await flow.done;
		expect(ghCalls()).toContain("--title=My title\n--body=It broke\n");
	});

	it("keeps the edited text and the crash when gh fails, and puts both in the zip", async () => {
		fakeGh("echo 'error connecting to api.github.com' >&2; exit 1");
		recordCrash({ kind: "fatal_error", error: new Error("boom"), cwd: dir });
		const flow = start("It broke");
		await flow.review("Leave it out");
		flow.press("\x1b[200~My title\n\x1b[201~");
		flow.press("\r");
		await flow.pick("Create public issue");

		const shown = await flow.screen("error connecting to api.github.com");
		expect(shown).toContain("My title");
		expect(shown).toContain("check that the issue is not there already");
		expect(readCrashLog()).toHaveLength(1);

		flow.press("\r");
		await flow.pick("Export full report as Zip");
		await flow.pick("No");
		await flow.screen("Attach a summary");
		await flow.pick("No");
		await flow.done;
		const files = readZip(join(dir, readdirSync(dir).find((name) => name.endsWith(".zip"))!));
		expect(files["issue.md"]).toMatch(/^My title\n/);
		expect(files["diagnostics.json"]).toContain("boom");
		expect(JSON.parse(files["report.json"]).hint).toBe("It broke");
		expect(flow.showError).not.toHaveBeenCalled();
	});

	it("falls back to the draft without a summary when the model fails", async () => {
		fakeGh();
		const flow = start("It broke");
		flow.summarizeForBugReport.mockRejectedValue(new Error("model down"));
		await flow.screen("What went wrong?");
		flow.press("\r");
		await flow.pick("Draft a public GitHub issue with a summary by Model One");
		expect(await flow.screen("Review the issue")).toContain("The summary failed: model down");
		flow.press("\x1b");
		await flow.done;
	});

	it.each([
		["missing", () => {}, "is not installed"],
		["logged out", () => fakeGh("exit 1", "exit 4"), "gh auth login"],
		["rejected", () => fakeGh("exit 1", "echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1"), "gh auth login"],
		["offline", () => fakeGh("exit 1", "echo 'error connecting to api.github.com' >&2; exit 1"), "error connecting"],
		[
			"not wanted offline",
			() => {
				fakeGh();
				vi.stubEnv("PI_OFFLINE", "1");
			},
			"PI_OFFLINE",
		],
	])("says so and offers the zip when gh is %s", async (_name, setup, reason) => {
		setup();
		const flow = start("It broke");
		await flow.screen("What went wrong?");
		flow.press("\r");
		await flow.pick("Draft a public GitHub issue");
		expect(await flow.screen("Can't create a GitHub issue")).toContain(reason);
		await flow.pick("Export full report as Zip");
		await flow.pick("No");
		await flow.screen("Attach a summary");
		await flow.pick("No");
		await flow.done;
		expect(readdirSync(dir).filter((name) => name.endsWith(".zip"))).toHaveLength(1);
	});
});

/** Read an archive of `writeZipArchive`: local headers one after another, all entries deflated. */
function readZip(path: string): Record<string, string> {
	const data = readFileSync(path);
	const files: Record<string, string> = {};
	let offset = 0;
	while (data.readUInt32LE(offset) === 0x04034b50) {
		const start = offset + 30 + data.readUInt16LE(offset + 26) + data.readUInt16LE(offset + 28);
		const end = start + data.readUInt32LE(offset + 18);
		const name = data.toString("utf8", offset + 30, offset + 30 + data.readUInt16LE(offset + 26));
		files[name] = inflateRawSync(data.subarray(start, end)).toString("utf8");
		offset = end;
	}
	return files;
}

describe("default issue text", () => {
	it("names extensions and models without their location, and skips built-in extensions", () => {
		const pkg = (source: string) => {
			const path = `${HOME}/pkg/index.ts`;
			return { path, sourceInfo: { path, source, scope: "user", origin: "package" } } as const;
		};
		const { body } = draftBugReportIssue({
			model: { provider: "llama", id: "/srv/hidden/model.gguf" },
			extensions: [
				pkg("npm:@scope/tool"),
				pkg("git:https://token@github.com/hidden/repo"),
				pkg("/srv/hidden/local-pkg"),
				localExtension("/srv/hidden/dir-ext/index.ts"),
				localExtension("builtin:mcp"),
			],
		});
		expect(body).toContain("- Extensions: `@scope/tool`, `repo`, `local-pkg`, `dir-ext`");
		expect(body).not.toMatch(/hidden|token|builtin/);
	});

	it.each([
		["/srv/hidden/m.gguf", "m.gguf"],
		["./hidden/m.gguf", "m.gguf"],
		["../../hidden/m.gguf", "m.gguf"],
		["~/hidden/m.gguf", "m.gguf"],
		["C:\\hidden\\m.gguf", "m.gguf"],
		["org/model:free", "org/model:free"],
	])("names the model %s as %s", (id, name) => {
		const { body } = draftBugReportIssue({ model: { provider: "llama", id }, extensions: [] });
		expect(body).toContain(`- Model: llama/${name}\n`);
	});

	it("shortens the home folder in a crash and a summary", () => {
		const issue = draftBugReportIssue({
			summary: `See ${HOME}/a.ts`,
			extensions: [],
			crash: {
				timestamp: "t",
				version: "1",
				sessionFile: null,
				cwd: "/srv/hidden",
				kind: "fatal_error",
				message: `No ${HOME}/b.ts`,
				stack: `Error: No ${HOME}/b.ts\n    at file://${HOME}/c.ts:1:1`,
			},
		});
		expect(issue.title).toBe("Crash: No ~/b.ts");
		expect(issue.body).toContain("See ~/a.ts");
		expect(issue.body).toContain("at file://~/c.ts:1:1");
		expect(issue.body).not.toContain(HOME);
		expect(issue.body).not.toContain("hidden");
	});

	it("shortens encoded and Windows home folders, but not longer names", () => {
		expect(shortenHomeInText("file:///home/j%20b/x and /home/j b.", "/home/j b")).toBe("file://~/x and ~.");
		expect(shortenHomeInText("C:\\Users\\jan\\x C:/Users/jan/x", "C:\\Users\\jan")).toBe("~\\x ~/x");
		expect(shortenHomeInText("/home/janet/x", "/home/jan")).toBe("/home/janet/x");
	});
});

describe("bug report redaction", () => {
	it("removes URL credentials and secret query parameters", () => {
		expect(redactUrl("https://user:pass@proxy.example.com:8080/")).toBe("https://proxy.example.com:8080/");
		expect(redactUrl("git:https://pat@github.com/org/repo")).toBe("git:https://github.com/org/repo");
		expect(redactUrl("https://api.example/v1?api-key=abc&model=x")).toBe(
			"https://api.example/v1?api-key=%3Credacted%3E&model=x",
		);
	});

	it("redacts nested secret values without hiding token counts", () => {
		expect(
			redactJsonValue({
				apiKey: "sk-123",
				headers: { Authorization: "Bearer x", "X-Trace": "1" },
				compaction: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				baseUrl: "https://me:secret@example.com/",
			}),
		).toEqual({
			apiKey: "<redacted>",
			headers: { Authorization: "<redacted>", "X-Trace": "1" },
			compaction: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
			baseUrl: "https://example.com/",
		});
	});
});
