import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	BashExecutionComponent,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";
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

const DECORATED = Symbol("pi-opencode-ui:stream-decorated");
const OSC133_PREFIX_RE = /^((?:\x1b\]133;[ABC](?:\x07|\x1b\\))+)(.*)$/s;
const BASH_BORDER_RE = /^─{3,}$/;

type RenderFn = (width: number) => readonly string[];
type DecoratedTarget = {
	render: RenderFn;
	[DECORATED]?: { original: RenderFn };
};

export interface ThinkingMeta {
	summary: string;
	startedAt?: number;
	durationMs?: number;
	active: boolean;
}

function formatDurationCompact(ms: number): string {
	if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const min = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	return `${min}m ${rem}s`;
}

export function extractThinkingSummary(message: AssistantMessage): string {
	for (const part of message.content) {
		if (part.type !== "thinking") continue;
		const trimmed = part.thinking.trim();
		const boldTitle = /^\*\*([^*\n]+)\*\*(?:\r?\n\r?\n|$)/.exec(trimmed);
		if (boldTitle?.[1]) return boldTitle[1].trim();
		const lines = part.thinking
			.split("\n")
			.map((l) => l.replace(/^#+\s*/, "").replace(/[*_`]/g, "").trim())
			.filter(Boolean);
		if (lines.length > 0) return lines[0];
	}
	return "";
}

/**
 * Decorates a `UserMessageComponent` instance with OpenCode v2's outer margin,
 * left `┃` accent bar, and SGR-safe tinted surface fill (`bgPanel`), preserving
 * `OSC 133` prompt zone markers and `WeakMap` array-identity caching.
 */
export function decorateUserMessageComponent(
	component: UserMessageComponent,
	getTheme: () => Theme,
): () => void {
	const target = component as unknown as DecoratedTarget;
	if (target[DECORATED]) return () => {};
	const original = component.render.bind(component);
	const cache = new WeakMap<readonly string[], { width: number; themeKey: string; lines: readonly string[] }>();

	const wrapped: RenderFn = (width: number) => {
		const safeWidth = Math.max(4, width);
		const outerPad = outerMargin(safeWidth);
		const cardWidth = Math.max(4, safeWidth - outerPad * 2);
		const cardInnerWidth = Math.max(1, cardWidth - 1);
		const outputPad = (component as unknown as { outputPad?: number }).outputPad ?? 1;
		const targetInnerPad = safeWidth < 44 ? 1 : 2;
		const extraPad = Math.max(0, targetInnerPad - outputPad);
		const renderWidth = Math.max(1, cardInnerWidth - extraPad * 2);

		const src = original(renderWidth);
		const theme = getTheme();
		const themeKey = themeCacheKey(theme);
		const hit = cache.get(src);
		if (hit && hit.width === safeWidth && hit.themeKey === themeKey) {
			return hit.lines;
		}

		const extra = opencodeExtra(theme);
		const railColor = fgAnsiFor(theme, extra?.primary, "borderAccent");
		const panelBg = bgAnsiFor(theme, extra?.bgPanel, "userMessageBg");
		const rail = `${railColor}┃\x1b[39m`;
		const outer = " ".repeat(outerPad);
		const innerShift = " ".repeat(extraPad);

		const lines = src.map((line) => {
			let oscPrefix = "";
			let body = line;
			const match = OSC133_PREFIX_RE.exec(line);
			if (match) {
				oscPrefix = match[1];
				body = match[2];
			}
			const painted = paintSurfaceLine(`${innerShift}${body}`, panelBg, cardInnerWidth);
			return `${oscPrefix}${outer}${rail}${painted}${outer}`;
		});

		cache.set(src, { width: safeWidth, themeKey, lines });
		return lines;
	};

	target[DECORATED] = { original };
	component.render = wrapped;
	return () => {
		if (target[DECORATED]) {
			component.render = target[DECORATED].original;
			delete target[DECORATED];
		}
	};
}

/**
 * Decorates an `AssistantMessageComponent` instance with OpenCode v2's aligned
 * content indent (col 5 on standard terminals, col 3 on narrow) and enhanced
 * collapsed `+ Thought: <summary> · <duration>` header, preserving `OSC 133`
 * markers and `WeakMap` array-identity caching.
 */
export function decorateAssistantMessageComponent(
	component: AssistantMessageComponent,
	getTheme: () => Theme,
	getThinkingMeta: (comp: AssistantMessageComponent) => ThinkingMeta | undefined,
): () => void {
	const target = component as unknown as DecoratedTarget;
	if (target[DECORATED]) return () => {};
	const original = component.render.bind(component);
	const cache = new WeakMap<
		readonly string[],
		{ width: number; themeKey: string; metaKey: string; lines: readonly string[] }
	>();

	const wrapped: RenderFn = (width: number) => {
		const safeWidth = Math.max(4, width);
		const outerPad = outerMargin(safeWidth);
		const targetIndent = outerPad + contentIndent(safeWidth);
		const outputPad = (component as unknown as { outputPad?: number }).outputPad ?? 1;
		const shiftLeft = Math.max(0, targetIndent - outputPad);
		const innerWidth = Math.max(1, safeWidth - shiftLeft - outerPad);

		const src = original(innerWidth);
		const theme = getTheme();
		const themeKey = themeCacheKey(theme);
		const meta = getThinkingMeta(component);
		const metaKey = meta
			? `${meta.active ? "1" : "0"}:${meta.durationMs ?? ""}:${meta.summary}`
			: "";
		const hit = cache.get(src);
		if (hit && hit.width === safeWidth && hit.themeKey === themeKey && hit.metaKey === metaKey) {
			return hit.lines;
		}

		const extra = opencodeExtra(theme);
		const colorMode = theme.getColorMode();
		const pad = " ".repeat(shiftLeft);
		const fullIndent = " ".repeat(targetIndent);
		const maxLineWidth = Math.max(1, safeWidth - outerPad);

		const lines = src.map((line) => {
			if (!line) return "";
			let oscPrefix = "";
			let body = line;
			const match = OSC133_PREFIX_RE.exec(line);
			if (match) {
				oscPrefix = match[1];
				body = match[2];
			}
			if (!body) return oscPrefix;

			// Enhance Pi's hidden thinking label ("Thought") with OpenCode v2 ReasoningHeader
			const plain = body.replace(/\x1b\[[0-9;]*m/g, "").trim();
			if (meta && (plain === "Thought" || plain === "Thinking...")) {
				const fgAnsi = extra ? cachedFgAnsi(extra.warning, colorMode) : theme.getFgAnsi("warning");
				let label: string;
				if (meta.active) {
					label = meta.summary ? `⠋ Thinking: ${meta.summary}` : "⠋ Thinking";
				} else {
					const dur = meta.durationMs !== undefined ? formatDurationCompact(meta.durationMs) : "";
					if (meta.summary && dur) {
						label = `+ Thought: ${meta.summary} · ${dur}`;
					} else if (meta.summary) {
						label = `+ Thought: ${meta.summary}`;
					} else if (dur) {
						label = `+ Thought: ${dur}`;
					} else {
						label = "+ Thought";
					}
				}
				const maxThoughtWidth = Math.max(1, safeWidth - targetIndent - outerPad);
				const clipped = truncateToWidth(label, maxThoughtWidth, "…");
				return `${oscPrefix}${fullIndent}${fgAnsi}${clipped}\x1b[39m`;
			}

			const shifted = `${pad}${body}`;
			if (visibleWidth(shifted) > maxLineWidth) {
				return `${oscPrefix}${truncateToWidth(shifted, maxLineWidth, "…")}`;
			}
			return `${oscPrefix}${shifted}`;
		});

		cache.set(src, { width: safeWidth, themeKey, metaKey, lines });
		return lines;
	};

	target[DECORATED] = { original };
	component.render = wrapped;
	return () => {
		if (target[DECORATED]) {
			component.render = target[DECORATED].original;
			delete target[DECORATED];
		}
	};
}

/**
 * Decorates Pi's `BashExecutionComponent` (triggered by `!` / `!!` in the prompt)
 * as an OpenCode v2 `BlockTool` card (stripping `DynamicBorder` `────` lines and
 * framing with outer margin + quiet `┃` rail + `bgPanel` surface).
 */
export function decorateBashExecutionComponent(
	component: BashExecutionComponent,
	getTheme: () => Theme,
): () => void {
	const target = component as unknown as DecoratedTarget;
	if (target[DECORATED]) return () => {};
	const original = component.render.bind(component);
	const cache = new WeakMap<readonly string[], { width: number; themeKey: string; lines: readonly string[] }>();

	const wrapped: RenderFn = (width: number) => {
		const safeWidth = Math.max(4, width);
		const outerPad = outerMargin(safeWidth);
		const cardWidth = Math.max(4, safeWidth - outerPad * 2);
		const cardInnerWidth = Math.max(1, cardWidth - 1);
		const padX = safeWidth < 44 ? 1 : 2;
		const outputPad = (component as unknown as { outputPad?: number }).outputPad ?? 1;
		const extraPad = Math.max(0, padX - outputPad);
		const renderWidth = Math.max(1, cardInnerWidth - extraPad * 2);

		const src = original(renderWidth);
		const theme = getTheme();
		const themeKey = themeCacheKey(theme);
		const hit = cache.get(src);
		if (hit && hit.width === safeWidth && hit.themeKey === themeKey) {
			return hit.lines;
		}

		const extra = opencodeExtra(theme);
		const status = (component as unknown as { status?: string }).status;
		const railAnsi =
			status === "error"
				? fgAnsiFor(theme, extra?.error, "error")
				: status === "running"
					? fgAnsiFor(theme, extra?.warning, "warning")
					: fgAnsiFor(theme, extra?.borderSubtle, "borderMuted");
		const panelBg = bgAnsiFor(theme, extra?.bgPanel, "toolPendingBg");
		const rail = `${railAnsi}┃\x1b[39m`;
		const outer = " ".repeat(outerPad);
		const shift = " ".repeat(extraPad);

		const out: string[] = [];
		let startIdx = 0;
		if (src.length > 0 && src[0] === "") {
			out.push("");
			startIdx = 1;
		}

		const bodyLines: string[] = [];
		for (let i = startIdx; i < src.length; i++) {
			const line = src[i];
			const plain = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
			if (BASH_BORDER_RE.test(plain)) continue;
			bodyLines.push(line);
		}
		while (bodyLines.length > 0 && bodyLines[0].replace(/\x1b\[[0-9;]*m/g, "").trim() === "") {
			bodyLines.shift();
		}
		while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].replace(/\x1b\[[0-9;]*m/g, "").trim() === "") {
			bodyLines.pop();
		}

		out.push(`${outer}${rail}${paintSurfaceLine("", panelBg, cardInnerWidth)}${outer}`);
		for (const line of bodyLines) {
			const content = line ? `${shift}${line}` : "";
			out.push(`${outer}${rail}${paintSurfaceLine(content, panelBg, cardInnerWidth)}${outer}`);
		}
		out.push(`${outer}${rail}${paintSurfaceLine("", panelBg, cardInnerWidth)}${outer}`);

		cache.set(src, { width: safeWidth, themeKey, lines: out });
		return out;
	};

	target[DECORATED] = { original };
	component.render = wrapped;
	return () => {
		if (target[DECORATED]) {
			component.render = target[DECORATED].original;
			delete target[DECORATED];
		}
	};
}

/**
 * Walks Pi's TUI component tree safely to decorate `UserMessageComponent`,
 * `AssistantMessageComponent`, and `BashExecutionComponent` instances idempotently,
 * restoring every original `render` method when disposed.
 */
export class StreamDecoratorController {
	private tui: TUI;
	private getTheme: () => Theme;
	private restores = new Set<() => void>();
	private decoratedObjects = new WeakSet<object>();
	private thinkingByComponent = new WeakMap<AssistantMessageComponent, ThinkingMeta>();
	private activeThinkingStart?: number;
	private latestSummary = "";
	private latestDurationMs?: number;
	private latestActive = false;
	private disposed = false;

	constructor(tui: TUI, getTheme: () => Theme) {
		this.tui = tui;
		this.getTheme = getTheme;
	}

	onMessageStart(): void {
		this.activeThinkingStart = undefined;
		this.latestSummary = "";
		this.latestDurationMs = undefined;
		this.latestActive = false;
	}

	onMessageUpdate(message: AssistantMessage): void {
		const hasThinking = message.content.some((c) => c.type === "thinking");
		const hasTextAfter = message.content.some((c) => c.type === "text" && c.text.trim().length > 0);
		if (hasThinking && !hasTextAfter) {
			this.activeThinkingStart ??= performance.now();
			this.latestActive = true;
		} else if (this.activeThinkingStart !== undefined && hasTextAfter) {
			this.latestDurationMs ??= Math.max(0, performance.now() - this.activeThinkingStart);
			this.latestActive = false;
		}
		const summary = extractThinkingSummary(message);
		if (summary) this.latestSummary = summary;
	}

	onMessageEnd(message: AssistantMessage): void {
		if (this.activeThinkingStart !== undefined) {
			this.latestDurationMs ??= Math.max(0, performance.now() - this.activeThinkingStart);
		}
		this.latestActive = false;
		const summary = extractThinkingSummary(message);
		if (summary) this.latestSummary = summary;
	}

	sync(): void {
		if (this.disposed) return;
		const visited = new Set<object>();
		this.visit(this.tui, 0, visited);
	}

	private visit(node: unknown, depth: number, visited: Set<object>): void {
		if (!node || typeof node !== "object" || depth > 5) return;
		if (visited.has(node)) return;
		visited.add(node);

		if (node instanceof UserMessageComponent) {
			if (!this.decoratedObjects.has(node)) {
				this.decoratedObjects.add(node);
				this.restores.add(decorateUserMessageComponent(node, this.getTheme));
			}
			return;
		}

		if (node instanceof BashExecutionComponent) {
			if (!this.decoratedObjects.has(node)) {
				this.decoratedObjects.add(node);
				this.restores.add(decorateBashExecutionComponent(node, this.getTheme));
			}
			return;
		}

		if (node instanceof AssistantMessageComponent) {
			const lastMsg = (node as unknown as { lastMessage?: AssistantMessage }).lastMessage;
			if (lastMsg) {
				const summary = extractThinkingSummary(lastMsg);
				const prev = this.thinkingByComponent.get(node);
				const isStreaming = (node as unknown as { isStreaming?: boolean }).isStreaming === true;
				const nextMeta: ThinkingMeta = isStreaming
					? {
							summary: summary || this.latestSummary,
							durationMs: this.latestDurationMs,
							active: this.latestActive,
					  }
					: {
							summary: summary || prev?.summary || "",
							durationMs: prev?.durationMs ?? this.latestDurationMs,
							active: false,
					  };
				if (
					!prev ||
					prev.summary !== nextMeta.summary ||
					prev.durationMs !== nextMeta.durationMs ||
					prev.active !== nextMeta.active
				) {
					this.thinkingByComponent.set(node, nextMeta);
				}
			}
			if (!this.decoratedObjects.has(node)) {
				this.decoratedObjects.add(node);
				this.restores.add(
					decorateAssistantMessageComponent(node, this.getTheme, (c) => this.thinkingByComponent.get(c)),
				);
			}
			return;
		}

		if (node instanceof Container) {
			for (const child of node.children) {
				this.visit(child, depth + 1, visited);
			}
			return;
		}

		const layoutRoot = (node as { layoutRoot?: Component }).layoutRoot;
		if (layoutRoot) {
			this.visit(layoutRoot, depth + 1, visited);
		}
		const children = (node as { children?: readonly Component[] }).children;
		if (Array.isArray(children)) {
			for (const child of children) {
				this.visit(child, depth + 1, visited);
			}
		}
	}

	dispose(): void {
		this.disposed = true;
		for (const restore of this.restores) {
			restore();
		}
		this.restores.clear();
		this.activeThinkingStart = undefined;
	}
}
