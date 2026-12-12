import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	type Component,
	mixColors,
	parseColor,
	styleTextWithAnsi,
	truncateToWidth,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { cachedFgAnsi, DARK_PALETTE, LIGHT_PALETTE, opencodeExtra, themeCacheKey } from "./palette.ts";

// Exact ASCII block logo glyphs from anomalyco/opencode (packages/tui/src/logo.ts)
const LOGO_LEFT = [
	"                   ",
	"█▀▀█ █▀▀█ █▀▀█ █▀▀▄",
	"█__█ █__█ █^^^ █__█",
	"▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀~~▀",
] as const;

const LOGO_RIGHT = [
	"             ▄     ",
	"█▀▀▀ █▀▀█ █▀▀█ █▀▀█",
	"█___ █__█ █__█ █^^^",
	"▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
] as const;

const COMPACT_RIGHT = [
	"█▀▀▀",
	"█___",
	"▀▀▀▀",
] as const;

function renderLogoGlyphLine(line: string, fgHex: string, bgBaseHex: string, theme: Theme, bold: boolean): string {
	const mode = theme.getColorMode();
	const fgRgb = parseColor(fgHex);
	const bgRgb = parseColor(bgBaseHex);
	const shadowRgb = mixColors(bgRgb, fgRgb, 0.25);
	const fgAnsi = cachedFgAnsi(fgHex, mode);
	const shadowFgAnsi = styleTextWithAnsi("", undefined, undefined, {});
	void shadowFgAnsi;
	const shadowBg = backgroundAnsi(shadowRgb, mode);
	const shadowFg = styleTextWithAnsi("▀", undefined, undefined, {}).startsWith("")
		? ""
		: "";
	void shadowFg;
	const parts: string[] = [];
	for (const ch of line) {
		if (ch === "_") {
			parts.push(`${shadowBg} \x1b[49m`);
		} else if (ch === "^") {
			parts.push(styleTextWithAnsi("▀", fgAnsi, shadowBg, { bold }));
		} else if (ch === "~") {
			parts.push(styleTextWithAnsi("▀", shadowBgToFg(shadowRgb, mode, theme), undefined, {}));
		} else if (ch === ",") {
			parts.push(styleTextWithAnsi("▄", shadowBgToFg(shadowRgb, mode, theme), undefined, {}));
		} else if (ch === " ") {
			parts.push(" ");
		} else {
			parts.push(styleTextWithAnsi(ch, fgAnsi, undefined, { bold }));
		}
	}
	return parts.join("");
}

function shadowBgToFg(rgb: ReturnType<typeof parseColor>, mode: ReturnType<Theme["getColorMode"]>, _theme: Theme): string {
	// Convert RGB color via cachedFgAnsi hex formatting
	const r = "r" in rgb ? Math.round(rgb.r).toString(16).padStart(2, "0") : "40";
	const g = "g" in rgb ? Math.round(rgb.g).toString(16).padStart(2, "0") : "40";
	const b = "b" in rgb ? Math.round(rgb.b).toString(16).padStart(2, "0") : "40";
	return cachedFgAnsi(`#${r}${g}${b}`, mode);
}

function centerLine(text: string, width: number): string {
	const w = visibleWidth(text);
	if (w >= width) return truncateToWidth(text, width, "");
	const left = Math.floor((width - w) / 2);
	return " ".repeat(left) + text;
}

export interface OpenCodeHeaderOptions {
	getTheme: () => Theme;
	location: () => { directory: string; branch: string };
	model: () => string;
	beforeRender?: () => void;
}

export class OpenCodeHeader implements Component {
	private tui: TUI;
	private options: OpenCodeHeaderOptions;
	private welcome: boolean;
	private cache?: {
		width: number;
		rows: number;
		welcome: boolean;
		themeKey: string;
		locationKey: string;
		lines: readonly string[];
	};

	constructor(tui: TUI, options: OpenCodeHeaderOptions, welcome = true) {
		this.tui = tui;
		this.options = options;
		this.welcome = welcome;
	}

	get isWelcome(): boolean {
		return this.welcome;
	}

	setWelcome(welcome: boolean): void {
		if (this.welcome === welcome) return;
		this.welcome = welcome;
		this.cache = undefined;
		this.tui.requestRender();
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): readonly string[] {
		this.options.beforeRender?.();
		const safeWidth = Math.max(1, width);
		const rows = this.tui.terminal.rows;
		const theme = this.options.getTheme();
		const themeKey = themeCacheKey(theme);
		const loc = this.options.location();
		const locKey = `${loc.directory}:${loc.branch}`;

		if (
			this.cache &&
			this.cache.width === safeWidth &&
			this.cache.rows === rows &&
			this.cache.welcome === this.welcome &&
			this.cache.themeKey === themeKey &&
			this.cache.locationKey === locKey
		) {
			return this.cache.lines;
		}

		const lines = this.buildLines(safeWidth, rows, theme, loc);
		this.cache = {
			width: safeWidth,
			rows,
			welcome: this.welcome,
			themeKey,
			locationKey: locKey,
			lines,
		};
		return lines;
	}

	private buildLines(
		width: number,
		rows: number,
		theme: Theme,
		loc: { directory: string; branch: string },
	): readonly string[] {
		if (!this.welcome) {
			// Minimal breathing header in active sessions (matches OpenCode v2 clean top edge)
			const branch = loc.branch ? `:${loc.branch}` : "";
			const left = theme.fg("dim", "opencode");
			const right = loc.directory ? theme.fg("dim", `${loc.directory}${branch}`) : "";
			if (!right || width < 36) return [truncateToWidth(left, width, "…")];
			const gap = width - visibleWidth(left) - visibleWidth(right);
			if (gap < 2) {
				const maxRight = Math.max(8, width - visibleWidth(left) - 2);
				const clippedRight = truncateToWidth(right, maxRight, "…");
				const pad = " ".repeat(Math.max(2, width - visibleWidth(left) - visibleWidth(clippedRight)));
				return [truncateToWidth(`${left}${pad}${clippedRight}`, width, "")];
			}
			return [truncateToWidth(`${left}${" ".repeat(gap)}${right}`, width, "")];
		}

		if (rows < 12) {
			return [centerLine(theme.bold(theme.fg("text", "opencode")), width)];
		}

		const extra = opencodeExtra(theme) ?? (theme.appearance === "light" ? LIGHT_PALETTE : DARK_PALETTE);
		const out: string[] = [""];

		if (width < 22) {
			for (const line of COMPACT_RIGHT) {
				out.push(centerLine(renderLogoGlyphLine(line, extra.text, extra.bgBase, theme, true), width));
			}
		} else if (width < 44) {
			for (const line of LOGO_LEFT.slice(1)) {
				out.push(centerLine(renderLogoGlyphLine(line, extra.textMuted, extra.bgBase, theme, false), width));
			}
			for (const line of LOGO_RIGHT) {
				out.push(centerLine(renderLogoGlyphLine(line, extra.text, extra.bgBase, theme, true), width));
			}
		} else {
			for (let i = 0; i < LOGO_LEFT.length; i++) {
				const l = renderLogoGlyphLine(LOGO_LEFT[i], extra.textMuted, extra.bgBase, theme, false);
				const r = renderLogoGlyphLine(LOGO_RIGHT[i], extra.text, extra.bgBase, theme, true);
				out.push(centerLine(`${l} ${r}`, width));
			}
		}

		out.push("");
		return out;
	}
}
