import {
	formatPaneRef,
	paneServerScope,
	shortBlockId,
	type PaneRegistry,
	type PaneRole,
} from "./pane-registry.ts";
import { describeProgramStatus, formatStatusDetail, normalizeProgramState } from "./program-status.ts";
import {
	parseSessionEventLine,
	type RexBlockInfo,
	type RexClient,
	type RexEventStreamHandle,
	type RexProgramStatus,
	type RexSessionEvent,
} from "./rex.ts";
import type { PaneEventCardDetails } from "./rex-ui.ts";
import { safeMarkdownFence, sanitizeSingleLine, tailBoundedOutput } from "./text.ts";
import { clearUnrefTimer, setUnrefTimer } from "./timers.ts";

export type WatcherStatus = "idle" | "running" | "reconnecting";
export type WatcherNotifyLevel = "info" | "warning" | "error";

export type { PaneEventCardDetails };

export interface PaneWakePayload {
	readonly blockId: string;
	readonly label: string;
	readonly role: PaneRole;
	readonly reason: string;
	readonly content: string;
	readonly details: PaneEventCardDetails;
}

export interface PaneWatcherDeps {
	readonly rex: Pick<RexClient, "subscribeSessionEvents" | "captureBlock" | "listBlocks">;
	readonly registry: PaneRegistry;
	readonly wakeCooldownMs: number;
	readonly notify: (message: string, level: WatcherNotifyLevel) => void;
	readonly wake: (payload: PaneWakePayload) => void;
	readonly persist: () => void;
	/** Blocks of the local session that closed; a closed remote block is never reported, as its ID may be a local sibling's. */
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	/** Blocks of the local session, listed when its stream reconnects; remote listings are never reported. */
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	/** Fires when the watcher status transitions or a tracked pane's state mutates. */
	readonly onStateChanged?: () => void;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

export type ReleaseBlockSuppression = (options?: { readonly exitHandled?: boolean }) => void;

export interface SuppressBlockEventsOptions {
	/**
	 * For status waits, which report status themselves: mute status toasts, error wakes, and
	 * unread status events. Without it only exit and close notifications are suppressed.
	 */
	readonly muteStatus?: boolean;
	/** With muteStatus, still toast blocked reports (status waits that do not stop on blocked). */
	readonly keepBlockedNotifications?: boolean;
}

/**
 * Events delivered to block subscribers. `stream_resumed` follows a reopen of the session event
 * stream (reconnect or session reset): events may have been lost in the gap, so subscribers
 * should re-read state. A block that vanished in the gap gets a synthetic `block_closed`.
 */
export type BlockStreamEvent =
	| Exclude<RexSessionEvent, { readonly kind: "other" }>
	| { readonly kind: "stream_resumed"; readonly blockId: string };

export type BlockEventListener = (event: BlockStreamEvent) => void;

/**
 * Where a subscribed block lives when the registry cannot say (an untracked block). Together the
 * fields name a session on a remote host; without them the block belongs to the local session.
 */
export interface BlockEventScope {
	readonly host?: string;
	readonly sessionId?: string;
}

export interface PaneWatcher {
	sync(): void;
	stop(): void;
	/** `reconnecting` while any stream reconnects, else `running` while any stream runs. */
	status(): WatcherStatus;
	/**
	 * Sets the local session; panes on remote hosts carry their own `(host, sessionId)`. A change
	 * restarts only the local stream and cancels only the work in flight for local panes: the
	 * streams, wakes, and bookkeeping of remote hosts keep running.
	 */
	setSessionId(sessionId: string | null): void;
	/** Closes every stream and cancels all work in flight, remote hosts' included. */
	resetSession(): void;
	suppressBlockEvents(
		blockId: string,
		options?: SuppressBlockEventsOptions,
	): ReleaseBlockSuppression;
	/**
	 * Subscribers keep their block's event stream open even when no live pane is tracked, so a
	 * status wait keeps observing its block after `/rex unwatch` or `/rex clean`. The block of a
	 * tracked remote pane is followed on its host's stream; pass `scope` for one the registry does
	 * not know (or may forget before the wait ends).
	 */
	subscribeBlockEvents(blockId: string, listener: BlockEventListener, scope?: BlockEventScope): () => void;
	/**
	 * Applies a probed root status exactly like a live root status event: registry update, toasts
	 * and wakes under the current suppression. Not delivered to subscribers.
	 */
	recordProbedStatus(blockId: string, status: RexProgramStatus | null): void;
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

/** The event stream of one Rex session: the local session's stream has no `host`. */
interface StreamSlot {
	readonly key: string;
	readonly host: string | undefined;
	readonly sessionId: string;
	stream: RexEventStreamHandle | null;
	status: WatcherStatus;
	reconnectTimer: unknown;
	backoffMs: number;
}

function streamKey(host: string | undefined, sessionId: string): string {
	return host ? `${host}\0${sessionId}` : `\0${sessionId}`;
}

/**
 * Cancels the work (wakes, reconciles) started under it: a finished call compares `generation` to
 * learn it was cancelled, and `abort` stops the process it started.
 */
interface Epoch {
	generation: number;
	abort: AbortController;
}

function bumpEpoch(epoch: Epoch): void {
	epoch.generation++;
	epoch.abort.abort();
	epoch.abort = new AbortController();
}

export function createPaneWatcher(deps: PaneWatcherDeps): PaneWatcher {
	const nowMs = deps.nowMs ?? Date.now;
	const setTimer = deps.setTimer ?? setUnrefTimer;
	const clearTimer = deps.clearTimer ?? clearUnrefTimer;

	let sessionId: string | null = null;
	// Work for panes of the local session is cancelled when that session changes or everything
	// resets; work for panes on remote hosts only when everything does, so resolving or changing
	// the local session never cancels it.
	const localEpoch: Epoch = { generation: 0, abort: new AbortController() };
	const resetEpoch: Epoch = { generation: 0, abort: new AbortController() };
	// One lazily opened stream per session that has a live pane or a block subscriber.
	const slots = new Map<string, StreamSlot>();
	let currentStatus: WatcherStatus = "idle";
	let stopped = false;
	let syncing = false;
	let resyncRequested = false;
	// Set by a reset for the streams its block subscribers depend on (stream key -> host): their
	// next open must tell them to re-read.
	const resumeOnOpen = new Map<string, string | undefined>();
	const lastWakeAt = new Map<string, number>();
	interface SuppressionToken {
		sawExit: boolean;
		readonly muteStatus: boolean;
		readonly keepBlockedNotifications: boolean;
	}
	const suppressedBlocks = new Map<string, Set<SuppressionToken>>();
	const handledExitBlocks = new Set<string>();
	const blockListeners = new Map<string, Set<BlockEventListener>>();
	// Where subscribers say their blocks live; kept while they listen, though the pane may be dropped.
	const blockScopes = new Map<string, { readonly host: string; readonly sessionId: string }>();

	function notifyStateChanged(): void {
		try {
			deps.onStateChanged?.();
		} catch {
			// UI refresh errors must never disrupt watcher event processing.
		}
	}

	function setStatus(next: WatcherStatus): void {
		if (currentStatus === next) return;
		currentStatus = next;
		notifyStateChanged();
	}

	function isSuppressed(blockId: string): boolean {
		const tokens = suppressedBlocks.get(blockId);
		return tokens !== undefined && tokens.size > 0;
	}

	// Status output is muted only while every holder asked for it, so a concurrent exit wait or
	// close keeps the alerts it never opted out of.
	function isStatusMuted(blockId: string): boolean {
		const tokens = suppressedBlocks.get(blockId);
		if (!tokens || tokens.size === 0) return false;
		for (const token of tokens) {
			if (!token.muteStatus) return false;
		}
		return true;
	}

	function isBlockedNotificationMuted(blockId: string): boolean {
		if (!isStatusMuted(blockId)) return false;
		for (const token of suppressedBlocks.get(blockId) ?? []) {
			if (token.keepBlockedNotifications) return false;
		}
		return true;
	}

	function suppressBlockEvents(
		blockId: string,
		options?: SuppressBlockEventsOptions,
	): ReleaseBlockSuppression {
		const token: SuppressionToken = {
			sawExit: false,
			muteStatus: options?.muteStatus === true,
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
		listener: BlockEventListener,
		scope?: BlockEventScope,
	): () => void {
		let listeners = blockListeners.get(blockId);
		if (!listeners) {
			listeners = new Set();
			blockListeners.set(blockId, listeners);
		}
		listeners.add(listener);
		for (const where of [scope, deps.registry.get(blockId)]) {
			if (where?.host !== undefined && where.sessionId !== undefined) {
				blockScopes.set(blockId, { host: where.host, sessionId: where.sessionId });
				break;
			}
		}
		sync();
		let unsubscribed = false;
		return () => {
			if (unsubscribed) return;
			unsubscribed = true;
			const active = blockListeners.get(blockId);
			if (active) {
				active.delete(listener);
				if (active.size === 0) {
					blockListeners.delete(blockId);
					blockScopes.delete(blockId);
				}
			}
			sync();
		};
	}

	function deliver(blockId: string, event: BlockStreamEvent): void {
		const listeners = blockListeners.get(blockId);
		if (!listeners || listeners.size === 0) return;
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// Listener errors must never disrupt watcher event processing.
			}
		}
	}

