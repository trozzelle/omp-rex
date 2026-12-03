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
import { formatBoundedCapture, sanitizeSingleLine } from "./text.ts";

export const WAIT_FOR_MODES = ["auto", "exit", "status", "port", "pattern"] as const;
export type WaitForMode = (typeof WAIT_FOR_MODES)[number];
export type PaneWaitTarget = Exclude<WaitForMode, "auto">;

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

function shouldAutoClose(request: PaneWaitRequest, result: FinishedWait): boolean {
	if (request.closeOn === "never" || request.entry.role !== "owned") return false;
	if (result.outcome === "exited") return request.closeOn === "any_exit" || result.exitCode === 0;
	return result.outcome === "status_done";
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
	const alreadyExited = entry.state === "exited" && entry.lastExit !== undefined;
	const needsSession = request.waitFor === "exit" || request.waitFor === "status";

	let sessionId = request.sessionId;
	if (!alreadyExited && needsSession && !sessionId) {
		const resolved = await deps.resolveSessionId();
		if (signal?.aborted) return { ok: false, error: `rex_pane ${request.action} aborted.` };
		if (!resolved) return { ok: false, error: "Unable to resolve current Rex session for REX_BLOCK." };
		sessionId = resolved;
	}

	const releaseSuppression = deps.suppressBlockEvents?.(
		entry.blockId,
		!alreadyExited && request.waitFor === "status"
			? { muteStatus: true, keepBlockedNotifications: !request.stopOnBlocked }
			: undefined,
	);
	let exitHandled = false;
	try {
		let result: PaneWaitResult;
		if (alreadyExited && entry.lastExit) {
			result = {
				outcome: "exited",
				exitCode: entry.lastExit.exitCode,
				...(entry.lastExit.error ? { error: entry.lastExit.error } : {}),
			};
			// A fast command can print its ready line and exit before the wait starts.
			if (request.waitFor === "pattern" && request.pattern) {
				const captured = await deps.rex.captureBlock(entry.blockId, signal);
				if (signal?.aborted) return { ok: false, error: abortError };
				const line = captured.ok
					? findPatternMatch(captured, request.pattern, entry.readCursor, request.sinceLastRead === true)
					: null;
				if (line !== null) {
					result = patternMatchedResult(request.pattern, line, {
						exitCode: entry.lastExit.exitCode,
						...(entry.lastExit.error ? { error: entry.lastExit.error } : {}),
					});
				}
			}
		} else if (request.waitFor === "exit") {
			result = await waitForPaneExit(deps.rex, sessionId!, entry.blockId, request.timeoutSeconds, signal);
		} else if (request.waitFor === "port") {
			result = await waitForPanePort(deps, entry, {
				timeoutSeconds: request.timeoutSeconds,
				...(request.port !== undefined ? { targetPort: request.port } : {}),
				timers,
				signal,
			});
		} else if (request.waitFor === "pattern") {
			if (!request.pattern) {
				return { ok: false, error: `Failed waiting for pane ${paneRef}: a pattern wait requires a pattern.` };
			}
			result = await waitForPanePattern(deps, entry, {
				pattern: request.pattern,
				sinceLastRead: request.sinceLastRead === true,
				timeoutSeconds: request.timeoutSeconds,
				timers,
				signal,
			});
		} else {
			result = await waitForPaneStatus(deps, sessionId!, entry, {
				timeoutSeconds: request.timeoutSeconds,
				stopOnBlocked: request.stopOnBlocked,
				timers,
				signal,
			});
		}
		if (result.outcome === "aborted") return { ok: false, error: abortError };
		if (result.outcome === "error") {
			return { ok: false, error: `Failed waiting for pane ${paneRef}: ${result.error}` };
		}

		if (!alreadyExited) {
			exitHandled =
				result.outcome === "exited" ||
				(result.outcome === "pattern_matched" && result.exitedAfterMatch !== undefined);
			applyWaitResult(deps, entry.blockId, result, timers.nowMs);
		}

		const output =
			request.includeOutput && result.outcome !== "closed"
				? await captureBoundedTail(deps.rex, entry.blockId, request.maxLines, signal, undefined, (captured) =>
						deps.registry.recordReadCursor(entry.blockId, buildReadCursor(captured)),
					)
				: "";
		if (signal?.aborted) return { ok: false, error: abortError };

		let closed = result.outcome === "closed";
		let closeWarning: string | undefined;
		if (shouldAutoClose(request, result)) {
			const closeRes = await autoClosePane(deps, entry.blockId, subject.toLowerCase());
			closed = closeRes.closed;
			closeWarning = closeRes.warning;
		}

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
				alreadyExited,
				closed,
				...(output.length > 0 ? { output } : {}),
			},
		};
	} finally {
		releaseSuppression?.({ exitHandled });
	}
}
