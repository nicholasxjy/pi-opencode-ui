import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import {
	bgAnsiFor,
	cachedFgAnsi,
	fgAnsiFor,
	opencodeExtra,
	paintSurfaceLine,
	themeCacheKey,
} from "./palette.ts";

const DECORATED = Symbol("pi-opencode-ui:stream-decorated");
const OSC133_PREFIX_RE = /^((?:\x1b\]133;[ABC](?:\x07|\x1b\\))+)(.*)$/s;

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
		const lines = part.thinking
			.split("\n")
			.map((l) => l.replace(/^#+\s*/, "").replace(/[*_`]/g, "").trim())
			.filter(Boolean);
		if (lines.length > 0) return lines[0];
	}
	return "";
}

/**
 * Decorates a `UserMessageComponent` instance with OpenCode v2's left `┃` accent bar
 * and SGR-safe tinted surface fill while preserving `OSC 133` prompt zone markers and
 * returning identical `readonly string[]` array references on cache hits.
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
		const innerWidth = Math.max(1, safeWidth - 2);
		const src = original(innerWidth);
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

		const lines = src.map((line) => {
			let oscPrefix = "";
			let body = line;
			const match = OSC133_PREFIX_RE.exec(line);
			if (match) {
				oscPrefix = match[1];
				body = match[2];
			}
			const painted = paintSurfaceLine(` ${body}`, panelBg, safeWidth - 1);
			return `${oscPrefix}${rail}${painted}`;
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
 * Decorates an `AssistantMessageComponent` instance with OpenCode v2's 3-column left alignment
 * and enhanced collapsed `+ Thought: <summary> · <duration>` label styling, preserving
 * `OSC 133` markers and `WeakMap` array-identity caching.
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
		const padLeft = safeWidth < 44 ? 1 : 2;
		const innerWidth = Math.max(1, safeWidth - padLeft);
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
		const pad = " ".repeat(padLeft);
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

			// Enhance Pi's hidden thinking label ("Thought") with OpenCode v2 summary + duration
			const plain = body.replace(/\x1b\[[0-9;]*m/g, "").trim();
			if (meta && (plain === "Thought" || plain === "Thinking...")) {
				const fgAnsi = extra ? cachedFgAnsi(extra.warning, colorMode) : theme.getFgAnsi("warning");
				const label = meta.active
					? meta.summary
						? `Thinking: ${meta.summary}`
						: "Thinking…"
					: `+ Thought${meta.summary ? `: ${meta.summary}` : ""}${
							meta.durationMs !== undefined ? ` · ${formatDurationCompact(meta.durationMs)}` : ""
					  }`;
				const clipped = truncateToWidth(label, Math.max(1, innerWidth - 1), "…");
				const styled = ` ${fgAnsi}${clipped}\x1b[39m`;
				return `${oscPrefix}${pad}${truncateToWidth(styled, innerWidth, "")}`;
			}

			// Ensure no line overflows `safeWidth`
			const shifted = `${pad}${body}`;
			if (visibleWidth(shifted) > safeWidth) {
				return `${oscPrefix}${truncateToWidth(shifted, safeWidth, "…")}`;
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
 * Walks Pi's TUI component tree safely to decorate `UserMessageComponent` and
 * `AssistantMessageComponent` instances idempotently, restoring every original `render`
 * method when disposed.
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

		// Also inspect layoutRoot on TuiAltScreen if exposed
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
