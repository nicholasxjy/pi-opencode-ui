import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	initTheme,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Markdown,
	type Terminal,
	TuiAltScreen,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { OpenCodeEditor } from "../src/editor.ts";
import { TurnFooterComponent } from "../src/entry-footer.ts";
import { OpenCodeFooter } from "../src/footer.ts";
import { StreamDecoratorController } from "../src/stream-decorator.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { loadOpenCodeTheme, makeEditorTheme, makeKeybindings } from "./helpers.ts";

initTheme("dark");

class BenchTerminal implements Terminal {
	columns: number;
	rows: number;
	bytesWritten = 0;
	frames = 0;
	private onInput?: (d: string) => void;
	private onResize?: () => void;

	constructor(columns = 120, rows = 40) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (d: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {
		this.onInput = undefined;
		this.onResize = undefined;
	}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.bytesWritten += Buffer.byteLength(data, "utf8");
		this.frames++;
	}
	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		this.onResize?.();
	}
	sendInput(data: string): void {
		this.onInput?.(data);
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

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
	return sorted[idx];
}

function stats(samples: number[]) {
	const sorted = [...samples].sort((a, b) => a - b);
	return {
		count: sorted.length,
		p50: Number(percentile(sorted, 50).toFixed(3)),
		p95: Number(percentile(sorted, 95).toFixed(3)),
		p99: Number(percentile(sorted, 99).toFixed(3)),
		max: Number((sorted.at(-1) ?? 0).toFixed(3)),
	};
}

function makeLargeDiff(lines: number): string {
	const out: string[] = ["@@ -1,150 +1,150 @@"];
	for (let i = 0; i < lines; i++) {
		if (i % 5 === 0) out.push(`-const oldVal${i} = "测试中文_${i}";`);
		else if (i % 5 === 1) out.push(`+const newVal${i} = "更新中文_${i}_🎉";`);
		else out.push(` export function step${i}() { return ${i}; }`);
	}
	return out.join("\n");
}

function makeStreamChunks(): string[] {
	const full =
		"### 性能剖析与重构总结\n\n" +
		"在 **OpenCode v2** 风格适配中，我们将流式响应拆分为固定宽度的增量块（含中文与 Emoji 🚀）：\n\n" +
		"```typescript\n" +
		"export function renderFrame(width: number, cache: WeakMap<object, string[]>) {\n" +
		"  // 保持数组引用不变，避免父容器 O(N) 拷贝\n" +
		"  return cache.get(this) ?? [];\n" +
		"}\n" +
		"```\n\n" +
		"| 组件 | 策略 | 目标 p95 |\n| --- | --- | --- |\n| Transcript | WeakMap 缓存 | < 4ms |\n| Editor | 立即回显 | < 16ms |\n\n" +
		"详细变更见 `@src/editor.ts`。\n";
	const chunks: string[] = [];
	for (let i = 4; i <= full.length; i += 4) chunks.push(full.slice(0, i));
	chunks.push(full);
	return chunks;
}

const STREAM_CHUNKS = makeStreamChunks();
const LARGE_DIFF = makeLargeDiff(300);

