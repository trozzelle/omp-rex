import { hasNoToolsFlag } from "../src/cli-flags.ts";
import {
	loadConfig,
	resolveConfigPath,
	type AutoRenameMode,
	type OmpRexConfig,
	type PaneWidgetMode,
} from "../src/config.ts";
import {
	PANES_ENTRY_TYPE,
	createPaneRegistry,
	extractLatestPersistedPanes,
	formatPaneRef,
	paneKey,
	refreshPaneMetadata,
	shortBlockId,
	type PersistedPaneItemV1,
} from "../src/pane-registry.ts";
import { createPaneWatcher } from "../src/pane-watcher.ts";
import { normalizeProgramState } from "../src/program-status.ts";
import { scanAgents } from "../src/rex-agents.ts";
import { createAmbientRadar, type AmbientRadarTimerHandle } from "../src/rex-ambient-radar.ts";
import { createSessionClientCache } from "../src/rex-clients.ts";
import {
	closeOwnedPanes,
	getRexArgumentCompletions,
	runRexCommand,
	type RexCommandDeps,
} from "../src/rex-commands.ts";
import {
	appendRexContext,
	type RexSiblingPaneSummary,
	type RexWorkspaceTopology,
} from "../src/rex-context.ts";
import { createForwardManager } from "../src/rex-forwards.ts";
import { renderOmpLua, writeOmpLuaFile } from "../src/rex-lua.ts";
import { createRexPaneTool, type RexPaneToolDefinition } from "../src/rex-pane-tool.ts";
import { createRexRemoteTool, type RexRemoteToolDefinition } from "../src/rex-remote-tool.ts";
import { createDefaultGitProcessPort, type GitProcessPort } from "../src/rex-worktrees.ts";
import {
	buildServerFocusPickerItems,
	formatRexStatusBar,
	renderPaneEventCard,
	renderRexPaneWidget,
	type InteractiveRexUiComponent,
	type RexUiComponent,
	type RexUiHostLike,
	type RexUiTheme,
} from "../src/rex-ui.ts";
import {
	REX_TERMINAL_CREATOR,
	asRecord,
	createRexClient,
	isValidRexBlock,
	normalizeRexHost,
	resolveOmpBinPath,
	sameRexHost,
	sanitizeRexLabel,
	type RexBlockInfo,
	type RexProcessPort,
	type RexSimpleResult,
} from "../src/rex.ts";
import { sanitizeSingleLine } from "../src/text.ts";
import { clearUnrefTimer, setUnrefTimer } from "../src/timers.ts";

export type OmpWidgetFactory = (ui: RexUiHostLike, theme: RexUiTheme) => RexUiComponent;
export type OmpWidgetContent = readonly string[] | OmpWidgetFactory | undefined;

