import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type EditorTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	bgAnsiFor,
	cachedFgAnsi,
	DARK_PALETTE,
	fgAnsiFor,
	LIGHT_PALETTE,
	opencodeExtra,
	paintSurfaceLine,
} from "./palette.ts";

const APC_CURSOR_RE = /\x1b_pi:c\x07|\x1b_pi:\/?fc\x07/g;

export interface ModelMeta {
	agent: string;
	model: string;
	provider: string;
	variant?: string;
}

export interface OpenCodeEditorOptions {
	getTheme: () => Theme;
	getModelMeta: () => ModelMeta;
	onTextChanged?: (editor: OpenCodeEditor) => void;
	isWorking?: () => boolean;
}

export class OpenCodeEditor extends CustomEditor {
	private getHostTheme: () => Theme;
	private getModelMeta: () => ModelMeta;
	private onTextChangedCb?: (editor: OpenCodeEditor) => void;
	private isWorkingCb?: () => boolean;
	private renderedVisibleCount = 1;
	private renderedHasAutocomplete = false;

	constructor(
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
		options: OpenCodeEditorOptions,
	) {
		super(tui, editorTheme, keybindings, { paddingX: 2 });
		this.getHostTheme = options.getTheme;
		this.getModelMeta = options.getModelMeta;
		this.onTextChangedCb = options.onTextChanged;
		this.isWorkingCb = options.isWorking;
	}

	get isShellMode(): boolean {
		const text = this.getText();
		return text.startsWith("!");
	}

	override setText(text: string): void {
		super.setText(text);
		this.onTextChangedCb?.(this);
	}

	override handleInput(data: string): void {
		super.handleInput(data);
		this.onTextChangedCb?.(this);
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const innerWidth = Math.max(1, event.width - 1);
		const autocompleteStart = this.renderedVisibleCount + 3;
		if (this.renderedHasAutocomplete && event.y >= autocompleteStart) {
			return super.handleMouse({
				...event,
				x: Math.max(0, event.x - 1),
				y: event.y - 1,
				width: innerWidth,
			});
		}
		return super.handleMouse({
			...event,
			x: Math.max(0, event.x - 1),
			width: innerWidth,
		});
	}

