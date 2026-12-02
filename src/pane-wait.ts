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
import type { RexClient, RexProgramStatus } from "./rex.ts";
import { formatBoundedCapture, sanitizeSingleLine } from "./text.ts";

export const WAIT_FOR_MODES = ["auto", "exit", "status"] as const;
export type WaitForMode = (typeof WAIT_FOR_MODES)[number];
export type PaneWaitTarget = Exclude<WaitForMode, "auto">;

/**
 * omp reports `idle` between retries as well as after an interrupt, and Rex drops the root
 * record on Ctrl+C or a new prompt. A status wait treats idle-after-working as final only once
 * it has lasted this long without new activity.
 */
export const IDLE_SETTLE_MS = 15_000;

export type PaneWaitResult =
	| {
			readonly outcome: "status_done" | "status_error" | "status_blocked";
			readonly status: RexProgramStatus;
	  }
	| { readonly outcome: "status_idle"; readonly status: RexProgramStatus | null }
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
		"waitBlock" | "captureBlock" | "closeBlocks" | "queryBlockProgramStatus"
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

/** `auto` waits on status for interactive workers (they never exit on their own), else on exit. */
export function resolveWaitFor(requested: WaitForMode, workerMode?: WorkerMode): PaneWaitTarget {
	if (requested !== "auto") return requested;
	return workerMode === "interactive" ? "status" : "exit";
}

export function removeClosedBlock(
	deps: Pick<PaneWaitDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
): void {
	deps.registry.remove(blockId);
	deps.onBlocksClosed?.([blockId]);
	deps.onRegistryChanged();
}

export async function captureBoundedTail(
	rex: Pick<RexClient, "captureBlock">,
	blockId: string,
	maxLines: number,
	signal?: AbortSignal,
): Promise<string> {
	const captured = await rex.captureBlock(blockId, signal);
	if (!captured.ok) return "";
	const formatted = formatBoundedCapture(captured, maxLines);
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

export interface PaneWaitRequest {
	readonly action: "wait" | "worker" | "handoff";
	readonly entry: PaneEntry;
	/** Known session; resolved through deps.resolveSessionId when absent. */
	readonly sessionId?: string;
	readonly waitFor: PaneWaitTarget;
	readonly timeoutSeconds: number;
	readonly stopOnBlocked: boolean;
	/** Auto-close an owned pane after a clean finish (exit 0 or status=done), after any exit, or never. */
	readonly closeOn: "clean" | "any_exit" | "never";
	readonly includeOutput: boolean;
	readonly maxLines: number;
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
			: request.action === "handoff"
				? `Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`
				: `rex_pane ${request.action} aborted.`;
	const alreadyExited = entry.state === "exited" && entry.lastExit !== undefined;

	let sessionId = request.sessionId;
	if (!alreadyExited && !sessionId) {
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
		} else if (request.waitFor === "exit") {
			result = await waitForPaneExit(deps.rex, sessionId!, entry.blockId, request.timeoutSeconds, signal);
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
			exitHandled = result.outcome === "exited";
			applyWaitResult(deps, entry.blockId, result, timers.nowMs);
		}

		const output =
			request.includeOutput && result.outcome !== "closed"
				? await captureBoundedTail(deps.rex, entry.blockId, request.maxLines, signal)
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
				alreadyExited,
				closed,
				...(output.length > 0 ? { output } : {}),
			},
		};
	} finally {
		releaseSuppression?.({ exitHandled });
	}
}
