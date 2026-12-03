import {
	buildReadCursor,
	computeIncrementalCapture,
	formatPatternDisplay,
	normalizeCaptureLines,
	type CompiledOutputPattern,
	type PaneReadCursor,
} from "./pane-output.ts";
import {
	formatPaneRef,
	formatPaneSummary,
	shortBlockId,
	type PaneEntry,
	type PaneRegistry,
	type WorkerMode,
} from "./pane-registry.ts";
import type {
	BlockEventListener,
	BlockStreamEvent,
	ReleaseBlockSuppression,
	SuppressBlockEventsOptions,
} from "./pane-watcher.ts";
import {
	describeProgramStatus,
	normalizeProgramState,
	type NormalizedProgramState,
} from "./program-status.ts";
import type { RexClient, RexListeningPort, RexProgramStatus } from "./rex.ts";
import { MAX_CAPTURE_OUTPUT_CHARS, formatBoundedCapture, sanitizeSingleLine } from "./text.ts";

export const WAIT_FOR_MODES = ["auto", "exit", "status", "port", "pattern"] as const;
export type WaitForMode = (typeof WAIT_FOR_MODES)[number];
export type PaneWaitTarget = Exclude<WaitForMode, "auto">;

/** Multi-pane wait: `all` waits for every pane to settle, `any` returns on the first. */
export const WAIT_MODES = ["all", "any"] as const;
export type WaitMode = (typeof WAIT_MODES)[number];

/**
 * omp reports `idle` between retries as well as after an interrupt, and Rex drops the root
 * record on Ctrl+C or a new prompt. A status wait treats idle-after-working as final only once
 * it has lasted this long without new activity.
 */
export const IDLE_SETTLE_MS = 15_000;

/** Fallback probe cadence for a port wait; Rex's own background scan is far slower on idle terminals. */
export const PORT_FALLBACK_POLL_MS = 1000;
/** Capture cadence for a pattern wait, which has no output event to subscribe to. */
export const PATTERN_POLL_MS = 250;

export type PaneWaitResult =
	| {
			readonly outcome: "status_done" | "status_error" | "status_blocked";
			readonly status: RexProgramStatus;
	  }
	| { readonly outcome: "status_idle"; readonly status: RexProgramStatus | null }
	| {
			readonly outcome: "port_ready";
			readonly ports: readonly RexListeningPort[];
			readonly targetPort?: number;
	  }
	| {
			readonly outcome: "pattern_matched";
			readonly pattern: string;
			readonly ignoreCase: boolean;
			readonly matchedLine: string;
			/** Set when the pane exited before the wait settled (its output still matched). */
			readonly exitedAfterMatch?: { readonly exitCode: number; readonly error?: string };
	  }
	| { readonly outcome: "exited"; readonly exitCode: number; readonly error?: string }
	| { readonly outcome: "closed" }
	| { readonly outcome: "timed_out" }
	| { readonly outcome: "aborted" }
	| { readonly outcome: "error"; readonly error: string };

export interface PaneWaitTimers {
	readonly nowMs: () => number;
	readonly setTimer: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer: (handle: unknown) => void;
}

export interface PaneWaitDeps {
	readonly rex: Pick<
		RexClient,
		"waitBlock" | "captureBlock" | "closeBlocks" | "queryBlockProgramStatus" | "queryBlockPorts"
	>;
	readonly registry: PaneRegistry;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (
		blockId: string,
		options?: SuppressBlockEventsOptions,
	) => ReleaseBlockSuppression;
	readonly subscribeBlockEvents: (blockId: string, listener: BlockEventListener) => () => void;
	/** The pane watcher's status sink, so probed statuses record and toast like live events. */
	readonly recordProbedStatus: (blockId: string, status: RexProgramStatus | null) => void;
}

/**
 * `auto` resolves to `port` or `pattern` when one was supplied, `status` for interactive workers
 * (they never exit on their own), else `exit`. A bare worker mode is accepted for legacy callers.
 */
export function resolveWaitFor(
	requested: WaitForMode,
	options?: WorkerMode | { readonly workerMode?: WorkerMode; readonly port?: number; readonly pattern?: string },
): PaneWaitTarget {
	if (requested !== "auto") return requested;
	const resolved = typeof options === "string" ? { workerMode: options } : options;
	if (resolved?.port !== undefined) return "port";
	if (resolved?.pattern !== undefined) return "pattern";
	return resolved?.workerMode === "interactive" ? "status" : "exit";
}

export function removeClosedBlock(
	deps: Pick<PaneWaitDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
): void {
	deps.registry.remove(blockId);
	deps.onBlocksClosed?.([blockId]);
	deps.onRegistryChanged();
}

/**
 * Captures a pane and formats its bounded tail. `onCaptured` sees every successful raw capture
 * so callers can advance a read cursor over exactly the output they return.
 */
export async function captureBoundedTail(
	rex: Pick<RexClient, "captureBlock">,
	blockId: string,
	maxLines: number,
	signal?: AbortSignal,
	maxChars?: number,
	onCaptured?: (captured: { readonly text: string; readonly truncated?: boolean }) => void,
): Promise<string> {
	const captured = await rex.captureBlock(blockId, signal);
	if (!captured.ok) return "";
	onCaptured?.(captured);
	const formatted = formatBoundedCapture(captured, maxLines, maxChars);
	const parts: string[] = [];
	if (formatted.banner) parts.push(formatted.banner);
	if (formatted.text.length > 0) parts.push(formatted.text);
	return parts.join("\n");
}

/** Brings the registry in line with a finished wait (exit recorded, closed pane dropped, final status kept). */
export function applyWaitResult(
	deps: Pick<PaneWaitDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
	result: PaneWaitResult,
	nowMs: () => number,
): void {
	switch (result.outcome) {
		case "exited":
			deps.registry.hydrateExit(blockId, {
				exitCode: result.exitCode,
				...(result.error ? { error: result.error } : {}),
				at: nowMs(),
			});
			return;
		case "closed":
			if (deps.registry.has(blockId)) removeClosedBlock(deps, blockId);
			return;
		case "status_done":
		case "status_error":
		case "status_blocked":
		case "status_idle":
			deps.registry.recordProgramStatus(blockId, result.status, nowMs(), { suppressUnread: true });
			return;
		case "port_ready":
			deps.registry.recordPorts(blockId, result.ports);
			return;
		case "pattern_matched":
			if (result.exitedAfterMatch && deps.registry.get(blockId)?.state !== "exited") {
				deps.registry.hydrateExit(blockId, { ...result.exitedAfterMatch, at: nowMs() });
			}
			return;
		default:
			return;
	}
}