export interface OmpExtensionContext {
	hasUI?: boolean;
	cwd?: string;
	agent?: {
		readonly kind?: "main" | "sub";
	};
	sessionManager?: {
		getBranch?: () => readonly unknown[];
		getEntries?: () => readonly unknown[];
		getSessionName?: () => string | undefined;
	};
	ui?: {
		notify?: (message: string, level: "info" | "warning" | "error") => void;
		setStatus?: (key: string, text: string | undefined) => void;
		setWidget?: (
			key: string,
			content: OmpWidgetContent,
			options?: { readonly placement?: "aboveEditor" | "belowEditor" },
		) => void;
		custom?: <T>(
			factory: (
				ui: RexUiHostLike,
				theme: RexUiTheme,
				keybindings: unknown,
				done: (result: T) => void,
			) => InteractiveRexUiComponent | Promise<InteractiveRexUiComponent>,
			options?: {
				readonly overlay?: boolean;
				readonly fullscreen?: boolean;
				readonly signal?: AbortSignal;
			},
		) => Promise<T | undefined>;
		select?: (
			title: string,
			options: string[],
			dialogOptions?: { readonly signal?: AbortSignal },
		) => Promise<string | undefined>;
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
	registerTool?: (tool: RexPaneToolDefinition | RexRemoteToolDefinition) => void;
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
	registerShortcut?: (
		shortcut: string,
		options: {
			readonly description?: string;
			readonly handler: (ctx: OmpExtensionContext) => Promise<void> | void;
		},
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
	readonly gitProcess?: GitProcessPort;
	readonly nowMs?: () => number;
	readonly setAmbientTimer?: (fn: () => void, ms: number) => AmbientRadarTimerHandle;
	readonly clearAmbientTimer?: (handle: AmbientRadarTimerHandle) => void;
}

const SHUTDOWN_CLOSE_TIMEOUT_MS = 1500;
const RECONCILE_EVENTS = [
	"session_start",
	"session_switch",
	"session_tree",
	"session_branch",
	"session_clear",
] as const;

/** The persisted panes of one session on one remote Rex host. */
interface RemotePaneGroup {
	readonly host: string;
	readonly sessionId: string;
	readonly items: PersistedPaneItemV1[];
}

function groupRemotePanes(items: readonly PersistedPaneItemV1[]): RemotePaneGroup[] {
	const groups = new Map<string, RemotePaneGroup>();
	for (const item of items) {
		if (item.host === undefined || item.sessionId === undefined) continue;
		const key = `${normalizeRexHost(item.host)}\0${item.sessionId}`;
		const group = groups.get(key);
		if (group) group.items.push(item);
		else groups.set(key, { host: item.host, sessionId: item.sessionId, items: [item] });
	}
	return [...groups.values()];
}

/** What a host that did not answer is taken to still have: every pane persisted for it. */
function assumeOpen(items: readonly PersistedPaneItemV1[]): RexBlockInfo[] {
	return items.map((item) => ({
		blockId: item.blockId,
		label: item.label,
		creatorName: REX_TERMINAL_CREATOR,
		flavor: "",
		placement: "placed",
	}));
}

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
	const git = options.gitProcess ?? createDefaultGitProcessPort();
	const ompBinPath = resolveOmpBinPath(options.execPath ?? process.execPath);

	return function extension(pi: OmpExtensionApi): void {
		const clientCache = createSessionClientCache(rex, { nowMs });
		const registry = createPaneRegistry(rexBlock ?? undefined);
		let cachedSessionId: string | null = null;
		let resolvingSession: Promise<string | null> | null = null;
		let reconcileGeneration = 0;
		let reconcileAbort: AbortController | null = null;
		/** Aborted when the session is reconciled or shut down, so a long command (a layout's ready checks) never acts on the next session. */
		let commandAbort = new AbortController();
		/** Persisted remote panes whose host has not been reconciled yet: every snapshot carries them, so none is forgotten while a host is slow to answer. */
		let unresolvedRemote: readonly PersistedPaneItemV1[] = [];
		let workspaceTopology: {
			sessionLabel?: string;
			windowCount?: number;
			siblingPanes: readonly RexSiblingPaneSummary[];
		} = { siblingPanes: [] };
		let lastAppliedRename: string | null = null;
		let sessionRenameEpoch = 0;
		let renameQueue: Promise<void> = Promise.resolve();
		let activeGoalObjective: string | null = null;
		const shutdownAbort = new AbortController();
		let latestNotify: ((message: string, level: "info" | "warning" | "error") => void) | null =
			null;
		let latestUi: OmpExtensionContext["ui"] | null = null;
		let latestCwd: string | undefined;
		let widgetModeOverride: PaneWidgetMode | null = null;

		function effectiveWidgetMode(): PaneWidgetMode {
			return widgetModeOverride ?? loaded.config.paneWidget;
		}

		function setWidgetMode(mode: PaneWidgetMode | null): PaneWidgetMode {
			widgetModeOverride = mode;
			refreshPaneWidget();
			return effectiveWidgetMode();
		}

		function isSubagent(ctx: OmpExtensionContext | undefined): boolean {
			return ctx?.agent?.kind === "sub";
		}

		function rememberUi(ctx: OmpExtensionContext | undefined): void {
			if (isSubagent(ctx)) return;
			if (typeof ctx?.cwd === "string" && ctx.cwd.length > 0) {
				latestCwd = ctx.cwd;
			}
			if (ctx?.ui?.notify) {
				latestNotify = ctx.ui.notify;
			}
			if (ctx?.hasUI && ctx.ui) {
				latestUi = ctx.ui;
			}
		}

		function refreshStatusBarOnly(): void {
			const ui = latestUi;
			if (!ui?.setStatus) return;
			try {
				if (shutdownAbort.signal.aborted || !loaded.config.statusBar || !rexBlock) {
					ui.setStatus("omp-rex", undefined);
					return;
				}
				ui.setStatus(
					"omp-rex",
					formatRexStatusBar(registry.list(), watcher.status(), ui.theme, ambientRadar?.snapshot()),
				);
			} catch {
				// Status bar rendering is cosmetic; never disrupt registry or watcher flows.
			}
		}

		function refreshPaneWidget(): void {
			const ui = latestUi;
			if (!ui?.setWidget) return;
			try {
				if (shutdownAbort.signal.aborted || !rexBlock) {
					ui.setWidget("omp-rex:panes", undefined, { placement: "aboveEditor" });
					return;
				}
				const entries = registry.list();
				const status = watcher.status();
				const widgetOptions = {
					mode: effectiveWidgetMode(),
					ambient: ambientRadar?.snapshot(),
					shortcuts: loaded.config.shortcuts,
				};
				const preview = renderRexPaneWidget(entries, status, widgetOptions, ui.theme);
				if (!preview) {
					ui.setWidget("omp-rex:panes", undefined, { placement: "aboveEditor" });
					return;
				}
				ui.setWidget(
					"omp-rex:panes",
					(_host, theme) => renderRexPaneWidget(entries, status, widgetOptions, theme ?? ui.theme) ?? preview,
					{ placement: "aboveEditor" },
				);
			} catch {
				// Pane widget rendering is cosmetic; never disrupt registry or watcher flows.
			}
		}

		function refreshStatusBar(): void {
			refreshStatusBarOnly();
			refreshPaneWidget();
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
				const entry = registry.toPersistedEntry(cachedSessionId);
				const tracked = new Set(entry.panes.map((pane) => paneKey(pane.blockId, pane.host)));
				const awaiting = unresolvedRemote.filter((item) => !tracked.has(paneKey(item.blockId, item.host)));
				pi.appendEntry?.(
					PANES_ENTRY_TYPE,
					awaiting.length > 0 ? { ...entry, panes: [...entry.panes, ...awaiting] } : entry,
				);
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
			onClientsChanged: () => {
				if (!shutdownAbort.signal.aborted && cachedSessionId) {
					void clientCache.refresh(cachedSessionId, shutdownAbort.signal);
				}
			},
		});

		const forwards = createForwardManager({
			rex,
			notify: notifyUi,
			onStateChanged: refreshStatusBar,
			nowMs,
		});

		const ambientRadar =
			loaded.config.ambientRadar !== "off" && rexBlock
				? createAmbientRadar({
						rex,
						registry,
						currentBlockId: rexBlock,
						scope: loaded.config.ambientRadar,
						intervalMs: loaded.config.ambientRadarIntervalMs,
						notify: notifyUi,
						onStateChanged: refreshStatusBar,
						setTimer: options.setAmbientTimer,
						clearTimer: options.clearAmbientTimer,
					})
				: null;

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
							ambientRadar?.setSessionId(res.sessionId);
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
				const rawName = activeGoalObjective
					? `goal: ${activeGoalObjective}`
					: (ctx.sessionManager?.getSessionName?.() ?? pi.getSessionName?.());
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
			ambientRadar?.syncTracked();
			refreshStatusBar();
		}

