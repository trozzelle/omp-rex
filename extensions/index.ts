import { hasNoToolsFlag } from "../src/cli-flags.ts";
import { loadConfig, resolveConfigPath, type OmpRexConfig } from "../src/config.ts";
import {
	PANES_ENTRY_TYPE,
	createPaneRegistry,
	extractLatestPersistedPanes,
	refreshPaneMetadata,
} from "../src/pane-registry.ts";
import { createPaneWatcher } from "../src/pane-watcher.ts";
import { getRexArgumentCompletions, runRexCommand } from "../src/rex-commands.ts";
import { appendRexContext } from "../src/rex-context.ts";
import { createRexPaneTool, type RexPaneToolDefinition } from "../src/rex-pane-tool.ts";
import { asRecord, createRexClient, isValidRexBlock, type RexProcessPort } from "../src/rex.ts";

export interface OmpExtensionContext {
	hasUI?: boolean;
	cwd?: string;
	sessionManager?: {
		getBranch?: () => readonly unknown[];
		getEntries?: () => readonly unknown[];
	};
	ui?: {
		notify?: (message: string, level: "info" | "warning" | "error") => void;
	};
}

export interface OmpCustomMessage {
	readonly customType: string;
	readonly content: string;
	readonly display?: boolean;
	readonly attribution?: "user" | "agent";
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

	return function extension(pi: OmpExtensionApi): void {
		const registry = createPaneRegistry(rexBlock ?? undefined);
		let cachedSessionId: string | null = null;
		let resolvingSession: Promise<string | null> | null = null;
		let reconcileGeneration = 0;
		let reconcileAbort: AbortController | null = null;
		let latestNotify: ((message: string, level: "info" | "warning" | "error") => void) | null =
			null;

		function rememberUi(ctx: OmpExtensionContext | undefined): void {
			if (ctx?.ui?.notify) {
				latestNotify = ctx.ui.notify;
			}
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
			notify(message, level) {
				latestNotify?.(message, level);
			},
			wake(payload) {
				try {
					pi.sendMessage?.(
						{
							customType: "omp-rex:pane-event",
							content: payload.content,
							display: true,
							attribution: "agent",
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
				} catch {
					// Best-effort wake delivery.
				}
			},
			persist: persistPanes,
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

		function onRegistryChanged(): void {
			persistPanes();
			watcher.sync();
		}

		async function reconcileSession(ctx: OmpExtensionContext): Promise<void> {
			const generation = ++reconcileGeneration;
			reconcileAbort?.abort();
			const abortController = new AbortController();
			reconcileAbort = abortController;
			rememberUi(ctx);
			watcher.resetSession();
			registry.clear();
			if (!rexBlock) return;

			const sessionId = await resolveSessionId();
			if (generation !== reconcileGeneration || !sessionId) return;

			const entries =
				ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
			const persisted = extractLatestPersistedPanes(entries, sessionId);
			if (!persisted) {
				watcher.sync();
				return;
			}

			const listed = await rex.listBlocks(sessionId, abortController.signal);
			if (generation !== reconcileGeneration || !listed.ok) return;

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
			watcher.sync();
		}

		for (const eventName of RECONCILE_EVENTS) {
			pi.on(eventName, async (_event, ctx) => {
				await reconcileSession(ctx);
			});
		}

		pi.on("before_agent_start", (event, ctx) => {
			rememberUi(ctx);
			if (!ctx?.hasUI || !loaded.config.sessionContext || !rexBlock || noTools) {
				return;
			}
			const eventRec = asRecord(event);
			if (eventRec?.reason === "revive") {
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
			});
			if (next !== undefined && next !== currentPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			reconcileGeneration++;
			reconcileAbort?.abort();
			reconcileAbort = null;
			rememberUi(ctx);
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
					}
				}
			}
		});

		if (rexBlock) {
			pi.registerTool?.(
				createRexPaneTool({
					rex,
					registry,
					config: loaded.config,
					rexBlock,
					resolveSessionId,
					onRegistryChanged,
					nowMs,
				}),
			);
		}

		pi.registerCommand("rex", {
			description:
				"Inspect Rex integration status, manage watched/owned panes, or generate resume.trust.omp rule",
			getArgumentCompletions(prefix: string) {
				return getRexArgumentCompletions(prefix, registry);
			},
			handler: async (rawArgs: string, ctx: OmpExtensionContext) => {
				rememberUi(ctx);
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
					nowMs,
				});
				ctx.ui?.notify?.(note.message, note.level);
			},
		});
	};
}

export default createOmpRexExtension();
