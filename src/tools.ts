import { isAbsolute, relative } from "node:path";
import {
	getLanguageFromPath,
	highlightCode,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	bgAnsiFor,
	cachedFgAnsi,
	contentIndent,
	fgAnsiFor,
	opencodeExtra,
	outerMargin,
	paintSurfaceLine,
	themeCacheKey,
} from "./palette.ts";

type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

const COLLAPSED_PREVIEW_LIMIT = 24;
const SHELL_COLLAPSED_LIMIT = 10;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const EMPTY_COMPONENT: Component = { render: () => [], invalidate: () => {} };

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
	cwd?: string;
	callComponent?: CachedToolComponent;
	codemodeCall?: Component;
	codemodeResult?: Component;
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

function extractCodemodeOutput(result: ToolResultPayload): string {
	const first = result.content[0];
	if (first?.type === "text" && /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/.test(first.text ?? "")) {
		return extractText({ content: result.content.slice(1) });
	}
	return extractText(result);
}

export function formatToolPath(rawPath: string, cwd?: string): string {
	if (!rawPath) return "";
	if (cwd && isAbsolute(rawPath)) {
		const rel = relative(cwd, rawPath);
		if (rel === "") return ".";
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
			return rel;
		}
	}
	const home = process.env.HOME || process.env.USERPROFILE;
	if (home) {
		if (rawPath === home) return "~";
		if (rawPath.startsWith(`${home}/`)) return `~${rawPath.slice(home.length)}`;
	}
	return rawPath;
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
	},
): readonly string[] {
	const extra = opencodeExtra(theme);
	const outerPad = outerMargin(width);
	const indent = " ".repeat(outerPad + contentIndent(width));
	const maxWidth = Math.max(1, width - outerPad);
	const innerWidth = Math.max(1, maxWidth - indent.length);

	const iconChar = opts.running ? SPINNER[opts.spinnerIdx % SPINNER.length] : opts.isError ? "✗" : icon;
	const iconAnsi = opts.isError
		? fgAnsiFor(theme, extra?.error, "error")
		: fgAnsiFor(theme, extra?.textMuted, "muted");
	const textAnsi = opts.isError
		? fgAnsiFor(theme, extra?.error, "error")
		: fgAnsiFor(theme, extra?.textMuted, "muted");

	const maxSummary = Math.max(4, innerWidth - 2);
	const clippedSummary = truncateToWidth(summary, maxSummary, "…");
	const out: string[] = [
		truncateToWidth(`${indent}${iconAnsi}${iconChar}\x1b[39m ${textAnsi}${clippedSummary}\x1b[39m`, maxWidth, ""),
	];

	if ((opts.expanded || opts.isError) && opts.output) {
		const rawLines = stripAnsi(opts.output).split("\n");
		const limit = opts.expanded ? rawLines.length : 4;
		const shown = rawLines.slice(0, limit);
		const outAnsi = opts.isError ? fgAnsiFor(theme, extra?.error, "error") : fgAnsiFor(theme, extra?.textMuted, "toolOutput");
		for (const line of shown) {
			const body = truncateToWidth(line, Math.max(1, innerWidth - 2), "…");
			out.push(truncateToWidth(`${indent}  ${outAnsi}${body}\x1b[39m`, maxWidth, ""));
		}
		if (rawLines.length > limit) {
			const rem = rawLines.length - limit;
			out.push(
				truncateToWidth(
					`${indent}  ${fgAnsiFor(theme, extra?.dim, "dim")}… (+${rem} more lines)\x1b[39m`,
					maxWidth,
					"",
				),
			);
		}
	}

	return out;
}

function blockContentWidth(width: number): number {
	const padX = width < 44 ? 1 : 2;
	return Math.max(1, width - outerMargin(width) * 2 - 1 - padX * 2);
}