	/** Where a block lives: its tracked pane's, else what a subscriber declared; local when neither. */
	function locate(blockId: string): BlockEventScope | undefined {
		return deps.registry.get(blockId) ?? blockScopes.get(blockId);
	}

	/** Whether `where` (undefined: the local session) is a location this slot's stream reports on. */
	function slotOwns(slot: StreamSlot, where: BlockEventScope | undefined): boolean {
		if (where?.host === undefined) return slot.host === undefined;
		return slot.host === where.host && slot.sessionId === where.sessionId;
	}

	/**
	 * The streams worth keeping open. Local: any tracked local pane or a subscriber to a local
	 * block, once the local session is known. Remote: a running pane on that `(host, session)` or a
	 * subscriber to one of its blocks.
	 */
	function desiredStreams(): Map<string, Pick<StreamSlot, "host" | "sessionId">> {
		const desired = new Map<string, Pick<StreamSlot, "host" | "sessionId">>();
		if (stopped) return desired;
		const want = (host: string | undefined, targetSessionId: string | null | undefined): void => {
			if (!targetSessionId) return;
			const key = streamKey(host, targetSessionId);
			if (!desired.has(key)) desired.set(key, { host, sessionId: targetSessionId });
		};
		for (const entry of deps.registry.list()) {
			if (entry.host === undefined) want(undefined, sessionId);
			else if (entry.state === "running") want(entry.host, entry.sessionId);
		}
		for (const blockId of blockListeners.keys()) {
			const where = locate(blockId);
			if (where?.host === undefined) want(undefined, sessionId);
			else want(where.host, where.sessionId);
		}
		return desired;
	}

