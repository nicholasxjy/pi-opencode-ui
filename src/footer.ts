import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	KeybindingsManager,
	ReadonlyFooterDataProvider,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { cachedFgAnsi, opencodeExtra, outerMargin, themeCacheKey } from "./palette.ts";
import { KNIGHT_RIDER_FRAME_COUNT, renderKnightRiderFrame } from "./spinner.ts";

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
});

export function formatCwd(cwd: string, home: string | undefined): string {
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	if (rel === "") return "~";
	if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
		return `~${sep}${rel}`;
	}
	return cwd;
}

/**
 * Matches OpenCode v2 `Locale.number` (`packages/tui/src/util/locale.ts`):
 * - `< 1000` -> exact integer
 * - `>= 1000 && < 999950` -> `48.2K`
 * - `>= 999950` -> `1.2M`
 */
export function formatTokens(count: number): string {
	if (count >= 999_950) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1000) return `${(count / 1000).toFixed(1)}K`;
	return String(count);
}

export function formatCost(cost: number): string {
	if (cost > 0 && cost < 0.005) return `$${cost.toFixed(3)}`;
	return USD_FORMATTER.format(cost);
}

function middleTruncate(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text;
	if (maxWidth <= 3) return truncateToWidth(text, maxWidth, "");
	const half = Math.floor((maxWidth - 1) / 2);
	const head = truncateToWidth(text, half, "");
	const tailChars = Array.from(text);
	let tail = "";
	let tailWidth = 0;
	const budget = maxWidth - visibleWidth(head) - 1;
	for (let i = tailChars.length - 1; i >= 0; i--) {
		const ch = tailChars[i];
		const w = visibleWidth(ch);
		if (tailWidth + w > budget) break;
		tail = ch + tail;
		tailWidth += w;
	}
	return `${head}…${tail}`;
}

interface CachedTotals {
	sessionId: string;
	leafId: string | null;
	entryCount: number;
	cost: number;
}

export interface OpenCodeFooterOptions {
	ctx: ExtensionContext;
	getTheme: () => Theme;
	keys: () => KeybindingsManager | undefined;
	working: () => boolean;
	isShellMode: () => boolean;
	interruptArmed: () => boolean;
}

export class OpenCodeFooter implements Component {
	private tui: TUI;
	private footerData: ReadonlyFooterDataProvider;
	private options: OpenCodeFooterOptions;
	private unsubscribeBranch: () => void;
	private spinnerTimer?: ReturnType<typeof setInterval>;
	private spinnerFrame = 0;
	private cachedTotals?: CachedTotals;
	private renderCache?: {
		width: number;
		themeKey: string;
		stateKey: string;
		lines: readonly string[];
	};

	constructor(tui: TUI, footerData: ReadonlyFooterDataProvider, options: OpenCodeFooterOptions) {
		this.tui = tui;
		this.footerData = footerData;
		this.options = options;
		this.unsubscribeBranch = footerData.onBranchChange(() => {
			this.renderCache = undefined;
			this.tui.requestRender();
		});
	}

	dispose(): void {
		this.unsubscribeBranch();
		if (this.spinnerTimer) {
			clearInterval(this.spinnerTimer);
			this.spinnerTimer = undefined;
		}
	}

	invalidate(): void {
		this.renderCache = undefined;
	}

	private syncSpinner(working: boolean): void {
		if (working && !this.spinnerTimer) {
			this.spinnerTimer = setInterval(() => {
				this.spinnerFrame = (this.spinnerFrame + 1) % KNIGHT_RIDER_FRAME_COUNT;
				this.tui.requestRender();
			}, 50);
			this.spinnerTimer.unref();
		} else if (!working && this.spinnerTimer) {
			clearInterval(this.spinnerTimer);
			this.spinnerTimer = undefined;
			this.spinnerFrame = 0;
		}
	}

