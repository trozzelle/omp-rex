import {
	computeIncrementalCapture,
	cursorFromLines,
	type CompiledOutputPattern,
	type PaneReadCursor,
} from "./pane-output.ts";
import {
	formatPaneRef,
	paneServerScope,
	type PaneEntry,
	type PaneHostScope,
	type WorkerMode,
} from "./pane-registry.ts";
import type { BlockEventListener, BlockEventScope, BlockStreamEvent } from "./pane-watcher.ts";
import { normalizeProgramState, type NormalizedProgramState } from "./program-status.ts";
import type {
	RexCaptureResult,
	RexClient,
	RexLastExit,
	RexListeningPort,
	RexProgramStatus,
	RexServerScope,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export const WAIT_FOR_MODES = ["auto", "exit", "status", "port", "pattern"] as const;
export type WaitForMode = (typeof WAIT_FOR_MODES)[number];

/** What one pane wait settles on; built by the tool layer, so a pattern wait always carries its pattern. */
export type WaitCondition =
	| { readonly kind: "exit" }
	| { readonly kind: "status"; readonly stopOnBlocked: boolean }
	/** Any listening port when `port` is absent. */
	| { readonly kind: "port"; readonly port?: number }
	/** With `sinceLastRead`, output at or before the pane's read cursor never matches. */
	| { readonly kind: "pattern"; readonly pattern: CompiledOutputPattern; readonly sinceLastRead: boolean };

/** A condition, or `auto`: a status wait for interactive workers (they never exit on their own), else an exit wait. */
export type WaitConditionSpec = WaitCondition | { readonly kind: "auto"; readonly stopOnBlocked: boolean };

export function resolveWaitCondition(spec: WaitConditionSpec, workerMode: WorkerMode | undefined): WaitCondition {
	if (spec.kind !== "auto") return spec;
	return workerMode === "interactive" ? { kind: "status", stopOnBlocked: spec.stopOnBlocked } : { kind: "exit" };
}

/** Status waits follow an agent's whole turn, so they get longer than exit and ready waits. */
export function defaultWaitTimeoutSeconds(conditions: readonly WaitCondition[]): number {
	return conditions.some((c) => c.kind === "status") ? 300 : 120;
}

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
/** A pattern wait doubles its poll interval while the pane output stays unchanged, up to this cap. */
export const PATTERN_MAX_POLL_MS = 2000;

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
			readonly exitedAfterMatch?: RexLastExit;
			/** `sinceLastRead` waits: the read cursor placed just after the matched line. */
			readonly readCursor?: PaneReadCursor;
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

export interface WaitPrimitiveDeps {
	readonly rex: Pick<
		RexClient,
		"waitBlock" | "captureBlock" | "queryBlockProcess" | "queryBlockProgramStatus" | "queryBlockPorts"
	>;
	/** `scope` locates a remote pane's block, so its events are followed on its host's stream. */
	readonly subscribeBlockEvents: (
		blockId: string,
		listener: BlockEventListener,
		scope?: BlockEventScope,
	) => () => void;
	/**
	 * The pane watcher's status sink, so probed statuses record and toast like live events. `scope` names the
	 * host the pane runs on, so the status lands on that host's pane rather than one that shares its block ID.
	 */
	readonly recordProbedStatus: (
		blockId: string,
		status: RexProgramStatus | null,
		scope?: PaneHostScope,
	) => void;
}

interface WaitBounds {
	readonly timeoutSeconds: number;
	readonly timers: PaneWaitTimers;
	readonly signal?: AbortSignal;
}

function exitedResult(exit: RexLastExit): PaneWaitResult {
	return { outcome: "exited", exitCode: exit.exitCode, ...(exit.error !== undefined ? { error: exit.error } : {}) };
}

interface EventWaitContext {
	readonly settle: (result: PaneWaitResult) => void;
	readonly isSettled: () => boolean;
	/** Aborted once the wait settles; pass it to every probe the wait starts. */
	readonly signal: AbortSignal;
}

interface EventWaitHandlers {
	/** Runs once the subscription and timeout are in place. */
	readonly start: () => void;
	/** Only called while the wait is unsettled. */
	readonly onEvent: (event: BlockStreamEvent) => void;
	/** Result on timeout; `timed_out` when absent. */
	readonly onTimeout?: () => PaneWaitResult;
	readonly cleanup?: () => void;
}

/**
 * Shared lifecycle of the event-driven waits: subscribe before anything probes (so a transition
 * between probe and subscribe is never missed), one timeout, abort forwarding, and cleanup of
 * every timer, listener, and in-flight probe however the wait ends.
 */
async function runEventWait(
	deps: Pick<WaitPrimitiveDeps, "subscribeBlockEvents">,
	target: Pick<PaneEntry, "blockId" | "host" | "sessionId">,
	bounds: WaitBounds,
	setup: (ctx: EventWaitContext) => EventWaitHandlers,
): Promise<PaneWaitResult> {
	const { timers, signal } = bounds;
	if (signal?.aborted) return { outcome: "aborted" };

	let settled = false;
	const { promise, resolve } = Promise.withResolvers<PaneWaitResult>();
	const probeAbort = new AbortController();
	const settle = (result: PaneWaitResult): void => {
		if (settled) return;
		settled = true;
		resolve(result);
	};
	const handlers = setup({ settle, isSettled: () => settled, signal: probeAbort.signal });
	const onAbort = (): void => settle({ outcome: "aborted" });
	let timeoutHandle: { readonly handle: unknown } | null = null;
	let unsubscribe: (() => void) | null = null;

	try {
		signal?.addEventListener("abort", onAbort, { once: true });
		unsubscribe = deps.subscribeBlockEvents(
			target.blockId,
			(event) => {
				if (!settled) handlers.onEvent(event);
			},
			target.host !== undefined
				? { host: target.host, ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}) }
				: undefined,
		);
		timeoutHandle = {
			handle: timers.setTimer(
				() => settle(handlers.onTimeout?.() ?? { outcome: "timed_out" }),
				bounds.timeoutSeconds * 1000,
			),
		};
		handlers.start();
		return await promise;
	} finally {
		settled = true;
		probeAbort.abort();
		if (timeoutHandle) timers.clearTimer(timeoutHandle.handle);
		handlers.cleanup?.();
		signal?.removeEventListener("abort", onAbort);
		unsubscribe?.();
	}
}

