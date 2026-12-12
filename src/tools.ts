import {
	getLanguageFromPath,
	highlightCode,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
import {
	bgAnsiFor,
	cachedFgAnsi,
	fgAnsiFor,
	opencodeExtra,
	paintSurfaceLine,
	themeCacheKey,
} from "./palette.ts";

const COLLAPSED_PREVIEW_LIMIT = 24;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

type ToolResultPayload = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: unknown;
};

type RenderProducer = (width: number, theme: Theme) => readonly string[];

/**
 * Memoizes tool component lines by `(width, themeKey, version)` and returns the exact same
 * `readonly string[]` array reference on hits so `pi-tui`'s `renderChildLines` avoids copies.
 */
class CachedToolComponent implements Component {
	private version = 1;
	private cache?: { width: number; themeKey: string; version: number; lines: readonly string[] };
	private getTheme: () => Theme;
	private producer: RenderProducer;

	constructor(getTheme: () => Theme, producer: RenderProducer) {
		this.getTheme = getTheme;
		this.producer = producer;
	}

	update(producer: RenderProducer): void {
		this.producer = producer;
		this.version++;
		this.cache = undefined;
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): readonly string[] {
		const safeWidth = Math.max(4, width);
		const theme = this.getTheme();
		const themeKey = themeCacheKey(theme);
		if (
			this.cache &&
			this.cache.width === safeWidth &&
			this.cache.themeKey === themeKey &&
			this.cache.version === this.version
		) {
			return this.cache.lines;
		}
		const lines = this.producer(safeWidth, theme);
		this.cache = { width: safeWidth, themeKey, version: this.version, lines };
		return lines;
	}
}

interface ToolUiState {
	callArgs?: Record<string, unknown>;
	result?: ToolResultPayload;
	expanded: boolean;
	isPartial: boolean;
	isError: boolean;
	durationMs?: number;
	executionStarted: boolean;
	spinnerIdx: number;
	spinnerTimer?: ReturnType<typeof setInterval>;
	cachedHighlight?: { key: string; lines: string[] };
}

function getState(context: ToolRenderContext): ToolUiState {
	const store = context.state as { __oc?: ToolUiState };
	if (!store.__oc) {
		store.__oc = { expanded: false, isPartial: false, isError: false, executionStarted: false, spinnerIdx: 0 };
	}
	return store.__oc;
}

function getOrCreateCachedComponent(
	lastComponent: Component | undefined,
	getTheme: () => Theme,
	producer: RenderProducer,
): CachedToolComponent {
	if (lastComponent instanceof CachedToolComponent) {
		lastComponent.update(producer);
		return lastComponent;
	}
	return new CachedToolComponent(getTheme, producer);
}

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function extractText(result?: ToolResultPayload): string {
	if (!result?.content) return "";
	return result.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text ?? "")
		.join("\n")
		.trim();
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatArgsSummary(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const entries = Object.entries(args)
		.filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
		.slice(0, 3)
		.map(([k, v]) => `${k}=${String(v).replace(/\s+/g, " ").slice(0, 48)}`);
	return entries.join(" ");
}