export async function autoClosePane(
	deps: Pick<PaneWaitDeps, "rex" | "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
	subject = "pane",
): Promise<{ readonly closed: boolean; readonly warning?: string }> {
	const closeRes = await deps.rex.closeBlocks([blockId]);
	if (!closeRes.ok) {
		return {
			closed: false,
			warning: `Could not auto-close ${subject} (${closeRes.error}); pane remains tracked.`,
		};
	}
	removeClosedBlock(deps, blockId);
	return { closed: true };
}

export async function waitForPaneExit(
	rex: Pick<RexClient, "waitBlock">,
	sessionId: string,
	blockId: string,
	timeoutSeconds: number,
	signal?: AbortSignal,
): Promise<PaneWaitResult> {
	const waited = await rex.waitBlock(sessionId, blockId, { timeoutSeconds, signal });
	if (!waited.ok) {
		return waited.error === "aborted" ? { outcome: "aborted" } : { outcome: "error", error: waited.error };
	}
	if (waited.outcome === "exited") {
		return {
			outcome: "exited",
			exitCode: waited.exitCode,
			...(waited.error ? { error: waited.error } : {}),
		};
	}
	return { outcome: waited.outcome };
}

function isStatusSnapshotStale(
	entry: Pick<PaneEntry, "lastDispatchedAt" | "lastDispatchedStatusAt">,
	root: RexProgramStatus,
): boolean {
	if (entry.lastDispatchedAt === undefined) return false;
	if (root.updatedAt === undefined) return true;
	if (entry.lastDispatchedStatusAt !== undefined && root.updatedAt === entry.lastDispatchedStatusAt) {
		return true;
	}
	const updatedMs = Date.parse(root.updatedAt);
	if (!Number.isFinite(updatedMs)) return true;
	return updatedMs < entry.lastDispatchedAt - 1000;
}

function matchTerminalStatus(
	status: RexProgramStatus,
	state: NormalizedProgramState,
	stopOnBlocked: boolean,
): PaneWaitResult | null {
	if (state === "done") return { outcome: "status_done", status };
	if (state === "error") return { outcome: "status_error", status };
	if (state === "blocked" && stopOnBlocked) return { outcome: "status_blocked", status };
	return null;
}

/**
 * Waits for a terminal root status (done, error, optionally blocked), an exit, or a close.
 * Subscribes before probing so fast transitions are never missed, re-probes after the event
 * stream reconnects, and settles `status_idle` when a working pane goes idle or drops its status
 * for IDLE_SETTLE_MS.
 */
export async function waitForPaneStatus(
	deps: Pick<PaneWaitDeps, "rex" | "subscribeBlockEvents" | "recordProbedStatus">,
	sessionId: string,
	entry: PaneEntry,
	options: {
		readonly timeoutSeconds: number;
		readonly stopOnBlocked: boolean;
		readonly timers: PaneWaitTimers;
		readonly signal?: AbortSignal;
	},
): Promise<PaneWaitResult> {
	const { timers, signal, stopOnBlocked } = options;
	if (signal?.aborted) return { outcome: "aborted" };

	let settled = false;
	let sawActive = false;
	// Bumped on every live root status event; a probe that started before one is stale.
	let liveSeq = 0;
	let idleStatus: RexProgramStatus | null = null;
	let idleTimer: { readonly handle: unknown } | null = null;
	let timeoutTimer: { readonly handle: unknown } | null = null;
	let unsubscribe: (() => void) | null = null;
	const probeAbort = new AbortController();

	const { promise: waitPromise, resolve: resolveWait } = Promise.withResolvers<PaneWaitResult>();
	const settle = (result: PaneWaitResult): void => {
		if (settled) return;
		settled = true;
		resolveWait(result);
	};
	const clearIdleTimer = (): void => {
		if (idleTimer) {
			timers.clearTimer(idleTimer.handle);
			idleTimer = null;
		}
	};

	const onRootStatus = (status: RexProgramStatus | null): void => {
		const state = status ? normalizeProgramState(status.state) : null;
		if (status && state) {
			const matched = matchTerminalStatus(status, state, stopOnBlocked);
			if (matched) {
				settle(matched);
				return;
			}
		}
		if (state === "working" || state === "blocked") {
			sawActive = true;
			clearIdleTimer();
		} else if ((state === null || state === "idle") && sawActive) {
			idleStatus = status;
			if (!idleTimer) {
				idleTimer = {
					handle: timers.setTimer(() => {
						idleTimer = null;
						settle({ outcome: "status_idle", status: idleStatus });
					}, IDLE_SETTLE_MS),
				};
			}
		}
	};

	const probe = async (): Promise<void> => {
		const seqAtStart = liveSeq;
		try {
			const res = await deps.rex.queryBlockProgramStatus(sessionId, entry.blockId, probeAbort.signal);
			if (settled || liveSeq !== seqAtStart || !res.ok) return;
			if (res.root && isStatusSnapshotStale(entry, res.root)) return;
			deps.recordProbedStatus(entry.blockId, res.root);
			onRootStatus(res.root);
		} catch {
			// Probe failures are not fatal: live events, timeout, or abort settle the wait.
		}
	};

	const onEvent = (ev: BlockStreamEvent): void => {
		if (settled) return;
		switch (ev.kind) {
			case "program_status_changed":
				if (!ev.root) return;
				liveSeq++;
				onRootStatus(ev.status);
				return;
			case "program_status_removed":
				if (!ev.root) return;
				liveSeq++;
				onRootStatus(null);
				return;
			case "child_exited":
				settle({
					outcome: "exited",
					exitCode: ev.exitCode,
					...(ev.error !== undefined ? { error: ev.error } : {}),
				});
				return;
			case "block_closed":
				settle({ outcome: "closed" });
				return;
			case "stream_resumed":
				void probe();
				return;
			default:
				return;
		}
	};

	const onAbort = (): void => settle({ outcome: "aborted" });

	try {
		signal?.addEventListener("abort", onAbort, { once: true });
		unsubscribe = deps.subscribeBlockEvents(entry.blockId, onEvent);
		timeoutTimer = {
			handle: timers.setTimer(() => settle({ outcome: "timed_out" }), options.timeoutSeconds * 1000),
		};
		void probe();
		return await waitPromise;
	} finally {
		probeAbort.abort();
		if (timeoutTimer) timers.clearTimer(timeoutTimer.handle);
		clearIdleTimer();
		signal?.removeEventListener("abort", onAbort);
		unsubscribe?.();
	}
}