		/**
		 * Brings back the panes persisted for remote hosts, one concurrent `(host, session)` group at a
		 * time, and returns how many it pruned. A group is pruned only against a listing its host really
		 * returned: a host that does not answer keeps all of its panes (the watcher reconciles them once
		 * its event stream connects), so a network blip never makes the registry forget remote panes.
		 */
		async function reconcileRemotePanes(
			pending: readonly PersistedPaneItemV1[],
			generation: number,
			signal: AbortSignal,
		): Promise<number> {
			const silentHosts = new Map<string, number>();
			let pruned = 0;
			await Promise.all(
				groupRemotePanes(pending).map(async (group) => {
					const listed = await rex.listBlocks(group.sessionId, signal, { server: group.host });
					// A newer reconcile owns the registry now.
					if (generation !== reconcileGeneration) return;
					unresolvedRemote = unresolvedRemote.filter(
						(item) => !sameRexHost(item.host, group.host) || item.sessionId !== group.sessionId,
					);
					if (!listed.ok) {
						// Restored on the strength of the persisted state alone: the watcher checks these panes against
						// the host's listing the first time its event stream opens.
						watcher.markUnverified(group.host, group.sessionId);
						registry.reconcileRemoteGroup(
							group.items,
							group.host,
							group.sessionId,
							assumeOpen(group.items),
							{ preserveExisting: true },
						);
						silentHosts.set(group.host, (silentHosts.get(group.host) ?? 0) + group.items.length);
						return;
					}
					const result = registry.reconcileRemoteGroup(
						group.items,
						group.host,
						group.sessionId,
						listed.blocks,
						{ preserveExisting: true },
					);
					pruned += result.pruned.length;
					await Promise.all(
						result.restored.map((blockId) =>
							refreshPaneMetadata(rex, registry, blockId, nowMs(), signal, { host: group.host }),
						),
					);
				}),
			);
			if (generation === reconcileGeneration) {
				for (const [host, kept] of silentHosts) {
					notifyUi(
						`Rex host ${sanitizeSingleLine(host, 64)} did not answer; keeping ${kept} tracked ${kept === 1 ? "pane" : "panes"} on it.`,
						"warning",
					);
				}
			}
			return pruned;
		}