function renderInlineLines(
	width: number,
	theme: Theme,
	icon: string,
	summary: string,
	opts: {
		running: boolean;
		spinnerIdx: number;
		isError: boolean;
		expanded: boolean;
		output?: string;
		durationMs?: number;
	},
): readonly string[] {
	const extra = opencodeExtra(theme);
	const colorMode = theme.getColorMode();
	const padLeft = width < 44 ? 1 : 3;
	const pad = " ".repeat(padLeft);
	const innerWidth = Math.max(1, width - padLeft);

	const iconChar = opts.running ? SPINNER[opts.spinnerIdx % SPINNER.length] : opts.isError ? "✗" : icon;
	const iconAnsi = opts.isError
		? fgAnsiFor(theme, extra?.error, "error")
		: opts.running
			? fgAnsiFor(theme, extra?.warning, "warning")
			: fgAnsiFor(theme, extra?.textMuted, "muted");
	const textAnsi = opts.isError
		? fgAnsiFor(theme, extra?.error, "error")
		: opts.running
			? fgAnsiFor(theme, extra?.text, "text")
			: fgAnsiFor(theme, extra?.textMuted, "muted");

	const dur = !opts.running ? formatDuration(opts.durationMs) : "";
	const durSuffix = dur ? ` ${fgAnsiFor(theme, extra?.dim, "dim")}(${dur})\x1b[39m` : "";
	const durWidth = dur ? visibleWidth(` (${dur})`) : 0;
	const maxSummary = Math.max(4, innerWidth - 2 - durWidth);
	const clippedSummary = truncateToWidth(summary, maxSummary, "…");
	const out: string[] = [
		truncateToWidth(`${pad}${iconAnsi}${iconChar}\x1b[39m ${textAnsi}${clippedSummary}\x1b[39m${durSuffix}`, width, ""),
	];

	if ((opts.expanded || opts.isError) && opts.output) {
		const rawLines = stripAnsi(opts.output).split("\n");
		const limit = opts.expanded ? rawLines.length : 4;
		const shown = rawLines.slice(0, limit);
		const borderAnsi = fgAnsiFor(theme, extra?.borderSubtle, "borderMuted");
		const outAnsi = opts.isError ? fgAnsiFor(theme, extra?.error, "error") : fgAnsiFor(theme, extra?.textMuted, "toolOutput");
		for (const line of shown) {
			const body = truncateToWidth(line, Math.max(1, innerWidth - 4), "…");
			out.push(truncateToWidth(`${pad}  ${borderAnsi}│\x1b[39m ${outAnsi}${body}\x1b[39m`, width, ""));
		}
		if (rawLines.length > limit) {
			const rem = rawLines.length - limit;
			out.push(
				truncateToWidth(
					`${pad}  ${borderAnsi}│\x1b[39m ${fgAnsiFor(theme, extra?.dim, "dim")}… (+${rem} more lines)\x1b[39m`,
					width,
					"",
				),
			);
		}
	}

	return out;
}