/** First line of the capture (or of its delta since `baseline`) that matches, else null. */
function findPatternMatch(
	captured: { readonly text: string; readonly truncated?: boolean },
	pattern: CompiledOutputPattern,
	baseline: PaneReadCursor | undefined,
	sinceLastRead: boolean,
): string | null {
	const lines = sinceLastRead
		? computeIncrementalCapture(baseline, captured).lines
		: normalizeCaptureLines(captured.text);
	for (const line of lines) {
		if (pattern.regex.test(line)) return line;
	}
	return null;
}

function patternMatchedResult(
	pattern: CompiledOutputPattern,
	line: string,
	exitedAfterMatch?: { readonly exitCode: number; readonly error?: string },
): PaneWaitResult {
	return {
		outcome: "pattern_matched",
		pattern: pattern.source,
		ignoreCase: pattern.ignoreCase,
		matchedLine: sanitizeSingleLine(line, 200),
		...(exitedAfterMatch ? { exitedAfterMatch } : {}),
	};
}

/**
 * Waits for the pane to listen on a TCP port (any port, or `targetPort`), failing fast on exit or
 * close. Subscribes before probing so a bind between probe and subscribe is never missed; probes
 * are serialized and repeat every PORT_FALLBACK_POLL_MS while unsettled, because a quiet terminal
 * produces no `ports_changed` event for a long time.
 */
export async function waitForPanePort(
	deps: Pick<PaneWaitDeps, "rex" | "subscribeBlockEvents">,
	entry: Pick<PaneEntry, "blockId">,
	options: {
		readonly timeoutSeconds: number;
		readonly targetPort?: number;
		readonly timers: PaneWaitTimers;
		readonly signal?: AbortSignal;
	},
): Promise<PaneWaitResult> {
	const { timers, signal, targetPort } = options;
	if (signal?.aborted) return { outcome: "aborted" };

	let settled = false;
	let probeInFlight = false;
	let probeRequested = false;
	let timeoutTimer: { readonly handle: unknown } | null = null;
	let pollTimer: { readonly handle: unknown } | null = null;
	let unsubscribe: (() => void) | null = null;
	const probeAbort = new AbortController();

	const { promise: waitPromise, resolve: resolveWait } = Promise.withResolvers<PaneWaitResult>();
	const settle = (result: PaneWaitResult): void => {
		if (settled) return;
		settled = true;
		resolveWait(result);
	};
	const clearPollTimer = (): void => {
		if (pollTimer) {
			timers.clearTimer(pollTimer.handle);
			pollTimer = null;
		}
	};
	const matches = (ports: readonly RexListeningPort[]): boolean =>
		targetPort === undefined ? ports.length > 0 : ports.some((p) => p.port === targetPort);
	const ready = (ports: readonly RexListeningPort[]): PaneWaitResult => ({
		outcome: "port_ready",
		ports,
		...(targetPort !== undefined ? { targetPort } : {}),
	});

	const probe = async (): Promise<void> => {
		if (settled) return;
		if (probeInFlight) {
			probeRequested = true;
			return;
		}
		probeInFlight = true;
		clearPollTimer();
		try {
			const res = await deps.rex.queryBlockPorts(entry.blockId, probeAbort.signal);
			if (settled) return;
			if (res.ok && matches(res.ports)) {
				settle(ready(res.ports));
				return;
			}
		} catch {
			// Probe failures are not fatal: events, the next probe, timeout, or abort settle the wait.
		} finally {
			probeInFlight = false;
		}
		if (settled) return;
		if (probeRequested) {
			probeRequested = false;
			void probe();
			return;
		}
		pollTimer = {
			handle: timers.setTimer(() => {
				pollTimer = null;
				void probe();
			}, PORT_FALLBACK_POLL_MS),
		};
	};

	const onEvent = (ev: BlockStreamEvent): void => {
		if (settled) return;
		switch (ev.kind) {
			case "ports_changed":
				if (matches(ev.ports)) settle(ready(ev.ports));
				return;
			case "child_exited":
				settle({
					outcome: "exited",
					exitCode: ev.exitCode,
					...(ev.error !== undefined ? { error: ev.error } : {}),
				});
				return;
			case "block_closed":
				settle({ outcome: "closed" });
				return;
			case "stream_resumed":
				void probe();
				return;
			default:
				return;
		}
	};

	const onAbort = (): void => settle({ outcome: "aborted" });

	try {
		signal?.addEventListener("abort", onAbort, { once: true });
		unsubscribe = deps.subscribeBlockEvents(entry.blockId, onEvent);
		timeoutTimer = {
			handle: timers.setTimer(() => settle({ outcome: "timed_out" }), options.timeoutSeconds * 1000),
		};
		void probe();
		return await waitPromise;
	} finally {
		settled = true;
		probeAbort.abort();
		if (timeoutTimer) timers.clearTimer(timeoutTimer.handle);
		clearPollTimer();
		signal?.removeEventListener("abort", onAbort);
		unsubscribe?.();
	}
}

/**
 * Waits for a captured output line to match `pattern`, failing fast on close. With
 * `sinceLastRead`, only output after the pane's read cursor at wait start is considered. An exit
 * runs one last capture first, so a command that prints the line and exits between polls still
 * matches. The read cursor itself is never advanced here.
 */