	function clearSlotTimer(slot: StreamSlot): void {
		if (slot.reconnectTimer !== null) {
			clearTimer(slot.reconnectTimer);
			slot.reconnectTimer = null;
		}
	}

	function closeSlot(slot: StreamSlot): void {
		clearSlotTimer(slot);
		const active = slot.stream;
		slot.stream = null;
		slot.status = "idle";
		slots.delete(slot.key);
		active?.kill();
	}

	function refreshStatus(): void {
		let next: WatcherStatus = "idle";
		for (const slot of slots.values()) {
			if (slot.status === "reconnecting") {
				next = "reconnecting";
				break;
			}
			if (slot.status === "running") next = "running";
		}
		setStatus(next);
	}

	async function triggerWake(
		blockId: string,
		label: string,
		role: PaneRole,
		reason: string,
		requireStillTracked: boolean,
	): Promise<void> {
		const scope = paneServerScope(deps.registry.get(blockId));
		// A wake for a remote pane outlives a change of the local session; only a full reset cancels it.
		const epoch = scope === undefined ? localEpoch : resetEpoch;
		const expectedGen = epoch.generation;
		const signal = epoch.abort.signal;
		const now = nowMs();
		const prev = lastWakeAt.get(blockId);
		if (prev !== undefined && now - prev < deps.wakeCooldownMs) {
			return;
		}
		lastWakeAt.set(blockId, now);

		let tail = "";
		let truncated = false;
		try {
			const captured = await deps.rex.captureBlock(blockId, signal, scope);
			if (captured.ok) {
				const bounded = tailBoundedOutput(captured.text, WAKE_TAIL_LINES, MAX_WAKE_TAIL_CHARS);
				tail = bounded.text;
				truncated = bounded.truncated || captured.truncated === true;
			}
		} catch {
			// Still wake with the event reason even if capture fails.
		}

		if (stopped || epoch.generation !== expectedGen) return;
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
		deps.wake({
			blockId,
			label: safeLabel,
			role,
			reason: safeReason,
			content,
			details: {
				blockId,
				label: safeLabel,
				role,
				reason: safeReason,
				...(tail ? { tail } : {}),
				...(truncated ? { truncated: true } : {}),
			},
		});
	}