function renderBlockLines(
	width: number,
	theme: Theme,
	header: string,
	bodyLines: string[],
	opts: {
		running: boolean;
		isError: boolean;
		expanded: boolean;
		durationMs?: number;
	},
): readonly string[] {
	const extra = opencodeExtra(theme);
	const railAnsi = opts.isError
		? fgAnsiFor(theme, extra?.error, "error")
		: opts.running
			? fgAnsiFor(theme, extra?.warning, "warning")
			: fgAnsiFor(theme, extra?.borderSubtle, "borderMuted");
	const panelBg = bgAnsiFor(theme, extra?.bgPanel, "toolPendingBg");
	const rail = `${railAnsi}┃\x1b[39m`;
	const innerWidth = Math.max(1, width - 1);
	const padX = width < 44 ? 1 : 2;
	const leftPad = " ".repeat(padX);

	const out: string[] = [];
	const dur = !opts.running ? formatDuration(opts.durationMs) : "";
	const headerSuffix = dur ? ` ${fgAnsiFor(theme, extra?.dim, "dim")}${dur}\x1b[39m` : "";
	out.push(`${rail}${paintSurfaceLine("", panelBg, innerWidth)}`);
	out.push(`${rail}${paintSurfaceLine(`${leftPad}${header}${headerSuffix}`, panelBg, innerWidth)}`);

	const limit = opts.expanded ? bodyLines.length : COLLAPSED_PREVIEW_LIMIT;
	const visible = bodyLines.slice(0, limit);
	if (visible.length > 0) {
		out.push(`${rail}${paintSurfaceLine("", panelBg, innerWidth)}`);
		for (const line of visible) {
			const clipped = truncateToWidth(line, Math.max(1, innerWidth - padX * 2), "…");
			out.push(`${rail}${paintSurfaceLine(`${leftPad}${clipped}`, panelBg, innerWidth)}`);
		}
	}
	if (bodyLines.length > limit) {
		const remaining = bodyLines.length - limit;
		const hint = fgAnsiFor(theme, extra?.dim, "dim");
		out.push(
			`${rail}${paintSurfaceLine(`${leftPad}${hint}… (+${remaining} more lines, ctrl+o to expand)\x1b[39m`, panelBg, innerWidth)}`,
		);
	}
	out.push(`${rail}${paintSurfaceLine("", panelBg, innerWidth)}`);
	return out;
}

function buildEditDiffLines(
	args: Record<string, unknown> | undefined,
	result: ToolResultPayload | undefined,
	theme: Theme,
	maxContentWidth: number,
): string[] {
	const extra = opencodeExtra(theme);
	const colorMode = theme.getColorMode();
	const addedFg = fgAnsiFor(theme, extra?.diffAdded, "toolDiffAdded");
	const removedFg = fgAnsiFor(theme, extra?.diffRemoved, "toolDiffRemoved");
	const ctxFg = fgAnsiFor(theme, extra?.diffContext, "toolDiffContext");
	const addedBg = extra ? bgAnsiFor(theme, extra.diffAddedBg) : "";
	const removedBg = extra ? bgAnsiFor(theme, extra.diffRemovedBg) : "";

	const detailsDiff =
		result?.details && typeof result.details === "object" && "diff" in result.details
			? str((result.details as { diff?: unknown }).diff)
			: "";

	let rawDiffLines: string[];
	if (detailsDiff) {
		rawDiffLines = detailsDiff.split("\n");
	} else {
		const oldText = str(args?.oldText ?? args?.old_string);
		const newText = str(args?.newText ?? args?.new_string);
		rawDiffLines = [
			...oldText.split("\n").filter(Boolean).map((l) => `-${l}`),
			...newText.split("\n").filter(Boolean).map((l) => `+${l}`),
		];
	}

	return rawDiffLines.map((line) => {
		const clipped = truncateToWidth(stripAnsi(line), Math.max(1, maxContentWidth), "…");
		if (line.startsWith("+") && !line.startsWith("+++")) {
			return `${addedBg}${addedFg}${clipped}\x1b[39;49m`;
		}
		if (line.startsWith("-") && !line.startsWith("---")) {
			return `${removedBg}${removedFg}${clipped}\x1b[39;49m`;
		}
		if (line.startsWith("@@")) {
			return `${extra ? cachedFgAnsi(extra.info, colorMode) : ctxFg}${clipped}\x1b[39m`;
		}
		return `${ctxFg}${clipped}\x1b[39m`;
	});
}

const INLINE_TOOLS = new Set(["read", "grep", "find", "ls", "web_fetch", "web_search"]);
const BLOCK_TOOLS = new Set(["bash", "powershell", "write", "edit"]);

export function resolveToolRenderer(
	toolName: string,
	next: () => ToolRenderers | undefined,
	getTheme: () => Theme,
	requestToolFrame: () => void,
): ToolRenderers | undefined {
	const isInline = INLINE_TOOLS.has(toolName);
	const isBlock = BLOCK_TOOLS.has(toolName);
	const downstream = !isInline && !isBlock ? next() : undefined;

	// Preserve downstream plugin custom renderers for third-party / MCP tools that supply their own
	if (downstream && (downstream.renderCall || downstream.renderResult)) {
		return downstream;
	}

	return {
		renderShell: "self",
		renderCall(args: unknown, theme: Theme, context: ToolRenderContext): Component {
			const state = getState(context);
			state.callArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
			state.expanded = context.expanded;
			state.isPartial = context.isPartial;
			state.isError = context.isError;
			state.executionStarted = context.executionStarted;
			return renderUnified(toolName, state, theme, context, getTheme, requestToolFrame);
		},
		renderResult(
			result: ToolResultPayload,
			options: { expanded: boolean; isPartial: boolean },
			theme: Theme,
			context: ToolRenderContext,
		): Component {
			const state = getState(context);
			state.result = result;
			state.expanded = options.expanded;
			state.isPartial = options.isPartial;
			state.isError = context.isError;
			state.durationMs = context.durationMs;
			return renderUnified(toolName, state, theme, context, getTheme, requestToolFrame);
		},
	};
}

function renderUnified(
	toolName: string,
	state: ToolUiState,
	_theme: Theme,
	context: ToolRenderContext,
	getTheme: () => Theme,
	requestToolFrame: () => void,
): Component {
	const running = state.isPartial && state.executionStarted;
	if (running && !state.spinnerTimer) {
		state.spinnerTimer = setInterval(() => {
			state.spinnerIdx = (state.spinnerIdx + 1) % SPINNER.length;
			requestToolFrame();
		}, 80);
		state.spinnerTimer.unref();
	} else if (!running && state.spinnerTimer) {
		clearInterval(state.spinnerTimer);
		state.spinnerTimer = undefined;
	}

	return getOrCreateCachedComponent(context.lastComponent, getTheme, (width, theme) => {
		const extra = opencodeExtra(theme);
		const args = state.callArgs ?? {};
		const output = extractText(state.result);

		if (toolName === "bash" || toolName === "powershell") {
			const cmd = str(args.command).replace(/\s+/g, " ").trim();
			const titleFg = fgAnsiFor(theme, extra?.text, "toolTitle");
			const header = running
				? `${fgAnsiFor(theme, extra?.warning, "warning")}${SPINNER[state.spinnerIdx % SPINNER.length]}\x1b[39m ${titleFg}${cmd || "Running command…"}\x1b[39m`
				: `${fgAnsiFor(theme, extra?.textMuted, "muted")}$\x1b[39m ${titleFg}${cmd || "(command)"}\x1b[39m`;
			const outFg = state.isError
				? fgAnsiFor(theme, extra?.error, "error")
				: fgAnsiFor(theme, extra?.textMuted, "toolOutput");
			const body = output
				? stripAnsi(output)
						.split("\n")
						.map((l) => `${outFg}${l}\x1b[39m`)
				: [];
			return renderBlockLines(width, theme, header, body, {
				running,
				isError: state.isError,
				expanded: state.expanded,
				durationMs: state.durationMs,
			});
		}

		if (toolName === "write") {
			const path = str(args.path) || str(args.file_path);
			const content = str(args.content);
			const header = `${fgAnsiFor(theme, extra?.textMuted, "muted")}# Wrote\x1b[39m ${fgAnsiFor(theme, extra?.text, "toolTitle")}${path}\x1b[39m`;
			const lang = getLanguageFromPath(path);
			const cacheKey = `${themeCacheKey(theme)}:${lang ?? ""}:${content.length}:${content.slice(0, 64)}`;
			let highlighted: string[];
			if (state.cachedHighlight?.key === cacheKey) {
				highlighted = state.cachedHighlight.lines;
			} else {
				const maxHighlight = state.expanded ? content : content.split("\n").slice(0, COLLAPSED_PREVIEW_LIMIT + 1).join("\n");
				highlighted = maxHighlight ? highlightCode(maxHighlight, lang) : [];
				state.cachedHighlight = { key: cacheKey, lines: highlighted };
			}
			const lnFg = fgAnsiFor(theme, extra?.diffLineNumber, "dim");
			const numbered = highlighted.map((l, idx) => `${lnFg}${String(idx + 1).padStart(3)} \x1b[39m${l}`);
			return renderBlockLines(width, theme, header, numbered, {
				running,
				isError: state.isError,
				expanded: state.expanded,
				durationMs: state.durationMs,
			});
		}

		if (toolName === "edit") {
			const path = str(args.path) || str(args.file_path);
			const header = `${fgAnsiFor(theme, extra?.textMuted, "muted")}← Edit\x1b[39m ${fgAnsiFor(theme, extra?.text, "toolTitle")}${path}\x1b[39m`;
			const padX = width < 44 ? 1 : 2;
			const body = buildEditDiffLines(args, state.result, theme, Math.max(4, width - 1 - padX * 2));
			return renderBlockLines(width, theme, header, body, {
				running,
				isError: state.isError,
				expanded: state.expanded,
				durationMs: state.durationMs,
			});
		}

		// Inline tools + generic fallback
		let icon = "✓";
		let summary = `${toolName}${formatArgsSummary(args) ? ` ${formatArgsSummary(args)}` : ""}`;
		if (toolName === "read") {
			icon = "→";
			const p = str(args.path) || str(args.file_path);
			const offset = num(args.offset);
			const limit = num(args.limit);
			const range =
				offset !== undefined || limit !== undefined
					? `:${offset ?? 1}-${limit !== undefined ? (offset ?? 1) + limit - 1 : ""}`
					: "";
			summary = `Read ${p}${range}`;
		} else if (toolName === "grep") {
			icon = "✱";
			const pattern = str(args.pattern);
			const p = str(args.path);
			const matches = output ? output.split("\n").filter(Boolean).length : 0;
			summary = `Grep "${pattern}"${p ? ` in ${p}` : ""}${state.result ? ` (${matches} matches)` : ""}`;
		} else if (toolName === "find") {
			icon = "✱";
			const pattern = str(args.pattern);
			const p = str(args.path);
			summary = `Find "${pattern}"${p ? ` in ${p}` : ""}`;
		} else if (toolName === "ls") {
			icon = "≡";
			summary = `List ${str(args.path) || "."}`;
		} else if (toolName === "web_fetch") {
			icon = "%";
			summary = `WebFetch ${str(args.url)}`;
		} else if (toolName === "web_search") {
			icon = "◈";
			summary = `WebSearch "${str(args.query)}"`;
		}

		return renderInlineLines(width, theme, icon, summary, {
			running,
			spinnerIdx: state.spinnerIdx,
			isError: state.isError,
			expanded: state.expanded,
			output,
			durationMs: state.durationMs,
		});
	});
}