function instrumentSyncIoCounter(): { count: () => number; restore: () => void } {
	let calls = 0;
	const origRead = fs.readFileSync;
	const origStat = fs.statSync;
	const origSpawn = childProcess.spawnSync;
	const origExec = childProcess.execSync;
	(fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
		calls++;
		return origRead.apply(fs, args);
	}) as typeof fs.readFileSync;
	(fs as { statSync: typeof fs.statSync }).statSync = ((...args: Parameters<typeof fs.statSync>) => {
		calls++;
		return origStat.apply(fs, args);
	}) as typeof fs.statSync;
	(childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = ((
		...args: Parameters<typeof childProcess.spawnSync>
	) => {
		calls++;
		return origSpawn.apply(childProcess, args);
	}) as typeof childProcess.spawnSync;
	(childProcess as { execSync: typeof childProcess.execSync }).execSync = ((
		...args: Parameters<typeof childProcess.execSync>
	) => {
		calls++;
		return origExec.apply(childProcess, args);
	}) as typeof childProcess.execSync;
	return {
		count: () => calls,
		restore: () => {
			(fs as { readFileSync: typeof fs.readFileSync }).readFileSync = origRead;
			(fs as { statSync: typeof fs.statSync }).statSync = origStat;
			(childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = origSpawn;
			(childProcess as { execSync: typeof childProcess.execSync }).execSync = origExec;
		},
	};
}

function runScreenBenchmark(screenMode: "regular" | "fullscreen", theme: Theme) {
	const term = new BenchTerminal(120, 40);
	const tui = screenMode === "fullscreen" ? new TuiAltScreen(term) : new TuiMainScreen(term);
	const kb = makeKeybindings();
	const mdTheme = getMarkdownTheme();

	const doc = new Container();
	const chat = new Container();
	const historicalComps: Component[] = [];
	const toolRenderCounts = new Map<Component, number>();

	const editRenderer = resolveToolRenderer("edit", () => undefined, () => theme, () => {})!;

	for (let i = 0; i < 200; i++) {
		const u = new UserMessageComponent(`Turn ${i + 1}: 检查并发与缓存行为 中文🎉`, mdTheme, 1);
		chat.addChild(u);
		if (i % 4 === 0) {
			const comp = editRenderer.renderResult!(
				{ content: [{ type: "text", text: "ok" }], details: { diff: LARGE_DIFF } },
				{ expanded: false, isPartial: false },
				theme,
				{
					args: { path: `src/mod-${i}.ts` },
					toolCallId: `tool-${i}`,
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
					durationMs: 12,
					outputPad: 1,
					keyText: () => "",
					keyHint: () => "",
				} as unknown as Parameters<NonNullable<typeof editRenderer.renderResult>>[3],
			);
			const origRender = comp.render.bind(comp);
			const tracked: Component = {
				invalidate: () => comp.invalidate(),
				render: (w: number) => {
					const before = (comp as unknown as { cache?: unknown }).cache;
					const out = origRender(w);
					const after = (comp as unknown as { cache?: unknown }).cache;
					if (before !== after) {
						toolRenderCounts.set(tracked, (toolRenderCounts.get(tracked) ?? 0) + 1);
					}
					return out;
				},
			};
			historicalComps.push(tracked);
			chat.addChild(tracked);
		} else {
			chat.addChild(
				new Markdown(
					`Response **#${i + 1}**: 已验证 \`renderChildLines\` 缓存与中英文混排。\n\n\`\`\`ts\nconst n = ${i + 1};\n\`\`\``,
					1,
					0,
					mdTheme,
				),
			);
			chat.addChild(
				new TurnFooterComponent({ agent: "Build", model: "Claude Sonnet 4.5", durationMs: 320, aborted: false }, () => theme),
			);
		}
	}

	const liveAssistant = new AssistantMessageComponent(undefined, true, mdTheme, "Thought", 1);
	chat.addChild(liveAssistant);
	doc.addChild(chat);

	const editor = new OpenCodeEditor(tui, makeEditorTheme(), kb, {
		getTheme: () => theme,
		getModelMeta: () => ({ agent: "Build", model: "Claude Sonnet 4.5", provider: "anthropic", variant: "high" }),
	});
	const footer = new OpenCodeFooter(
		tui,
		{
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			onBranchChange: () => () => {},
		} as unknown as ConstructorParameters<typeof OpenCodeFooter>[1],
		{
			ctx: {
				cwd: "/Users/test/Projects/pi-opencode-ui",
				getContextUsage: () => ({ tokens: 48200, contextWindow: 200000, percent: 24.1 }),
				sessionManager: {
					getSessionId: () => "bench",
					getLeafId: () => "leaf",
					getEntries: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.142 } } } }],
				},
			} as unknown as ConstructorParameters<typeof OpenCodeFooter>[2]["ctx"],
			getTheme: () => theme,
			keys: () => kb,
			working: () => true,
			isShellMode: () => false,
			interruptArmed: () => false,
		},
	);

	const root = new Container();
	root.addChild(doc);
	root.addChild(editor);
	root.addChild(footer);

	const decorator = new StreamDecoratorController(tui, () => theme);
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(root);
	} else {
		tui.addChild(root);
	}
	decorator.sync();
	tui.setFocus(editor);
	tui.start();

	const doRender = () => (tui as unknown as { doRender(): void }).doRender();
	doRender();

	// Reset counters after warmup
	term.bytesWritten = 0;
	term.frames = 0;
	const warmupRebuilds = new Map(toolRenderCounts);

	const frameTimes: number[] = [];
	const keyLatencies: number[] = [];
	const resizeTimes: number[] = [];
	const ioSpy = instrumentSyncIoCounter();

	try {
		const coalesceEvery = 5; // 30fps @ 150 tok/s
		for (let i = 0; i < STREAM_CHUNKS.length; i++) {
			liveAssistant.updateContent(
				{
					role: "assistant",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 1000,
						output: i * 4,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1000 + i * 4,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
					content: [{ type: "text", text: STREAM_CHUNKS[i] }],
				},
				i < STREAM_CHUNKS.length - 1,
			);

			if (i % coalesceEvery === 0 || i === STREAM_CHUNKS.length - 1) {
				const t0 = performance.now();
				decorator.sync();
				doRender();
				frameTimes.push(performance.now() - t0);
			}

			if (i % 3 === 0) {
				const tk0 = performance.now();
				term.sendInput(String.fromCharCode(97 + (i % 26)));
				doRender();
				keyLatencies.push(performance.now() - tk0);
			}

			if (i === 30) {
				const tr0 = performance.now();
				term.resize(80, 24);
				doRender();
				resizeTimes.push(performance.now() - tr0);
			} else if (i === 60) {
				const tr0 = performance.now();
				term.resize(160, 50);
				doRender();
				resizeTimes.push(performance.now() - tr0);
			} else if (i === 90) {
				const tr0 = performance.now();
				term.resize(120, 40);
				doRender();
				resizeTimes.push(performance.now() - tr0);
			}
		}
	} finally {
		ioSpy.restore();
		decorator.dispose();
		footer.dispose();
		tui.stop();
	}

	const totalRebuilds = historicalComps.reduce(
		(acc, comp) => acc + ((toolRenderCounts.get(comp) ?? 0) - (warmupRebuilds.get(comp) ?? 0)),
		0,
	);
	// Exactly 3 resize events across 50 historical tool components = at most 150 cache misses in regular mode (or fewer in altScreen)
	const maxExpectedRebuildsFromResizes = historicalComps.length * 3;

	const frameStats = stats(frameTimes);
	const keyStats = stats(keyLatencies);
	const syncIoCalls = ioSpy.count();

	assert.ok(frameStats.p95 < 4.0, `${screenMode} frameRender p95=${frameStats.p95}ms >= 4ms`);
	assert.ok(frameStats.p99 < 16.0, `${screenMode} frameRender p99=${frameStats.p99}ms >= 16ms`);
	assert.ok(keyStats.p95 < 16.0, `${screenMode} keystroke p95=${keyStats.p95}ms >= 16ms`);
	assert.ok(
		totalRebuilds <= maxExpectedRebuildsFromResizes,
		`${screenMode} unexpected historical rebuilds: ${totalRebuilds} > ${maxExpectedRebuildsFromResizes}`,
	);
	assert.equal(syncIoCalls, 0, `${screenMode} performed ${syncIoCalls} synchronous I/O calls during render`);

	return {
		screenMode,
		frames: term.frames,
		bytesPerFrame: term.frames > 0 ? Math.round(term.bytesWritten / term.frames) : 0,
		frameRenderMs: frameStats,
		keystrokeToRenderMs: keyStats,
		resizeRenderMs: stats(resizeTimes),
		historicalToolCount: historicalComps.length,
		historicalRebuildsIncluding3Resizes: totalRebuilds,
		syncIoCalls,
	};
}

const darkTheme = loadOpenCodeTheme("opencode-dark");

const results = [
	runScreenBenchmark("regular", darkTheme),
	runScreenBenchmark("fullscreen", darkTheme),
];
console.log(JSON.stringify(results, null, 2));