export async function waitForPanePattern(
	deps: Pick<PaneWaitDeps, "rex" | "subscribeBlockEvents">,
	entry: Pick<PaneEntry, "blockId" | "readCursor">,
	options: {
		readonly pattern: CompiledOutputPattern;
		readonly sinceLastRead?: boolean;
		readonly timeoutSeconds: number;
		readonly timers: PaneWaitTimers;
		readonly signal?: AbortSignal;
	},
): Promise<PaneWaitResult> {
	const { timers, signal, pattern } = options;
	if (signal?.aborted) return { outcome: "aborted" };

	const sinceLastRead = options.sinceLastRead === true;
	const baselineCursor = sinceLastRead ? entry.readCursor : undefined;
	let settled = false;
	let exiting = false;
	let pendingExit: PaneWaitResult | null = null;
	let pollInFlight = false;
	let timeoutTimer: { readonly handle: unknown } | null = null;
	let pollTimer: { readonly handle: unknown } | null = null;
	let unsubscribe: (() => void) | null = null;
	const pollAbort = new AbortController();
	const finalAbort = new AbortController();

	const { promise: waitPromise, resolve: resolveWait } = Promise.withResolvers<PaneWaitResult>();
	const settle = (result: PaneWaitResult): void => {
		if (settled) return;
		settled = true;
		resolveWait(result);
	};
	const clearPollTimer = (): void => {
		if (pollTimer) {
			timers.clearTimer(pollTimer.handle);
			pollTimer = null;
		}
	};

	const poll = async (): Promise<void> => {
		if (settled || exiting || pollInFlight) return;
		pollInFlight = true;
		try {
			const captured = await deps.rex.captureBlock(entry.blockId, pollAbort.signal);
			if (settled || exiting) return;
			if (captured.ok) {
				const line = findPatternMatch(captured, pattern, baselineCursor, sinceLastRead);
				if (line !== null) {
					settle(patternMatchedResult(pattern, line));
					return;
				}
			}
		} catch {
			// Capture failures are not fatal: the next poll, an event, timeout, or abort settles the wait.
		} finally {
			pollInFlight = false;
		}
		if (settled || exiting) return;
		pollTimer = {
			handle: timers.setTimer(() => {
				pollTimer = null;
				void poll();
			}, PATTERN_POLL_MS),
		};
	};

	const settleExited = async (ev: Extract<BlockStreamEvent, { kind: "child_exited" }>): Promise<void> => {
		exiting = true;
		clearPollTimer();
		pollAbort.abort();
		const exited: PaneWaitResult = {
			outcome: "exited",
			exitCode: ev.exitCode,
			...(ev.error !== undefined ? { error: ev.error } : {}),
		};
		pendingExit = exited;
		const exitInfo = {
			exitCode: ev.exitCode,
			...(ev.error !== undefined ? { error: ev.error } : {}),
		};
		try {
			const captured = await deps.rex.captureBlock(entry.blockId, finalAbort.signal);
			const line = captured.ok ? findPatternMatch(captured, pattern, baselineCursor, sinceLastRead) : null;
			settle(line !== null ? patternMatchedResult(pattern, line, exitInfo) : exited);
		} catch {
			settle(exited);
		}
	};

	const onEvent = (ev: BlockStreamEvent): void => {
		if (settled || exiting) return;
		switch (ev.kind) {
			case "child_exited":
				void settleExited(ev);
				return;
			case "block_closed":
				settle({ outcome: "closed" });
				return;
			default:
				return;
		}
	};

	const onAbort = (): void => settle({ outcome: "aborted" });

	try {
		signal?.addEventListener("abort", onAbort, { once: true });
		unsubscribe = deps.subscribeBlockEvents(entry.blockId, onEvent);
		timeoutTimer = {
			handle: timers.setTimer(() => {
				if (exiting && pendingExit) {
					finalAbort.abort();
					settle(pendingExit);
					return;
				}
				settle({ outcome: "timed_out" });
			}, options.timeoutSeconds * 1000),
		};
		void poll();
		return await waitPromise;
	} finally {
		settled = true;
		pollAbort.abort();
		finalAbort.abort();
		if (timeoutTimer) timers.clearTimer(timeoutTimer.handle);
		clearPollTimer();
		signal?.removeEventListener("abort", onAbort);
		unsubscribe?.();
	}
}

export interface PaneWaitRequest {
	readonly action: "spawn" | "wait" | "worker" | "handoff";
	readonly entry: PaneEntry;
	/** Known session; resolved through deps.resolveSessionId when absent (exit and status waits only). */
	readonly sessionId?: string;
	readonly waitFor: PaneWaitTarget;
	readonly timeoutSeconds: number;
	readonly stopOnBlocked: boolean;
	/** Auto-close an owned pane after a clean finish (exit 0 or status=done), after any exit, or never. Ready outcomes never close. */
	readonly closeOn: "clean" | "any_exit" | "never";
	readonly includeOutput: boolean;
	readonly maxLines: number;
	/** Specific port for a `port` wait; any listening port when absent. */
	readonly port?: number;
	/** Required for a `pattern` wait. */
	readonly pattern?: CompiledOutputPattern;
	/** Pattern waits only: ignore output at or before the pane's read cursor at wait start. */
	readonly sinceLastRead?: boolean;
	/** Shown as `warning:` lines after the outcome (e.g. from spawning the pane). */
	readonly warnings?: readonly string[];
	readonly extraDetails?: Record<string, unknown>;
	readonly timers: PaneWaitTimers;
	readonly signal?: AbortSignal;
}

export type PaneWaitReport =
	| { readonly ok: true; readonly text: string; readonly details: Record<string, unknown> }
	| { readonly ok: false; readonly error: string };

type FinishedWait = Exclude<PaneWaitResult, { readonly outcome: "aborted" | "error" }>;

