import { hasNoToolsFlag } from "../src/cli-flags.ts";
import { loadConfig, resolveConfigPath, type AutoRenameMode, type OmpRexConfig } from "../src/config.ts";
import {
	PANES_ENTRY_TYPE,
	createPaneRegistry,
	extractLatestPersistedPanes,
	refreshPaneMetadata,
} from "../src/pane-registry.ts";
import { createPaneWatcher } from "../src/pane-watcher.ts";
import { getRexArgumentCompletions, runRexCommand } from "../src/rex-commands.ts";
import {
	appendRexContext,
	type RexSiblingPaneSummary,
	type RexWorkspaceTopology,
} from "../src/rex-context.ts";
import { renderOmpLua, writeOmpLuaFile } from "../src/rex-lua.ts";
import { createRexPaneTool, type RexPaneToolDefinition } from "../src/rex-pane-tool.ts";
import {
	formatRexStatusBar,
	renderPaneEventCard,
	type RexUiComponent,
	type RexUiTheme,
} from "../src/rex-ui.ts";
import {
	REX_TERMINAL_CREATOR,
	asRecord,
	createRexClient,
	isValidRexBlock,
	resolveOmpBinPath,
	sanitizeRexLabel,
	type RexBlockInfo,
	type RexProcessPort,
	type RexSimpleResult,
} from "../src/rex.ts";

export interface OmpExtensionContext {
	hasUI?: boolean;
	cwd?: string;
	sessionManager?: {
		getBranch?: () => readonly unknown[];
		getEntries?: () => readonly unknown[];
		getSessionName?: () => string | undefined;
	};
	ui?: {
		notify?: (message: string, level: "info" | "warning" | "error") => void;
		setStatus?: (key: string, text: string | undefined) => void;
		select?: (title: string, options: string[]) => Promise<string | undefined>;
		theme?: RexUiTheme;
	};
}

export interface OmpCustomMessage {
	readonly customType: string;
	readonly content: string;
	readonly display?: boolean;
	readonly attribution?: "user" | "agent";
	readonly details?: unknown;
}

export interface OmpSendMessageOptions {
	readonly deliverAs?: "steer" | "followUp" | "nextTurn";
	readonly triggerTurn?: boolean;
}

export interface OmpExtensionApi {
	on: (event: string, handler: (event: unknown, ctx: OmpExtensionContext) => unknown) => void;
	registerCommand: (
		name: string,
		definition: {
			description: string;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
			handler: (rawArgs: string, ctx: OmpExtensionContext) => Promise<void> | void;
		},
	) => void;
	registerTool?: (tool: RexPaneToolDefinition) => void;
	appendEntry?: (customType: string, data: unknown) => void;
	sendMessage?: (message: OmpCustomMessage, options?: OmpSendMessageOptions) => void;
	registerMessageRenderer?: (
		customType: string,
		renderer: (
			message: OmpCustomMessage,
			options: { readonly expanded?: boolean } | undefined,
			theme: RexUiTheme,
		) => RexUiComponent | undefined,
	) => void;
	getSessionName?: () => string | undefined;
}

export interface ExtensionOptions {
	readonly config?: OmpRexConfig;
	readonly configWarning?: string;
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir?: string;
	readonly execPath?: string;
	readonly pid?: number;
	readonly argv?: readonly string[];
	readonly rexProcess?: RexProcessPort;
	readonly nowMs?: () => number;
}

const SHUTDOWN_CLOSE_TIMEOUT_MS = 1500;
const RECONCILE_EVENTS = [
	"session_start",
	"session_switch",
	"session_tree",
	"session_branch",
	"session_clear",
] as const;