/**
 * Asks Rex whether the pane's process already exited (a recorded exit with no foreground process,
 * the rule `refreshPaneMetadata` uses). Event-driven waits call it when they start and after the
 * event stream reconnects, because a `child_exited` sent before they subscribed, or while the
 * stream was down, never reaches them.
 */
async function probeExit(
	rex: Pick<RexClient, "queryBlockProcess">,
	pane: Pick<PaneEntry, "blockId" | "host">,
	ctx: EventWaitContext,
	onExit: (exit: RexLastExit) => void,
): Promise<void> {
	try {
		const res = await rex.queryBlockProcess(pane.blockId, ctx.signal, paneServerScope(pane));
		if (!ctx.isSettled() && res.ok && res.lastExit && res.foreground === null) onExit(res.lastExit);
	} catch {
		// Probe failures are not fatal: events, timeout, or abort settle the wait.
	}
}

export async function waitForPaneExit(
	rex: Pick<RexClient, "waitBlock">,
	sessionId: string,
	blockId: string,
	timeoutSeconds: number,
	signal?: AbortSignal,
	scope?: RexServerScope,
): Promise<PaneWaitResult> {
	const waited = await rex.waitBlock(sessionId, blockId, {
		timeoutSeconds,
		signal,
		...(scope?.server !== undefined ? { server: scope.server } : {}),
	});
	if (!waited.ok) {
		return waited.error === "aborted" ? { outcome: "aborted" } : { outcome: "error", error: waited.error };
	}
	if (waited.outcome === "exited") {
		return exitedResult(waited);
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
 * Probes status and process state at start and again after the event stream reconnects, and
 * settles `status_idle` when a working pane goes idle or drops its status for IDLE_SETTLE_MS.
 */
export function waitForPaneStatus(
	deps: WaitPrimitiveDeps,
	sessionId: string,
	entry: PaneEntry,
	options: WaitBounds & { readonly stopOnBlocked: boolean },
): Promise<PaneWaitResult> {
	const { timers, stopOnBlocked } = options;
	const scope = paneServerScope(entry);
	return runEventWait(deps, entry, options, (ctx) => {
		let sawActive = false;
		// Bumped on every live root status event; a probe that started before one is stale.
		let liveSeq = 0;
		let idleStatus: RexProgramStatus | null = null;
		let idleTimer: { readonly handle: unknown } | null = null;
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
					ctx.settle(matched);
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
							ctx.settle({ outcome: "status_idle", status: idleStatus });
						}, IDLE_SETTLE_MS),
					};
				}
			}
		};

		const probe = async (): Promise<void> => {
			const seqAtStart = liveSeq;
			try {
				const res = await deps.rex.queryBlockProgramStatus(sessionId, entry.blockId, ctx.signal, scope);
				if (ctx.isSettled() || liveSeq !== seqAtStart || !res.ok) return;
				if (res.root && isStatusSnapshotStale(entry, res.root)) return;
				deps.recordProbedStatus(entry.blockId, res.root, { host: entry.host });
				onRootStatus(res.root);
			} catch {
				// Probe failures are not fatal: live events, timeout, or abort settle the wait.
			}
		};
		const probeAll = (): void => {
			void probe();
			void probeExit(deps.rex, entry, ctx, (exit) => ctx.settle(exitedResult(exit)));
		};

		return {
			start: probeAll,
			onEvent(ev) {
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
						ctx.settle(exitedResult(ev));
						return;
					case "block_closed":
						ctx.settle({ outcome: "closed" });
						return;
					case "stream_resumed":
						probeAll();
						return;
					default:
						return;
				}
			},
			cleanup: clearIdleTimer,
		};
	});
}

