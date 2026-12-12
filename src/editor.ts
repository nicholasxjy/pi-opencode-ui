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
	outerMargin,
	paintSurfaceLine,
} from "./palette.ts";

const APC_CURSOR_RE = /\x1b_pi:c\x07|\x1b_pi:\/?fc\x07/g;
const BORDER_LINE_RE = /^(?:─+|.* [↑↓] \d+ more .*)$/;
const PROMPT_PLACEHOLDER = 'Ask anything… "Fix a TODO in the codebase"';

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
	onInterruptCheck?: () => boolean;
}

export class OpenCodeEditor extends CustomEditor {
	private getHostTheme: () => Theme;
	private hostKeybindings: KeybindingsManager;
	private getModelMeta: () => ModelMeta;
	private onTextChangedCb?: (editor: OpenCodeEditor) => void;
	private isWorkingCb?: () => boolean;
	private onInterruptCheckCb?: () => boolean;
	private renderedVisibleCount = 1;
	private renderedHasAutocomplete = false;

	constructor(
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
		options: OpenCodeEditorOptions,
	) {
		super(tui, editorTheme, keybindings, { paddingX: 2 });
		this.hostKeybindings = keybindings;
		this.getHostTheme = options.getTheme;
		this.getModelMeta = options.getModelMeta;
		this.onTextChangedCb = options.onTextChanged;
		this.isWorkingCb = options.isWorking;
		this.onInterruptCheckCb = options.onInterruptCheck;
	}

	get isShellMode(): boolean {
		return this.getText().startsWith("!");
	}

	override setText(text: string): void {
		super.setText(text);
		this.onTextChangedCb?.(this);
	}

	override handleInput(data: string): void {
		if (!this.isShowingAutocomplete() && this.hostKeybindings.matches(data, "app.interrupt")) {
			if (this.isShellMode && !this.isWorkingCb?.()) {
				this.setText(this.getText().slice(1));
				return;
			}
			if (this.isWorkingCb?.() && this.onInterruptCheckCb?.()) {
				return;
			}
		}
		super.handleInput(data);
		this.onTextChangedCb?.(this);
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const outerPad = outerMargin(Math.max(4, event.width));
		const cardWidth = Math.max(4, event.width - outerPad * 2);
		const cardInnerWidth = Math.max(1, cardWidth - 1);
		const localX = Math.max(0, event.x - outerPad - 1);
		// Rendered rows before autocomplete:
		// 0: top pad, 1..N: text lines, N+1: metadata top pad, N+2: metadata, N+3: bottom cap
		const autocompleteStart = this.renderedVisibleCount + 4;
		if (this.renderedHasAutocomplete && event.y >= autocompleteStart) {
			return super.handleMouse({
				...event,
				x: Math.max(0, event.x - outerPad),
				y: event.y - 2,
				width: cardInnerWidth,
			});
		}
		return super.handleMouse({
			...event,
			x: localX,
			width: cardInnerWidth,
		});
	}

