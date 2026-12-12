import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { cachedFgAnsi, contentIndent, fgAnsiFor, opencodeExtra, outerMargin, themeCacheKey } from "./palette.ts";

export interface TurnFooterData {
	agent: string;
	model: string;
	durationMs: number;
	aborted: boolean;
}

export function formatTurnDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const min = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	return `${min}m ${rem}s`;
}

export class TurnFooterComponent implements Component {
	private data: TurnFooterData;
	private getTheme: () => Theme;
	private cache?: { width: number; themeKey: string; lines: readonly string[] };

	constructor(data: TurnFooterData, getTheme: () => Theme) {
		this.data = data;
		this.getTheme = getTheme;
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): readonly string[] {
		const safeWidth = Math.max(1, width);
		const theme = this.getTheme();
		const themeKey = themeCacheKey(theme);
		if (this.cache && this.cache.width === safeWidth && this.cache.themeKey === themeKey) {
			return this.cache.lines;
		}

		const extra = opencodeExtra(theme);
		const colorMode = theme.getColorMode();
		const outerPad = outerMargin(safeWidth);
		const pad = " ".repeat(outerPad + contentIndent(safeWidth));
		const agentAnsi = this.data.aborted
			? fgAnsiFor(theme, extra?.textMuted, "muted")
			: extra
				? cachedFgAnsi(extra.primary, colorMode)
				: theme.getFgAnsi("accent");
		const mutedAnsi = fgAnsiFor(theme, extra?.textMuted, "muted");
		const parts = [`${agentAnsi}${this.data.agent}\x1b[39m`];
		if (safeWidth >= 28 && this.data.model) {
			parts.push(`${mutedAnsi}· ${this.data.model}\x1b[39m`);
		}
		if (this.data.durationMs > 0 && (safeWidth < 28 || safeWidth >= 36)) {
			parts.push(`${mutedAnsi}· ${formatTurnDuration(this.data.durationMs)}\x1b[39m`);
		}
		if (this.data.aborted) {
			parts.push(`${mutedAnsi}· interrupted\x1b[39m`);
		}

		const maxWidth = Math.max(1, safeWidth - outerPad);
		const lines = [truncateToWidth(`${pad}${parts.join(" ")}`, maxWidth, "…")];
		this.cache = { width: safeWidth, themeKey, lines };
		return lines;
	}
}