	function handleLine(slot: StreamSlot, line: string): void {
		const parsed = parseSessionEventLine(line);
		if (!parsed) return;

		// Receiving a valid session event indicates healthy stream; reset backoff.
		slot.backoffMs = INITIAL_BACKOFF_MS;

		if (parsed.kind === "other") return;
		// A stream only speaks for the blocks of its own host and session.
		if (!slotOwns(slot, locate(parsed.blockId))) return;

		deliver(parsed.blockId, parsed);

		if (parsed.kind === "block_closed") {
			// Only a block of the local session can be one of its siblings: a remote block may share its ID.
			if (slot.host === undefined) deps.onBlocksClosed?.([parsed.blockId]);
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
				notifyStateChanged();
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
					notifyStateChanged();
					break;
				}
				deps.registry.recordExit(parsed.blockId, exitInfo);
				notifyStateChanged();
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
				notifyStateChanged();
				break;
			}
			case "program_status_changed": {
				if (parsed.root) applyRootStatus(parsed.blockId, parsed.status);
				break;
			}
			case "program_status_removed": {
				if (parsed.root) applyRootStatus(parsed.blockId, null);
				break;
			}
			case "ports_changed": {
				deps.registry.recordPorts(parsed.blockId, parsed.ports);
				notifyStateChanged();
				break;
			}
		}
	}

	function applyRootStatus(blockId: string, status: RexProgramStatus | null): void {
		const entry = deps.registry.get(blockId);
		if (!entry) return;
		const statusMuted = isStatusMuted(blockId);
		const event = deps.registry.recordProgramStatus(blockId, status, nowMs(), {
			suppressUnread: statusMuted,
		});
		notifyStateChanged();
		if (!event || !status) return;
		const normalizedState = normalizeProgramState(status.state);
		const paneRef = formatPaneRef(safeDisplayLabel(entry.label, blockId), blockId);
		if (normalizedState === "blocked") {
			if (!isBlockedNotificationMuted(blockId)) {
				deps.notify(
					`Rex pane ${paneRef} ${describeProgramStatus(status)}. Use /rex focus ${shortBlockId(blockId)} to inspect.`,
					"warning",
				);
			}
			return;
		}
		if (statusMuted) return;
		if (normalizedState === "done") {
			// The registry only reports done transitions for omp workers.
			deps.notify(`Rex worker ${paneRef} finished.`, "info");
		} else if (normalizedState === "error") {
			const detail = formatStatusDetail(status);
			deps.notify(`Rex pane ${paneRef} status: error${detail ? ` (${detail})` : ""}.`, "warning");
			if (entry.wakeOnFail) {
				const reason = detail ? `reported error status (${detail})` : "reported error status";
				void triggerWake(blockId, entry.label, entry.role, reason, true);
			}
		}
	}

	async function reconcileAfterReconnect(slot: StreamSlot): Promise<void> {
		// A remote host's reconcile outlives a change of the local session, like its wakes do.
		const epoch = slot.host === undefined ? localEpoch : resetEpoch;
		const expectedGen = epoch.generation;
		const signal = epoch.abort.signal;
		if (stopped) return;
		// Only this stream's blocks are candidates. Subscribed blocks may be untracked (e.g. a
		// status wait after /rex unwatch).
		const candidateIds = new Set<string>();
		for (const entry of deps.registry.list()) {
			if (slotOwns(slot, entry)) candidateIds.add(entry.blockId);
		}
		for (const blockId of blockListeners.keys()) {
			if (slotOwns(slot, locate(blockId))) candidateIds.add(blockId);
		}
		if (candidateIds.size === 0) return;
		try {
			const listed = await deps.rex.listBlocks(slot.sessionId, signal, paneServerScope(slot));
			if (!listed.ok || stopped || epoch.generation !== expectedGen) return;
			if (slot.host === undefined) deps.onSessionBlocksListed?.(listed.blocks);
			const liveIds = new Set(listed.blocks.map((b) => b.blockId));
			let changed = false;
			for (const blockId of candidateIds) {
				if (liveIds.has(blockId)) continue;
				// Closed while disconnected: subscribers never saw its block_closed.
				deliver(blockId, { kind: "block_closed", blockId });
				if (!deps.registry.has(blockId)) continue;
				if (isSuppressed(blockId)) {
					deps.registry.remove(blockId);
				} else {
					deps.registry.recordClosed(blockId, nowMs());
				}
				lastWakeAt.delete(blockId);
				handledExitBlocks.delete(blockId);
				changed = true;
			}
			if (changed) {
				deps.persist();
				notifyStateChanged();
				sync();
			}
		} catch {
			// Best-effort reconciliation after reconnect.
		}
	}

	function openStream(slot: StreamSlot, reconcile: boolean): void {
		const active = deps.rex.subscribeSessionEvents(slot.sessionId, paneServerScope(slot));
		slot.stream = active;
		slot.status = "running";
		refreshStatus();

		active.onLine((line) => {
			if (stopped || slot.stream !== active) return;
			handleLine(slot, line);
		});
		active.onClose(() => {
			if (slot.stream !== active) return;
			slot.stream = null;
			if (!desiredStreams().has(slot.key)) {
				closeSlot(slot);
				refreshStatus();
				return;
			}
			slot.status = "reconnecting";
			refreshStatus();
			const delay = slot.backoffMs;
			slot.backoffMs = Math.min(MAX_BACKOFF_MS, slot.backoffMs * 2);
			clearSlotTimer(slot);
			slot.reconnectTimer = setTimer(() => {
				slot.reconnectTimer = null;
				if (!desiredStreams().has(slot.key)) {
					closeSlot(slot);
					refreshStatus();
					return;
				}
				openStream(slot, true);
			}, delay);
		});

		const resumePending = resumeOnOpen.delete(slot.key);
		if (reconcile || resumePending) {
			// Events may have been lost while disconnected: let this stream's block subscribers re-read state.
			for (const blockId of [...blockListeners.keys()]) {
				if (slotOwns(slot, locate(blockId))) deliver(blockId, { kind: "stream_resumed", blockId });
			}
			void reconcileAfterReconnect(slot);
		}
	}

	function sync(): void {
		if (stopped) return;
		// A listener woken by an opening stream may unsubscribe and sync again: apply that on a fresh pass.
		if (syncing) {
			resyncRequested = true;
			return;
		}
		syncing = true;
		try {
			do {
				resyncRequested = false;
				const desired = desiredStreams();
				for (const slot of [...slots.values()]) {
					if (!desired.has(slot.key)) closeSlot(slot);
				}
				for (const key of resumeOnOpen.keys()) {
					if (!desired.has(key)) resumeOnOpen.delete(key);
				}
				for (const [key, target] of desired) {
					let slot = slots.get(key);
					if (!slot) {
						slot = {
							key,
							host: target.host,
							sessionId: target.sessionId,
							stream: null,
							status: "idle",
							reconnectTimer: null,
							backoffMs: INITIAL_BACKOFF_MS,
						};
						slots.set(key, slot);
					}
					if (slot.stream === null && slot.reconnectTimer === null) openStream(slot, false);
				}
				refreshStatus();
			} while (resyncRequested && !stopped);
		} finally {
			syncing = false;
		}
	}

	/**
	 * Closes the streams, cancels the work in flight, and forgets the bookkeeping of the sessions
	 * `scope` covers, and tells their block subscribers to re-read once their stream reopens. A
	 * local reset covers only the local session: remote hosts' streams and wakes are left alone.
	 */
	function reset(scope: "local" | "all"): void {
		const covers = (host: string | undefined): boolean => scope === "all" || host === undefined;
		bumpEpoch(localEpoch);
		if (scope === "all") bumpEpoch(resetEpoch);
		for (const slot of [...slots.values()]) {
			if (covers(slot.host)) closeSlot(slot);
		}
		for (const blockId of [...lastWakeAt.keys()]) {
			if (covers(locate(blockId)?.host)) lastWakeAt.delete(blockId);
		}
		for (const blockId of [...handledExitBlocks]) {
			if (covers(locate(blockId)?.host)) handledExitBlocks.delete(blockId);
		}
		for (const [key, host] of [...resumeOnOpen]) {
			if (covers(host)) resumeOnOpen.delete(key);
		}
		for (const blockId of blockListeners.keys()) {
			const where = locate(blockId);
			if (!covers(where?.host)) continue;
			const targetSessionId = where?.host === undefined ? sessionId : where.sessionId;
			if (targetSessionId) resumeOnOpen.set(streamKey(where?.host, targetSessionId), where?.host);
		}
		refreshStatus();
	}

	return {
		sync,
		stop() {
			stopped = true;
			blockListeners.clear();
			blockScopes.clear();
			suppressedBlocks.clear();
			reset("all");
		},
		status() {
			return currentStatus;
		},
		setSessionId(nextSessionId: string | null) {
			if (nextSessionId === sessionId) return;
			sessionId = nextSessionId;
			// Only the local session changed: remote hosts' streams and wakes keep running.
			reset("local");
			if (!stopped) sync();
		},
		resetSession() {
			reset("all");
		},
		suppressBlockEvents,
		subscribeBlockEvents,
		recordProbedStatus(blockId, status) {
			if (!stopped) applyRootStatus(blockId, status);
		},
	};
}