		async function reconcileSession(
			ctx: OmpExtensionContext,
			eventName?: (typeof RECONCILE_EVENTS)[number],
		): Promise<void> {
			if (isSubagent(ctx)) return;
			const generation = ++reconcileGeneration;
			reconcileAbort?.abort();
			commandAbort.abort();
			commandAbort = new AbortController();
			const abortController = new AbortController();
			reconcileAbort = abortController;
			rememberUi(ctx);
			activeGoalObjective = null;
			if (eventName !== "session_tree") {
				widgetModeOverride = null;
			}
			watcher.resetSession();
			ambientRadar?.resetSession();
			clientCache.clear();
			registry.clear();
			unresolvedRemote = [];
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
				clientCache.refresh(sessionId, abortController.signal),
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

			if (listed.ok) updateSiblingTopology(listed.blocks);

			if (persisted) {
				// A listing that failed says nothing about the local panes: they are kept as persisted, and the watcher
				// checks them against a listing once its event stream opens.
				const result = registry.reconcileFromPersisted(
					persisted,
					listed.ok ? listed.blocks : assumeOpen(persisted.panes.filter((pane) => pane.host === undefined)),
					{ preserveExisting: true },
				);
				if (!listed.ok && result.restored.length > 0) {
					watcher.markUnverified(undefined, sessionId);
					notifyUi("Could not list local Rex blocks; keeping tracked local panes until reconnect.", "warning");
				}
				// Remote panes wait in `unresolvedRemote` until their host has been asked. The hosts are asked while the
				// local panes come up, so a slow one never holds them back.
				unresolvedRemote = result.pendingRemote;
				const remoteReconcile = reconcileRemotePanes(result.pendingRemote, generation, abortController.signal);
				await Promise.all(
					result.restored.map((blockId) =>
						refreshPaneMetadata(rex, registry, blockId, nowMs(), abortController.signal, { host: undefined }),
					),
				);
				if (generation !== reconcileGeneration) return;
				watcher.sync();
				refreshStatusBar();

				const remotePruned = await remoteReconcile;
				if (generation !== reconcileGeneration) return;

				// A single snapshot, once local and remote panes are all reconciled.
				if (result.pruned.length > 0 || remotePruned > 0) {
					persistPanes();
				}
			}

			watcher.sync();
			ambientRadar?.start();
			refreshStatusBar();
			await syncAutoRename(ctx);
		}

		for (const eventName of RECONCILE_EVENTS) {
			pi.on(eventName, async (_event, ctx) => {
				await reconcileSession(ctx, eventName);
			});
		}

		pi.on("agent_end", async (_event, ctx) => {
			if (isSubagent(ctx)) return;
			rememberUi(ctx);
			refreshStatusBar();
			await syncAutoRename(ctx);
		});