	override render(width: number): string[] {
		const safeWidth = Math.max(4, width);
		const outerPad = outerMargin(safeWidth);
		const outer = " ".repeat(outerPad);
		const cardWidth = Math.max(4, safeWidth - outerPad * 2);
		const cardInnerWidth = Math.max(1, cardWidth - 1);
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
			? fgAnsiFor(theme, extra?.secondary, "bashMode")
			: fgAnsiFor(theme, extra?.primary, "borderAccent");
		const rail = `${railColor}┃\x1b[39m`;
		const capRail = `${railColor}╹\x1b[39m`;

		const rawLines = super.render(cardInnerWidth);

		// Editor.render() layout:
		// rawLines[0] = top border
		// rawLines[1 .. bottomBorderIdx - 1] = visible editor lines
		// rawLines[bottomBorderIdx] = bottom border
		// rawLines[bottomBorderIdx + 1 ..] = optional autocomplete lines
		let bottomBorderIdx = rawLines.length - 1;
		for (let i = 1; i < rawLines.length; i++) {
			const plain = rawLines[i].replace(/\x1b\[[0-9;]*m/g, "");
			if (BORDER_LINE_RE.test(plain)) {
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
		const topPadContent = topOverflowMatch ? `${" ".repeat(padX)}${theme.fg("muted", topOverflowMatch[0])}` : "";
		result.push(`${outer}${rail}${paintSurfaceLine(topPadContent, promptBgAnsi, cardInnerWidth)}${outer}`);

		// 2. Editor text lines (with OpenCode v2 placeholder when empty)
		const isEmpty = this.getText().length === 0;
		for (let i = 0; i < visibleTextLines.length; i++) {
			let line = visibleTextLines[i];
			if (isEmpty && i === 0) {
				line = injectPlaceholderAfterCursor(
					line,
					PROMPT_PLACEHOLDER,
					theme,
					extra?.textMuted,
					padX,
					cardInnerWidth,
				);
			}
			result.push(`${outer}${rail}${paintSurfaceLine(line, promptBgAnsi, cardInnerWidth)}${outer}`);
		}

		// 3. Breathing row before metadata row (matches prompt/index.tsx paddingTop={1})
		result.push(`${outer}${rail}${paintSurfaceLine("", promptBgAnsi, cardInnerWidth)}${outer}`);

		// 4. PromptMetadataRow inside prompt card
		const metaRow = this.renderMetadataRow(safeWidth, cardInnerWidth, padX, theme, bottomOverflowMatch?.[0]);
		result.push(`${outer}${rail}${paintSurfaceLine(metaRow, promptBgAnsi, cardInnerWidth)}${outer}`);

		// 5. Sleek half-block bottom cap matching OpenCode v2 (`╹▀▀▀▀▀`)
		const capFgHex = promptBgHex ?? (theme.appearance === "light" ? LIGHT_PALETTE.promptBg : DARK_PALETTE.promptBg);
		const capFgAnsi = cachedFgAnsi(capFgHex, colorMode);
		result.push(`${outer}${capRail}${capFgAnsi}${"▀".repeat(cardInnerWidth)}\x1b[39m${outer}`);

		// 6. Autocomplete popup framed with outer margin + per-row left/right `┃` rails
		if (autocompleteLines.length > 0) {
			const rowBgAnsi = bgAnsiFor(theme, extra?.bgElement, "userMessageBg");
			const selectedBgAnsi = bgAnsiFor(theme, extra?.selectedBg, "selectedBg");
			const borderRailAnsi = fgAnsiFor(theme, extra?.border, "border");
			const focusedRailAnsi = fgAnsiFor(theme, extra?.primary, "borderAccent");
			const acInnerWidth = Math.max(1, cardWidth - 2);
			for (const acLine of autocompleteLines) {
				const plain = acLine.replace(/\x1b\[[0-9;]*m/g, "");
				const isSelected = plain.trimStart().startsWith("→");
				const leftRail = `${isSelected ? focusedRailAnsi : borderRailAnsi}┃\x1b[39m`;
				const rightRail = `${borderRailAnsi}┃\x1b[39m`;
				const rowBg = isSelected ? selectedBgAnsi : rowBgAnsi;
				const clipped = truncateToWidth(acLine, acInnerWidth, "");
				result.push(`${outer}${leftRail}${paintSurfaceLine(clipped, rowBg, acInnerWidth)}${rightRail}${outer}`);
			}
		}

		return result;
	}

	private renderMetadataRow(
		terminalWidth: number,
		cardInnerWidth: number,
		padX: number,
		theme: Theme,
		scrollDownHint?: string,
	): string {
		const extra = opencodeExtra(theme);
		const leftPad = " ".repeat(padX);
		const room = Math.max(1, cardInnerWidth - padX * 2);

		if (this.isShellMode) {
			const shellTag = styleText(theme, extra?.secondary, "Shell", false, "bashMode");
			const scrollSuffix = scrollDownHint ? `  ${theme.fg("muted", scrollDownHint)}` : "";
			const combined = scrollSuffix && visibleWidth(`${shellTag}${scrollSuffix}`) <= room
				? `${shellTag}${scrollSuffix}`
				: shellTag;
			return `${leftPad}${truncateToWidth(combined, room, "…")}`;
		}

		const meta = this.getModelMeta();
		const mutedDot = ` ${theme.fg("muted", "·")} `;
		const narrow = terminalWidth < 44;
		const agentText = narrow ? "" : styleText(theme, extra?.primary, meta.agent, false, "accent");
		const modelText = styleText(theme, extra?.text, meta.model, false, "text");
		const providerText = narrow || !meta.provider ? "" : ` ${theme.fg("muted", meta.provider)}`;
		const variantText = meta.variant
			? `${mutedDot}${styleText(theme, extra?.warning, meta.variant, true, "warning")}`
			: "";
		const scrollSuffix = scrollDownHint ? `  ${theme.fg("muted", scrollDownHint)}` : "";

		// Match opencode-v2 metadata.tsx promptMetadataLayout() progressive fallback
		const candidates: string[] = [];
		if (agentText) {
			candidates.push(`${agentText}${mutedDot}${modelText}${providerText}${variantText}${scrollSuffix}`);
			candidates.push(`${agentText}${mutedDot}${modelText}${variantText}${scrollSuffix}`);
		} else {
			candidates.push(`${modelText}${variantText}${scrollSuffix}`);
		}

		for (const candidate of candidates) {
			if (visibleWidth(candidate) <= room) {
				return `${leftPad}${candidate}`;
			}
		}

		// Preserve agent + variant and middle/tail-truncate model name to fit
		const prefix = agentText ? `${agentText}${mutedDot}` : "";
		const suffix = `${variantText}${scrollSuffix}`;
		const modelBudget = Math.max(4, room - visibleWidth(prefix) - visibleWidth(suffix));
		const clippedModel = styleText(
			theme,
			extra?.text,
			truncateToWidth(meta.model, modelBudget, "…").replace(/\s+…$/, "…"),
			false,
			"text",
		);
		const fitted = `${prefix}${clippedModel}${suffix}`;
		if (visibleWidth(fitted) <= room) {
			return `${leftPad}${fitted}`;
		}
		return `${leftPad}${truncateToWidth(`${prefix}${clippedModel}`, room, "…")}`;
	}
}

function styleText(
	theme: Theme,
	hex: string | undefined,
	text: string,
	bold = false,
	fallback: "accent" | "text" | "warning" | "bashMode" = "text",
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

	const clippedPlaceholder = truncateToWidth(placeholder, room, "…").trimEnd();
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