	override render(width: number): string[] {
		const safeWidth = Math.max(4, width);
		const padX = safeWidth < 44 ? 1 : 2;
		if (this.getPaddingX() !== padX) {
			super.setPaddingX(padX);
		}

		const theme = this.getHostTheme();
		const extra = opencodeExtra(theme);
		const colorMode = theme.getColorMode();
		const promptBgHex = extra?.promptBg;
		const promptBgAnsi = bgAnsiFor(theme, promptBgHex, "userMessageBg");
		const railColor = this.isShellMode
			? fgAnsiFor(theme, extra?.primary, "bashMode")
			: fgAnsiFor(theme, extra?.primary, "borderAccent");
		const rail = `${railColor}┃\x1b[39m`;
		const capRail = `${railColor}╹\x1b[39m`;

		const innerWidth = Math.max(1, safeWidth - 1);
		const rawLines = super.render(innerWidth);

		// Parse Editor.render() structure:
		// rawLines[0] = top border
		// rawLines[1 .. textEnd] = visible editor lines
		// rawLines[textEnd + 1] = bottom border
		// rawLines[textEnd + 2 ..] = optional autocomplete lines
		let bottomBorderIdx = rawLines.length - 1;
		for (let i = 1; i < rawLines.length; i++) {
			const plain = rawLines[i].replace(/\x1b\[[0-9;]*m/g, "");
			if (/^(?:─+|.* [↑↓] \d+ more .*)$/.test(plain)) {
				bottomBorderIdx = i;
				break;
			}
		}

		const visibleTextLines = rawLines.slice(1, bottomBorderIdx);
		this.renderedVisibleCount = visibleTextLines.length;
		const autocompleteLines = rawLines.slice(bottomBorderIdx + 1);
		this.renderedHasAutocomplete = autocompleteLines.length > 0;

		const topPlain = rawLines[0]?.replace(/\x1b\[[0-9;]*m/g, "") ?? "";
		const topOverflowMatch = /↑ \d+ more/.exec(topPlain);
		const bottomPlain = rawLines[bottomBorderIdx]?.replace(/\x1b\[[0-9;]*m/g, "") ?? "";
		const bottomOverflowMatch = /↓ \d+ more/.exec(bottomPlain);

		const result: string[] = [];

		// 1. Top breathing padding row inside prompt card (or scroll hint if scrolled)
		const topPadContent = topOverflowMatch
			? `${" ".repeat(padX)}${theme.fg("muted", topOverflowMatch[0])}`
			: "";
		result.push(`${rail}${paintSurfaceLine(topPadContent, promptBgAnsi, innerWidth)}`);

		// 2. Editor text lines (with placeholder when empty)
		const isEmpty = this.getText().length === 0;
		const placeholderText = this.isShellMode ? "Run a command…" : "Ask anything…";
		for (let i = 0; i < visibleTextLines.length; i++) {
			let line = visibleTextLines[i];
			if (isEmpty && i === 0) {
				line = injectPlaceholderAfterCursor(
					line,
					placeholderText,
					theme,
					extra?.textMuted,
					padX,
					innerWidth,
				);
			}
			result.push(`${rail}${paintSurfaceLine(line, promptBgAnsi, innerWidth)}`);
		}

		// 3. PromptMetadataRow inside prompt card
		const metaRow = this.renderMetadataRow(innerWidth, padX, theme, bottomOverflowMatch?.[0]);
		result.push(`${rail}${paintSurfaceLine(metaRow, promptBgAnsi, innerWidth)}`);

		// 4. Sleek half-block bottom cap matching OpenCode v2 (`╹▀▀▀▀▀`)
		const capFgHex = promptBgHex ?? (theme.appearance === "light" ? LIGHT_PALETTE.promptBg : DARK_PALETTE.promptBg);
		const capFgAnsi = cachedFgAnsi(capFgHex, colorMode);
		result.push(`${capRail}${capFgAnsi}${"▀".repeat(innerWidth)}\x1b[39m`);

		// 5. Autocomplete panel below prompt (if open)
		if (autocompleteLines.length > 0) {
			const menuBgAnsi = bgAnsiFor(theme, extra?.bgElement, "selectedBg");
			for (const acLine of autocompleteLines) {
				result.push(paintSurfaceLine(acLine, menuBgAnsi, safeWidth));
			}
		}

		return result;
	}

	private renderMetadataRow(
		innerWidth: number,
		padX: number,
		theme: Theme,
		scrollDownHint?: string,
	): string {
		const extra = opencodeExtra(theme);
		const leftPad = " ".repeat(padX);
		const room = Math.max(1, innerWidth - padX * 2);

		if (this.isShellMode) {
			const shellTag = extra
				? styleText(theme, extra.primary, "Shell", true)
				: theme.bold(theme.fg("bashMode", "Shell"));
			const hint = theme.fg("muted", " · command mode");
			const combined = visibleWidth(shellTag + hint) <= room ? shellTag + hint : shellTag;
			return `${leftPad}${truncateToWidth(combined, room, "…")}`;
		}

		const meta = this.getModelMeta();
		const mutedDot = ` ${theme.fg("muted", "·")} `;
		const agentText = styleText(theme, extra?.primary, meta.agent, false, "accent");
		const modelText = styleText(theme, extra?.text, meta.model, false, "text");
		const providerText = meta.provider ? ` ${theme.fg("muted", meta.provider)}` : "";
		const variantText = meta.variant
			? `${mutedDot}${styleText(theme, extra?.warning, meta.variant, true, "warning")}`
			: "";
		const scrollSuffix = scrollDownHint ? `  ${theme.fg("muted", scrollDownHint)}` : "";

		// Progressive responsive fallback matching opencode-v2 metadata.tsx
		const candidates = [
			`${agentText}${mutedDot}${modelText}${providerText}${variantText}${scrollSuffix}`,
			`${agentText}${mutedDot}${modelText}${variantText}${scrollSuffix}`,
			`${modelText}${variantText}${scrollSuffix}`,
			`${modelText}`,
		];

		for (const candidate of candidates) {
			if (visibleWidth(candidate) <= room) {
				return `${leftPad}${candidate}`;
			}
		}
		return `${leftPad}${truncateToWidth(modelText, room, "…")}`;
	}
}

function styleText(
	theme: Theme,
	hex: string | undefined,
	text: string,
	bold = false,
	fallback: "accent" | "text" | "warning" = "text",
): string {
	const colored = hex ? `${cachedFgAnsi(hex, theme.getColorMode())}${text}\x1b[39m` : theme.fg(fallback, text);
	return bold ? theme.bold(colored) : colored;
}

function injectPlaceholderAfterCursor(
	line: string,
	placeholder: string,
	theme: Theme,
	mutedHex: string | undefined,
	padX: number,
	innerWidth: number,
): string {
	const stripped = line.replace(APC_CURSOR_RE, "");
	const hasCursor = line.length !== stripped.length || line.includes("\x1b_pi:fc\x07");
	const room = Math.max(0, innerWidth - padX * 2 - (hasCursor ? 1 : 0));
	if (room < 4) return line;

	const clippedPlaceholder = truncateToWidth(placeholder, room, "…");
	const styled = mutedHex
		? `${cachedFgAnsi(mutedHex, theme.getColorMode())}${clippedPlaceholder}\x1b[39m`
		: theme.fg("muted", clippedPlaceholder);

	// Insert styled placeholder right after FAKE_CURSOR_END if present; otherwise after leading padX spaces.
	const fcEnd = "\x1b_pi:/fc\x07";
	const fcEndIdx = line.indexOf(fcEnd);
	if (fcEndIdx !== -1) {
		const before = line.slice(0, fcEndIdx + fcEnd.length);
		return truncateToWidth(`${before}${styled}`, innerWidth, "");
	}
	return truncateToWidth(`${" ".repeat(padX)}${styled}`, innerWidth, "");
}