function describeResult(
	subject: string,
	paneRef: string,
	blockId: string,
	result: FinishedWait,
	context: {
		readonly waitFor: PaneWaitTarget;
		readonly timeoutSeconds: number;
		readonly closed: boolean;
		readonly alreadyExited: boolean;
		readonly lastStatus: RexProgramStatus | null;
		/** Handoffs say whether the pane stayed open, since they close on exit by default. */
		readonly noteKeptOpen: boolean;
		readonly port?: number;
		readonly pattern?: CompiledOutputPattern;
	},
): string {
	const closePart = context.closed ? " (closed)" : context.noteKeptOpen ? " (kept open)" : "";
	const focusHint = `Use /rex focus ${shortBlockId(blockId)} to inspect.`;
	switch (result.outcome) {
		case "exited": {
			const errPart = result.error ? ` (${sanitizeSingleLine(result.error, 160)})` : "";
			const verb = context.alreadyExited ? "already exited" : "exited";
			return `${subject} ${paneRef} ${verb} with code ${result.exitCode}${errPart}${closePart}.`;
		}
		case "closed":
			return `${subject} ${paneRef} closed.`;
		case "port_ready": {
			const list = result.ports.map((p) => `${p.address}:${p.port}`).join(", ");
			return result.targetPort !== undefined
				? `${subject} ${paneRef} is listening on port ${result.targetPort} (${list}).`
				: `${subject} ${paneRef} is listening on ${list}.`;
		}
		case "pattern_matched": {
			const exit = result.exitedAfterMatch;
			const exitNote = exit
				? ` (pane ${context.alreadyExited ? "had already exited" : "exited"} with code ${exit.exitCode}${
						exit.error ? `: ${sanitizeSingleLine(exit.error, 160)}` : ""
					})`
				: "";
			return `${subject} ${paneRef} matched ${formatPatternDisplay({ source: result.pattern, ignoreCase: result.ignoreCase })}${exitNote}: ${result.matchedLine}`;
		}
		case "status_done":
			return `${subject} ${paneRef} reported status=${describeProgramStatus(result.status)}${closePart}.`;
		case "status_error":
			return `${subject} ${paneRef} reported status=${describeProgramStatus(result.status)}.`;
		case "status_blocked":
			return `${subject} ${paneRef} is ${describeProgramStatus(result.status)}. ${focusHint}`;
		case "status_idle": {
			const now = result.status ? `status=${describeProgramStatus(result.status)}` : "status cleared";
			return `${subject} ${paneRef} stopped working without reporting done (${now}); it may have been interrupted or be waiting for a new prompt. ${focusHint}`;
		}
		case "timed_out": {
			const target = `${subject.toLowerCase()} ${paneRef}`;
			if (context.waitFor === "port") {
				const what = context.port !== undefined ? `port ${context.port}` : "any port";
				return `Timed out waiting for ${target} to listen on ${what} after ${context.timeoutSeconds}s.`;
			}
			if (context.waitFor === "pattern") {
				const what = context.pattern ? formatPatternDisplay(context.pattern) : "the requested pattern";
				return `Timed out waiting for ${target} output to match ${what} after ${context.timeoutSeconds}s.`;
			}
			const waited = context.waitFor === "status" ? `${target} status` : target;
			const last = context.lastStatus
				? ` Last status: ${describeProgramStatus(context.lastStatus)}.`
				: context.waitFor === "status"
					? " No status reported."
					: "";
			return `Timed out waiting for ${waited} after ${context.timeoutSeconds}s.${last}`;
		}
	}
}

type DescribeContext = Parameters<typeof describeResult>[4];

function describeEntryResult(
	paneRef: string,
	blockId: string,
	result: PaneWaitResult,
	context: DescribeContext,
): string {
	if (result.outcome === "error") return `Pane ${paneRef} failed: ${sanitizeSingleLine(result.error, 200)}`;
	if (result.outcome === "aborted") return `Pane ${paneRef} wait was interrupted.`;
	return describeResult("Pane", paneRef, blockId, result, context);
}

/** Wait inputs the single-pane primitives need; `PaneWaitRequest` and each multi-pane entry both supply them. */
interface SingleWaitOptions {
	readonly waitFor: PaneWaitTarget;
	readonly timeoutSeconds: number;
	readonly stopOnBlocked: boolean;
	readonly port?: number;
	readonly pattern?: CompiledOutputPattern;
	readonly sinceLastRead?: boolean;
	readonly timers: PaneWaitTimers;
	readonly signal?: AbortSignal;
}

function isAlreadyExited(entry: PaneEntry): boolean {
	return entry.state === "exited" && entry.lastExit !== undefined;
}

function needsSession(entry: PaneEntry, waitFor: PaneWaitTarget): boolean {
	return !isAlreadyExited(entry) && (waitFor === "exit" || waitFor === "status");
}

function suppressionOptions(
	entry: PaneEntry,
	waitFor: PaneWaitTarget,
	stopOnBlocked: boolean,
): SuppressBlockEventsOptions | undefined {
	return !isAlreadyExited(entry) && waitFor === "status"
		? { muteStatus: true, keepBlockedNotifications: !stopOnBlocked }
		: undefined;
}

/** True when the wait itself observed (and so reported) the pane's exit. */
function waitHandledExit(result: PaneWaitResult): boolean {
	return (
		result.outcome === "exited" ||
		(result.outcome === "pattern_matched" && result.exitedAfterMatch !== undefined)
	);
}

/** Runs the wait primitive for one pane; a pane that already exited short-circuits (after a pattern check). */
async function executeSingleWait(
	deps: PaneWaitDeps,
	sessionId: string | undefined,
	entry: PaneEntry,
	options: SingleWaitOptions,
): Promise<PaneWaitResult> {
	const { signal, timers, waitFor, pattern } = options;
	const { lastExit } = entry;
	if (entry.state === "exited" && lastExit) {
		const exitedAfter = {
			exitCode: lastExit.exitCode,
			...(lastExit.error ? { error: lastExit.error } : {}),
		};
		// A fast command can print its ready line and exit before the wait starts.
		if (waitFor === "pattern" && pattern) {
			const captured = await deps.rex.captureBlock(entry.blockId, signal);
			if (signal?.aborted) return { outcome: "aborted" };
			const line = captured.ok
				? findPatternMatch(captured, pattern, entry.readCursor, options.sinceLastRead === true)
				: null;
			if (line !== null) return patternMatchedResult(pattern, line, exitedAfter);
		}
		return { outcome: "exited", ...exitedAfter };
	}
	switch (waitFor) {
		case "exit":
			return waitForPaneExit(deps.rex, sessionId!, entry.blockId, options.timeoutSeconds, signal);
		case "port":
			return waitForPanePort(deps, entry, {
				timeoutSeconds: options.timeoutSeconds,
				...(options.port !== undefined ? { targetPort: options.port } : {}),
				timers,
				signal,
			});
		case "pattern":
			if (!pattern) return { outcome: "error", error: "a pattern wait requires a pattern." };
			return waitForPanePattern(deps, entry, {
				pattern,
				sinceLastRead: options.sinceLastRead === true,
				timeoutSeconds: options.timeoutSeconds,
				timers,
				signal,
			});
		case "status":
			return waitForPaneStatus(deps, sessionId!, entry, {
				timeoutSeconds: options.timeoutSeconds,
				stopOnBlocked: options.stopOnBlocked,
				timers,
				signal,
			});
	}
}

