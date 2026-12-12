import type { Theme } from "@earendil-works/pi-coding-agent";
import { mixColors, parseColor, type TerminalColorMode } from "@earendil-works/pi-tui";
import { cachedFgAnsi, DARK_PALETTE, LIGHT_PALETTE, opencodeExtra, themeCacheKey } from "./palette.ts";

const SCANNER_WIDTH = 8;
const HOLD_START = 30;
const HOLD_END = 9;
const TRAIL_STEPS = 6;
const INACTIVE_FACTOR = 0.6;
const MIN_ALPHA = 0.3;

export const KNIGHT_RIDER_FRAME_COUNT = SCANNER_WIDTH + HOLD_END + (SCANNER_WIDTH - 1) + HOLD_START;

interface ScannerState {
	activePosition: number;
	isHolding: boolean;
	holdProgress: number;
	holdTotal: number;
	movementProgress: number;
	movementTotal: number;
	isMovingForward: boolean;
}

const frameSetCache = new Map<string, readonly string[]>();

function getScannerState(frameIndex: number): ScannerState {
	const forwardFrames = SCANNER_WIDTH;
	const backwardFrames = SCANNER_WIDTH - 1;
	if (frameIndex < forwardFrames) {
		return {
			activePosition: frameIndex,
			isHolding: false,
			holdProgress: 0,
			holdTotal: 0,
			movementProgress: frameIndex,
			movementTotal: forwardFrames,
			isMovingForward: true,
		};
	}
	if (frameIndex < forwardFrames + HOLD_END) {
		return {
			activePosition: SCANNER_WIDTH - 1,
			isHolding: true,
			holdProgress: frameIndex - forwardFrames,
			holdTotal: HOLD_END,
			movementProgress: 0,
			movementTotal: 0,
			isMovingForward: true,
		};
	}
	if (frameIndex < forwardFrames + HOLD_END + backwardFrames) {
		const backwardIndex = frameIndex - forwardFrames - HOLD_END;
		return {
			activePosition: SCANNER_WIDTH - 2 - backwardIndex,
			isHolding: false,
			holdProgress: 0,
			holdTotal: 0,
			movementProgress: backwardIndex,
			movementTotal: backwardFrames,
			isMovingForward: false,
		};
	}
	return {
		activePosition: 0,
		isHolding: true,
		holdProgress: frameIndex - forwardFrames - HOLD_END - backwardFrames,
		holdTotal: HOLD_START,
		movementProgress: 0,
		movementTotal: 0,
		isMovingForward: false,
	};
}

function calculateColorIndex(charIndex: number, state: ScannerState): number {
	const directionalDistance = state.isMovingForward
		? state.activePosition - charIndex
		: charIndex - state.activePosition;
	if (state.isHolding) {
		return directionalDistance + state.holdProgress;
	}
	if (directionalDistance > 0 && directionalDistance < TRAIL_STEPS) {
		return directionalDistance;
	}
	if (directionalDistance === 0) {
		return 0;
	}
	return -1;
}

function rgbToHex(r: number, g: number, b: number): string {
	const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
	return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function blendHex(bgHex: string, fgHex: string, alpha: number, brightness = 1): string {
	const bg = parseColor(bgHex);
	const fg = parseColor(fgHex);
	if (bg.kind !== "rgb" || fg.kind !== "rgb") return fgHex;
	const brightened = {
		kind: "rgb" as const,
		r: Math.min(255, fg.r * brightness),
		g: Math.min(255, fg.g * brightness),
		b: Math.min(255, fg.b * brightness),
	};
	const mixed = mixColors(bg, brightened, Math.max(0, Math.min(1, alpha)));
	return mixed.kind === "rgb" ? rgbToHex(mixed.r, mixed.g, mixed.b) : fgHex;
}

function buildFrameSet(primaryHex: string, bgBaseHex: string, mode: TerminalColorMode): readonly string[] {
	const trailFgAnsi: string[] = [];
	for (let i = 0; i < TRAIL_STEPS; i++) {
		const alpha = i === 0 ? 1.0 : i === 1 ? 0.9 : Math.pow(0.65, i - 1);
		const brightness = i === 1 ? 1.15 : 1.0;
		trailFgAnsi.push(cachedFgAnsi(blendHex(bgBaseHex, primaryHex, alpha, brightness), mode));
	}

	const frames: string[] = [];
	for (let frameIndex = 0; frameIndex < KNIGHT_RIDER_FRAME_COUNT; frameIndex++) {
		const state = getScannerState(frameIndex);
		let fadeFactor = 1.0;
		if (state.isHolding && state.holdTotal > 0) {
			const progress = Math.min(state.holdProgress / state.holdTotal, 1);
			fadeFactor = Math.max(MIN_ALPHA, 1 - progress * (1 - MIN_ALPHA));
		} else if (!state.isHolding && state.movementTotal > 0) {
			const progress = Math.min(state.movementProgress / Math.max(1, state.movementTotal - 1), 1);
			fadeFactor = MIN_ALPHA + progress * (1 - MIN_ALPHA);
		}
		const inactiveAnsi = cachedFgAnsi(blendHex(bgBaseHex, primaryHex, INACTIVE_FACTOR * fadeFactor), mode);

		let out = "";
		let lastAnsi = "";
		for (let charIndex = 0; charIndex < SCANNER_WIDTH; charIndex++) {
			const trailIdx = calculateColorIndex(charIndex, state);
			const active = trailIdx >= 0 && trailIdx < TRAIL_STEPS;
			const ansi = active ? trailFgAnsi[trailIdx] : inactiveAnsi;
			const glyph = active ? "■" : "⬝";
			if (ansi !== lastAnsi) {
				out += ansi;
				lastAnsi = ansi;
			}
			out += glyph;
		}
		frames.push(`${out}\x1b[39m`);
	}
	return frames;
}

/**
 * Renders one frame of OpenCode v2's 8-cell Knight Rider block scanner (`■`/`⬝`).
 * Pre-renders and caches all 54 ANSI frames per `(theme, appearance, colorMode)`.
 */
export function renderKnightRiderFrame(frameIndex: number, theme: Theme): string {
	const key = themeCacheKey(theme);
	let frames = frameSetCache.get(key);
	if (!frames) {
		const extra = opencodeExtra(theme);
		const fallback = theme.appearance === "light" ? LIGHT_PALETTE : DARK_PALETTE;
		frames = buildFrameSet(
			extra?.primary ?? fallback.primary,
			extra?.bgBase ?? fallback.bgBase,
			theme.getColorMode(),
		);
		frameSetCache.set(key, frames);
	}
	const idx = ((frameIndex % KNIGHT_RIDER_FRAME_COUNT) + KNIGHT_RIDER_FRAME_COUNT) % KNIGHT_RIDER_FRAME_COUNT;
	return frames[idx];
}