		pi.on("goal_updated", (event, ctx) => {
			if (isSubagent(ctx)) return;
			rememberUi(ctx);
			const rec = asRecord(event);
			const state = asRecord(rec?.state);
			const goal = asRecord(rec?.goal);
			const objective = typeof goal?.objective === "string" ? goal.objective.trim() : "";
			activeGoalObjective = state?.enabled === true && objective.length > 0 ? objective : null;
			void syncAutoRename(ctx);
		});

		pi.on("before_subagent_spawn", (_event, ctx) => {
			if (isSubagent(ctx) || !rexBlock) return undefined;
			const blocked = registry
				.list()
				.filter((entry) => entry.programStatus && normalizeProgramState(entry.programStatus.state) === "blocked");
			if (blocked.length === 0) return undefined;
			const summary = blocked
				.slice(0, 3)
				.map((entry) => `${formatPaneRef(entry.label, entry.blockId)} (/rex focus ${shortBlockId(entry.blockId)})`)
				.join(", ");
			const extra = blocked.length > 3 ? ` (+${blocked.length - 3} more)` : "";
			return {
				note: `Note: ${blocked.length} tracked Rex ${blocked.length === 1 ? "pane is" : "panes are"} currently blocked waiting for input: ${summary}${extra}.`,
			};
		});

