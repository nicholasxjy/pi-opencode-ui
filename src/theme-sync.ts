import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { OPENCODE_THEME_NAMES } from "./palette.ts";

const DEFAULT_HOST_THEMES = new Set<string | undefined>([undefined, "system", "dark", "light"]);

export const OPENCODE_THEME_PATHS = OPENCODE_THEME_NAMES.map((name) =>
	fileURLToPath(new URL(`../themes/${name}.json`, import.meta.url)),
);

export type OpenCodeThemeChoice = "auto" | "dark" | "light";

export function resolveOpenCodeThemeAlias(raw: string): OpenCodeThemeChoice | undefined {
	const normalized = raw.trim().toLowerCase();
	if (!normalized) return undefined;
	if (normalized === "auto" || normalized === "system") return "auto";
	if (normalized === "dark" || normalized === "opencode-dark") return "dark";
	if (normalized === "light" || normalized === "opencode-light") return "light";
	return undefined;
}

export function preferredOpenCodeThemeName(appearance: "dark" | "light"): string {
	return appearance === "light" ? OPENCODE_THEME_NAMES[1] : OPENCODE_THEME_NAMES[0];
}

export function shouldAutoManageTheme(pi: ExtensionAPI, currentTheme: Theme): boolean {
	const configuredTheme = pi.getSettings().theme;
	if (configuredTheme && !DEFAULT_HOST_THEMES.has(configuredTheme)) {
		return false;
	}
	return DEFAULT_HOST_THEMES.has(currentTheme.name);
}

/**
 * When the user has not pinned a custom third-party theme, synchronize Pi's active theme
 * with `opencode-dark` or `opencode-light` matching the terminal's detected `appearance`.
 */
export function syncDefaultOpenCodeTheme(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	pinnedChoice?: OpenCodeThemeChoice,
): boolean {
	if (pinnedChoice === "dark" || pinnedChoice === "light") {
		const target = preferredOpenCodeThemeName(pinnedChoice);
		if (ctx.ui.theme.name === target) return false;
		const loaded = ctx.ui.getTheme(target);
		if (!loaded) return false;
		ctx.ui.setTheme(loaded);
		return true;
	}
	const host = ctx.ui.theme;
	if (!shouldAutoManageTheme(pi, host)) return false;
	const preferred = preferredOpenCodeThemeName(host.appearance);
	if (host.name === preferred) return false;
	const theme = ctx.ui.getTheme(preferred);
	if (!theme) return false;
	ctx.ui.setTheme(theme);
	return true;
}