	/**
	 * Compute cumulative session cost from append-only session entries, cached by
	 * (sessionId, leafId, entryCount) so render() never scans history redundantly.
	 */
	private getSessionCost(): number {
		const sm = this.options.ctx.sessionManager;
		const sessionId = sm.getSessionId();
		const leafId = sm.getLeafId();
		const entries = sm.getEntries();
		const entryCount = entries.length;
		const cached = this.cachedTotals;
		if (cached && cached.sessionId === sessionId && cached.leafId === leafId && cached.entryCount === entryCount) {
			return cached.cost;
		}

		let cost = 0;
		for (const entry of entries) {
			if (entry.type === "usage") {
				cost += entry.usage.cost.total;
			} else if (entry.type === "message" && entry.message.role === "assistant") {
				cost += (entry.message as AssistantMessage).usage.cost.total;
			} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
				cost += entry.message.usage.cost.total;
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				cost += entry.usage.cost.total;
			}
		}
		this.cachedTotals = { sessionId, leafId, entryCount, cost };
		return cost;
	}

	render(width: number): readonly string[] {
		const safeWidth = Math.max(1, width);
		const theme = this.options.getTheme();
		const working = this.options.working();
		this.syncSpinner(working);

		const shellMode = this.options.isShellMode();
		const armed = this.options.interruptArmed();
		const branch = this.footerData.getGitBranch() ?? "";
		const cost = this.getSessionCost();
		const usage = this.options.ctx.getContextUsage();
		const tokens = usage?.tokens ?? null;
		const percent = usage?.percent ?? null;
		const extStatuses = this.footerData.getExtensionStatuses();
		const extKey = Array.from(extStatuses.entries())
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => `${k}=${v}`)
			.join("|");
		const themeKey = themeCacheKey(theme);
		const frameIdx = working ? this.spinnerFrame : -1;
		const stateKey = `${working}:${frameIdx}:${shellMode}:${armed}:${branch}:${cost.toFixed(4)}:${tokens}:${percent}:${extKey}`;

		if (
			this.renderCache &&
			this.renderCache.width === safeWidth &&
			this.renderCache.themeKey === themeKey &&
			this.renderCache.stateKey === stateKey
		) {
			return this.renderCache.lines;
		}

		const lines = this.buildLines(safeWidth, theme, {
			working,
			shellMode,
			armed,
			branch,
			cost,
			tokens,
			percent,
			extStatuses,
		});
		this.renderCache = { width: safeWidth, themeKey, stateKey, lines };
		return lines;
	}

	private buildLines(
		width: number,
		theme: Theme,
		state: {
			working: boolean;
			shellMode: boolean;
			armed: boolean;
			branch: string;
			cost: number;
			tokens: number | null;
			percent: number | null;
			extStatuses: ReadonlyMap<string, string>;
		},
	): readonly string[] {
		const extra = opencodeExtra(theme);
		const colorMode = theme.getColorMode();
		const outerPad = outerMargin(width);
		const outer = " ".repeat(outerPad);
		const innerWidth = Math.max(1, width - outerPad * 2);

		const muted = (s: string) =>
			extra ? `${cachedFgAnsi(extra.textMuted, colorMode)}${s}\x1b[39m` : theme.fg("muted", s);
		const baseText = (s: string) =>
			extra ? `${cachedFgAnsi(extra.text, colorMode)}${s}\x1b[39m` : theme.fg("text", s);

		// Build right-side status segments according to OpenCode v2 & priority:
		// Context tokens/% > Cost > Key hints > Git branch
		const contextText = formatContextPart(state.tokens, state.percent, theme);
		const costText = state.cost > 0 ? muted(formatCost(state.cost)) : undefined;
		const keyHintText = buildShortcutHint(this.options.keys(), baseText, muted);

		let rightCandidates: string[] = [];
		if (state.shellMode) {
			const label = width < 44 ? "shell" : "exit shell mode";
			rightCandidates = [`${baseText("esc")} ${muted(label)}`];
		} else if (state.armed && width < 80) {
			// Match prompt/index.tsx: showDetails = store.interrupt === 0 || dimensions().width >= 80
			rightCandidates = [];
		} else {
			const usageParts = [contextText, costText].filter(Boolean) as string[];
			const usageText = usageParts.join(muted(" · "));
			if (usageText) {
				if (keyHintText) rightCandidates.push(`${usageText}  ${keyHintText}`);
				rightCandidates.push(usageText);
				if (contextText && costText) rightCandidates.push(contextText);
			} else if (width >= 44 && keyHintText) {
				rightCandidates.push(keyHintText);
			}
		}

		// Build left-side candidates
		let leftText = "";
		let leftTextNoBranch = "";
		if (state.working) {
			const spinner = renderKnightRiderFrame(this.spinnerFrame, theme);
			const hint = state.armed
				? extra
					? `${cachedFgAnsi(extra.warning, colorMode)}esc again to interrupt\x1b[39m`
					: theme.fg("warning", "esc again to interrupt")
				: `${baseText("esc")} ${muted("interrupt")}`;
			leftText = ` ${spinner} ${hint}`;
			leftTextNoBranch = leftText;
		} else {
			const cwd = formatCwd(this.options.ctx.cwd, process.env.HOME || process.env.USERPROFILE);
			leftTextNoBranch = muted(cwd);
			leftText = state.branch ? muted(`${cwd}:${state.branch}`) : leftTextNoBranch;
		}

		let innerLine = "";
		let matched = false;
		if (rightCandidates.length === 0) {
			const lw = visibleWidth(leftText);
			innerLine =
				lw <= innerWidth
					? leftText
					: visibleWidth(leftTextNoBranch) <= innerWidth
						? leftTextNoBranch
						: muted(middleTruncate(stripAnsiForTruncate(leftTextNoBranch), innerWidth));
			matched = true;
		} else {
			for (const right of rightCandidates) {
				for (const left of [leftText, leftTextNoBranch]) {
					const lw = visibleWidth(left);
					const rw = visibleWidth(right);
					if (lw + 2 + rw <= innerWidth) {
						innerLine = `${left}${" ".repeat(innerWidth - lw - rw)}${right}`;
						matched = true;
						break;
					}
				}
				if (matched) break;
			}
		}

		if (!matched) {
			const topRight = rightCandidates.at(-1) ?? "";
			const rw = visibleWidth(topRight);
			if (topRight && rw + 4 <= innerWidth) {
				const maxLeft = innerWidth - rw - 2;
				const plainLeft = stripAnsiForTruncate(leftTextNoBranch);
				const clippedLeft = muted(middleTruncate(plainLeft, maxLeft));
				const pad = " ".repeat(Math.max(2, innerWidth - visibleWidth(clippedLeft) - rw));
				innerLine = truncateToWidth(`${clippedLeft}${pad}${topRight}`, innerWidth, "");
			} else {
				innerLine = truncateToWidth(topRight || leftTextNoBranch, innerWidth, "…");
			}
		}

		const line1 = `${outer}${innerLine}`;
		const out = [visibleWidth(line1) <= width ? line1 : truncateToWidth(line1, width, "")];

		if (state.extStatuses.size > 0) {
			const statusLine = Array.from(state.extStatuses.entries())
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([, val]) => val.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
				.filter(Boolean)
				.join("  ");
			if (statusLine) {
				out.push(`${outer}${truncateToWidth(muted(statusLine), innerWidth, "…")}`);
			}
		}
		return out;
	}
}

