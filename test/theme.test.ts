import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DARK_PALETTE, LIGHT_PALETTE } from "../src/palette.ts";
import { loadOpenCodeTheme } from "./helpers.ts";

function hexToRgb(hex: string): [number, number, number] {
	const clean = hex.replace("#", "");
	return [
		parseInt(clean.slice(0, 2), 16),
		parseInt(clean.slice(2, 4), 16),
		parseInt(clean.slice(4, 6), 16),
	];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
	const lin = [r, g, b].map((v) => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	});
	return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fgHex: string, bgHex: string): number {
	const l1 = relativeLuminance(hexToRgb(fgHex));
	const l2 = relativeLuminance(hexToRgb(bgHex));
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("OpenCode v2 themes", () => {
	const schemaPath = fileURLToPath(
		new URL("../node_modules/@earendil-works/pi-coding-agent/schemas/theme.schema.json", import.meta.url),
	);
	const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
		required: string[];
		properties: {
			colors: { required: string[]; properties: Record<string, unknown> };
		};
	};

	for (const [name, expectedAppearance] of [
		["opencode-dark", "dark"],
		["opencode-light", "light"],
	] as const) {
		it(`${name}.json satisfies Pi theme.schema.json required tokens & loads cleanly`, () => {
			const themePath = fileURLToPath(new URL(`../themes/${name}.json`, import.meta.url));
			const doc = JSON.parse(fs.readFileSync(themePath, "utf8")) as {
				name: string;
				appearance: string;
				vars: Record<string, string>;
				colors: Record<string, string>;
			};

			for (const topReq of schema.required) {
				assert.ok(topReq in doc, `Missing top-level schema field: ${topReq}`);
			}
			assert.equal(doc.name, name);
			assert.equal(doc.appearance, expectedAppearance);

			for (const reqColor of schema.properties.colors.required) {
				assert.ok(reqColor in doc.colors, `Missing required color token in ${name}: ${reqColor}`);
			}
			for (const key of Object.keys(doc.colors)) {
				assert.ok(key in schema.properties.colors.properties, `Unexpected color token in ${name}: ${key}`);
			}

			const loaded = loadOpenCodeTheme(name);
			assert.equal(loaded.name, name);
			assert.equal(loaded.appearance, expectedAppearance);
			assert.ok(Object.keys(loaded.colors).length >= 55);
		});
	}

	for (const [mode, p] of [
		["dark", DARK_PALETTE],
		["light", LIGHT_PALETTE],
	] as const) {
		it(`${mode} palette meets WCAG 2.1 contrast thresholds on all key token pairs`, () => {
			assert.notEqual(p.promptBg, p.bgPanel, `${mode} promptBg must be elevated from bgPanel`);
			const pairs: Array<[string, string, string, number]> = [
				["text / bgBase", p.text, p.bgBase, 4.5],
				["text / bgPanel", p.text, p.bgPanel, 4.5],
				["text / promptBg", p.text, p.promptBg, 4.5],
				["primary / bgBase", p.primary, p.bgBase, 4.5],
				["primary / promptBg", p.primary, p.promptBg, 4.5],
				["secondary / promptBg", p.secondary, p.promptBg, 4.5],
				["accent / bgBase", p.accent, p.bgBase, 4.5],
				["success (mdCode) / bgBase", p.success, p.bgBase, 4.5],
				["error / bgBase", p.error, p.bgBase, 4.5],
				["info / bgBase", p.info, p.bgBase, 4.5],
				["warning / bgBase", p.warning, p.bgBase, 3.0],
				["textMuted / bgBase", p.textMuted, p.bgBase, 3.0],
				["textMuted / bgPanel", p.textMuted, p.bgPanel, 3.0],
				["textMuted / promptBg", p.textMuted, p.promptBg, 3.0],
				["dim / bgBase", p.dim, p.bgBase, 3.0],
				["border / bgBase", p.border, p.bgBase, 3.0],
				["diffAdded / diffAddedBg", p.diffAdded, p.diffAddedBg, 4.5],
				["diffRemoved / diffRemovedBg", p.diffRemoved, p.diffRemovedBg, 4.5],
			];

			for (const [label, fg, bg, minRatio] of pairs) {
				const ratio = contrastRatio(fg, bg);
				assert.ok(
					ratio >= minRatio,
					`${mode} ${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)} < ${minRatio}`,
				);
			}
		});
	}
});