/** Bounded tail of a finished pane's output, advancing its read cursor over exactly what is returned. */
async function captureWaitOutput(
	deps: PaneWaitDeps,
	entry: PaneEntry,
	result: PaneWaitResult,
	options: { readonly includeOutput: boolean; readonly maxLines: number; readonly signal?: AbortSignal },
	maxChars?: number,
): Promise<string> {
	if (!options.includeOutput || result.outcome === "closed") return "";
	return captureBoundedTail(deps.rex, entry.blockId, options.maxLines, options.signal, maxChars, (captured) =>
		deps.registry.recordReadCursor(entry.blockId, buildReadCursor(captured)),
	);
}

/** Owned panes close after a clean finish (exit 0 or status=done), or after any exit with `any_exit`. Ready outcomes never close. */
function shouldAutoClose(
	entry: PaneEntry,
	closeOn: PaneWaitRequest["closeOn"],
	result: PaneWaitResult,
): boolean {
	if (closeOn === "never" || entry.role !== "owned") return false;
	if (result.outcome === "exited") return closeOn === "any_exit" || result.exitCode === 0;
	return result.outcome === "status_done";
}

async function autoCloseAfterWait(
	deps: PaneWaitDeps,
	entry: PaneEntry,
	closeOn: PaneWaitRequest["closeOn"],
	result: PaneWaitResult,
	subject: string,
): Promise<{ readonly closed: boolean; readonly warning?: string }> {
	if (!shouldAutoClose(entry, closeOn, result)) return { closed: result.outcome === "closed" };
	return autoClosePane(deps, entry.blockId, subject);
}

function outcomeDetails(result: PaneWaitResult, lastStatus: RexProgramStatus | null): Record<string, unknown> {
	return {
		outcome: result.outcome,
		...("status" in result ? { status: result.status } : {}),
		...(result.outcome === "timed_out" ? { lastStatus } : {}),
		...(result.outcome === "exited" ? { exitCode: result.exitCode } : {}),
		...(result.outcome === "port_ready"
			? {
					ports: result.ports,
					...(result.targetPort !== undefined ? { targetPort: result.targetPort } : {}),
				}
			: {}),
		...(result.outcome === "pattern_matched"
			? {
					pattern: result.pattern,
					ignoreCase: result.ignoreCase,
					matchedLine: result.matchedLine,
					...(result.exitedAfterMatch
						? { exitCode: result.exitedAfterMatch.exitCode, exitedAfterMatch: true }
						: {}),
				}
			: {}),
		...(result.outcome === "error" ? { error: result.error } : {}),
	};
}

/** Runs a wait, worker wait, or handoff wait end to end: wait, registry update, output capture, auto-close, report. */
export async function runPaneWait(deps: PaneWaitDeps, request: PaneWaitRequest): Promise<PaneWaitReport> {
	const { entry, signal, timers } = request;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const subject = request.action === "handoff" ? "Handoff pane" : "Pane";
	const abortError =
		request.action === "worker"
			? `rex_pane worker aborted while waiting on ${paneRef} (pane remains open and tracked).`
			: request.action === "spawn"
				? `rex_pane spawn aborted while waiting on ${paneRef} (pane remains open and tracked).`
				: request.action === "handoff"
					? `Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`
					: `rex_pane ${request.action} aborted.`;
	const alreadyExited = isAlreadyExited(entry);

	let sessionId = request.sessionId;
	if (!sessionId && needsSession(entry, request.waitFor)) {
		const resolved = await deps.resolveSessionId();
		if (signal?.aborted) return { ok: false, error: `rex_pane ${request.action} aborted.` };
		if (!resolved) return { ok: false, error: "Unable to resolve current Rex session for REX_BLOCK." };
		sessionId = resolved;
	}

	const releaseSuppression = deps.suppressBlockEvents?.(
		entry.blockId,
		suppressionOptions(entry, request.waitFor, request.stopOnBlocked),
	);
	let exitHandled = false;
	try {
		const result = await executeSingleWait(deps, sessionId, entry, request);
		if (result.outcome === "aborted") return { ok: false, error: abortError };
		if (result.outcome === "error") {
			return { ok: false, error: `Failed waiting for pane ${paneRef}: ${result.error}` };
		}

		if (!alreadyExited) {
			exitHandled = waitHandledExit(result);
			applyWaitResult(deps, entry.blockId, result, timers.nowMs);
		}

		const output = await captureWaitOutput(deps, entry, result, request);
		if (signal?.aborted) return { ok: false, error: abortError };

		const { closed, warning: closeWarning } = await autoCloseAfterWait(
			deps,
			entry,
			request.closeOn,
			result,
			subject.toLowerCase(),
		);

		const lastStatus =
			result.outcome === "timed_out" ? (deps.registry.get(entry.blockId)?.programStatus ?? null) : null;
		const lines = [
			describeResult(subject, paneRef, entry.blockId, result, {
				waitFor: request.waitFor,
				timeoutSeconds: request.timeoutSeconds,
				closed,
				alreadyExited,
				lastStatus,
				noteKeptOpen: request.action === "handoff",
				...(request.port !== undefined ? { port: request.port } : {}),
				...(request.pattern ? { pattern: request.pattern } : {}),
			}),
		];
		for (const warning of request.warnings ?? []) lines.push(`warning: ${warning}`);
		if (closeWarning) lines.push(`warning: ${closeWarning}`);
		if (output.length > 0) lines.push("", output);

		return {
			ok: true,
			text: lines.join("\n"),
			details: {
				...request.extraDetails,
				blockId: entry.blockId,
				label: entry.label,
				waitFor: request.waitFor,
				...outcomeDetails(result, lastStatus),
				alreadyExited,
				closed,
				...(output.length > 0 ? { output } : {}),
			},
		};
	} finally {
		releaseSuppression?.({ exitHandled });
	}
}

export interface MultiPaneWaitRequest {
	readonly entries: readonly PaneEntry[];
	/** Known session; resolved through deps.resolveSessionId when any pane needs one. */
	readonly sessionId?: string;
	/** Resolved per pane, so `auto` mixes interactive workers (status) and commands (exit). */
	readonly waitFor: WaitForMode;
	/** `all` waits for every pane to settle or time out; `any` returns on the first pane to settle. */
	readonly waitMode: WaitMode;
	readonly port?: number;
	readonly pattern?: CompiledOutputPattern;
	readonly sinceLastRead?: boolean;
	readonly timeoutSeconds: number;
	readonly stopOnBlocked: boolean;
	readonly closeOn: "clean" | "any_exit" | "never";
	readonly includeOutput: boolean;
	readonly maxLines: number;
	readonly timers: PaneWaitTimers;
	readonly signal?: AbortSignal;
}

