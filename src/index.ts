import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { OpenCodeEditor } from "./editor.ts";
import { TurnFooterComponent, type TurnFooterData } from "./entry-footer.ts";
import { OpenCodeFooter } from "./footer.ts";
import { OpenCodeHeader } from "./header.ts";
import { StreamDecoratorController } from "./stream-decorator.ts";
import {
	OPENCODE_THEME_PATHS,
	type OpenCodeThemeChoice,
	preferredOpenCodeThemeName,
	resolveOpenCodeThemeAlias,
	syncDefaultOpenCodeTheme,
} from "./theme-sync.ts";
import { resolveToolRenderer } from "./tools.ts";

export const TURN_FOOTER_ENTRY = "pi-opencode-ui:turn-footer";
const FRAME_INTERVAL_MS = 1000 / 30;

function hasUserMessages(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((e) => e.type === "message" && e.message.role === "user");
}

function shortLocation(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;
	if (cwd === home) return "~";
	if (cwd.startsWith(`${home}/`)) return `~${cwd.slice(home.length)}`;
	return cwd;
}

export default function opencodeUI(pi: ExtensionAPI): void {
	let tui: TUI | undefined;
	let header: OpenCodeHeader | undefined;
	let editor: OpenCodeEditor | undefined;
	let footer: OpenCodeFooter | undefined;
	let streamDecorator: StreamDecoratorController | undefined;
	let editorKeys: KeybindingsManager | undefined;
	let pinnedThemeChoice: OpenCodeThemeChoice | undefined;
	let currentBranch = "";
	let turnStartMs: number | undefined;
	let interruptArmed = false;
	let interruptTimer: ReturnType<typeof setTimeout> | undefined;
	let toolFrameTimer: ReturnType<typeof setTimeout> | undefined;

	function requestToolFrame(): void {
		if (toolFrameTimer || !tui) return;
		toolFrameTimer = setTimeout(() => {
			toolFrameTimer = undefined;
			tui?.requestRender();
		}, FRAME_INTERVAL_MS);
		toolFrameTimer.unref();
	}

	function cancelToolFrame(): void {
		if (toolFrameTimer) {
			clearTimeout(toolFrameTimer);
			toolFrameTimer = undefined;
		}
	}

	function disarmInterrupt(): void {
		interruptArmed = false;
		if (interruptTimer) {
			clearTimeout(interruptTimer);
			interruptTimer = undefined;
		}
	}

	function cleanupUi(): void {
		cancelToolFrame();
		disarmInterrupt();
		streamDecorator?.dispose();
		streamDecorator = undefined;
		footer?.dispose();
		footer = undefined;
		header = undefined;
		editor = undefined;
		editorKeys = undefined;
		tui = undefined;
		turnStartMs = undefined;
	}

	pi.on("resources_discover", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		return { themePaths: OPENCODE_THEME_PATHS };
	});

	pi.registerToolRenderer((name, next) =>
		resolveToolRenderer(name, next, () => (header ? currentCtxTheme() : undefined)!, requestToolFrame),
	);

	let latestCtx: ExtensionContext | undefined;
	function currentCtxTheme() {
		return latestCtx!.ui.theme;
	}

	pi.registerEntryRenderer<TurnFooterData>(TURN_FOOTER_ENTRY, (entry, _options, theme) => {
		const data = entry.data ?? { agent: "Build", model: "", durationMs: 0, aborted: false };
		return new TurnFooterComponent(data, () => latestCtx?.ui.theme ?? theme);
	});

	pi.on("session_start", (event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui") return;

		cleanupUi();
		const welcome = (event.reason === "startup" || event.reason === "new") && !hasUserMessages(ctx);
		syncDefaultOpenCodeTheme(pi, ctx, pinnedThemeChoice);

		ctx.ui.setWorkingVisible(false);
		ctx.ui.setWorkingIndicator({ frames: [] });
		ctx.ui.setHiddenThinkingLabel("Thought");

		const locationState = { directory: shortLocation(ctx.cwd), branch: "" };
		const getModelMeta = () => {
			const model = ctx.model;
			const thinking = pi.getThinkingLevel();
			return {
				agent: "Build",
				model: model ? model.name || model.id : "No model",
				provider: model?.provider ?? "",
				variant: thinking !== "off" ? thinking : undefined,
			};
		};

		ctx.ui.setHeader((instance, _theme) => {
			tui = instance;
			streamDecorator?.dispose();
			streamDecorator = new StreamDecoratorController(instance, () => ctx.ui.theme);
			const nextHeader = new OpenCodeHeader(
				instance,
				{
					getTheme: () => ctx.ui.theme,
					location: () => locationState,
					model: () => getModelMeta().model,
					sessionName: () => ctx.sessionManager.getSessionName(),
					beforeRender: () => streamDecorator?.sync(),
				},
				welcome,
			);
			header = nextHeader;
			return nextHeader;
		});

		ctx.ui.setEditorComponent((instance, editorTheme, keybindings) => {
			tui = instance;
			editorKeys = keybindings;
			const nextEditor = new OpenCodeEditor(instance, editorTheme, keybindings, {
				getTheme: () => ctx.ui.theme,
				getModelMeta,
				isWorking: () => turnStartMs !== undefined,
				onInterruptCheck: () => {
					if (turnStartMs !== undefined && !interruptArmed) {
						interruptArmed = true;
						interruptTimer = setTimeout(() => {
							interruptArmed = false;
							tui?.requestRender();
						}, 5000);
						interruptTimer.unref();
						instance.requestRender();
						return true;
					}
					disarmInterrupt();
					return false;
				},
				onTextChanged: (ed) => {
					if (header?.isWelcome && ed.getText().length > 0) {
						header.setWelcome(false);
					}
				},
			});
			editor = nextEditor;
			return nextEditor;
		});

		ctx.ui.setFooter((instance, theme, footerData) => {
			tui = instance;
			footer?.dispose();
			const unsub = footerData.onBranchChange(() => {
				currentBranch = footerData.getGitBranch() ?? "";
				locationState.branch = currentBranch;
				header?.invalidate();
				instance.requestRender();
			});
			currentBranch = footerData.getGitBranch() ?? "";
			locationState.branch = currentBranch;

			// Handle /reload where Pi reapplies host settings after session_start
			let checkedReload = false;
			if (!checkedReload) {
				checkedReload = true;
				queueMicrotask(() => {
					if (tui === instance) {
						syncDefaultOpenCodeTheme(pi, ctx, pinnedThemeChoice);
					}
				});
			}

			const nextFooter = new OpenCodeFooter(instance, footerData, {
				ctx,
				getTheme: () => ctx.ui.theme ?? theme,
				keys: () => editorKeys,
				working: () => turnStartMs !== undefined,
				isShellMode: () => editor?.isShellMode ?? false,
				interruptArmed: () => interruptArmed,
			});
			const origDispose = nextFooter.dispose.bind(nextFooter);
			nextFooter.dispose = () => {
				unsub();
				origDispose();
			};
			footer = nextFooter;
			return nextFooter;
		});
	});

	pi.on("message_start", (event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui") return;
		if (event.message.role === "assistant") {
			streamDecorator?.onMessageStart();
		}
	});

	pi.on("message_update", (event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		streamDecorator?.onMessageUpdate(event.message as AssistantMessage);
	});

	pi.on("message_end", (event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		streamDecorator?.onMessageEnd(event.message as AssistantMessage);
		requestToolFrame();
	});

	pi.on("agent_start", (_event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui") return;
		header?.setWelcome(false);
		turnStartMs ??= performance.now();
		disarmInterrupt();
		tui?.requestRender();
	});

	pi.on("agent_settled", (event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui") return;
		const started = turnStartMs;
		turnStartMs = undefined;
		disarmInterrupt();
		if (started !== undefined) {
			const model = ctx.model;
			pi.appendEntry<TurnFooterData>(TURN_FOOTER_ENTRY, {
				agent: "Build",
				model: model ? model.name || model.id : "No model",
				durationMs: Math.max(0, Math.round(performance.now() - started)),
				aborted: event.aborted,
			});
		}
		footer?.invalidate();
		tui?.requestRender();
	});

	pi.on("session_tree", (_event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode !== "tui") return;
		header?.setWelcome(!hasUserMessages(ctx) && !(editor?.getText().length ?? 0));
		footer?.invalidate();
		tui?.requestRender();
	});

	pi.on("session_compact", (_event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode === "tui") {
			footer?.invalidate();
			tui?.requestRender();
		}
	});

	pi.on("model_select", (_event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode === "tui") {
			footer?.invalidate();
			tui?.requestRender();
		}
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		latestCtx = ctx;
		if (ctx.mode === "tui") {
			tui?.requestRender();
		}
	});

	pi.on("session_shutdown", () => {
		cleanupUi();
		latestCtx = undefined;
	});

	pi.registerCommand("opencode-theme", {
		description: "Switch OpenCode UI theme (auto, dark, or light)",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			if (ctx.mode !== "tui") return;
			const raw = args.trim() || (await ctx.ui.select("OpenCode theme", ["auto", "dark", "light"]));
			if (!raw) return;
			const choice = resolveOpenCodeThemeAlias(raw);
			if (!choice) {
				ctx.ui.notify("Use /opencode-theme auto, dark, or light", "warning");
				return;
			}
			pinnedThemeChoice = choice === "auto" ? undefined : choice;
			if (choice === "auto") {
				ctx.ui.setTheme("system");
				syncDefaultOpenCodeTheme(pi, ctx, undefined);
				ctx.ui.notify(`OpenCode theme: auto (${ctx.ui.theme.appearance})`, "info");
			} else {
				const name = preferredOpenCodeThemeName(choice);
				const result = ctx.ui.setTheme(ctx.ui.getTheme(name) ?? name);
				if (!result.success) {
					ctx.ui.notify(`Failed to set theme ${name}: ${result.error}`, "error");
					return;
				}
				ctx.ui.notify(`OpenCode theme: ${name}`, "info");
			}
			header?.invalidate();
			footer?.invalidate();
			tui?.requestRender();
		},
	});
}
