import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	type Color,
	foregroundAnsi,
	parseColor,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TextAttributes,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

export const OPENCODE_THEME_NAMES = ["opencode-dark", "opencode-light"] as const;

export function outerMargin(width: number): number {
	return width < 44 ? 1 : 2;
}

export function contentIndent(width: number): number {
	return width < 44 ? 2 : 3;
}

export interface OpenCodeExtraPalette {
	readonly bgBase: string;
	readonly bgPanel: string;
	readonly bgElement: string;
	readonly bgHigh: string;
	readonly promptBg: string;
	readonly selectedBg: string;
	readonly primary: string;
	readonly secondary: string;
	readonly accent: string;
	readonly orange: string;
	readonly text: string;
	readonly textMuted: string;
	readonly dim: string;
	readonly border: string;
	readonly borderSubtle: string;
	readonly success: string;
	readonly error: string;
	readonly warning: string;
	readonly info: string;
	readonly diffAdded: string;
	readonly diffRemoved: string;
	readonly diffHighlightAdded: string;
	readonly diffHighlightRemoved: string;
	readonly diffContext: string;
	readonly diffAddedBg: string;
	readonly diffRemovedBg: string;
	readonly diffLineNumber: string;
	readonly diffAddedLineNumberBg: string;
	readonly diffRemovedLineNumberBg: string;
	readonly selectionFg: string;
}

export const DARK_PALETTE: OpenCodeExtraPalette = {
	bgBase: "#080808",
	bgPanel: "#141414",
	bgElement: "#202020",
	bgHigh: "#303030",
	promptBg: "#202020",
	selectedBg: "#23344b",
	primary: "#7699fe",
	secondary: "#a383e2",
	accent: "#9d7cd8",
	orange: "#fab283",
	text: "#eeeeee",
	textMuted: "#808080",
	dim: "#686868",
	border: "#666666",
	borderSubtle: "#444444",
	success: "#7fd88f",
	error: "#ef6c6c",
	warning: "#f5a742",
	info: "#56b6c2",
	diffAdded: "#4fd6be",
	diffRemoved: "#f27c88",
	diffHighlightAdded: "#b8db87",
	diffHighlightRemoved: "#e26a75",
	diffContext: "#828bb8",
	diffAddedBg: "#20303b",
	diffRemovedBg: "#37222c",
	diffLineNumber: "#8f8f8f",
	diffAddedLineNumberBg: "#1b2b34",
	diffRemovedLineNumberBg: "#2d1f26",
	selectionFg: "#ffffff",
};

export const LIGHT_PALETTE: OpenCodeExtraPalette = {
	bgBase: "#ffffff",
	bgPanel: "#f2f2f2",
	bgElement: "#eeeeee",
	bgHigh: "#e6e6e6",
	promptBg: "#eeeeee",
	selectedBg: "#d3ddf8",
	primary: "#2066c4",
	secondary: "#6b47a7",
	accent: "#9a5c00",
	orange: "#2066c4",
	text: "#1a1a1a",
	textMuted: "#666666",
	dim: "#757575",
	border: "#8a8a8a",
	borderSubtle: "#b8b8b8",
	success: "#1a783b",
	error: "#c20f26",
	warning: "#9a5c00",
	info: "#077786",
	diffAdded: "#145c48",
	diffRemoved: "#a32238",
	diffHighlightAdded: "#145c48",
	diffHighlightRemoved: "#c20f26",
	diffContext: "#4f6594",
	diffAddedBg: "#d5e5d5",
	diffRemovedBg: "#f7d8db",
	diffLineNumber: "#595959",
	diffAddedLineNumberBg: "#c5d5c5",
	diffRemovedLineNumberBg: "#e7c8cb",
	selectionFg: "#101010",
};

const parsedColorCache = new Map<string, Color>();
const fgAnsiCache = new Map<string, string>();
const bgAnsiCache = new Map<string, string>();

function cachedColor(hex: string): Color {
	let color = parsedColorCache.get(hex);
	if (!color) {
		color = parseColor(hex);
		parsedColorCache.set(hex, color);
	}
	return color;
}

export function cachedFgAnsi(hex: string, mode: TerminalColorMode): string {
	const key = `${mode}:${hex}`;
	let ansi = fgAnsiCache.get(key);
	if (!ansi) {
		ansi = foregroundAnsi(cachedColor(hex), mode);
		fgAnsiCache.set(key, ansi);
	}
	return ansi;
}

export function cachedBgAnsi(hex: string, mode: TerminalColorMode): string {
	const key = `${mode}:${hex}`;
	let ansi = bgAnsiCache.get(key);
	if (!ansi) {
		ansi = backgroundAnsi(cachedColor(hex), mode);
		bgAnsiCache.set(key, ansi);
	}
	return ansi;
}

export function opencodeExtra(theme: Pick<Theme, "name">): OpenCodeExtraPalette | undefined {
	if (theme.name === "opencode-dark") return DARK_PALETTE;
	if (theme.name === "opencode-light") return LIGHT_PALETTE;
	return undefined;
}

/**
 * Cache key representing the active theme identity, appearance, and terminal color mode.
 */
export function themeCacheKey(theme: Theme): string {
	return `${theme.name ?? "<mem>"}:${theme.appearance}:${theme.getColorMode()}`;
}

export function fgSlot(
	theme: Theme,
	hex: string | undefined,
	fallback: ThemeColor,
	text: string,
	options: TextAttributes = {},
): string {
	if (hex) {
		return styleTextWithAnsi(text, cachedFgAnsi(hex, theme.getColorMode()), undefined, options);
	}
	return theme.style(text, { fg: fallback, ...options });
}

export function fgAnsiFor(theme: Theme, hex: string | undefined, fallback: ThemeColor): string {
	if (hex) return cachedFgAnsi(hex, theme.getColorMode());
	const raw = theme.getFgAnsi(fallback);
	// Strip SGR 2 (dim) suffix when used as a raw prefix so callers control reset explicitly.
	return raw.endsWith("\x1b[2m") ? raw.slice(0, -4) : raw;
}

export function bgAnsiFor(theme: Theme, hex: string | undefined, fallback?: ThemeBg): string {
	if (hex) return cachedBgAnsi(hex, theme.getColorMode());
	return fallback ? theme.getBgAnsi(fallback) : "";
}

/**
 * Paint a surface line with full-width background fill, safely re-injecting `surfaceBgAnsi`
 * after any inner SGR sequence containing code 0 (reset all), empty `\x1b[m`, or 49 (default bg),
 * and terminating cleanly with `\x1b[49m` at end-of-line.
 */
export function paintSurfaceLine(content: string, surfaceBgAnsi: string, targetWidth: number): string {
	const safeWidth = Math.max(0, targetWidth);
	if (safeWidth === 0) return "";
	const clipped = visibleWidth(content) > safeWidth ? truncateToWidth(content, safeWidth, "") : content;
	if (!surfaceBgAnsi) return clipped;
	const pad = " ".repeat(Math.max(0, safeWidth - visibleWidth(clipped)));
	const safe = clipped.replace(/\x1b\[([0-9;]*)m/g, (full, rawParams: string) => {
		const params = rawParams === "" ? [0] : rawParams.split(";").map(Number);
		return params.includes(0) || params.includes(49) ? `${full}${surfaceBgAnsi}` : full;
	});
	return `${surfaceBgAnsi}${safe}${pad}\x1b[49m`;
}