		pi.on("before_agent_start", (event, ctx) => {
			if (isSubagent(ctx)) return;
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
				attachedClients: cachedSessionId ? clientCache.getCached(cachedSessionId)?.display : undefined,
			});
			if (next !== undefined && next !== currentPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			if (isSubagent(ctx)) return;
			shutdownAbort.abort();
			reconcileGeneration++;
			reconcileAbort?.abort();
			commandAbort.abort();
			reconcileAbort = null;
			activeGoalObjective = null;
			rememberUi(ctx);
			ambientRadar?.stop();
			refreshStatusBar();
			watcher.stop();
			// owned panes close only when asked. Both are bounded and run side by side.
			const bound = new AbortController();
			const boundTimer = setUnrefTimer(() => bound.abort(), SHUTDOWN_CLOSE_TIMEOUT_MS);
			try {
				const [, closedPanes] = await Promise.all([
					forwards.closeAll(bound.signal),
					loaded.config.closeOwnedOnExit
						? closeOwnedPanes(rex, registry, { timeoutMs: SHUTDOWN_CLOSE_TIMEOUT_MS })
						: [],
				]);
				for (const group of closedPanes) {
					// Only a pane of the local session can have been a sibling of the OMP pane: a remote pane may share its ID.
					if (group.result.ok && group.host === undefined) pruneSiblingTopology(group.blockIds);
				}
			} finally {
				clearUnrefTimer(boundTimer);
			}
		});

		/**
		 * `execute`, followed by bringing the pane watcher and the status bar up to date with the panes the call
		 * touched, however it ended.
		 */
		function syncedAfter<Args extends unknown[], Result>(
			execute: (...args: Args) => Promise<Result>,
		): (...args: Args) => Promise<Result> {
			return async (...args) => {
				try {
					return await execute(...args);
				} finally {
					watcher.sync();
					refreshStatusBar();
				}
			};
		}

		function registerSyncedTool(tool: RexPaneToolDefinition | RexRemoteToolDefinition): void {
			// Each branch is typed by the tool it narrows to, so `execute` keeps that tool's own parameters.
			pi.registerTool?.(
				tool.name === "rex_pane"
					? { ...tool, execute: syncedAfter(tool.execute) }
					: { ...tool, execute: syncedAfter(tool.execute) },
			);
		}

		function buildRexCommandDeps(ctx: OmpExtensionContext): RexCommandDeps {
			const ui = ctx.hasUI ? ctx.ui : undefined;
			const select = ui?.select ? ui.select.bind(ui) : undefined;
			const custom = ui?.custom ? ui.custom.bind(ui) : undefined;
			const openCustomOverlay: RexCommandDeps["openCustomOverlay"] = custom
				? (factory, overlayOptions) =>
						custom(
							(host, theme, _keybindings, done) => factory(host, theme, done),
							overlayOptions,
						)
				: undefined;
			return {
				rex,
				registry,
				forwards,
				config: loaded.config,
				configWarning: loaded.warning,
				rexBlock,
				ownerPid,
				watcherStatus: () => watcher.status(),
				ambientRadarMode: () => ambientRadar?.mode(),
				resolveSessionId,
				getSessionClients: (sessionId) => clientCache.refresh(sessionId, shutdownAbort.signal),
				signal: commandAbort.signal,
				onRegistryChanged,
				onSessionBlocksListed: updateSiblingTopology,
				onBlocksClosed: pruneSiblingTopology,
				suppressBlockEvents: watcher.suppressBlockEvents,
				cwd: ctx.cwd ?? latestCwd,
				subscribeBlockEvents: watcher.subscribeBlockEvents,
				recordProbedStatus: watcher.recordProbedStatus,
				nowMs,
				select,
				getWidgetMode: effectiveWidgetMode,
				setWidgetMode,
				openCustomOverlay,
				git,
				env,
				homeDir: options.homeDir,
				renderOmpLua: (luaOptions) =>
					renderOmpLua({ ompBinPath, env, homeDir: options.homeDir, ...luaOptions }),
				writeOmpLua: (luaOptions) =>
					writeOmpLuaFile({
						ompBinPath,
						env,
						homeDir: options.homeDir,
						...luaOptions,
					}),
			};
		}

		async function jumpToBlockedAgent(ctx: OmpExtensionContext): Promise<void> {
			if (!ctx?.hasUI || isSubagent(ctx) || !rexBlock) return;
			rememberUi(ctx);
			const signal = commandAbort.signal;
			const isAborted = (): boolean => signal.aborted || shutdownAbort.signal.aborted;
			try {
				const currentSessionId = await resolveSessionId();
				if (isAborted()) return;
				const scanned = await scanAgents(
					{
						rex,
						registry,
						currentSessionId,
						currentBlockId: rexBlock,
					},
					{ scope: "server", state: "blocked", includeSelf: false, signal },
				);
				if (isAborted()) return;
				const blockedRemote = registry
					.list()
					.filter(
						(entry) =>
							entry.host !== undefined &&
							entry.programStatus &&
							normalizeProgramState(entry.programStatus.state) === "blocked",
					);
				if (!scanned.ok && blockedRemote.length === 0) {
					ctx.ui?.notify?.(
						`Failed to scan Rex agents: ${sanitizeSingleLine(scanned.error, 200)}`,
						"error",
					);
					return;
				}
				const agents = scanned.ok ? scanned.agents : [];
				const items = buildServerFocusPickerItems(agents, blockedRemote);
				if (items.length === 0) {
					const incomplete =
						scanned.ok &&
						(scanned.truncated ||
							(scanned.failedProbes ?? 0) > 0 ||
							scanned.warnings.length > 0);
					if (incomplete) {
						ctx.ui?.notify?.(
							"No blocked agents found in checked panes (scan incomplete; run /rex agents --all for details).",
							"warning",
						);
					} else {
						ctx.ui?.notify?.("No blocked agents across Rex sessions.", "info");
					}
					return;
				}
				let picked = items[0]!;
				if (items.length > 1) {
					if (!ctx.ui?.select) {
						ctx.ui?.notify?.(
							`${items.length} blocked agents found. Run /rex agents --all --blocked to inspect.`,
							"warning",
						);
						return;
					}
					const chosen = await ctx.ui.select(
						"Jump to blocked Rex agent",
						items.map((item) => item.label),
					);
					if (isAborted() || !chosen) return;
					const match = items.find((item) => item.label === chosen);
					if (!match) return;
					picked = match;
				}
				const focused = await rex.focusBlock(
					picked.id,
					signal,
					picked.host !== undefined ? { server: picked.host } : undefined,
				);
				if (isAborted()) return;
				if (!focused.ok) {
					ctx.ui?.notify?.(
						`Failed to focus blocked agent [${shortBlockId(picked.id)}]: ${sanitizeSingleLine(focused.error, 200)}`,
						"error",
					);
					return;
				}
				const agent = picked.host === undefined ? agents.find((a) => a.blockId === picked.id) : undefined;
				const pane = blockedRemote.find((e) => e.blockId === picked.id && e.host === picked.host);
				const label = sanitizeSingleLine(agent?.label ?? pane?.label ?? "", 64);
				const ref = label ? formatPaneRef(label, picked.id) : `[${shortBlockId(picked.id)}]`;
				const onHost = picked.host !== undefined ? ` on ${sanitizeSingleLine(picked.host, 64)}` : "";
				ctx.ui?.notify?.(`Focused blocked agent ${ref}${onHost}.`, "info");
			} catch (err) {
				if (!isAborted()) {
					const detail = err instanceof Error ? err.message : String(err);
					ctx.ui?.notify?.(`Blocked-agent shortcut failed: ${sanitizeSingleLine(detail, 200)}`, "error");
				}
			}
		}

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
				subscribeBlockEvents: (blockId, listener, scope) =>
					watcher.subscribeBlockEvents(blockId, listener, scope),
				recordProbedStatus: (blockId, status, scope) => watcher.recordProbedStatus(blockId, status, scope),
				ompBinPath,
				git,
				env,
				homeDir: options.homeDir,
				nowMs,
				getSessionClients: (sessionId, clientOptions) =>
					clientOptions?.force
						? clientCache.refresh(sessionId, clientOptions.signal)
						: clientCache.getFreshOrCached(sessionId, clientOptions?.signal),
			});
			registerSyncedTool(paneTool);
			registerSyncedTool(createRexRemoteTool({ rex, registry, forwards, resolveSessionId }));

			const focusKey = loaded.config.shortcuts.focus;
			const blockedKey = loaded.config.shortcuts.blocked;
			const widgetKey = loaded.config.shortcuts.widget;
			if (focusKey !== false) {
				pi.registerShortcut?.(focusKey, {
					description: "Focus a Rex pane or agent",
					handler: async (ctx) => {
						if (!ctx?.hasUI || isSubagent(ctx)) return;
						rememberUi(ctx);
						try {
							const note = await runRexCommand("focus", buildRexCommandDeps(ctx));
							ctx.ui?.notify?.(note.message, note.level);
						} catch (err) {
							const detail = err instanceof Error ? err.message : String(err);
							ctx.ui?.notify?.(
								`Focus shortcut failed: ${sanitizeSingleLine(detail, 200)}`,
								"error",
							);
						}
					},
				});
			}
			if (blockedKey !== false && blockedKey !== focusKey) {
				pi.registerShortcut?.(blockedKey, {
					description: "Jump to the next blocked Rex agent",
					handler: jumpToBlockedAgent,
				});
			}
			if (widgetKey !== false && widgetKey !== focusKey && widgetKey !== blockedKey) {
				pi.registerShortcut?.(widgetKey, {
					description: "Toggle the live Rex panes widget",
					handler: async (ctx) => {
						if (!ctx?.hasUI || isSubagent(ctx)) return;
						const signal = commandAbort.signal;
						const isAborted = (): boolean => signal.aborted || shutdownAbort.signal.aborted;
						if (isAborted()) return;
						rememberUi(ctx);
						try {
							const note = await runRexCommand("widget", buildRexCommandDeps(ctx));
							if (isAborted()) return;
							ctx.ui?.notify?.(note.message, note.level);
						} catch (err) {
							if (isAborted()) return;
							const detail = err instanceof Error ? err.message : String(err);
							ctx.ui?.notify?.(
								`Widget shortcut failed: ${sanitizeSingleLine(detail, 200)}`,
								"error",
							);
						}
					},
				});
			}
		}

		pi.registerMessageRenderer?.("omp-rex:pane-event", (message, rendererOptions, theme) =>
			renderPaneEventCard(message.details, rendererOptions?.expanded === true, theme),
		);

		pi.registerCommand("rex", {
			description:
				"Inspect Rex status, run diagnostics and guided setup, manage watched/companion panes, peek pane output, toggle the live pane widget, scan running agents, focus panes, list Rex hosts, open URLs and pane ports on the Rex client, manage port forwards, browse/save/launch project layout presets, manage worker worktrees, and manage resume trust rules",
			getArgumentCompletions(prefix: string) {
				return getRexArgumentCompletions(prefix, registry, forwards, latestCwd);
			},
			handler: async (rawArgs: string, ctx: OmpExtensionContext) => {
				if (isSubagent(ctx)) return;
				rememberUi(ctx);
				const note = await runRexCommand(rawArgs, buildRexCommandDeps(ctx));
				ctx.ui?.notify?.(note.message, note.level);
			},
		});
	};
}

export default createOmpRexExtension();