const MULTI_WAIT_ABORTED = "rex_pane wait aborted.";
/** Smallest output budget a pane gets when the shared character cap is split across many panes. */
const MIN_PANE_OUTPUT_CHARS = 4096;

interface PlannedWait {
	readonly entry: PaneEntry;
	readonly waitFor: PaneWaitTarget;
	readonly alreadyExited: boolean;
}

interface SettledPane {
	readonly planned: PlannedWait;
	readonly result: PaneWaitResult;
	readonly output: string;
	readonly closed: boolean;
	readonly closeWarning?: string;
	readonly lastStatus: RexProgramStatus | null;
}

/**
 * Auto-closes an eligible pane after its own wait already released its event suppression. A
 * short-lived suppression covers the close so the watcher does not announce a close we caused.
 */
async function autoCloseUnderSuppression(
	deps: PaneWaitDeps,
	entry: PaneEntry,
	closeOn: PaneWaitRequest["closeOn"],
	result: PaneWaitResult,
): Promise<{ readonly closed: boolean; readonly warning?: string }> {
	if (!shouldAutoClose(entry, closeOn, result)) return { closed: result.outcome === "closed" };
	const release = deps.suppressBlockEvents?.(entry.blockId);
	try {
		return await autoClosePane(deps, entry.blockId, "pane");
	} finally {
		release?.();
	}
}

/**
 * Applies finished waits to the registry, captures each pane's bounded output (splitting the
 * character budget across the panes that return output), and auto-closes eligible panes.
 * Null when the caller aborted while output was being captured.
 */
async function settlePanes(
	deps: PaneWaitDeps,
	request: MultiPaneWaitRequest,
	items: ReadonlyArray<{ readonly planned: PlannedWait; readonly result: PaneWaitResult }>,
): Promise<SettledPane[] | null> {
	const outputEligibleCount = request.includeOutput
		? items.filter(({ result }) => result.outcome !== "closed").length
		: 0;
	const perPaneMaxChars = Math.max(
		MIN_PANE_OUTPUT_CHARS,
		Math.floor(MAX_CAPTURE_OUTPUT_CHARS / Math.max(1, outputEligibleCount)),
	);
	const outputs = await Promise.all(
		items.map(({ planned, result }) => captureWaitOutput(deps, planned.entry, result, request, perPaneMaxChars)),
	);
	if (request.signal?.aborted) return null;
	return Promise.all(
		items.map(async ({ planned, result }, i): Promise<SettledPane> => {
			const close = await autoCloseUnderSuppression(deps, planned.entry, request.closeOn, result);
			return {
				planned,
				result,
				output: outputs[i] ?? "",
				closed: close.closed,
				...(close.warning ? { closeWarning: close.warning } : {}),
				lastStatus:
					result.outcome === "timed_out"
						? (deps.registry.get(planned.entry.blockId)?.programStatus ?? null)
						: null,
			};
		}),
	);
}

function describeSettledPane(settled: SettledPane, request: MultiPaneWaitRequest): string {
	const { entry, waitFor, alreadyExited } = settled.planned;
	return describeEntryResult(formatPaneRef(entry.label, entry.blockId), entry.blockId, settled.result, {
		waitFor,
		timeoutSeconds: request.timeoutSeconds,
		closed: settled.closed,
		alreadyExited,
		lastStatus: settled.lastStatus,
		noteKeptOpen: false,
		...(request.port !== undefined ? { port: request.port } : {}),
		...(request.pattern ? { pattern: request.pattern } : {}),
	});
}

function settledPaneDetails(settled: SettledPane): Record<string, unknown> {
	const { entry, waitFor, alreadyExited } = settled.planned;
	return {
		blockId: entry.blockId,
		label: entry.label,
		waitFor,
		...outcomeDetails(settled.result, settled.lastStatus),
		alreadyExited,
		closed: settled.closed,
		...(settled.output.length > 0 ? { output: settled.output } : {}),
		...(settled.closeWarning ? { closeWarning: settled.closeWarning } : {}),
	};
}

/** Compact live registry state of a pane that has not (yet) settled. */
function liveStateDetails(
	planned: PlannedWait,
	live: PaneEntry,
	outcome: "pending" | "timed_out",
): Record<string, unknown> {
	return {
		blockId: planned.entry.blockId,
		label: planned.entry.label,
		waitFor: planned.waitFor,
		outcome,
		alreadyExited: planned.alreadyExited,
		state: live.state,
		...(live.lastExit ? { exitCode: live.lastExit.exitCode } : {}),
		...(live.programStatus ? { status: live.programStatus } : {}),
		...(live.ports.length > 0 ? { ports: live.ports } : {}),
	};
}

/** Summary line for a pane that never settled; one that left the registry is reported as closed. */
function unsettledPaneLine(deps: PaneWaitDeps, planned: PlannedWait): string {
	const live = deps.registry.get(planned.entry.blockId);
	return live
		? formatPaneSummary(live, "  ")
		: `  - ${planned.entry.label} [${shortBlockId(planned.entry.blockId)}] (closed)`;
}

function unsettledPaneDetails(
	deps: PaneWaitDeps,
	planned: PlannedWait,
	outcome: "pending" | "timed_out",
): Record<string, unknown> {
	const live = deps.registry.get(planned.entry.blockId);
	if (live) return liveStateDetails(planned, live, outcome);
	return {
		blockId: planned.entry.blockId,
		label: planned.entry.label,
		waitFor: planned.waitFor,
		outcome: "closed",
		alreadyExited: planned.alreadyExited,
		state: "closed",
	};
}

function settledSectionLines(panes: readonly SettledPane[], request: MultiPaneWaitRequest): string[] {
	const lines: string[] = [];
	for (const settled of panes) {
		lines.push(describeSettledPane(settled, request));
		if (settled.closeWarning) lines.push(`warning: ${settled.closeWarning}`);
	}
	for (const settled of panes) {
		if (settled.output.length === 0) continue;
		const { entry } = settled.planned;
		lines.push("", `Output from ${formatPaneRef(entry.label, entry.blockId)}:`, settled.output);
	}
	return lines;
}

/**
 * Waits on several panes at once under one shared timeout. `all` lets every pane run to its own
 * outcome; `any` stops as soon as the first pane settles and aborts the rest. Panes are only
 * auto-closed after owned clean finishes, never after ready outcomes, and never when watched.
 */
