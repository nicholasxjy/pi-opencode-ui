import assert from "node:assert/strict";
import { describe, it } from "node:test";
import xtermHeadless from "@xterm/headless";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	initTheme,
	type Theme,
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
import { TurnFooterComponent } from "../src/entry-footer.ts";
import { OpenCodeFooter } from "../src/footer.ts";
import { OpenCodeHeader } from "../src/header.ts";
import { decorateAssistantMessageComponent, decorateUserMessageComponent } from "../src/stream-decorator.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { loadOpenCodeTheme, makeEditorTheme, makeKeybindings } from "./helpers.ts";

const { Terminal: XtermTerminal } = xtermHeadless;

initTheme("dark");

class CaptureTerminal implements Terminal {
	columns: number;
	rows: number;
	writes: string[] = [];
	constructor(columns = 120, rows = 40) {
		this.columns = columns;
		this.rows = rows;
	}
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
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

function writeToXterm(cols: number, rows: number, data: string): Promise<InstanceType<typeof XtermTerminal>> {
	return new Promise((resolve) => {
		const term = new XtermTerminal({ cols, rows, allowProposedApi: true });
		term.write(data, () => resolve(term));
	});
}

/**
 * Strict SGR state machine ensuring:
 * 1. visibleWidth(line) <= width
 * 2. Active background is cleared at EOL (0 SGR background leaks)
 * 3. Surface-filled lines (after left rail `┃`) never drop background after inner `\x1b[0m` / `\x1b[49m`
 */
function assertLineSgrInvariants(line: string, width: number, expectSurfaceBgAfterRail: boolean): void {
	const vw = visibleWidth(line);
	assert.ok(vw <= width, `Line overflow: visibleWidth=${vw} > width=${width}: ${JSON.stringify(line)}`);

	// Strip leading OSC 133 zone markers before inspecting SGR state
	const noOsc = line.replace(/^\x1b\]133;[ABC](?:\x07|\x1b\\)/g, "");
	let slice = noOsc;
	if (expectSurfaceBgAfterRail && noOsc.includes("┃")) {
		const afterLeft = noOsc.slice(noOsc.indexOf("┃") + 1);
		// Trim trailing outer margin spaces and optional right `┃` rail (e.g. autocomplete popup)
		const lastReset = afterLeft.lastIndexOf("\x1b[49m");
		slice = lastReset !== -1 ? afterLeft.slice(0, lastReset + 5) : afterLeft;
	}