function renderBlockLines(
	width: number,
	theme: Theme,
	header: string | undefined,
	bodyLines: readonly string[],
	opts: {
		running: boolean;
		isError: boolean;
		expanded: boolean;
		collapseMode?: "head" | "tail";
		previewLimit?: number;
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
	const outerPad = outerMargin(width);
	const outer = " ".repeat(outerPad);
	const cardWidth = Math.max(4, width - outerPad * 2);
	const cardInnerWidth = Math.max(1, cardWidth - 1);
	const padX = width < 44 ? 1 : 2;
	const leftPad = " ".repeat(padX);
	const maxContentWidth = blockContentWidth(width);

	const out: string[] = [];
	if (header !== undefined) {
		out.push(`${outer}${rail}${paintSurfaceLine("", panelBg, cardInnerWidth)}${outer}`);
		out.push(`${outer}${rail}${paintSurfaceLine(`${leftPad}${header}`, panelBg, cardInnerWidth)}${outer}`);
		if (bodyLines.length) {
			out.push(`${outer}${rail}${paintSurfaceLine("", panelBg, cardInnerWidth)}${outer}`);
		}
	}

	const limit = opts.previewLimit ?? COLLAPSED_PREVIEW_LIMIT;
	const collapseMode = opts.collapseMode ?? "head";
	const dimAnsi = fgAnsiFor(theme, extra?.dim, "dim");

	if (!opts.expanded && bodyLines.length > limit) {
		if (collapseMode === "tail") {
			const tailCount = Math.max(1, limit - 1);
			const hidden = bodyLines.length - tailCount;
			const visible = bodyLines.slice(-tailCount);
			const label = `(${hidden} earlier ${hidden === 1 ? "line" : "lines"}, ctrl+o to expand)`;
			out.push(
				`${outer}${rail}${paintSurfaceLine(`${leftPad}${dimAnsi}${truncateToWidth(label, maxContentWidth, "…")}\x1b[39m`, panelBg, cardInnerWidth)}${outer}`,
			);
			for (const line of visible) {
				const clipped = visibleWidth(line) > maxContentWidth ? truncateToWidth(line, maxContentWidth, "…") : line;
				out.push(`${outer}${rail}${paintSurfaceLine(`${leftPad}${clipped}`, panelBg, cardInnerWidth)}${outer}`);
			}
		} else {
			const visible = bodyLines.slice(0, limit);
			const remaining = bodyLines.length - limit;
			for (const line of visible) {
				const clipped = visibleWidth(line) > maxContentWidth ? truncateToWidth(line, maxContentWidth, "…") : line;
				out.push(`${outer}${rail}${paintSurfaceLine(`${leftPad}${clipped}`, panelBg, cardInnerWidth)}${outer}`);
			}
			const hintText = `… (+${remaining} more lines, ctrl+o to expand)`;
			out.push(
				`${outer}${rail}${paintSurfaceLine(`${leftPad}${dimAnsi}${truncateToWidth(hintText, maxContentWidth, "…")}\x1b[39m`, panelBg, cardInnerWidth)}${outer}`,
			);
		}
	} else {
		for (const line of bodyLines) {
			const clipped = visibleWidth(line) > maxContentWidth ? truncateToWidth(line, maxContentWidth, "…") : line;
			out.push(`${outer}${rail}${paintSurfaceLine(`${leftPad}${clipped}`, panelBg, cardInnerWidth)}${outer}`);
		}
	}

	out.push(`${outer}${rail}${paintSurfaceLine("", panelBg, cardInnerWidth)}${outer}`);
	return out;
}

const PI_NUMBERED_DIFF_LINE_RE = /^([+\- ])(\s*\d+|\s+)\s(.*)$/;

interface ParsedDiffRow {
	kind: "add" | "remove" | "context" | "hunk" | "skip";
	lineNum: string;
	text: string;
}

function parseDiffRows(rawDiffLines: string[]): ParsedDiffRow[] {
	// Detect Pi's line-numbered display diff format (`+12 code`, `-12 code`, ` 12 code`, `    ...`)
	const piMatches = rawDiffLines.map((l) => PI_NUMBERED_DIFF_LINE_RE.exec(l));
	const looksLikePiFormat =
		rawDiffLines.length > 0 &&
		piMatches.some((m) => m !== null && m[2].trim().length > 0) &&
		!rawDiffLines.some((l) => l.startsWith("@@"));

	if (looksLikePiFormat) {
		return rawDiffLines.map((line, i) => {
			const m = piMatches[i];
			if (!m) {
				return { kind: "context", lineNum: "", text: line };
			}
			const [, sign, numPart, code] = m;
			const lineNum = numPart.trim();
			if (sign === " " && !lineNum && code.trim() === "...") {
				return { kind: "skip", lineNum: "", text: "…" };
			}
			if (sign === "+") return { kind: "add", lineNum, text: code };
			if (sign === "-") return { kind: "remove", lineNum, text: code };
			return { kind: "context", lineNum, text: code };
		});
	}

	// Standard unified diff (`@@ -oldStart,count +newStart,count @@`)
	const rows: ParsedDiffRow[] = [];
	let oldLine = 1;
	let newLine = 1;
	for (const line of rawDiffLines) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
		if (hunkMatch) {
			oldLine = Number(hunkMatch[1]);
			newLine = Number(hunkMatch[2]);
			rows.push({ kind: "hunk", lineNum: "", text: line });
			continue;
		}
		if (line.startsWith("+")) {
			rows.push({ kind: "add", lineNum: String(newLine++), text: line.slice(1) });
			continue;
		}
		if (line.startsWith("-")) {
			rows.push({ kind: "remove", lineNum: String(oldLine++), text: line.slice(1) });
			continue;
		}
		const content = line.startsWith(" ") ? line.slice(1) : line;
		rows.push({ kind: "context", lineNum: String(newLine), text: content });
		oldLine++;
		newLine++;
	}
	return rows;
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
	const addedSignFg = extra ? cachedFgAnsi(extra.diffHighlightAdded, colorMode) : addedFg;
	const removedSignFg = extra ? cachedFgAnsi(extra.diffHighlightRemoved, colorMode) : removedFg;
	const ctxFg = fgAnsiFor(theme, extra?.diffContext, "toolDiffContext");
	const textFg = fgAnsiFor(theme, extra?.text, "text");
	const lnFg = fgAnsiFor(theme, extra?.diffLineNumber, "dim");
	const addedBg = extra ? bgAnsiFor(theme, extra.diffAddedBg) : "";
	const removedBg = extra ? bgAnsiFor(theme, extra.diffRemovedBg) : "";
	const addedLnBg = extra ? bgAnsiFor(theme, extra.diffAddedLineNumberBg) : addedBg;
	const removedLnBg = extra ? bgAnsiFor(theme, extra.diffRemovedLineNumberBg) : removedBg;
	const panelBg = bgAnsiFor(theme, extra?.bgPanel, "toolPendingBg");

	const detailsDiff =
		result?.details && typeof result.details === "object" && "diff" in result.details
			? str((result.details as { diff?: unknown }).diff)
			: "";

	let rawDiffLines: string[];
	if (detailsDiff) {
		rawDiffLines = stripAnsi(detailsDiff).split("\n");
	} else {
		const oldText = str(args?.oldText ?? args?.old_string);
		const newText = str(args?.newText ?? args?.new_string);
		rawDiffLines = [
			...oldText.split("\n").filter(Boolean).map((l) => `-${l}`),
			...newText.split("\n").filter(Boolean).map((l) => `+${l}`),
		];
	}

	const rows = parseDiffRows(rawDiffLines);
	const numWidth = Math.max(
		2,
		rows.reduce((max, r) => Math.max(max, r.lineNum.length), 0),
	);
	const gutterWidth = numWidth + 1;
	const codeBudget = Math.max(4, maxContentWidth - gutterWidth - 2);

	return rows.map((row) => {
		if (row.kind === "hunk") {
			const clipped = truncateToWidth(row.text, maxContentWidth, "…");
			return `${extra ? cachedFgAnsi(extra.info, colorMode) : ctxFg}${clipped}\x1b[39m`;
		}
		if (row.kind === "skip") {
			return `${lnFg}${" ".repeat(gutterWidth)}  ${row.text}\x1b[39m`;
		}

		const lnPadded = row.lineNum.padStart(numWidth, " ") + " ";
		const clippedCode = truncateToWidth(row.text, codeBudget, "…");
		const codePad = " ".repeat(Math.max(0, codeBudget - visibleWidth(clippedCode)));

		if (row.kind === "add") {
			return `${addedLnBg}${lnFg}${lnPadded}\x1b[49m${addedBg}${addedSignFg}+ ${addedFg}${clippedCode}${codePad}\x1b[39;49m`;
		}
		if (row.kind === "remove") {
			return `${removedLnBg}${lnFg}${lnPadded}\x1b[49m${removedBg}${removedSignFg}- ${removedFg}${clippedCode}${codePad}\x1b[39;49m`;
		}
		return `${panelBg}${lnFg}${lnPadded}  ${textFg}${clippedCode}\x1b[39;49m`;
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

	// Keep Pi's script highlighter, nested call progress and output previews inside our card.
	const codemode = toolName === "codemode" ? downstream : undefined;
	if (toolName !== "codemode" && (downstream?.renderCall || downstream?.renderResult)) {
		return downstream;
	}

	return {
		renderShell: "self",
		renderCall(args: unknown, theme: Theme, context: ToolRenderContext): Component {
			const state = getState(context);
			if (codemode?.renderCall) {
				state.codemodeCall = codemode.renderCall(args, theme, { ...context, lastComponent: state.codemodeCall });
			}
			state.callArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
			state.cwd = context.cwd;
			state.expanded = context.expanded;
			state.isPartial = context.isPartial;
			state.isError = context.isError;
			state.executionStarted = context.executionStarted;
			state.durationMs = context.durationMs;
			const comp = renderUnified(toolName, state, theme, context, getTheme, requestToolFrame);
			state.callComponent = comp;
			return comp;
		},
		renderResult(result, options, theme, context): Component {
			const state = getState(context);
			if (codemode?.renderResult) {
				state.codemodeResult = codemode.renderResult(result, options, theme, {
					...context,
					lastComponent: state.codemodeResult,
				});
				// Pi also reads the result separately for HTML export. Continue the same card
				// in the result slot, using the call's bottom padding as the separator.
				const resultComponent = state.codemodeResult;
				return getOrCreateCachedComponent(context.lastComponent, getTheme, (width, currentTheme) => {
					const lines = resultComponent.render(blockContentWidth(width));
					const body = lines.length && !stripAnsi(lines[0]).trim() ? lines.slice(1) : lines;
					if (!body.length) return [];
					return renderBlockLines(width, currentTheme, undefined, body, {
						running: options.isPartial && context.executionStarted,
						isError: context.isError,
						expanded: true,
					});
				});
			}
			state.result = result;
			state.cwd = context.cwd;
			state.expanded = options.expanded;
			state.isPartial = options.isPartial;
			state.isError = context.isError;
			state.durationMs = context.durationMs;
			// When ToolExecutionComponent mounted callComponent via renderCall(), update it in-place
			// and return an empty placeholder so the tool is never rendered twice!
			if (state.callComponent) {
				renderUnified(
					toolName,
					state,
					theme,
					{ ...context, lastComponent: state.callComponent },
					getTheme,
					requestToolFrame,
				);
				return EMPTY_COMPONENT;
			}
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
): CachedToolComponent {
	const running = state.isPartial && state.executionStarted;
	if (running && toolName !== "codemode" && !state.spinnerTimer) {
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
		const mutedFg = fgAnsiFor(theme, extra?.textMuted, "muted");
		const titleFg = fgAnsiFor(theme, extra?.text, "toolTitle");

		if (toolName === "codemode") {
			const innerWidth = blockContentWidth(width);
			const call = state.codemodeCall?.render(innerWidth);
			const title = call?.[0];
			const header = title && stripAnsi(title).trim() !== "codemode" ? title : `${mutedFg}# Codemode\x1b[39m`;
			const body = call ? call.slice(1) : highlightCode(str(args.code), "javascript");
			if (state.result) {
				const output = extractCodemodeOutput(state.result);
				if (output) {
					const outFg = state.isError ? fgAnsiFor(theme, extra?.error, "error") : mutedFg;
					body.push("");
					for (const line of stripAnsi(output).split("\n")) body.push(`${outFg}${line}\x1b[39m`);
				}
			}
			return renderBlockLines(width, theme, header, body, {
				running,
				isError: state.isError,
				// Pi already limits the script preview when collapsed.
				expanded: state.expanded || !!state.codemodeCall,
			});
		}

		const output = extractText(state.result);
		if (toolName === "bash" || toolName === "powershell") {
			const cmd = str(args.command).replace(/\s+/g, " ").trim();
			const spinnerChar = SPINNER[state.spinnerIdx % SPINNER.length];
			const header = !cmd
				? running
					? `${mutedFg}${spinnerChar}\x1b[39m ${titleFg}Writing command…\x1b[39m`
					: `${mutedFg}Writing command…\x1b[39m`
				: running
					? `${titleFg}${spinnerChar} ${cmd}\x1b[39m`
					: `${titleFg}$ ${cmd}\x1b[39m`;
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
				collapseMode: "tail",
				previewLimit: SHELL_COLLAPSED_LIMIT,
			});
		}

		if (toolName === "write") {
			const rawPath = str(args.path) || str(args.file_path);
			const relPath = formatToolPath(rawPath, state.cwd);
			if (!state.result) {
				return renderInlineLines(width, theme, "←", relPath ? `Write ${relPath}` : "Preparing write…", {
					running: running || !relPath,
					spinnerIdx: state.spinnerIdx,
					isError: state.isError,
					expanded: state.expanded,
				});
			}
			const content = str(args.content);
			const header = `${mutedFg}# Wrote ${relPath}\x1b[39m`;
			const lang = getLanguageFromPath(rawPath);
			const cacheKey = `${themeCacheKey(theme)}:${lang ?? ""}:${content.length}:${content.slice(0, 64)}`;
			let highlighted: string[];
			if (state.cachedHighlight?.key === cacheKey) {
				highlighted = state.cachedHighlight.lines;
			} else {
				const maxHighlight = state.expanded
					? content
					: content.split("\n").slice(0, COLLAPSED_PREVIEW_LIMIT + 1).join("\n");
				highlighted = maxHighlight ? highlightCode(maxHighlight, lang) : [];
				state.cachedHighlight = { key: cacheKey, lines: highlighted };
			}
			const lnFg = fgAnsiFor(theme, extra?.diffLineNumber, "dim");
			const numbered = highlighted.map((l, idx) => `${lnFg}${String(idx + 1).padStart(3)} \x1b[39m${l}`);
			return renderBlockLines(width, theme, header, numbered, {
				running,
				isError: state.isError,
				expanded: state.expanded,
			});
		}

		if (toolName === "edit") {
			const rawPath = str(args.path) || str(args.file_path);
			const relPath = formatToolPath(rawPath, state.cwd);
			const header = relPath
				? `${mutedFg}← Edit ${relPath}\x1b[39m`
				: `${mutedFg}${running ? `${SPINNER[state.spinnerIdx % SPINNER.length]} ` : ""}# Preparing edit…\x1b[39m`;
			const body = buildEditDiffLines(args, state.result, theme, Math.max(4, blockContentWidth(width)));
			return renderBlockLines(width, theme, header, body, {
				running,
				isError: state.isError,
				expanded: state.expanded,
			});
		}

		// Inline tools + generic fallback
		let icon = "✓";
		let summary = `${toolName}${formatArgsSummary(args) ? ` ${formatArgsSummary(args)}` : ""}`;
		let inlineRunning = running;

		if (toolName === "read") {
			icon = "→";
			const p = formatToolPath(str(args.path) || str(args.file_path), state.cwd);
			if (!p) {
				summary = "Reading file…";
				inlineRunning = true;
			} else {
				const offset = num(args.offset);
				const limit = num(args.limit);
				const range =
					offset !== undefined || limit !== undefined
						? `:${offset ?? 1}-${limit !== undefined ? (offset ?? 1) + limit - 1 : ""}`
						: "";
				summary = `Read ${p}${range}`;
			}
		} else if (toolName === "grep") {
			icon = "✱";
			const pattern = str(args.pattern);
			if (!pattern) {
				summary = "Searching content…";
				inlineRunning = true;
			} else {
				const p = formatToolPath(str(args.path), state.cwd);
				const matches = output ? output.split("\n").filter(Boolean).length : 0;
				const matchWord = matches === 1 ? "match" : "matches";
				summary = `Grep "${pattern}"${p ? ` in ${p}` : ""}${state.result ? ` (${matches} ${matchWord})` : ""}`;
			}
		} else if (toolName === "find") {
			icon = "✱";
			const pattern = str(args.pattern);
			if (!pattern) {
				summary = "Finding files…";
				inlineRunning = true;
			} else {
				const p = formatToolPath(str(args.path), state.cwd);
				summary = `Find "${pattern}"${p ? ` in ${p}` : ""}`;
			}
		} else if (toolName === "ls") {
			icon = "≡";
			const p = formatToolPath(str(args.path), state.cwd) || ".";
			summary = state.callArgs ? `List ${p}` : "Listing directory…";
		} else if (toolName === "web_fetch") {
			icon = "%";
			const url = str(args.url);
			if (!url) {
				summary = "Fetching from the web…";
				inlineRunning = true;
			} else {
				summary = `WebFetch ${url}`;
			}
		} else if (toolName === "web_search") {
			icon = "◈";
			const q = str(args.query);
			if (!q) {
				summary = "Searching web…";
				inlineRunning = true;
			} else {
				summary = `WebSearch "${q}"`;
			}
		}

		return renderInlineLines(width, theme, icon, summary, {
			running: inlineRunning,
			spinnerIdx: state.spinnerIdx,
			isError: state.isError,
			expanded: state.expanded,
			output,
		});
	});
}
