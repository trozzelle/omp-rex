import { mapBounded } from "./concurrency.ts";
import {
	MAX_AMBIENT_RADAR_INTERVAL_MS,
	MIN_AMBIENT_RADAR_INTERVAL_MS,
	clampInt,
	type AmbientRadarMode,
} from "./config.ts";
import { formatPaneRef, shortBlockId, type PaneRegistry } from "./pane-registry.ts";
import { formatStatusDetail, normalizeProgramState } from "./program-status.ts";
import {
	STATUS_PROBE_CONCURRENCY,
	effectiveProgramState,
	mostUrgentRecord,
	scanAgents,
	type AgentRadarEntry,
} from "./rex-agents.ts";
import type { AmbientRadarSummary } from "./rex-ui.ts";
import {
	REX_TERMINAL_CREATOR,
	parseServerEventLine,
	type RexBlockInfo,
	type RexClient,
	type RexEventStreamHandle,
	type RexProgramStatus,
	type RexServerEvent,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export type AmbientRadarTimerHandle = ReturnType<typeof setTimeout>;
export type AmbientRadarTransportMode = "idle" | "events" | "reconnecting" | "polling";

export interface AmbientRadarDeps {
	readonly rex: Pick<
		RexClient,
		"listSessions" | "listBlocks" | "inspectSession" | "queryBlockProgramStatus"
	> &
		Partial<Pick<RexClient, "subscribeSessionEvents" | "subscribeServerEvents">>;
	readonly registry: Pick<PaneRegistry, "get" | "has">;
	readonly currentBlockId: string | null;
	readonly scope: Exclude<AmbientRadarMode, "off">;
	readonly intervalMs: number;
	readonly notify: (message: string, level: "info" | "warning" | "error") => void;
	readonly onStateChanged: () => void;
	readonly setTimer?: (fn: () => void, ms: number) => AmbientRadarTimerHandle;
	readonly clearTimer?: (handle: AmbientRadarTimerHandle) => void;
	readonly now?: () => number;
}
export interface AmbientRadarController {
	start(): void;
	stop(): void;
	setSessionId(sessionId: string | null): void;
	resetSession(): void;
	syncTracked(): void;
	mode(): AmbientRadarTransportMode;
	snapshot(): AmbientRadarSummary;
	pollNow(): Promise<void>;
}

interface AmbientBlockState {
	sessionId?: string;
	label: string;
	root: RexProgramStatus | null;
	children: Map<string, RexProgramStatus>;
}

const MAX_APP_CHARS = 32;
const MAX_TOAST_DETAIL_CHARS = 80;
const INITIAL_RECONNECT_BACKOFF_MS = 500;
const MAX_RECONNECT_BACKOFF_MS = 10_000;
const MAX_CONSECUTIVE_STREAM_FAILURES = 3;
const STREAM_STABLE_MS = 5_000;
const MAX_PENDING_EVENTS = 1024;
const MAX_KNOWN_LABELS = 512;
const MAX_PENDING_VIEW_REFRESH_SESSIONS = 32;
const MAX_PENDING_CREATED_BLOCKS = 64;
function isUnsupportedEventStreamError(error: string | undefined): boolean {
	if (!error) return false;
	return /unknown flag|unrecognized|unknown option|invalid flag|unknown shorthand/i.test(error);
}

function blockedDedupKey(
	root: RexProgramStatus | null,
	children: readonly RexProgramStatus[],
	primary: RexProgramStatus,
): string {
	const rootBlocked = root !== null && normalizeProgramState(root.state) === "blocked";
	const base = rootBlocked ? root : primary;
	const rootKey =
		base.updatedAt !== undefined
			? `u:${base.updatedAt}`
			: `s:${base.state}|${base.kind ?? ""}|${base.title ?? ""}|${base.message ?? ""}`;
	const blockedChildren = children
		.filter((child) => normalizeProgramState(child.state) === "blocked")
		.map((child) => `${child.id ?? ""}:${child.updatedAt ?? child.title ?? child.message ?? child.state}`)
		.sort()
		.join(",");
	return blockedChildren ? `${rootKey}#${blockedChildren}` : rootKey;
}

function formatBlockedToast(blockId: string, label: string, status: RexProgramStatus): string {
	const app = status.app ? sanitizeSingleLine(status.app, MAX_APP_CHARS) : "";
	const who = app ? `Rex agent ${app}` : "Rex agent";
	const paneRef = formatPaneRef(label, blockId);
	const detail = sanitizeSingleLine(formatStatusDetail(status), MAX_TOAST_DETAIL_CHARS);
	const suffix = detail ? ` (${detail})` : "";
	return `${who} ${paneRef} is blocked${suffix} — run /rex focus ${shortBlockId(blockId)}`;
}

function defaultSetTimer(fn: () => void, ms: number): AmbientRadarTimerHandle {
	const handle = setTimeout(fn, ms);
	if (typeof handle === "object" && handle !== null && "unref" in handle) {
		(handle as { unref?: () => void }).unref?.();
	}
	return handle;
}

export function createAmbientRadar(deps: AmbientRadarDeps): AmbientRadarController {
	const intervalMs = clampInt(
		deps.intervalMs,
		MIN_AMBIENT_RADAR_INTERVAL_MS,
		MAX_AMBIENT_RADAR_INTERVAL_MS,
	);
	const setTimer = deps.setTimer ?? defaultSetTimer;
	const clearTimer = deps.clearTimer ?? ((handle: AmbientRadarTimerHandle) => clearTimeout(handle));
	const now = deps.now ?? Date.now;

	let sessionId: string | null = null;
	let started = false;
	let stopped = false;
	let generation = 0;
	let timer: AmbientRadarTimerHandle | null = null;
	let activeAbort: AbortController | null = null;
	let metadataAbort: AbortController | null = null;
	let activeStream: RexEventStreamHandle | null = null;
	let transportMode: AmbientRadarTransportMode = "idle";
	let streamUnsupported = false;
	let transientPollingFallback = false;
	let hydrating = false;
	let pendingEvents: RexServerEvent[] = [];
	let pendingOverflow = false;
	let consecutiveStreamFailures = 0;
	let reconnectBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
	let hydrationBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
	let streamHydratedOk = false;
	let metadataRefreshQueued = false;
	let metadataRefreshInFlight = false;
	let activeProbeInvalidatedBlocks: Set<string> | null = null;
	let activeProbeInvalidatedSessions: Set<string> | null = null;
	let currentSummary: AmbientRadarSummary = { otherBlocked: 0, otherErrored: 0 };

	const blocks = new Map<string, AmbientBlockState>();
	const knownLabels = new Map<string, string>();
	const toastedBlocked = new Map<string, string>();
	const pendingViewRefreshSessions = new Set<string>();
	const pendingCreatedBlocks = new Map<string, Set<string>>();

	function rememberLabel(blockId: string, label: string): void {
		if (!label) return;
		if (knownLabels.size >= MAX_KNOWN_LABELS && !knownLabels.has(blockId)) {
			const oldest = knownLabels.keys().next().value;
			if (oldest !== undefined) knownLabels.delete(oldest);
		}
		knownLabels.set(blockId, label);
	}

	function clearScheduledTimer(): void {
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}
	}

	function clearPendingMetadataRefreshes(): void {
		pendingViewRefreshSessions.clear();
		pendingCreatedBlocks.clear();
		metadataRefreshQueued = false;
		if (metadataAbort !== null) {
			metadataAbort.abort();
			metadataAbort = null;
			metadataRefreshInFlight = false;
			activeProbeInvalidatedBlocks = null;
			activeProbeInvalidatedSessions = null;
		}
	}

	function abortInFlight(): void {
		if (activeAbort !== null) {
			activeAbort.abort();
			activeAbort = null;
		}
		clearPendingMetadataRefreshes();
	}

	function closeActiveStream(): void {
		if (activeStream !== null) {
			const stream = activeStream;
			activeStream = null;
			try {
				stream.kill();
			} catch {
				// Best-effort stream teardown.
			}
		}
		hydrating = false;
		pendingEvents = [];
		pendingOverflow = false;
		clearPendingMetadataRefreshes();
	}

	function supportsStreaming(): boolean {
		if (streamUnsupported || transientPollingFallback) return false;
		return deps.scope === "server"
			? typeof deps.rex.subscribeServerEvents === "function"
			: typeof deps.rex.subscribeSessionEvents === "function";
	}
	function canScan(): boolean {
		return deps.scope === "server" || sessionId !== null;
	}

	function updateSummary(next: AmbientRadarSummary): void {
		if (
			next.otherBlocked === currentSummary.otherBlocked &&
			next.otherErrored === currentSummary.otherErrored
		) {
			return;
		}
		currentSummary = next;
		deps.onStateChanged();
	}

	function recompute(emitToasts: boolean): void {
		let otherBlocked = 0;
		let otherErrored = 0;
		const currentBlockedIds = new Set<string>();
		const toasts: string[] = [];

		for (const [blockId, entry] of blocks) {
			if (blockId === deps.currentBlockId) continue;
			if (deps.registry.has(blockId, { host: undefined })) continue;

			const childrenList = Array.from(entry.children.values());
			const allRecords = entry.root ? [entry.root, ...childrenList] : childrenList;
			if (allRecords.length === 0) continue;

			const state = effectiveProgramState(allRecords);
			if (state === "blocked") {
				otherBlocked++;
				currentBlockedIds.add(blockId);
				const primary = mostUrgentRecord(allRecords);
				const dedupKey = blockedDedupKey(entry.root, childrenList, primary);
				if (toastedBlocked.get(blockId) !== dedupKey) {
					toastedBlocked.set(blockId, dedupKey);
					if (emitToasts) {
						toasts.push(formatBlockedToast(blockId, entry.label, primary));
					}
				}
			} else if (state === "error") {
				otherErrored++;
			}
		}

		for (const id of toastedBlocked.keys()) {
			if (!currentBlockedIds.has(id)) {
				toastedBlocked.delete(id);
			}
		}

		updateSummary({ otherBlocked, otherErrored });
		for (const message of toasts) {
			deps.notify(message, "warning");
		}
	}

	function replaceBlocksFromScan(
		agents: readonly AgentRadarEntry[],
		blockLabels?: ReadonlyMap<string, string>,
		preserve?: {
			readonly unverifiedBlockIds?: ReadonlySet<string>;
			readonly failedSessionIds?: ReadonlySet<string>;
		},
	): void {
		if (preserve && ((preserve.unverifiedBlockIds?.size ?? 0) > 0 || (preserve.failedSessionIds?.size ?? 0) > 0)) {
			// Keep only blocks we could not verify; anything else absent from a successful listing is gone.
			for (const [blockId, entry] of [...blocks]) {
				const keep =
					preserve.unverifiedBlockIds?.has(blockId) ||
					(entry.sessionId !== undefined && preserve.failedSessionIds?.has(entry.sessionId));
				if (!keep) blocks.delete(blockId);
			}
		} else {
			blocks.clear();
		}
		if (blockLabels) {
			for (const [blockId, label] of blockLabels) {
				if (blockId !== deps.currentBlockId) {
					rememberLabel(blockId, label);
				}
			}
		}
		for (const agent of agents) {
			if (agent.isSelf || agent.blockId === deps.currentBlockId) continue;
			rememberLabel(agent.blockId, agent.label);
			const children = new Map<string, RexProgramStatus>();
			let idx = 0;
			for (const child of agent.children ?? []) {
				const key = child.id !== undefined && child.id.length > 0 ? child.id : `__child_${idx++}`;
				children.set(key, child);
			}
			blocks.set(agent.blockId, {
				sessionId: agent.sessionId,
				label: agent.label || shortBlockId(agent.blockId),
				root: agent.rootless ? null : agent.status,
				children,
			});
		}
	}

	function resolveEventSessionId(evSessionId: string | undefined): string | null {
		return evSessionId ?? (deps.scope === "session" ? sessionId : null);
	}

	function scheduleMetadataRefresh(): void {
		if (
			stopped ||
			!started ||
			hydrating ||
			metadataRefreshQueued ||
			metadataRefreshInFlight ||
			activeStream === null ||
			pendingViewRefreshSessions.size === 0
		) {
			return;
		}
		metadataRefreshQueued = true;
		const myGen = generation;
		queueMicrotask(() => {
			metadataRefreshQueued = false;
			void flushMetadataRefresh(myGen);
		});
	}

	function queueMetadataRefresh(targetSessionId: string, createdBlockId?: string): void {
		if (
			!pendingViewRefreshSessions.has(targetSessionId) &&
			pendingViewRefreshSessions.size < MAX_PENDING_VIEW_REFRESH_SESSIONS
		) {
			pendingViewRefreshSessions.add(targetSessionId);
		}
		if (
			createdBlockId &&
			createdBlockId !== deps.currentBlockId &&
			pendingViewRefreshSessions.has(targetSessionId)
		) {
			let createdSet = pendingCreatedBlocks.get(targetSessionId);
			if (!createdSet) {
				createdSet = new Set();
				pendingCreatedBlocks.set(targetSessionId, createdSet);
			}
			if (createdSet.size < MAX_PENDING_CREATED_BLOCKS) {
				createdSet.add(createdBlockId);
			}
		}
		scheduleMetadataRefresh();
	}

	async function flushMetadataRefresh(myGen: number): Promise<void> {
		if (
			stopped ||
			!started ||
			myGen !== generation ||
			hydrating ||
			metadataRefreshInFlight ||
			activeStream === null ||
			pendingViewRefreshSessions.size === 0
		) {
			return;
		}
		const sessions = Array.from(pendingViewRefreshSessions);
		const createdBySession = new Map<string, string[]>();
		for (const [sid, ids] of pendingCreatedBlocks) {
			createdBySession.set(sid, Array.from(ids));
		}
		pendingViewRefreshSessions.clear();
		pendingCreatedBlocks.clear();

		metadataRefreshInFlight = true;
		const controller = new AbortController();
		metadataAbort = controller;
		const invalidatedBlocks = new Set<string>();
		const invalidatedSessions = new Set<string>();
		activeProbeInvalidatedBlocks = invalidatedBlocks;
		activeProbeInvalidatedSessions = invalidatedSessions;
		let changed = false;
		try {
			for (const sid of sessions) {
				if (stopped || myGen !== generation || controller.signal.aborted) break;
				if (invalidatedSessions.has(sid)) continue;
				const res = await deps.rex.listBlocks(sid, controller.signal);
				if (stopped || myGen !== generation || controller.signal.aborted) break;
				if (invalidatedSessions.has(sid)) continue;
				const byId = new Map<string, RexBlockInfo>();
				if (res.ok) {
					for (const block of res.blocks) {
						byId.set(block.blockId, block);
						if (block.blockId === deps.currentBlockId) continue;
						if (block.label) {
							rememberLabel(block.blockId, block.label);
						}
						const existing = blocks.get(block.blockId);
						if (existing) {
							existing.label = block.label || shortBlockId(block.blockId);
							existing.sessionId = sid;
						}
					}
				}

				const createdIds = createdBySession.get(sid);
				if (!createdIds || createdIds.length === 0) continue;
				const toProbe = createdIds.filter((blockId) => {
					if (blockId === deps.currentBlockId) return false;
					if (invalidatedBlocks.has(blockId)) return false;
					if (deps.registry.has(blockId, { host: undefined })) return false;
					if (blocks.has(blockId)) return false;
					const info = byId.get(blockId);
					if (info && info.creatorName !== REX_TERMINAL_CREATOR) return false;
					return true;
				});
				if (toProbe.length === 0) continue;

				const probed = await mapBounded(
					toProbe,
					STATUS_PROBE_CONCURRENCY,
					async (blockId) => {
						const statusRes = await deps.rex.queryBlockProgramStatus(
							sid,
							blockId,
							controller.signal,
						);
						return { blockId, statusRes };
					},
					() => stopped || myGen !== generation || controller.signal.aborted,
				);
				if (stopped || myGen !== generation || controller.signal.aborted) break;

				if (invalidatedSessions.has(sid)) continue;
				for (const item of probed) {
					if (!item) continue;
					const { blockId, statusRes } = item;
					if (!statusRes.ok) continue;
					if (invalidatedBlocks.has(blockId) || blocks.has(blockId)) continue;
					const children = new Map<string, RexProgramStatus>();
					let idx = 0;
					for (const child of statusRes.children ?? []) {
						const key = child.id !== undefined && child.id.length > 0 ? child.id : `__child_${idx++}`;
						children.set(key, child);
					}
					const root = statusRes.root ?? null;
					if (root === null && children.size === 0) continue;
					blocks.set(blockId, {
						sessionId: sid,
						label: knownLabels.get(blockId) ?? shortBlockId(blockId),
						root,
						children,
					});
					changed = true;
				}
			}
			if (changed && !stopped && myGen === generation && !controller.signal.aborted) {
				recompute(true);
			}
		} catch {
			// Best-effort metadata refresh; live status events still flow.
		} finally {
			if (metadataAbort === controller) {
				metadataAbort = null;
				metadataRefreshInFlight = false;
				activeProbeInvalidatedBlocks = null;
				activeProbeInvalidatedSessions = null;
			}
			if (
				!stopped &&
				started &&
				myGen === generation &&
				!hydrating &&
				activeStream !== null &&
				pendingViewRefreshSessions.size > 0
			) {
				scheduleMetadataRefresh();
			}
		}
	}

	function applyServerEvent(ev: RexServerEvent): boolean {
		switch (ev.kind) {
			case "session_destroyed": {
				activeProbeInvalidatedSessions?.add(ev.sessionId);
				pendingViewRefreshSessions.delete(ev.sessionId);
				pendingCreatedBlocks.delete(ev.sessionId);
				let changed = false;
				for (const [blockId, entry] of blocks) {
					if (entry.sessionId === ev.sessionId) {
						blocks.delete(blockId);
						changed = true;
					}
				}
				return changed;
			}
			case "block_closed": {
				activeProbeInvalidatedBlocks?.add(ev.blockId);
				knownLabels.delete(ev.blockId);
				for (const createdSet of pendingCreatedBlocks.values()) {
					createdSet.delete(ev.blockId);
				}
				return blocks.delete(ev.blockId);
			}
			case "block_created": {
				const sid = resolveEventSessionId(ev.sessionId);
				if (sid && ev.blockId !== deps.currentBlockId) {
					queueMetadataRefresh(sid, ev.blockId);
				}
				return false;
			}
			case "session_view_changed": {
				const sid = resolveEventSessionId(ev.sessionId);
				if (sid) {
					queueMetadataRefresh(sid);
				}
				return false;
			}
			case "program_status_changed": {
				if (ev.blockId === deps.currentBlockId) return false;
				activeProbeInvalidatedBlocks?.add(ev.blockId);
				let entry = blocks.get(ev.blockId);
				if (!entry) {
					if (!ev.status) return false;
					entry = {
						sessionId: ev.sessionId ?? (deps.scope === "session" ? (sessionId ?? undefined) : undefined),
						label: knownLabels.get(ev.blockId) ?? shortBlockId(ev.blockId),
						root: null,
						children: new Map(),
					};
					blocks.set(ev.blockId, entry);
				} else if (ev.sessionId) {
					entry.sessionId = ev.sessionId;
				}
				if (ev.root) {
					entry.root = ev.status;
				} else if (ev.status) {
					entry.children.set(ev.recordId, ev.status);
				} else {
					entry.children.delete(ev.recordId);
				}
				if (entry.root === null && entry.children.size === 0) {
					blocks.delete(ev.blockId);
				}
				return true;
			}
			case "program_status_removed": {
				activeProbeInvalidatedBlocks?.add(ev.blockId);
				const entry = blocks.get(ev.blockId);
				if (!entry) return false;
				for (const id of ev.ids) {
					if (id === "") entry.root = null;
					else entry.children.delete(id);
				}
				if (entry.root === null && entry.children.size === 0) {
					blocks.delete(ev.blockId);
				}
				return true;
			}
			case "other":
				return false;
		}
	}
	function scheduleNextPoll(): void {
		clearScheduledTimer();
		if (stopped || !started) return;
		transportMode = "polling";
		const scheduledGen = generation;
		timer = setTimer(() => {
			timer = null;
			if (stopped || !started || scheduledGen !== generation) return;
			void pollNow().finally(() => {
				if (!stopped && started && scheduledGen === generation && timer === null && transportMode === "polling") {
					scheduleNextPoll();
				}
			});
		}, intervalMs);
	}

	function scheduleRehydrate(myGen: number): void {
		clearScheduledTimer();
		if (stopped || !started || myGen !== generation || activeStream === null) return;
		const delay = hydrationBackoffMs;
		hydrationBackoffMs = Math.min(hydrationBackoffMs * 2, Math.max(MAX_RECONNECT_BACKOFF_MS, intervalMs));
		timer = setTimer(() => {
			timer = null;
			if (stopped || !started || myGen !== generation || activeStream === null || activeAbort !== null) {
				return;
			}
			hydrating = true;
			pendingEvents = [];
			pendingOverflow = false;
			void runScan(true);
		}, delay);
	}

	async function runScan(replayBuffered: boolean): Promise<void> {
		if (stopped || activeAbort !== null || !canScan()) return;
		const myGen = generation;
		const controller = new AbortController();
		activeAbort = controller;
		try {
			const res = await scanAgents(
				{
					rex: deps.rex,
					registry: deps.registry,
					currentSessionId: sessionId,
					currentBlockId: deps.currentBlockId,
				},
				{
					scope: deps.scope,
					state: "all",
					includeSelf: false,
					redactForeignText: false,
					signal: controller.signal,
				},
			);
			if (stopped || myGen !== generation || controller.signal.aborted) return;
			const partial = res.ok && (res.warnings.length > 0 || (res.failedProbes ?? 0) > 0);
			if (res.ok) {
				const incomplete = partial || res.truncated;
				replaceBlocksFromScan(
					res.agents,
					res.blockLabels,
					incomplete ? { unverifiedBlockIds: res.unverifiedBlockIds, failedSessionIds: res.failedSessionIds } : undefined,
				);
				if (!partial) hydrationBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
				if (replayBuffered && activeStream !== null) streamHydratedOk = true;
				if (replayBuffered && activeStream !== null && transportMode === "reconnecting") {
					transportMode = "events";
				}
			}
			if (replayBuffered) {
				const buffered = pendingEvents;
				const overflowed = pendingOverflow;
				pendingEvents = [];
				pendingOverflow = false;
				hydrating = false;
				for (const ev of buffered) {
					applyServerEvent(ev);
				}
				recompute(true);
				if (res.ok) {
					if (overflowed && activeStream !== null) {
						// Re-hydrate if a burst exceeded the buffer cap during baseline scan.
						hydrating = true;
						queueMicrotask(() => {
							if (!stopped && started && myGen === generation && activeStream !== null) {
								void runScan(true);
							}
						});
					} else if (activeStream !== null) {
						if (partial) scheduleRehydrate(myGen);
						if (pendingViewRefreshSessions.size > 0) scheduleMetadataRefresh();
					}
				} else if (activeStream !== null) {
					scheduleRehydrate(myGen);
					if (pendingViewRefreshSessions.size > 0) scheduleMetadataRefresh();
				}
			} else if (res.ok) {
				recompute(true);
			}
		} catch {
			if (replayBuffered && !stopped && myGen === generation && !controller.signal.aborted) {
				const buffered = pendingEvents;
				pendingEvents = [];
				pendingOverflow = false;
				hydrating = false;
				for (const ev of buffered) {
					applyServerEvent(ev);
				}
				recompute(true);
				if (activeStream !== null) {
					scheduleRehydrate(myGen);
				}
			}
		} finally {
			if (activeAbort === controller) {
				activeAbort = null;
			}
		}
	}

	async function pollNow(): Promise<void> {
		return runScan(false);
	}

	function enterPollingFallback(permanent: boolean): void {
		if (permanent) {
			streamUnsupported = true;
		} else {
			transientPollingFallback = true;
		}
		closeActiveStream();
		clearScheduledTimer();
		if (stopped || !started) return;
		transportMode = "polling";
		const myGen = generation;
		if (canScan() && activeAbort === null) {
			void pollNow().finally(() => {
				if (!stopped && started && myGen === generation && timer === null && transportMode === "polling") {
					scheduleNextPoll();
				}
			});
		} else {
			scheduleNextPoll();
		}
	}

	function scheduleReconnect(myGen: number): void {
		clearScheduledTimer();
		if (stopped || !started || myGen !== generation) return;
		transportMode = "reconnecting";
		const delay = reconnectBackoffMs;
		reconnectBackoffMs = Math.min(reconnectBackoffMs * 2, MAX_RECONNECT_BACKOFF_MS);
		timer = setTimer(() => {
			timer = null;
			if (stopped || !started || myGen !== generation) return;
			openEventStream(true);
		}, delay);
	}

	function openEventStream(reconnecting = false): void {
		if (stopped || !started || !canScan()) return;
		if (!supportsStreaming()) {
			enterPollingFallback(streamUnsupported);
			return;
		}
		clearScheduledTimer();
		closeActiveStream();
		abortInFlight();

		const myGen = generation;
		transportMode = reconnecting ? "reconnecting" : "events";
		hydrationBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
		streamHydratedOk = false;
		hydrating = true;
		pendingEvents = [];
		pendingOverflow = false;

		const openedAt = now();
		let closed = false;
		let sawLine = false;
		const stream =
			deps.scope === "server"
				? deps.rex.subscribeServerEvents!()
				: deps.rex.subscribeSessionEvents!(sessionId!);
		activeStream = stream;

		stream.onLine((line) => {
			if (closed || stream !== activeStream || stopped || myGen !== generation) return;
			const ev = parseServerEventLine(line);
			if (!ev) return;
			sawLine = true;
			if (transportMode === "reconnecting") transportMode = "events";
			if (ev.kind === "other") return;
			if (hydrating) {
				if (pendingEvents.length < MAX_PENDING_EVENTS) {
					pendingEvents.push(ev);
				} else {
					pendingOverflow = true;
				}
				return;
			}
			if (applyServerEvent(ev)) {
				recompute(true);
			}
		});

		stream.onClose((_code, error) => {
			if (closed || stream !== activeStream || stopped || myGen !== generation) return;
			closed = true;
			activeStream = null;
			hydrating = false;
			pendingEvents = [];
			pendingOverflow = false;
			abortInFlight();
			if (isUnsupportedEventStreamError(error)) {
				enterPollingFallback(true);
				return;
			}
			const uptimeMs = now() - openedAt;
			if (uptimeMs >= STREAM_STABLE_MS && (sawLine || streamHydratedOk)) {
				consecutiveStreamFailures = 0;
				reconnectBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
			} else {
				consecutiveStreamFailures++;
				if (consecutiveStreamFailures >= MAX_CONSECUTIVE_STREAM_FAILURES) {
					enterPollingFallback(false);
					return;
				}
			}
			scheduleReconnect(myGen);
		});

		if (activeStream === stream && !closed) {
			void runScan(true);
		}
	}
	function activate(): void {
		if (stopped || !started) return;
		if (!canScan()) {
			if (!supportsStreaming()) {
				scheduleNextPoll();
			}
			return;
		}
		if (supportsStreaming()) {
			openEventStream();
		} else {
			transportMode = "polling";
			const startGen = generation;
			void pollNow().finally(() => {
				if (!stopped && started && startGen === generation && timer === null && transportMode === "polling") {
					scheduleNextPoll();
				}
			});
		}
	}

	return {
		start(): void {
			if (stopped || started) return;
			started = true;
			activate();
		},

		stop(): void {
			if (stopped) return;
			stopped = true;
			started = false;
			transportMode = "idle";
			generation++;
			clearScheduledTimer();
			closeActiveStream();
			abortInFlight();
			blocks.clear();
			knownLabels.clear();
			toastedBlocked.clear();
			updateSummary({ otherBlocked: 0, otherErrored: 0 });
		},

		setSessionId(nextSessionId: string | null): void {
			const changed = sessionId !== nextSessionId;
			sessionId = nextSessionId;
			if (!changed || !started || stopped) return;
			if (deps.scope === "session") {
				generation++;
				transientPollingFallback = false;
				consecutiveStreamFailures = 0;
				reconnectBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
				hydrationBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
				clearScheduledTimer();
				closeActiveStream();
				abortInFlight();
				blocks.clear();
				toastedBlocked.clear();
				updateSummary({ otherBlocked: 0, otherErrored: 0 });
				if (nextSessionId !== null) {
					activate();
				} else {
					transportMode = "idle";
				}
			} else if (nextSessionId !== null && activeStream === null && activeAbort === null && transportMode === "idle") {
				activate();
			}
		},

		resetSession(): void {
			if (stopped) return;
			started = false;
			transportMode = "idle";
			transientPollingFallback = false;
			consecutiveStreamFailures = 0;
			reconnectBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
			hydrationBackoffMs = INITIAL_RECONNECT_BACKOFF_MS;
			generation++;
			clearScheduledTimer();
			closeActiveStream();
			abortInFlight();
			blocks.clear();
			knownLabels.clear();
			toastedBlocked.clear();
			updateSummary({ otherBlocked: 0, otherErrored: 0 });
		},
		syncTracked(): void {
			if (stopped) return;
			recompute(false);
		},

		mode(): AmbientRadarTransportMode {
			return transportMode;
		},

		snapshot(): AmbientRadarSummary {
			return currentSummary;
		},

		pollNow,
	};
}
