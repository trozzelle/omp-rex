import {
	formatPaneRef,
	normalizeProgramState,
	shortBlockId,
	type PaneRegistry,
	type PaneRole,
} from "./pane-registry.ts";
import {
	parseSessionEventLine,
	type RexBlockInfo,
	type RexClient,
	type RexEventStreamHandle,
	type RexSessionEvent,
} from "./rex.ts";
import { safeMarkdownFence, sanitizeSingleLine, tailBoundedOutput } from "./text.ts";

export type WatcherStatus = "idle" | "running" | "reconnecting";
export type WatcherNotifyLevel = "info" | "warning" | "error";

export interface PaneWakePayload {
	readonly blockId: string;
	readonly label: string;
	readonly reason: string;
	readonly content: string;
}

export interface PaneWatcherDeps {
	readonly rex: Pick<RexClient, "subscribeSessionEvents" | "captureBlock" | "listBlocks">;
	readonly registry: PaneRegistry;
	readonly wakeCooldownMs: number;
	readonly notify: (message: string, level: WatcherNotifyLevel) => void;
	readonly wake: (payload: PaneWakePayload) => void;
	readonly persist: () => void;
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

export type ReleaseBlockSuppression = (options?: { readonly exitHandled?: boolean }) => void;

export interface SuppressBlockEventsOptions {
	readonly keepBlockedNotifications?: boolean;
}

export interface PaneWatcher {
	sync(): void;
	stop(): void;
	status(): WatcherStatus;
	setSessionId(sessionId: string | null): void;
	resetSession(): void;
	suppressBlockEvents(
		blockId: string,
		options?: SuppressBlockEventsOptions,
	): ReleaseBlockSuppression;
	subscribeBlockEvents(
		blockId: string,
		listener: (event: RexSessionEvent) => void,
	): () => void;
}

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;
const WAKE_TAIL_LINES = 40;
const MAX_WAKE_TAIL_CHARS = 8192;
const MAX_LABEL_DISPLAY_CHARS = 80;
const MAX_DETAIL_DISPLAY_CHARS = 160;

function safeDisplayLabel(label: string, blockId: string): string {
	return sanitizeSingleLine(label, MAX_LABEL_DISPLAY_CHARS) || shortBlockId(blockId);
}

export function createPaneWatcher(deps: PaneWatcherDeps): PaneWatcher {
	const nowMs = deps.nowMs ?? Date.now;
	const setTimer =
		deps.setTimer ??
		((fn, delay) => {
			const handle = setTimeout(fn, delay);
			handle.unref?.();
			return handle;
		});
	const clearTimer =
		deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

	let sessionId: string | null = null;
	let sessionGeneration = 0;
	let sessionAbort = new AbortController();
	let stream: RexEventStreamHandle | null = null;
	let currentStatus: WatcherStatus = "idle";
	let stopped = false;
	let backoffMs = INITIAL_BACKOFF_MS;
	let reconnectTimer: unknown = null;
	const lastWakeAt = new Map<string, number>();
	const suppressedBlocks = new Map<
		string,
		Set<{ sawExit: boolean; keepBlockedNotifications: boolean }>
	>();
	const handledExitBlocks = new Set<string>();
	const blockListeners = new Map<string, Set<(event: RexSessionEvent) => void>>();

	function isSuppressed(blockId: string): boolean {
		const tokens = suppressedBlocks.get(blockId);
		return tokens !== undefined && tokens.size > 0;
	}

	function isBlockedNotificationSuppressed(blockId: string): boolean {
		const tokens = suppressedBlocks.get(blockId);
		if (!tokens || tokens.size === 0) return false;
		for (const token of tokens) {
			if (token.keepBlockedNotifications) return false;
		}
		return true;
	}

	function suppressBlockEvents(
		blockId: string,
		options?: SuppressBlockEventsOptions,
	): ReleaseBlockSuppression {
		const token = {
			sawExit: false,
			keepBlockedNotifications: options?.keepBlockedNotifications === true,
		};
		let tokens = suppressedBlocks.get(blockId);
		if (!tokens) {
			tokens = new Set();
			suppressedBlocks.set(blockId, tokens);
		}
		tokens.add(token);
		let released = false;
		return (releaseOptions) => {
			if (released) return;
			released = true;
			const activeTokens = suppressedBlocks.get(blockId);
			if (activeTokens) {
				activeTokens.delete(token);
				if (activeTokens.size === 0) {
					suppressedBlocks.delete(blockId);
				}
			}
			if (releaseOptions?.exitHandled && !token.sawExit && deps.registry.has(blockId)) {
				handledExitBlocks.add(blockId);
			}
		};
	}

	function subscribeBlockEvents(
		blockId: string,
		listener: (event: RexSessionEvent) => void,
	): () => void {
		let listeners = blockListeners.get(blockId);
		if (!listeners) {
			listeners = new Set();
			blockListeners.set(blockId, listeners);
		}
		listeners.add(listener);
		let unsubscribed = false;
		return () => {
			if (unsubscribed) return;
			unsubscribed = true;
			const active = blockListeners.get(blockId);
			if (active) {
				active.delete(listener);
				if (active.size === 0) {
					blockListeners.delete(blockId);
				}
			}
		};
	}

	function shouldRun(): boolean {
		return !stopped && Boolean(sessionId) && deps.registry.liveCount() > 0;
	}

	function clearReconnectTimer(): void {
		if (reconnectTimer !== null) {
			clearTimer(reconnectTimer);
			reconnectTimer = null;
		}
	}

	function closeStreamOnly(): void {
		clearReconnectTimer();
		const active = stream;
		stream = null;
		if (active) {
			active.kill();
		}
	}

	function bumpGeneration(): void {
		sessionGeneration++;
		sessionAbort.abort();
		sessionAbort = new AbortController();
	}

	async function triggerWake(
		blockId: string,
		label: string,
		role: PaneRole,
		reason: string,
		requireStillTracked: boolean,
	): Promise<void> {
		const expectedGen = sessionGeneration;
		const expectedSessionId = sessionId;
		const signal = sessionAbort.signal;
		const now = nowMs();
		const prev = lastWakeAt.get(blockId);
		if (prev !== undefined && now - prev < deps.wakeCooldownMs) {
			return;
		}
		lastWakeAt.set(blockId, now);

		let tail = "";
		try {
			const captured = await deps.rex.captureBlock(blockId, signal);
			if (captured.ok) {
				tail = tailBoundedOutput(captured.text, WAKE_TAIL_LINES, MAX_WAKE_TAIL_CHARS).text;
			}
		} catch {
			// Still wake with the event reason even if capture fails.
		}

		if (stopped || sessionGeneration !== expectedGen || sessionId !== expectedSessionId) return;
		const current = deps.registry.get(blockId);
		if (requireStillTracked && !current) return;
		if (current && !current.wakeOnFail) return;

		const safeLabel = safeDisplayLabel(label, blockId);
		const safeReason = sanitizeSingleLine(reason, MAX_DETAIL_DISPLAY_CHARS);
		const kindLabel = role === "owned" ? "Rex companion pane" : "Rex watched pane";
		const header = `${kindLabel} ${formatPaneRef(safeLabel, blockId)} ${safeReason}.`;
		let content = header;
		if (tail.length > 0) {
			const fence = safeMarkdownFence(tail);
			content = `${header}\n\nRecent output (last ${WAKE_TAIL_LINES} lines):\n${fence}\n${tail}\n${fence}`;
		}
		deps.wake({ blockId, label: safeLabel, reason: safeReason, content });
	}

	function handleLine(line: string): void {
		const parsed = parseSessionEventLine(line);
		if (!parsed) return;

		// Receiving a valid session event indicates healthy stream; reset backoff.
		backoffMs = INITIAL_BACKOFF_MS;

		if (parsed.kind === "other") return;

		const listeners = blockListeners.get(parsed.blockId);
		if (listeners && listeners.size > 0) {
			for (const listener of [...listeners]) {
				try {
					listener(parsed);
				} catch {
					// Listener errors must never disrupt watcher event processing.
				}
			}
		}

		if (parsed.kind === "block_closed") {
			deps.onBlocksClosed?.([parsed.blockId]);
			lastWakeAt.delete(parsed.blockId);
			handledExitBlocks.delete(parsed.blockId);
			const suppressed = isSuppressed(parsed.blockId);
			const removed = suppressed
				? deps.registry.remove(parsed.blockId)
				: deps.registry.recordClosed(parsed.blockId, nowMs());
			if (removed) {
				deps.persist();
				if (!suppressed) {
					const safeLabel = safeDisplayLabel(removed.label, parsed.blockId);
					deps.notify(`Rex pane ${formatPaneRef(safeLabel, parsed.blockId)} closed.`, "info");
				}
				sync();
			}
			return;
		}

		const entry = deps.registry.get(parsed.blockId);
		if (!entry) return;
		const safeLabel = safeDisplayLabel(entry.label, parsed.blockId);

		switch (parsed.kind) {
			case "child_exited": {
				const exitInfo = {
					exitCode: parsed.exitCode,
					...(parsed.error !== undefined ? { error: parsed.error } : {}),
					at: nowMs(),
				};
				const suppressed = isSuppressed(parsed.blockId);
				const alreadyHandled = handledExitBlocks.delete(parsed.blockId);
				if (suppressed || alreadyHandled) {
					if (suppressed) {
						const tokens = suppressedBlocks.get(parsed.blockId);
						if (tokens) {
							for (const token of tokens) token.sawExit = true;
						}
					}
					deps.registry.hydrateExit(parsed.blockId, exitInfo);
					break;
				}
				deps.registry.recordExit(parsed.blockId, exitInfo);
				const safeErr = parsed.error ? sanitizeSingleLine(parsed.error, MAX_DETAIL_DISPLAY_CHARS) : "";
				const detail = safeErr ? ` (${safeErr})` : "";
				deps.notify(
					`Rex pane ${formatPaneRef(safeLabel, parsed.blockId)} exited with code ${parsed.exitCode}${detail}.`,
					parsed.exitCode === 0 ? "info" : "warning",
				);
				if (parsed.exitCode !== 0 && entry.wakeOnFail) {
					void triggerWake(
						parsed.blockId,
						entry.label,
						entry.role,
						`exited with code ${parsed.exitCode}${detail}`,
						false,
					);
				}
				break;
			}
			case "process_changed": {
				deps.registry.recordForeground(parsed.blockId, parsed.foreground, nowMs());
				break;
			}
			case "program_status_changed": {
				if (parsed.recordId.length > 0 || (parsed.status?.id !== undefined && parsed.status.id.length > 0)) {
					break;
				}
				const status = parsed.status;
				const suppressed = isSuppressed(parsed.blockId);
				const event = deps.registry.recordProgramStatus(
					parsed.blockId,
					status,
					nowMs(),
					parsed.recordId,
					{ suppressUnread: suppressed },
				);
				if (event && status) {
					const normalizedState = normalizeProgramState(status.state);
					const safeKind = status.kind ? sanitizeSingleLine(status.kind, 32) : "";
					const safeMsg = status.message
						? sanitizeSingleLine(status.message, MAX_DETAIL_DISPLAY_CHARS)
						: "";
					if (normalizedState === "blocked") {
						if (!isBlockedNotificationSuppressed(parsed.blockId)) {
							deps.notify(
								`Rex pane ${formatPaneRef(safeLabel, parsed.blockId)} blocked${safeKind ? ` (${safeKind})` : ""}${safeMsg ? `: ${safeMsg}` : ""}. Use /rex focus ${shortBlockId(parsed.blockId)} to inspect.`,
								"warning",
							);
						}
					} else if (normalizedState === "done" && entry.workerMode !== undefined) {
						if (!suppressed) {
							deps.notify(
								`Rex worker ${formatPaneRef(safeLabel, parsed.blockId)} finished.`,
								"info",
							);
						}
					} else if (normalizedState === "error") {
						if (!suppressed) {
							deps.notify(
								`Rex pane ${formatPaneRef(safeLabel, parsed.blockId)} status: error${safeMsg ? ` (${safeMsg})` : ""}.`,
								"warning",
							);
							if (entry.wakeOnFail) {
								const reason = safeMsg
									? `reported error status (${safeMsg})`
									: "reported error status";
								void triggerWake(parsed.blockId, entry.label, entry.role, reason, true);
							}
						}
					}
				}
				break;
			}
			case "program_status_removed": {
				if (parsed.recordId.length > 0) break;
				deps.registry.recordProgramStatus(parsed.blockId, null, nowMs(), parsed.recordId);
				break;
			}
			case "ports_changed": {
				deps.registry.recordPorts(parsed.blockId, parsed.ports);
				break;
			}
		}
	}

	async function reconcileAfterReconnect(): Promise<void> {
		const expectedGen = sessionGeneration;
		const expectedSessionId = sessionId;
		const signal = sessionAbort.signal;
		if (!expectedSessionId || stopped) return;
		const candidateIds = new Set(deps.registry.list().map((e) => e.blockId));
		if (candidateIds.size === 0) return;
		try {
			const listed = await deps.rex.listBlocks(expectedSessionId, signal);
			if (!listed.ok || stopped || sessionGeneration !== expectedGen || sessionId !== expectedSessionId) {
				return;
			}
			deps.onSessionBlocksListed?.(listed.blocks);
			const liveIds = new Set(listed.blocks.map((b) => b.blockId));
			let changed = false;
			for (const blockId of candidateIds) {
				if (!liveIds.has(blockId) && deps.registry.has(blockId)) {
					if (isSuppressed(blockId)) {
						deps.registry.remove(blockId);
					} else {
						deps.registry.recordClosed(blockId, nowMs());
					}
					lastWakeAt.delete(blockId);
					handledExitBlocks.delete(blockId);
					changed = true;
				}
			}
			if (changed) {
				deps.persist();
				sync();
			}
		} catch {
			// Best-effort reconciliation after reconnect.
		}
	}

	function openStream(reconcile: boolean): void {
		if (!shouldRun() || !sessionId) return;
		closeStreamOnly();
		const active = deps.rex.subscribeSessionEvents(sessionId);
		stream = active;
		currentStatus = "running";

		active.onLine((line) => {
			if (stopped || stream !== active) return;
			handleLine(line);
		});
		active.onClose(() => {
			if (stream !== active) return;
			stream = null;
			if (!shouldRun()) {
				currentStatus = "idle";
				backoffMs = INITIAL_BACKOFF_MS;
				return;
			}
			currentStatus = "reconnecting";
			const delay = backoffMs;
			backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
			clearReconnectTimer();
			reconnectTimer = setTimer(() => {
				reconnectTimer = null;
				if (!shouldRun()) {
					currentStatus = "idle";
					backoffMs = INITIAL_BACKOFF_MS;
					return;
				}
				openStream(true);
			}, delay);
		});

		if (reconcile) {
			void reconcileAfterReconnect();
		}
	}

	function sync(): void {
		if (stopped) return;
		if (!shouldRun()) {
			closeStreamOnly();
			currentStatus = "idle";
			backoffMs = INITIAL_BACKOFF_MS;
			return;
		}
		if (stream === null && reconnectTimer === null) {
			openStream(false);
		}
	}

	function resetSession(): void {
		bumpGeneration();
		closeStreamOnly();
		lastWakeAt.clear();
		handledExitBlocks.clear();
		backoffMs = INITIAL_BACKOFF_MS;
		currentStatus = "idle";
	}

	return {
		sync,
		stop() {
			stopped = true;
			blockListeners.clear();
			suppressedBlocks.clear();
			resetSession();
		},
		status() {
			return currentStatus;
		},
		setSessionId(nextSessionId: string | null) {
			if (nextSessionId === sessionId) return;
			sessionId = nextSessionId;
			resetSession();
			if (!stopped) sync();
		},
		resetSession,
		suppressBlockEvents,
		subscribeBlockEvents,
	};
}