function formatContextPart(tokens: number | null, percent: number | null, theme: Theme): string | undefined {
	if (tokens === null && percent === null) return undefined;
	const parts: string[] = [];
	if (tokens !== null) parts.push(formatTokens(tokens));
	if (percent !== null) parts.push(`(${Math.round(percent)}%)`);
	const label = parts.join(" ");
	if (percent !== null && percent >= 90) return theme.fg("error", label);
	if (percent !== null && percent >= 70) return theme.fg("warning", label);
	return theme.fg("muted", label);
}

function buildShortcutHint(
	keys: KeybindingsManager | undefined,
	baseText: (s: string) => string,
	muted: (s: string) => string,
): string | undefined {
	if (!keys) return `${baseText("ctrl+l")} ${muted("model")}  ${baseText("ctrl+o")} ${muted("tools")}`;
	const modelKey = keys.getKeys("app.model.select")[0];
	const toolsKey = keys.getKeys("app.tools.expand")[0];
	const parts: string[] = [];
	if (modelKey) parts.push(`${baseText(modelKey)} ${muted("model")}`);
	if (toolsKey) parts.push(`${baseText(toolsKey)} ${muted("tools")}`);
	return parts.length > 0 ? parts.join("  ") : undefined;
}

function stripAnsiForTruncate(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}