export async function runMultiPaneWait(deps: PaneWaitDeps, request: MultiPaneWaitRequest): Promise<PaneWaitReport> {
	const { signal, timers } = request;
	const planned: PlannedWait[] = request.entries.map((entry) => ({
		entry,
		waitFor: resolveWaitFor(request.waitFor, {
			workerMode: entry.workerMode,
			port: request.port,
			pattern: request.pattern?.source,
		}),
		alreadyExited: isAlreadyExited(entry),
	}));
	const totalCount = planned.length;

	let sessionId = request.sessionId;
	if (!sessionId && planned.some((p) => needsSession(p.entry, p.waitFor))) {
		const resolved = await deps.resolveSessionId();
		if (signal?.aborted) return { ok: false, error: MULTI_WAIT_ABORTED };
		if (!resolved) return { ok: false, error: "Unable to resolve current Rex session for REX_BLOCK." };
		sessionId = resolved;
	}

	const releases: Array<ReleaseBlockSuppression | undefined> = planned.map(() => undefined);
	const release = (i: number, exitHandled: boolean): void => {
		const fn = releases[i];
		releases[i] = undefined;
		fn?.({ exitHandled });
	};
	const fanInAbort = new AbortController();
	const forwardAbort = (): void => fanInAbort.abort();
	try {
		planned.forEach((p, i) => {
			releases[i] = deps.suppressBlockEvents?.(
				p.entry.blockId,
				suppressionOptions(p.entry, p.waitFor, request.stopOnBlocked),
			);
		});
		if (signal?.aborted) fanInAbort.abort();
		else signal?.addEventListener("abort", forwardAbort, { once: true });

		const results: PaneWaitResult[] = planned.map(() => ({ outcome: "aborted" }));
		let winnerIndex = -1;
		await Promise.all(
			planned.map(async (p, i) => {
				let result: PaneWaitResult;
				try {
					result = await executeSingleWait(deps, sessionId, p.entry, {
						waitFor: p.waitFor,
						timeoutSeconds: request.timeoutSeconds,
						stopOnBlocked: request.stopOnBlocked,
						...(request.port !== undefined ? { port: request.port } : {}),
						...(request.pattern ? { pattern: request.pattern } : {}),
						...(request.sinceLastRead !== undefined ? { sinceLastRead: request.sinceLastRead } : {}),
						timers,
						signal: fanInAbort.signal,
					});
				} catch (err) {
					result = { outcome: "error", error: err instanceof Error ? err.message : String(err) };
				}
				results[i] = result;
				if (result.outcome === "aborted" || result.outcome === "timed_out") return;
				const isWinner = request.waitMode === "any" && winnerIndex < 0;
				if (isWinner) winnerIndex = i;
				// A pane's wait is settled for good: record it and stop suppressing its events now.
				// Losing panes in `any` mode are released once the fan-in completes.
				if (request.waitMode === "all" || isWinner) {
					let handled = false;
					if (!p.alreadyExited) {
						applyWaitResult(deps, p.entry.blockId, result, timers.nowMs);
						handled = waitHandledExit(result);
					}
					release(i, handled);
				}
				if (isWinner) fanInAbort.abort();
			}),
		);

		if (request.waitMode === "any") {
			// Losers never settled on their own; let their events flow while the winner is reported.
			planned.forEach((_, i) => {
				if (i !== winnerIndex) release(i, false);
			});
			if (winnerIndex < 0) {
				if (signal?.aborted) return { ok: false, error: MULTI_WAIT_ABORTED };
				const lines = [
					`Timed out after ${request.timeoutSeconds}s waiting for any of ${totalCount} panes.`,
					"Panes:",
				];
				const timedOutResults = planned.map((p) => {
					lines.push(unsettledPaneLine(deps, p));
					return unsettledPaneDetails(deps, p, "timed_out");
				});
				return {
					ok: true,
					text: lines.join("\n"),
					details: {
						waitMode: "any",
						timedOut: true,
						settledCount: 0,
						totalCount,
						results: timedOutResults,
					},
				};
			}

			const winner = planned[winnerIndex]!;
			const winnerResult = results[winnerIndex]!;
			const settled = await settlePanes(deps, request, [{ planned: winner, result: winnerResult }]);
			if (!settled) return { ok: false, error: MULTI_WAIT_ABORTED };
			const winnerSettled = settled[0]!;

			const lines = [
				`Waited on ${totalCount} panes (any): ${formatPaneRef(winner.entry.label, winner.entry.blockId)} settled first.`,
				...settledSectionLines(settled, request),
			];
			const remaining = planned.filter((_, i) => i !== winnerIndex);
			if (remaining.length > 0) {
				lines.push("", "Remaining panes:");
				for (const p of remaining) lines.push(unsettledPaneLine(deps, p));
			}
			return {
				ok: true,
				text: lines.join("\n"),
				details: {
					waitMode: "any",
					timedOut: false,
					winnerBlockId: winner.entry.blockId,
					settledCount: 1,
					totalCount,
					results: planned.map((p, i) =>
						i === winnerIndex ? settledPaneDetails(winnerSettled) : unsettledPaneDetails(deps, p, "pending"),
					),
				},
			};
		}

		if (signal?.aborted) return { ok: false, error: MULTI_WAIT_ABORTED };
		const settled = await settlePanes(
			deps,
			request,
			planned.map((p, i) => ({ planned: p, result: results[i]! })),
		);
		if (!settled) return { ok: false, error: MULTI_WAIT_ABORTED };

		const timedOutCount = settled.filter((s) => s.result.outcome === "timed_out").length;
		const settledCount = totalCount - timedOutCount;
		const header =
			`Waited on ${totalCount} panes (all): ${settledCount} settled` +
			(timedOutCount > 0 ? `, ${timedOutCount} timed out after ${request.timeoutSeconds}s` : "") +
			".";
		return {
			ok: true,
			text: [header, ...settledSectionLines(settled, request)].join("\n"),
			details: {
				waitMode: "all",
				timedOut: timedOutCount > 0,
				settledCount,
				totalCount,
				results: settled.map(settledPaneDetails),
			},
		};
	} finally {
		signal?.removeEventListener("abort", forwardAbort);
		planned.forEach((_, i) => release(i, false));
	}
}