/**
 * Waits for the pane to listen on a TCP port (any port, or `targetPort`), failing fast on exit or
 * close. Port probes are serialized and repeat every PORT_FALLBACK_POLL_MS while unsettled,
 * because a quiet terminal produces no `ports_changed` event for a long time; the process is
 * probed for an exit at start and after the event stream reconnects.
 */
export function waitForPanePort(
	deps: Pick<WaitPrimitiveDeps, "rex" | "subscribeBlockEvents">,
	entry: Pick<PaneEntry, "blockId" | "host" | "sessionId">,
	options: WaitBounds & { readonly targetPort?: number },
): Promise<PaneWaitResult> {
	const { timers, targetPort } = options;
	const scope = paneServerScope(entry);
	const matches = (ports: readonly RexListeningPort[]): boolean =>
		targetPort === undefined ? ports.length > 0 : ports.some((p) => p.port === targetPort);
	const ready = (ports: readonly RexListeningPort[]): PaneWaitResult => ({
		outcome: "port_ready",
		ports,
		...(targetPort !== undefined ? { targetPort } : {}),
	});

	return runEventWait(deps, entry, options, (ctx) => {
		let probeInFlight = false;
		let probeRequested = false;
		let pollTimer: { readonly handle: unknown } | null = null;
		const clearPollTimer = (): void => {
			if (pollTimer) {
				timers.clearTimer(pollTimer.handle);
				pollTimer = null;
			}
		};

		const probe = async (): Promise<void> => {
			if (ctx.isSettled()) return;
			if (probeInFlight) {
				probeRequested = true;
				return;
			}
			probeInFlight = true;
			clearPollTimer();
			try {
				const res = await deps.rex.queryBlockPorts(entry.blockId, ctx.signal, scope);
				if (ctx.isSettled()) return;
				if (res.ok && matches(res.ports)) {
					ctx.settle(ready(res.ports));
					return;
				}
			} catch {
				// Probe failures are not fatal: events, the next probe, timeout, or abort settle the wait.
			} finally {
				probeInFlight = false;
			}
			if (ctx.isSettled()) return;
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
		const probeAll = (): void => {
			void probe();
			void probeExit(deps.rex, entry, ctx, (exit) => ctx.settle(exitedResult(exit)));
		};

		return {
			start: probeAll,
			onEvent(ev) {
				switch (ev.kind) {
					case "ports_changed":
						if (matches(ev.ports)) ctx.settle(ready(ev.ports));
						return;
					case "child_exited":
						ctx.settle(exitedResult(ev));
						return;
					case "block_closed":
						ctx.settle({ outcome: "closed" });
						return;
					case "stream_resumed":
						probeAll();
						return;
					default:
						return;
				}
			},
			cleanup: clearPollTimer,
		};
	});
}

interface PatternHit {
	readonly line: string;
	readonly readCursor?: PaneReadCursor;
}

type PatternScanner = (captured: Extract<RexCaptureResult, { ok: true }>) => PatternHit | null;

/**
 * Tests each capture's new lines against the pattern. Without a read cursor to anchor to, the
 * first capture is scanned whole and later ones only past the previous capture. With
 * `sinceLastRead` and a cursor, every capture is compared with that cursor, so only output after
 * it can match; when the cursor cannot be located (screen cleared, block redrawn, scrollback
 * rolled past it), the current output becomes the new cursor instead of being matched, and
 * `onCursorReset` is told.
 */
function createPatternScanner(
	condition: Extract<WaitCondition, { kind: "pattern" }>,
	cursor: PaneReadCursor | undefined,
	onCursorReset?: () => void,
): PatternScanner {
	const { pattern, sinceLastRead } = condition;
	const anchored = sinceLastRead && cursor !== undefined;
	let baseline = anchored ? cursor : undefined;
	return (captured) => {
		const inc = computeIncrementalCapture(baseline, captured);
		if (!anchored) {
			baseline = inc.nextCursor;
		} else if (inc.kind === "reset") {
			baseline = inc.nextCursor;
			onCursorReset?.();
			return null;
		}
		for (let i = 0; i < inc.lines.length; i++) {
			const line = inc.lines[i]!;
			if (!pattern.regex.test(line)) continue;
			return sinceLastRead
				? { line, readCursor: cursorFromLines(inc.allLines, inc.nextCursor.truncated, inc.start + i + 1) }
				: { line };
		}
		return null;
	};
}

function patternMatchedResult(
	pattern: CompiledOutputPattern,
	hit: PatternHit,
	exitedAfterMatch?: RexLastExit,
): PaneWaitResult {
	return {
		outcome: "pattern_matched",
		pattern: pattern.source,
		ignoreCase: pattern.ignoreCase,
		matchedLine: sanitizeSingleLine(hit.line, 200),
		...(exitedAfterMatch ? { exitedAfterMatch } : {}),
		...(hit.readCursor ? { readCursor: hit.readCursor } : {}),
	};
}

/**
 * Waits for a captured output line to match the pattern, failing fast on close. Captures every
 * PATTERN_POLL_MS, backing off to PATTERN_MAX_POLL_MS while the output stays unchanged. An exit
 * (an event, or a probe at start or after a reconnect) runs one last capture first, so a command
 * that prints the line and exits between polls still matches. The read cursor is not moved here;
 * a `sinceLastRead` match returns the cursor after the matched line for the caller to record.
 */
export function waitForPanePattern(
	deps: Pick<WaitPrimitiveDeps, "rex" | "subscribeBlockEvents">,
	entry: Pick<PaneEntry, "blockId" | "readCursor" | "host" | "sessionId">,
	options: WaitBounds & {
		readonly condition: Extract<WaitCondition, { kind: "pattern" }>;
		readonly onCursorReset?: () => void;
	},
): Promise<PaneWaitResult> {
	const { timers, condition } = options;
	const scope = paneServerScope(entry);
	const scan = createPatternScanner(condition, entry.readCursor, options.onCursorReset);

	return runEventWait(deps, entry, options, (ctx) => {
		// Set once the pane exits; polling stops and only the final capture can still match.
		let pendingExit: { readonly exit: RexLastExit; readonly result: PaneWaitResult } | null = null;
		let pollInFlight = false;
		let pollTimer: { readonly handle: unknown } | null = null;
		let pollDelay = PATTERN_POLL_MS;
		let lastText: string | undefined;
		const pollAbort = new AbortController();
		const clearPollTimer = (): void => {
			if (pollTimer) {
				timers.clearTimer(pollTimer.handle);
				pollTimer = null;
			}
		};

		const poll = async (): Promise<void> => {
			if (ctx.isSettled() || pendingExit || pollInFlight) return;
			pollInFlight = true;
			try {
				const captured = await deps.rex.captureBlock(entry.blockId, pollAbort.signal, scope);
				if (ctx.isSettled() || pendingExit) return;
				if (captured.ok) {
					const hit = scan(captured);
					if (hit) {
						ctx.settle(patternMatchedResult(condition.pattern, hit));
						return;
					}
					pollDelay =
						captured.text === lastText ? Math.min(pollDelay * 2, PATTERN_MAX_POLL_MS) : PATTERN_POLL_MS;
					lastText = captured.text;
				}
			} catch {
				// Capture failures are not fatal: the next poll, an event, timeout, or abort settles the wait.
			} finally {
				pollInFlight = false;
			}
			if (ctx.isSettled() || pendingExit) return;
			pollTimer = {
				handle: timers.setTimer(() => {
					pollTimer = null;
					void poll();
				}, pollDelay),
			};
		};

		const settleExited = async (exit: RexLastExit): Promise<void> => {
			if (pendingExit) return;
			pendingExit = { exit, result: exitedResult(exit) };
			clearPollTimer();
			pollAbort.abort();
			try {
				const captured = await deps.rex.captureBlock(entry.blockId, ctx.signal, scope);
				const hit = captured.ok ? scan(captured) : null;
				ctx.settle(hit ? patternMatchedResult(condition.pattern, hit, exit) : pendingExit.result);
			} catch {
				ctx.settle(pendingExit.result);
			}
		};
		const checkExit = (): void => {
			void probeExit(deps.rex, entry, ctx, (exit) => void settleExited(exit));
		};

		return {
			start() {
				void poll();
				checkExit();
			},
			onEvent(ev) {
				if (pendingExit) return;
				switch (ev.kind) {
					case "child_exited":
						void settleExited(ev);
						return;
					case "block_closed":
						ctx.settle({ outcome: "closed" });
						return;
					case "stream_resumed":
						checkExit();
						return;
					default:
						return;
				}
			},
			// A timeout during the final capture reports the exit already known, not timed_out.
			onTimeout: () => pendingExit?.result ?? { outcome: "timed_out" },
			cleanup() {
				clearPollTimer();
				pollAbort.abort();
			},
		};
	});
}

export function isAlreadyExited(entry: PaneEntry): boolean {
	return entry.state === "exited" && entry.lastExit !== undefined;
}

/** Exit and status waits on a live pane talk to Rex by session. */
export function needsSession(entry: PaneEntry, condition: WaitCondition): boolean {
	return !isAlreadyExited(entry) && (condition.kind === "exit" || condition.kind === "status");
}

/**
 * The session a wait on `entry` addresses. A remote pane's session lives on its own host, so the
 * caller's session (the local one) is never used for it.
 */
export function waitSessionFor(
	entry: Pick<PaneEntry, "host" | "sessionId">,
	localSessionId: string | undefined,
): string | undefined {
	return entry.host !== undefined ? entry.sessionId : localSessionId;
}

/** Why a wait on a remote pane that needs its session cannot run when none was recorded; null otherwise. */
export function remoteSessionError(entry: PaneEntry, condition: WaitCondition): string | null {
	if (entry.host === undefined || entry.sessionId !== undefined || !needsSession(entry, condition)) return null;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	return `Pane ${paneRef} runs on Rex host ${sanitizeSingleLine(entry.host, 128)} and has no recorded Rex session; cannot wait on it.`;
}

export interface WaitConditionOptions extends WaitBounds {
	readonly condition: WaitCondition;
	/** Pattern waits with `sinceLastRead`: the read cursor could not be located in the output. */
	readonly onCursorReset?: () => void;
}

/**
 * Runs the wait primitive for one pane. A pane the registry already knows exited short-circuits,
 * after one capture for a pattern wait (a fast command can print its ready line and exit before
 * the wait starts). `sessionId` is required whenever `needsSession` is true.
 */
export async function runWaitCondition(
	deps: WaitPrimitiveDeps,
	sessionId: string | undefined,
	entry: PaneEntry,
	options: WaitConditionOptions,
): Promise<PaneWaitResult> {
	const { signal, timers, condition, timeoutSeconds } = options;
	const { lastExit } = entry;
	if (entry.state === "exited" && lastExit) {
		const exit: RexLastExit = {
			exitCode: lastExit.exitCode,
			...(lastExit.error ? { error: lastExit.error } : {}),
		};
		if (condition.kind === "pattern") {
			const captured = await deps.rex.captureBlock(entry.blockId, signal, paneServerScope(entry));
			if (signal?.aborted) return { outcome: "aborted" };
			const hit = captured.ok ? createPatternScanner(condition, entry.readCursor, options.onCursorReset)(captured) : null;
			if (hit) return patternMatchedResult(condition.pattern, hit, exit);
		}
		return exitedResult(exit);
	}
	switch (condition.kind) {
		case "exit":
			return waitForPaneExit(deps.rex, sessionId!, entry.blockId, timeoutSeconds, signal, paneServerScope(entry));
		case "port":
			return waitForPanePort(deps, entry, {
				timeoutSeconds,
				...(condition.port !== undefined ? { targetPort: condition.port } : {}),
				timers,
				signal,
			});
		case "pattern":
			return waitForPanePattern(deps, entry, {
				condition,
				timeoutSeconds,
				timers,
				signal,
				...(options.onCursorReset ? { onCursorReset: options.onCursorReset } : {}),
			});
		case "status":
			return waitForPaneStatus(deps, sessionId!, entry, {
				timeoutSeconds,
				stopOnBlocked: condition.stopOnBlocked,
				timers,
				signal,
			});
	}
}