export function createOmpRexExtension(options: ExtensionOptions = {}): (pi: OmpExtensionApi) => void {
	const env = options.env ?? process.env;
	const loaded = options.config
		? { config: options.config, warning: options.configWarning }
		: loadConfig(resolveConfigPath(env, options.homeDir));
	const rexBlock = isValidRexBlock(env.REX_BLOCK) ? env.REX_BLOCK : null;
	const noTools = hasNoToolsFlag(options.argv ?? process.argv);
	const ownerPid = options.pid ?? process.pid;
	const nowMs = options.nowMs ?? (() => Date.now());
	const rex = createRexClient({
		processPort: options.rexProcess,
		env,
		homeDir: options.homeDir,
		execPath: options.execPath,
	});
	const ompBinPath = resolveOmpBinPath(options.execPath ?? process.execPath);

	return function extension(pi: OmpExtensionApi): void {
		const registry = createPaneRegistry(rexBlock ?? undefined);
		let cachedSessionId: string | null = null;
		let resolvingSession: Promise<string | null> | null = null;
		let reconcileGeneration = 0;
		let reconcileAbort: AbortController | null = null;
		let workspaceTopology: {
			sessionLabel?: string;
			windowCount?: number;
			siblingPanes: readonly RexSiblingPaneSummary[];
		} = { siblingPanes: [] };
		let lastAppliedRename: string | null = null;
		let sessionRenameEpoch = 0;
		let renameQueue: Promise<void> = Promise.resolve();
		const shutdownAbort = new AbortController();
		let latestNotify: ((message: string, level: "info" | "warning" | "error") => void) | null =
			null;
		let latestUi: OmpExtensionContext["ui"] | null = null;

		function rememberUi(ctx: OmpExtensionContext | undefined): void {
			if (ctx?.ui?.notify) {
				latestNotify = ctx.ui.notify;
			}
			if (ctx?.hasUI && ctx.ui) {
				latestUi = ctx.ui;
			}
		}

		function refreshStatusBar(): void {
			const ui = latestUi;
			if (!ui?.setStatus) return;
			try {
				if (shutdownAbort.signal.aborted || !loaded.config.statusBar || !rexBlock) {
					ui.setStatus("omp-rex", undefined);
					return;
				}
				ui.setStatus("omp-rex", formatRexStatusBar(registry.list(), watcher.status(), ui.theme));
			} catch {
				// Status bar rendering is cosmetic; never disrupt registry or watcher flows.
			}
		}

		function notifyUi(message: string, level: "info" | "warning" | "error"): void {
			latestNotify?.(message, level);
		}

		function updateSiblingTopology(blocks: readonly RexBlockInfo[]): void {
			workspaceTopology = {
				...workspaceTopology,
				siblingPanes: blocks
					.filter((b) => b.blockId !== rexBlock && b.creatorName === REX_TERMINAL_CREATOR)
					.map((b) => ({ blockId: b.blockId, label: b.label })),
			};
		}

		function pruneSiblingTopology(blockIds: readonly string[]): void {
			if (blockIds.length === 0 || workspaceTopology.siblingPanes.length === 0) return;
			const closedSet = new Set(blockIds);
			const next = workspaceTopology.siblingPanes.filter((p) => !closedSet.has(p.blockId));
			if (next.length !== workspaceTopology.siblingPanes.length) {
				workspaceTopology = { ...workspaceTopology, siblingPanes: next };
			}
		}

		function getTopologyForContext(): RexWorkspaceTopology | undefined {
			if (
				workspaceTopology.sessionLabel === undefined &&
				workspaceTopology.windowCount === undefined &&
				workspaceTopology.siblingPanes.length === 0
			) {
				return undefined;
			}
			return workspaceTopology;
		}

		function persistPanes(): void {
			if (!cachedSessionId) return;
			try {
				pi.appendEntry?.(PANES_ENTRY_TYPE, registry.toPersistedEntry(cachedSessionId));
			} catch {
				// Best-effort persistence (may be unavailable outside active session).
			}
		}

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: loaded.config.wakeCooldownMs,
			nowMs,
			notify: notifyUi,
			wake(payload) {
				try {
					pi.sendMessage?.(
						{
							customType: "omp-rex:pane-event",
							content: payload.content,
							details: payload.details,
							display: true,
							attribution: "agent",
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
				} catch {
					// Best-effort wake delivery.
				}
			},
			onStateChanged: refreshStatusBar,
			persist: persistPanes,
			onBlocksClosed: pruneSiblingTopology,
			onSessionBlocksListed: updateSiblingTopology,
		});

		async function resolveSessionId(): Promise<string | null> {
			if (!rexBlock) return null;
			if (cachedSessionId) return cachedSessionId;
			if (!resolvingSession) {
				resolvingSession = rex
					.inspectBlock(rexBlock)
					.then((res) => {
						if (res.ok) {
							cachedSessionId = res.sessionId;
							watcher.setSessionId(res.sessionId);
							return res.sessionId;
						}
						return null;
					})
					.finally(() => {
						resolvingSession = null;
					});
			}
			return resolvingSession;
		}

		async function runSyncAutoRename(
			ctx: OmpExtensionContext,
			mode: Exclude<AutoRenameMode, "off">,
			activeRexBlock: string,
		): Promise<void> {
			if (shutdownAbort.signal.aborted) return;
			try {
				const rawName = ctx.sessionManager?.getSessionName?.() ?? pi.getSessionName?.();
				if (!rawName) return;
				const label = sanitizeRexLabel(rawName);
				if (!label) return;

				let key: string;
				let runRename: (signal: AbortSignal) => Promise<RexSimpleResult>;
				if (mode === "block") {
					key = `block:${activeRexBlock}:${label}`;
					runRename = (signal) => rex.renameBlock(activeRexBlock, label, signal);
				} else {
					const sessionId = await resolveSessionId();
					if (shutdownAbort.signal.aborted || !sessionId) return;
					key = `session:${sessionId}:${label}`;
					runRename = (signal) => rex.renameSession(sessionId, label, signal);
				}

				if (lastAppliedRename === key) return;
				const res = await runRename(shutdownAbort.signal);
				if (res.ok && !shutdownAbort.signal.aborted) {
					lastAppliedRename = key;
					if (mode === "session") {
						sessionRenameEpoch++;
						workspaceTopology = { ...workspaceTopology, sessionLabel: label };
					}
				}
			} catch {
				// Best-effort auto-rename; never fail lifecycle hooks or fire-and-forget syncs.
			}
		}

		function syncAutoRename(ctx: OmpExtensionContext | undefined): Promise<void> {
			const mode = loaded.config.autoRename;
			if (!ctx?.hasUI || shutdownAbort.signal.aborted || mode === "off" || !rexBlock) {
				return Promise.resolve();
			}
			const task = () => runSyncAutoRename(ctx, mode, rexBlock);
			renameQueue = renameQueue.then(task, task);
			return renameQueue;
		}

		function onRegistryChanged(): void {
			persistPanes();
			watcher.sync();
			refreshStatusBar();
		}

		async function reconcileSession(ctx: OmpExtensionContext): Promise<void> {
			const generation = ++reconcileGeneration;
			reconcileAbort?.abort();
			const abortController = new AbortController();
			reconcileAbort = abortController;
			rememberUi(ctx);
			watcher.resetSession();
			registry.clear();
			refreshStatusBar();
			if (!rexBlock) return;

			const sessionId = await resolveSessionId();
			if (generation !== reconcileGeneration || !sessionId) return;

			const entries =
				ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
			const persisted = extractLatestPersistedPanes(entries, sessionId);

			const renameEpochBeforeInspect = sessionRenameEpoch;
			const [sessionInfo, listed] = await Promise.all([
				rex.inspectSession(sessionId, abortController.signal),
				rex.listBlocks(sessionId, abortController.signal),
			]);
			if (generation !== reconcileGeneration) return;

			if (sessionInfo.ok) {
				workspaceTopology = {
					...workspaceTopology,
					...(sessionRenameEpoch === renameEpochBeforeInspect
						? { sessionLabel: sessionInfo.label || undefined }
						: {}),
					windowCount: sessionInfo.windowCount,
				};
			}

			if (listed.ok) {
				updateSiblingTopology(listed.blocks);
				if (persisted) {
					const result = registry.reconcileFromPersisted(persisted, listed.blocks, {
						preserveExisting: true,
					});
					await Promise.all(
						result.restored.map((blockId) =>
							refreshPaneMetadata(rex, registry, blockId, nowMs(), abortController.signal),
						),
					);
					if (generation !== reconcileGeneration) return;

					if (result.pruned.length > 0) {
						persistPanes();
					}
				}
			}

			watcher.sync();
			refreshStatusBar();
			await syncAutoRename(ctx);
		}

		for (const eventName of RECONCILE_EVENTS) {
			pi.on(eventName, async (_event, ctx) => {
				await reconcileSession(ctx);
			});
		}

		pi.on("agent_end", async (_event, ctx) => {
			rememberUi(ctx);
			refreshStatusBar();
			await syncAutoRename(ctx);
		});

		pi.on("before_agent_start", (event, ctx) => {
			rememberUi(ctx);
			refreshStatusBar();
			const eventRec = asRecord(event);
			if (!ctx?.hasUI || eventRec?.reason === "revive") {
				return;
			}
			void syncAutoRename(ctx);
			if (!loaded.config.sessionContext || !rexBlock || noTools) {
				return;
			}
			const rawPrompt = eventRec?.systemPrompt;
			const currentPrompt =
				typeof rawPrompt === "string" ||
				(Array.isArray(rawPrompt) && rawPrompt.every((s): s is string => typeof s === "string"))
					? rawPrompt
					: undefined;
			if (currentPrompt === undefined) {
				return;
			}
			const recentEvents = registry.drainUnreadEvents();
			const next = appendRexContext(currentPrompt, {
				rexBlock,
				sessionId: cachedSessionId,
				panes: registry.list(),
				recentEvents,
				topology: getTopologyForContext(),
			});
			if (next !== undefined && next !== currentPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			shutdownAbort.abort();
			reconcileGeneration++;
			reconcileAbort?.abort();
			reconcileAbort = null;
			rememberUi(ctx);
			refreshStatusBar();
			watcher.stop();
			if (loaded.config.closeOwnedOnExit) {
				const ownedIds = registry
					.list()
					.filter((e) => e.role === "owned")
					.map((e) => e.blockId);
				if (ownedIds.length > 0) {
					const closed = await rex.closeBlocks(ownedIds, undefined, SHUTDOWN_CLOSE_TIMEOUT_MS);
					if (closed.ok) {
						for (const id of ownedIds) {
							registry.remove(id);
						}
						pruneSiblingTopology(ownedIds);
					}
				}
			}
		});

		if (rexBlock) {
			const paneTool = createRexPaneTool({
				rex,
				registry,
				config: loaded.config,
				rexBlock,
				resolveSessionId,
				onRegistryChanged,
				notify: notifyUi,
				onSessionBlocksListed: updateSiblingTopology,
				onBlocksClosed: pruneSiblingTopology,
				suppressBlockEvents: (blockId, suppressOpts) =>
					watcher.suppressBlockEvents(blockId, suppressOpts),
				subscribeBlockEvents: (blockId, listener) =>
					watcher.subscribeBlockEvents(blockId, listener),
				recordProbedStatus: (blockId, status) => watcher.recordProbedStatus(blockId, status),
				ompBinPath,
				env,
				nowMs,
			});
			pi.registerTool?.({
				...paneTool,
				async execute(...args: Parameters<RexPaneToolDefinition["execute"]>) {
					try {
						return await paneTool.execute(...args);
					} finally {
						watcher.sync();
						refreshStatusBar();
					}
				},
			});
		}

		pi.registerMessageRenderer?.("omp-rex:pane-event", (message, rendererOptions, theme) =>
			renderPaneEventCard(message.details, rendererOptions?.expanded === true, theme),
		);

		pi.registerCommand("rex", {
			description:
				"Inspect Rex status, manage watched/companion panes, scan running agents, focus panes, and manage resume trust rules",
			getArgumentCompletions(prefix: string) {
				return getRexArgumentCompletions(prefix, registry);
			},
			handler: async (rawArgs: string, ctx: OmpExtensionContext) => {
				rememberUi(ctx);
				const ui = ctx.hasUI ? ctx.ui : undefined;
				const select = ui?.select ? ui.select.bind(ui) : undefined;
				const note = await runRexCommand(rawArgs, {
					rex,
					registry,
					config: loaded.config,
					configWarning: loaded.warning,
					rexBlock,
					ownerPid,
					watcherStatus: () => watcher.status(),
					resolveSessionId,
					onRegistryChanged,
					onSessionBlocksListed: updateSiblingTopology,
					onBlocksClosed: pruneSiblingTopology,
					suppressBlockEvents: watcher.suppressBlockEvents,
					nowMs,
					select,
					renderOmpLua: (luaOptions) =>
						renderOmpLua({ ompBinPath, env, homeDir: options.homeDir, ...luaOptions }),
					writeOmpLua: (luaOptions) =>
						writeOmpLuaFile({
							ompBinPath,
							env,
							homeDir: options.homeDir,
							...luaOptions,
						}),
				});
				ctx.ui?.notify?.(note.message, note.level);
			},
		});
	};
}

export default createOmpRexExtension();
