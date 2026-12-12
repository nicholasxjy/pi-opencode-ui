import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AssistantMessageComponent,
	BashExecutionComponent,
	createCodemodeExtension,
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	initTheme,
	type Theme,
	ToolExecutionComponent,
	type ToolRenderers,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	Container,
	type Terminal,
	TuiMainScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { OpenCodeEditor } from "../src/editor.ts";
import { OpenCodeFooter } from "../src/footer.ts";
import opencodeUI from "../src/index.ts";
import { StreamDecoratorController } from "../src/stream-decorator.ts";
import { resolveOpenCodeThemeAlias, syncDefaultOpenCodeTheme } from "../src/theme-sync.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { loadOpenCodeTheme, makeEditorTheme, makeKeybindings } from "./helpers.ts";

initTheme("dark");

class DummyTerminal implements Terminal {
	columns = 100;
	rows = 30;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m|\x1b_pi:[^\x07]*\x07|\x1b\]133;[ABC](?:\x07|\x1b\\)/g, "");
}

describe("Components, interactions, and lifecycle restoration", () => {
	const darkTheme = loadOpenCodeTheme("opencode-dark");
	const lightTheme = loadOpenCodeTheme("opencode-light");

	it("OpenCodeEditor supports multiline input, history navigation, ! shell mode, and autocomplete", async () => {
		const tui = new TuiMainScreen(new DummyTerminal());
		const kb = makeKeybindings();
		let currentTheme: Theme = darkTheme;
		const editor = new OpenCodeEditor(tui, makeEditorTheme(), kb, {
			getTheme: () => currentTheme,
			getModelMeta: () => ({ agent: "Build", model: "Claude Sonnet 4.5", provider: "anthropic", variant: "high" }),
		});

		// History navigation
		editor.addToHistory("first prompt");
		editor.addToHistory("second prompt");
		editor.handleInput("\x1b[A"); // Up arrow
		assert.equal(editor.getText(), "second prompt");
		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "first prompt");
		editor.handleInput("\x1b[B");
		assert.equal(editor.getText(), "second prompt");
		editor.handleInput("\x1b[B");
		assert.equal(editor.getText(), "");

		// Multiline editing
		editor.setText("line one");
		editor.handleInput("\x1b\r"); // Alt+Enter newline
		editor.handleInput("line two");
		assert.equal(editor.getText(), "line one\nline two");

		// ! shell mode indicator
		editor.setText("!git status");
		assert.equal(editor.isShellMode, true);
		const shellPlain = editor.render(80).map(stripAnsi).join("\n");
		assert.match(shellPlain, /┃\s+Shell\s+┃|┃\s+Shell/);

		// Esc exits shell mode when not working
		editor.handleInput("\x1b");
		assert.equal(editor.isShellMode, false);
		assert.equal(editor.getText(), "git status");

		// Runtime theme switch invalidates and re-renders cleanly
		currentTheme = lightTheme;
		editor.setText("");
		const lightPlain = editor.render(80).map(stripAnsi).join("\n");
		assert.ok(lightPlain.includes("Ask anything…"));

		// Autocomplete trigger + accept
		const provider: AutocompleteProvider = {
			triggerCharacters: ["@", "/"],
			getSuggestions: async (lines, _cl, _cc) => {
				const text = lines[0] ?? "";
				if (text.startsWith("/")) {
					return {
						items: [{ value: "/opencode-theme", label: "/opencode-theme", description: "Switch theme" }] satisfies AutocompleteItem[],
						prefix: text,
					};
				}
				if (text.includes("@")) {
					return {
						items: [{ value: "src/index.ts", label: "src/index.ts", description: "file" }] satisfies AutocompleteItem[],
						prefix: "@src",
					};
				}
				return null;
			},
			applyCompletion: (lines, cl, cc, item, prefix) => ({
				lines: [lines[cl].slice(0, cc - prefix.length) + item.value],
				cursorLine: cl,
				cursorCol: cc - prefix.length + item.value.length,
			}),
		};
		editor.setAutocompleteProvider(provider);
		editor.handleInput("/op");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(editor.isShowingAutocomplete(), true);
		const acLines = editor.render(80).map(stripAnsi).join("\n");
		assert.ok(acLines.includes("/opencode-theme"));
		editor.handleInput("\x1b"); // Escape cancels autocomplete
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	it("OpenCodeEditor arms Esc interrupt on first press and forwards on second press", () => {
		const tui = new TuiMainScreen(new DummyTerminal());
		const kb = makeKeybindings();
		let armed = false;
		let hostAborted = 0;
		const editor = new OpenCodeEditor(tui, makeEditorTheme(), kb, {
			getTheme: () => darkTheme,
			getModelMeta: () => ({ agent: "Build", model: "Claude Sonnet 4.5", provider: "anthropic" }),
			isWorking: () => true,
			onInterruptCheck: () => {
				if (!armed) {
					armed = true;
					return true;
				}
				armed = false;
				return false;
			},
		});
		editor.onEscape = () => {
			hostAborted++;
		};

		editor.handleInput("\x1b");
		assert.equal(armed, true, "First Esc while working must arm interrupt");
		assert.equal(hostAborted, 0, "First Esc must NOT abort immediately");

		editor.handleInput("\x1b");
		assert.equal(armed, false);
		assert.equal(hostAborted, 1, "Second Esc must invoke host onEscape abort handler");
	});

	it("OpenCodeFooter respects narrow width priority, Knight Rider spinner, and shell mode right hint", () => {
		const tui = new TuiMainScreen(new DummyTerminal());
		const kb = makeKeybindings();
		let isWorking = false;
		let isShell = false;
		let armed = false;
		const footer = new OpenCodeFooter(
			tui,
			{
				getGitBranch: () => "feat/very-long-feature-branch-name",
				getExtensionStatuses: () => new Map(),
				onBranchChange: () => () => {},
			} as unknown as ConstructorParameters<typeof OpenCodeFooter>[1],
			{
				ctx: {
					cwd: "/Users/test/Projects/pi-opencode-ui",
					getContextUsage: () => ({ tokens: 48200, contextWindow: 200000, percent: 24.1 }),
					sessionManager: {
						getSessionId: () => "s1",
						getLeafId: () => "l1",
						getEntries: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.142 } } } }],
					},
				} as unknown as ConstructorParameters<typeof OpenCodeFooter>[2]["ctx"],
				getTheme: () => darkTheme,
				keys: () => kb,
				working: () => isWorking,
				isShellMode: () => isShell,
				interruptArmed: () => armed,
			},
		);

		const narrow = stripAnsi(footer.render(52)[0]);
		assert.ok(narrow.includes("48.2K (24%)"), "Highest-priority Context must survive at 52 cols");
		assert.ok(!narrow.includes("feat/very-long-feature-branch-name"), "Branch should be dropped first on narrow terminal");

		const wide = stripAnsi(footer.render(140)[0]);
		assert.ok(wide.includes("feat/very-long-feature-branch-name"));
		assert.ok(wide.includes("$0.14"));
		assert.ok(wide.includes("48.2K (24%)"));

		isShell = true;
		const shellLine = stripAnsi(footer.render(100)[0]);
		assert.ok(shellLine.includes("feat/very-long-feature-branch-name"));
		assert.ok(shellLine.includes("esc exit shell mode"));

		isShell = false;
		isWorking = true;
		const workingLine = stripAnsi(footer.render(100)[0]);
		assert.ok(/[■⬝]{8}/.test(workingLine), "Working footer must render 8-cell Knight Rider spinner");
		assert.ok(workingLine.includes("esc interrupt"));

		armed = true;
		const armedLine = stripAnsi(footer.render(100)[0]);
		assert.ok(armedLine.includes("esc again to interrupt"));
		footer.dispose();
	});

	it("resolveToolRenderer handles expand/collapse, avoids double rendering in ToolExecutionComponent, and preserves downstream renderers", () => {
		let downstreamCalled = false;
		const downstream = resolveToolRenderer(
			"custom_mcp_tool",
			() => ({
				renderCall: () => {
					downstreamCalled = true;
					return { render: () => ["custom call"], invalidate: () => {} };
				},
			}),
			() => darkTheme,
			() => {},
		);
		assert.ok(downstream?.renderCall);
		downstream.renderCall({}, darkTheme, {} as Parameters<NonNullable<typeof downstream.renderCall>>[2]);
		assert.equal(downstreamCalled, true, "Downstream plugin renderer must be preserved");

		const bash = resolveToolRenderer("bash", () => undefined, () => darkTheme, () => {})!;
		const longOutput = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
		const ctxBase = {
			args: { command: "ls -la" },
			toolCallId: "b1",
			invalidate: () => {},
			lastComponent: undefined,
			state: {},
			cwd: "/tmp",
			executionStarted: true,
			argsComplete: true,
			isPartial: false,
			expanded: false,
			showImages: false,
			isError: false,
			durationMs: 120,
			outputPad: 1,
			keyText: () => "",
			keyHint: () => "",
		} as unknown as Parameters<NonNullable<typeof bash.renderResult>>[3];

		const collapsedComp = bash.renderResult!(
			{ content: [{ type: "text", text: longOutput }], details: undefined },
			{ expanded: false, isPartial: false },
			darkTheme,
			ctxBase,
		);
		const collapsedText = collapsedComp.render(80).map(stripAnsi).join("\n");
		assert.ok(collapsedText.includes("(31 earlier lines, ctrl+o to expand)"));
		assert.ok(collapsedText.includes("line 40"));

		const expandedComp = bash.renderResult!(
			{ content: [{ type: "text", text: longOutput }], details: undefined },
			{ expanded: true, isPartial: false },
			darkTheme,
			{ ...ctxBase, lastComponent: collapsedComp, expanded: true },
		);
		const expandedText = expandedComp.render(80).map(stripAnsi).join("\n");
		assert.ok(expandedText.includes("line 1"));
		assert.ok(expandedText.includes("line 40"));
		assert.ok(!expandedText.includes("ctrl+o to expand"));

		// End-to-end ToolExecutionComponent regression check: renderCall + renderResult must render ONCE
		const tui = new TuiMainScreen(new DummyTerminal());
		const execComp = new ToolExecutionComponent(
			"bash",
			"tc-1",
			{ command: "echo hello-once" },
			{},
			bash,
			tui,
			"/tmp",
		);
		execComp.markExecutionStarted();
		execComp.updateResult({ content: [{ type: "text", text: "hello-once" }], isError: false }, false);
		const rendered = execComp.render(80).map(stripAnsi).join("\n");
		const cmdOccurrences = rendered.split("$ echo hello-once").length - 1;
		assert.equal(cmdOccurrences, 1, `Expected command once in ToolExecutionComponent, got:\n${rendered}`);
	});

	it("frames Pi's codemode script, nested calls and output in one expandable tool card", async () => {
		let native: ToolRenderers | undefined;
		await createCodemodeExtension()({
			registerTool: (tool: ToolRenderers) => { native = tool; },
			on: () => {},
		} as unknown as ExtensionAPI);
		assert.ok(native);
		const renderer = resolveToolRenderer("codemode", () => native, () => darkTheme, () => {})!;
		const exec = new ToolExecutionComponent(
			"codemode", "tc-code", { code: "return await tools.read({ path: 'a.ts' })" }, {},
			renderer, new TuiMainScreen(new DummyTerminal()), "/tmp",
		);
		exec.markExecutionStarted();
		const call = { id: "tc-code/1", name: "read", args: '{"path":"a.ts"}' };
		exec.updateResult({
			content: [],
			details: { calls: [{ ...call, status: "running" }] },
			isError: false,
		}, true);
		const pending = exec.render(80);
		exec.updateResult({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: Array.from({ length: 12 }, (_, i) => `output-${i}`).join("\n") },
			],
			details: { calls: [{ ...call, status: "ok" }] },
			isError: false,
			durationMs: 100,
		});
		const lines = exec.render(80);
		assert.ok(lines.slice(1).every((line) => stripAnsi(line).startsWith("  ┃") && visibleWidth(line) === 80));
		assert.match(pending.map(stripAnsi).join("\n"), /… read/);
		assert.notEqual(pending[1], lines[1], "Running and completed rails should differ");
		const collapsed = lines.map(stripAnsi).join("\n");
		assert.match(collapsed, /┃  # Codemode/);
		assert.equal(collapsed.split("return await tools.read").length - 1, 1);
		assert.match(collapsed, /✓ read/);
		assert.match(collapsed, /output-0/);
		assert.doesNotMatch(collapsed, /Script completed|output-11/);
		assert.match(collapsed, /to expand/);
		exec.setExpanded(true);
		const narrow = exec.render(36);
		assert.ok(narrow.slice(1).every((line) => stripAnsi(line).startsWith(" ┃") && visibleWidth(line) === 36));
		assert.match(narrow.map(stripAnsi).join("\n"), /output-11/);
		exec.updateResult({ content: [{ type: "text", text: "Script error" }], isError: true });
		const failed = exec.render(80);
		assert.notEqual(failed[1], lines[1], "Failed and completed rails should differ");
		assert.match(failed.map(stripAnsi).join("\n"), /Script error/);
	});

	it("keeps the codemode card when replaying a call without a registered renderer", () => {
		const renderer = resolveToolRenderer("codemode", () => undefined, () => lightTheme, () => {})!;
		const exec = new ToolExecutionComponent(
			"codemode", "tc-replay", { code: "return 42" }, {},
			renderer, new TuiMainScreen(new DummyTerminal()), "/tmp",
		);
		exec.updateResult({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "42" },
			],
			isError: false,
		});
		const text = exec.render(80).map(stripAnsi).join("\n");
		assert.match(text, /┃  # Codemode/);
		assert.match(text, /┃  return 42/);
		assert.match(text, /┃  42/);
		assert.doesNotMatch(text, /Script completed/);
	});

	it("StreamDecoratorController decorates User, Assistant, and BashExecutionComponent idempotently and restores on dispose", () => {
		const tui = new TuiMainScreen(new DummyTerminal());
		const chat = new Container();
		const userMsg = new UserMessageComponent("hello world", getMarkdownTheme(), 1);
		const bashExec = new BashExecutionComponent("git status", tui, false, 1);
		bashExec.appendOutput("On branch main");
		bashExec.setComplete(0, false);
		const assistantMsg = new AssistantMessageComponent(
			{
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: Date.now(),
				content: [{ type: "text", text: "Hi there" }],
			},
			true,
			getMarkdownTheme(),
			"Thought",
			1,
		);
		chat.addChild(userMsg);
		chat.addChild(bashExec);
		chat.addChild(assistantMsg);
		tui.addChild(chat);

		const origUser = userMsg.render(80);
		const origBash = bashExec.render(80);
		const origAssistant = assistantMsg.render(80);

		const ctrl = new StreamDecoratorController(tui, () => darkTheme);
		ctrl.sync();
		ctrl.sync(); // Idempotent double-sync

		const decUser1 = userMsg.render(80);
		const decUser2 = userMsg.render(80);
		assert.equal(decUser1, decUser2, "Cache hit must preserve array identity");
		assert.ok(stripAnsi(decUser1[0]).startsWith("  ┃"), "User message must have 2-col outer margin + single ┃ rail");
		assert.ok(!stripAnsi(decUser1[0]).includes("┃┃"));

		const decBash = bashExec.render(80).map(stripAnsi);
		assert.ok(decBash.some((l) => l.startsWith("  ┃")), "BashExecutionComponent must be framed as BlockTool");
		assert.ok(!decBash.some((l) => /^─+$/.test(l.trim())), "DynamicBorder lines must be stripped");

		ctrl.dispose();
		assert.deepEqual(userMsg.render(80), origUser);
		assert.deepEqual(bashExec.render(80), origBash);
		assert.deepEqual(assistantMsg.render(80), origAssistant);
	});

	it("Theme sync respects user-pinned third-party themes and supports runtime /opencode-theme switching", async () => {
		assert.equal(resolveOpenCodeThemeAlias("DARK"), "dark");
		assert.equal(resolveOpenCodeThemeAlias("opencode-light"), "light");
		assert.equal(resolveOpenCodeThemeAlias("system"), "auto");

		let activeTheme: Theme = { name: "custom-monokai", appearance: "dark" } as Theme;
		const setThemeCalls: string[] = [];
		const fakePi = {
			getSettings: () => ({ theme: "custom-monokai" }),
		} as unknown as ExtensionAPI;
		const fakeCtx = {
			ui: {
				get theme() {
					return activeTheme;
				},
				getTheme: (name: string) => (name === "opencode-light" ? lightTheme : darkTheme),
				setTheme: (t: Theme | string) => {
					const name = typeof t === "string" ? t : t.name ?? "";
					setThemeCalls.push(name);
					activeTheme = typeof t === "string" ? darkTheme : t;
					return { success: true };
				},
			},
		} as unknown as ExtensionContext;

		// User has pinned third-party theme -> auto-sync must NOT override it
		assert.equal(syncDefaultOpenCodeTheme(fakePi, fakeCtx), false);
		assert.equal(setThemeCalls.length, 0);

		// When host theme is system (light), auto-sync picks opencode-light
		const sysPi = { getSettings: () => ({}) } as unknown as ExtensionAPI;
		activeTheme = { name: "system", appearance: "light" } as Theme;
		assert.equal(syncDefaultOpenCodeTheme(sysPi, fakeCtx), true);
		assert.deepEqual(setThemeCalls, ["opencode-light"]);

		// Test full extension registration + /opencode-theme command + session_shutdown cleanup
		const handlers = new Map<string, Array<(e: unknown, c: ExtensionContext) => unknown>>();
		const commands = new Map<string, { handler: (args: string, c: ExtensionContext) => Promise<void> }>();
		const extPi = {
			on: (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			registerToolRenderer: () => {},
			registerEntryRenderer: () => {},
			registerCommand: (name: string, opts: { handler: (args: string, c: ExtensionContext) => Promise<void> }) => {
				commands.set(name, opts);
			},
			getSettings: () => ({}),
			getThinkingLevel: () => "high",
			appendEntry: () => {},
		} as unknown as ExtensionAPI;
		opencodeUI(extPi);
		assert.ok(commands.has("opencode-theme"));
		assert.ok(handlers.has("session_start"));
		assert.ok(handlers.has("session_shutdown"));
	});
});
