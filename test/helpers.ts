import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
	getSelectListTheme,
	type KeybindingsManager as CodingAgentKeybindingsManager,
	Theme,
	type ThemeBg,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { type EditorTheme, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

const BG_KEYS = new Set<string>([
	"selectedBg",
	"searchMatchBg",
	"userMessageBg",
	"customMessageBg",
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
]);

interface RawThemeDoc {
	name: string;
	appearance: "dark" | "light";
	vars?: Record<string, string | number>;
	colors: Record<string, string | number>;
}

function resolveVar(val: string | number, vars: Record<string, string | number>): string | number {
	if (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val)) return val;
	const next = vars[val];
	if (next === undefined) throw new Error(`Missing var ${val}`);
	return resolveVar(next, vars);
}

export function loadOpenCodeTheme(name: "opencode-dark" | "opencode-light"): Theme {
	const themePath = fileURLToPath(new URL(`../themes/${name}.json`, import.meta.url));
	const doc = JSON.parse(fs.readFileSync(themePath, "utf8")) as RawThemeDoc;
	const vars = doc.vars ?? {};
	const fg: Record<string, string | number> = {};
	const bg: Record<string, string | number> = {};
	for (const [k, v] of Object.entries(doc.colors)) {
		const resolved = resolveVar(v, vars);
		if (BG_KEYS.has(k)) bg[k] = resolved;
		else fg[k] = resolved;
	}
	return new Theme(
		fg as Record<ThemeColor, string | number>,
		bg as Record<ThemeBg, string | number>,
		"truecolor",
		{ name: doc.name, appearance: doc.appearance, sourcePath: themePath },
	);
}

export function makeEditorTheme(): EditorTheme {
	return {
		borderColor: (s: string) => s,
		selectList: getSelectListTheme(),
	};
}

export function makeKeybindings(): CodingAgentKeybindingsManager {
	const base = new KeybindingsManager(TUI_KEYBINDINGS);
	setKeybindings(base);
	const appMap: Record<string, string[]> = {
		"app.model.select": ["ctrl+l"],
		"app.tools.expand": ["ctrl+o"],
		"app.interrupt": ["escape"],
		"app.exit": ["ctrl+d"],
		"app.clipboard.pasteImage": ["ctrl+v"],
		"app.message.followUp": ["alt+enter"],
	};
	return {
		matches: (data: string, id: string) => {
			if (id === "app.interrupt") return data === "\x1b";
			if (id === "app.exit") return data === "\x04";
			if (id in TUI_KEYBINDINGS) return base.matches(data, id as keyof typeof TUI_KEYBINDINGS);
			return false;
		},
		getKeys: (id: string) => {
			if (id in appMap) return appMap[id];
			if (id in TUI_KEYBINDINGS) return base.getKeys(id as keyof typeof TUI_KEYBINDINGS);
			return [];
		},
	} as unknown as CodingAgentKeybindingsManager;
}