	let activeBg: string | null = null;
	const sgrRe = /\x1b\[([0-9;]*)m/g;
	let lastIdx = 0;
	let m: RegExpExecArray | null;
	while ((m = sgrRe.exec(slice)) !== null) {
		const between = slice.slice(lastIdx, m.index).replace(/\x1b_pi:[^\x07]*\x07/g, "");
		if (expectSurfaceBgAfterRail && between.trim().length > 0) {
			assert.notEqual(activeBg, null, `Background dropped mid-line before "${between}" in ${JSON.stringify(line)}`);
		}
		const params = m[1] === "" ? [0] : m[1].split(";").map(Number);
		for (let i = 0; i < params.length; i++) {
			const p = params[i];
			if (p === 0 || p === 49) activeBg = null;
			else if (p === 48) {
				if (params[i + 1] === 2 && i + 4 < params.length) {
					activeBg = `${params[i + 2]};${params[i + 3]};${params[i + 4]}`;
					i += 4;
				} else if (params[i + 1] === 5 && i + 2 < params.length) {
					activeBg = `idx:${params[i + 2]}`;
					i += 2;
				}
			}
		}
		lastIdx = sgrRe.lastIndex;
	}
	assert.equal(activeBg, null, `Background SGR leaked past EOL: ${JSON.stringify(line)}`);
}

function makeMockFooterData(branch = "feat/opencode-ui") {
	return {
		getGitBranch: () => branch,
		getExtensionStatuses: () => new Map<string, string>(),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
}

function makeMockCtx(theme: Theme, cwd = `${process.env.HOME ?? "/Users/test"}/Projects/pi-opencode-ui`) {
	return {
		cwd,
		model: { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
		getContextUsage: () => ({ tokens: 48200, contextWindow: 200000, percent: 24.1 }),
		sessionManager: {
			getSessionId: () => "sess-1",
			getLeafId: () => "leaf-1",
			getEntries: () => [
				{
					type: "message",
					message: { role: "assistant", usage: { cost: { total: 0.142 } } },
				},
			],
		},
		ui: { theme },
	} as unknown as ConstructorParameters<typeof OpenCodeFooter>[2]["ctx"];
}

describe("VT invariants, IME cursor accuracy & dark/light golden snapshots", () => {
	const darkTheme = loadOpenCodeTheme("opencode-dark");
	const lightTheme = loadOpenCodeTheme("opencode-light");

	for (const [modeName, theme] of [
		["dark", darkTheme],
		["light", lightTheme],
	] as const) {
		for (const width of [80, 120, 160]) {
			it(`maintains width=0 overflow and SGR=0 leak invariants in ${modeName} @ ${width} cols`, async () => {
				const term = new CaptureTerminal(width, 40);
				const tui = new TuiMainScreen(term);
				const kb = makeKeybindings();

				const header = new OpenCodeHeader(
					tui,
					{
						getTheme: () => theme,
						location: () => ({ directory: "~/Projects/pi-opencode-ui", branch: "main" }),
						model: () => "Claude Sonnet 4.5",
					},
					true,
				);

				const userMsg = new UserMessageComponent(
					"检查 \x1b[32mCJK宽度🎉\x1b[0m 与长URL https://example.com/a/very/long/unbreakable/path/segment/for/vt/testing",
					getMarkdownTheme(),
					1,
				);
				decorateUserMessageComponent(userMsg, () => theme);

				const assistantMsg = new AssistantMessageComponent(
					{
						role: "assistant",
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						usage: {
							input: 100,
							output: 50,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 150,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
						content: [
							{ type: "thinking", thinking: "Auditing SGR reset boundaries\nChecking CJK grapheme alignment." },
							{ type: "text", text: "## Result\n\nAll `checks` passed 中文🎉.\n\n```ts\nconst ok = true;\n```" },
						],
					},
					true,
					getMarkdownTheme(),
					"Thought",
					1,
				);
				decorateAssistantMessageComponent(assistantMsg, () => theme, () => ({
					summary: "Auditing SGR reset boundaries",
					durationMs: 1200,
					active: false,
				}));

				const editRenderer = resolveToolRenderer("edit", () => undefined, () => theme, () => {})!;
				const editComp = editRenderer.renderResult!(
					{
						content: [{ type: "text", text: "Edited src/editor.ts" }],
						details: {
							diff: " 11  export const x = 1;\n-12 const a = 1;\n+12 const a = 2; // 中文🎉\n 13 export { a };",
						},
					},
					{ expanded: false, isPartial: false },
					theme,
					{
						args: { path: "src/editor.ts" },
						toolCallId: "t1",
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
						durationMs: 42,
						outputPad: 1,
						keyText: () => "",
						keyHint: () => "",
					} as unknown as Parameters<NonNullable<typeof editRenderer.renderResult>>[3],
				);

				const editor = new OpenCodeEditor(tui, makeEditorTheme(), kb, {
					getTheme: () => theme,
					getModelMeta: () => ({
						agent: "Build",
						model: "Claude Sonnet 4.5",
						provider: "anthropic",
						variant: "high",
					}),
				});
				editor.focused = true;
				editor.setText("First line 中文🎉\nSecond line with https://example.com/some/very/long/url/that/wraps/cleanly");

				const footer = new OpenCodeFooter(tui, makeMockFooterData(), {
					ctx: makeMockCtx(theme),
					getTheme: () => theme,
					keys: () => kb,
					working: () => false,
					isShellMode: () => false,
					interruptArmed: () => false,
				});
				const workingFooter = new OpenCodeFooter(tui, makeMockFooterData(), {
					ctx: makeMockCtx(theme),
					getTheme: () => theme,
					keys: () => kb,
					working: () => true,
					isShellMode: () => false,
					interruptArmed: () => false,
				});
				const turnFooter = new TurnFooterComponent(
					{ agent: "Build", model: "Claude Sonnet 4.5", durationMs: 1400, aborted: false },
					() => theme,
				);

				const headerLines = header.render(width);
				const userLines = userMsg.render(width);
				const assistantLines = assistantMsg.render(width);
				const editLines = editComp.render(width);
				const editorLines = editor.render(width);
				const footerLines = footer.render(width);
				const workingFooterLines = workingFooter.render(width);
				const turnFooterLines = turnFooter.render(width);

				for (const l of headerLines) assertLineSgrInvariants(l, width, false);
				for (const l of userLines) assertLineSgrInvariants(l, width, true);
				for (const l of assistantLines) assertLineSgrInvariants(l, width, false);
				for (const l of editLines) assertLineSgrInvariants(l, width, true);
				// Editor has top pad + text lines + metadata top pad + metadata row inside surface, followed by bottom half-block cap
				const capIndex = editorLines.findIndex((l) => l.includes("╹"));
				assert.ok(capIndex >= 4, "Editor must render bottom cap after metadata breathing row");
				for (let i = 0; i < capIndex; i++) assertLineSgrInvariants(editorLines[i], width, true);
				assertLineSgrInvariants(editorLines[capIndex], width, false);
				for (const l of footerLines) assertLineSgrInvariants(l, width, false);
				for (const l of workingFooterLines) assertLineSgrInvariants(l, width, false);
				for (const l of turnFooterLines) assertLineSgrInvariants(l, width, false);

				// Feed all lines as CRLF into real @xterm/headless and assert zero extra wrapped rows!
				const allLines = [
					...headerLines,
					...userLines,
					...assistantLines,
					...editLines,
					...turnFooterLines,
					...editorLines,
					...footerLines,
					...workingFooterLines,
				];
				const xterm = await writeToXterm(width, allLines.length + 4, allLines.join("\r\n"));
				const buf = xterm.buffer.active;
				for (let row = 0; row < allLines.length; row++) {
					const bufLine = buf.getLine(row);
					assert.ok(bufLine, `Missing xterm row ${row}`);
					assert.equal(bufLine.isWrapped, false, `Unexpected wrap on xterm row ${row} at width=${width}`);
				}
				xterm.dispose();
				footer.dispose();
				workingFooter.dispose();
			});
		}

		it(`captures golden frame structure in ${modeName} mode`, () => {
			const term = new CaptureTerminal(80, 24);
			const tui = new TuiMainScreen(term);
			const kb = makeKeybindings();
			const editor = new OpenCodeEditor(tui, makeEditorTheme(), kb, {
				getTheme: () => theme,
				getModelMeta: () => ({
					agent: "Build",
					model: "Claude Sonnet 4.5",
					provider: "anthropic",
					variant: "high",
				}),
			});
			editor.focused = true;
			const editorPlain = editor.render(80).map((l) => l.replace(/\x1b\[[0-9;]*m|\x1b_pi:[^\x07]*\x07/g, ""));
			assert.ok(editorPlain[0].startsWith("  ┃"));
			assert.match(editorPlain[1], /^  ┃\s+Ask anything…/);
			assert.match(editorPlain[2], /^  ┃\s+$/);
			assert.match(editorPlain[3], /^  ┃\s+Build · Claude Sonnet 4\.5 anthropic · high/);
			assert.ok(editorPlain[4].startsWith("  ╹" + "▀".repeat(75) + "  "));

			const footer = new OpenCodeFooter(tui, makeMockFooterData("v2"), {
				ctx: makeMockCtx(theme),
				getTheme: () => theme,
				keys: () => kb,
				working: () => false,
				isShellMode: () => false,
				interruptArmed: () => false,
			});
			const footerPlain = footer.render(80).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
			assert.equal(footerPlain.length, 1);
			assert.equal(visibleWidth(footerPlain[0]), 78);
			assert.ok(footerPlain[0].includes("  ~/Projects/pi-opencode-ui"));
			assert.ok(footerPlain[0].includes("48.2K (24%)"));
			assert.ok(footerPlain[0].includes("$0.14"));
			footer.dispose();
		});
	}

	it("places hardware/IME cursor accurately in @xterm/headless for CJK, multiline, and open autocomplete", async () => {
		const term = new CaptureTerminal(80, 24);
		const tui = new TuiMainScreen(term, true);
		const kb = makeKeybindings();
		const root = new Container();
		const editor = new OpenCodeEditor(tui, makeEditorTheme(), kb, {
			getTheme: () => darkTheme,
			getModelMeta: () => ({ agent: "Build", model: "Claude Sonnet 4.5", provider: "anthropic" }),
		});
		const provider: AutocompleteProvider = {
			triggerCharacters: ["/"],
			getSuggestions: async () => ({
				items: [
					{ value: "/opencode-theme", label: "/opencode-theme", description: "Switch theme" } satisfies AutocompleteItem,
				],
				prefix: "/open",
			}),
			applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => ({
				lines: [lines[cursorLine].slice(0, cursorCol - prefix.length) + item.value],
				cursorLine,
				cursorCol: cursorCol - prefix.length + item.value.length,
			}),
		};
		editor.setAutocompleteProvider(provider);
		root.addChild(editor);
		tui.addChild(root);
		tui.setFocus(editor);
		tui.start();

		const xterm = new XtermTerminal({ cols: 80, rows: 24, allowProposedApi: true });
		const feedXterm = (chunk: string) =>
			new Promise<void>((resolve) => {
				xterm.write(chunk, () => resolve());
			});

		// Case 1: ASCII + CJK double-width ("ab中文" => width 2 + 4 = 6, outer 2 + rail 1 + padX 2 => col 5 + 6 = 11)
		editor.setText("ab中文");
		(tui as unknown as { doRender(): void }).doRender();
		await feedXterm(term.writes.splice(0).join(""));
		assert.equal(xterm.buffer.active.cursorY, 1, "Single line cursor should be on row 1 (after top pad row 0)");
		assert.equal(xterm.buffer.active.cursorX, 11, "Cursor X must equal outer(2) + rail(1) + padX(2) + visibleWidth('ab中文')(6) = 11");

		// Case 2: Multiline ("line1\n中") => row 2, col 2 + 1 + 2 + 2 = 7
		editor.setText("line1\n中");
		(tui as unknown as { doRender(): void }).doRender();
		await feedXterm(term.writes.splice(0).join(""));
		assert.equal(xterm.buffer.active.cursorY, 2);
		assert.equal(xterm.buffer.active.cursorX, 7);

		// Case 3: Open autocomplete on "/open" (col 2 + 1 + 2 + 5 = 10, row 1)
		editor.setText("");
		editor.handleInput("/open");
		await new Promise((r) => setTimeout(r, 40));
		(tui as unknown as { doRender(): void }).doRender();
		await feedXterm(term.writes.splice(0).join(""));
		assert.equal(xterm.buffer.active.cursorY, 1);
		assert.equal(xterm.buffer.active.cursorX, 10);
		xterm.dispose();

		tui.stop();
	});
});
