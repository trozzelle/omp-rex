import { REX_PROBE_CONCURRENCY, mapBounded } from "./concurrency.ts";
import { formatPaneRef, formatPaneSummary, paneKey, shortBlockId, type PaneEntry } from "./pane-registry.ts";
import {
	isAlreadyExited,
	needsSession,
	remoteSessionError,
	resolveWaitCondition,
	runWaitCondition,
	waitSessionFor,
	type PaneWaitResult,
	type PaneWaitTimers,
	type WaitCondition,
	type WaitConditionSpec,
} from "./pane-wait-primitives.ts";
import {
	describeCursorState,
	describeEntryResult,
	outcomeDetails,
	patternCursorState,
	type PatternCursorState,
} from "./pane-wait-report.ts";
import { startFaninWaitProgress, type PaneWaitProgressCallback } from "./pane-wait-progress.ts";
import {
	applyWaitResult,
	captureWaitOutput,
	closeOwnedPanes,
	recordMatchCursor,
	shouldAutoClose,
	suppressionOptions,
	waitHandledExit,
	type CloseOn,
	type PaneWaitDeps,
	type PaneWaitReport,
} from "./pane-wait.ts";
import type { ReleaseBlockSuppression } from "./pane-watcher.ts";
import type { RexProgramStatus } from "./rex.ts";
import { MAX_CAPTURE_OUTPUT_CHARS } from "./text.ts";

/** Fan-in returns when every pane settles (`all`) or on the first (`any`). */
export const RETURN_WHEN_MODES = ["all", "any"] as const;
export type ReturnWhen = (typeof RETURN_WHEN_MODES)[number];

/**
 * Most panes one fan-in waits on. Each target can hold a `rex wait` process or a capture loop, and
 * at this size every pane's share of the output budget is still 4 KiB.
 */
export const MAX_WAIT_TARGETS = 16;

export interface MultiPaneWaitRequest {
	readonly entries: readonly PaneEntry[];
	/**
	 * Known local session; resolved through deps.resolveSessionId when any local pane needs one.
	 * Panes on remote hosts always wait in their own session.
	 */
	readonly sessionId?: string;
	/** Resolved per pane, so `auto` mixes interactive workers (status) and commands (exit). */
	readonly spec: WaitConditionSpec;
	readonly returnWhen: ReturnWhen;
	readonly timeoutSeconds: number;
	readonly closeOn: CloseOn;
	readonly includeOutput: boolean;
	readonly maxLines: number;
	readonly timers: PaneWaitTimers;
	readonly signal?: AbortSignal;
	readonly onProgress?: PaneWaitProgressCallback;
}

const MULTI_WAIT_ABORTED = "rex_pane wait aborted.";

interface PlannedWait {
	readonly entry: PaneEntry;
	readonly condition: WaitCondition;
	readonly alreadyExited: boolean;
}

interface FinishedPane {
	readonly index: number;
	readonly result: PaneWaitResult;
	readonly cursor: PatternCursorState | undefined;
}

interface SettledPane extends FinishedPane {
	readonly planned: PlannedWait;
	readonly output: string;
	readonly closed: boolean;
	readonly closeWarning?: string;
	readonly lastStatus: RexProgramStatus | null;
}

/**
 * Captures each finished pane's bounded output (at most REX_PROBE_CONCURRENCY captures at once,
 * splitting the character budget across the panes that return output) and closes eligible owned
 * panes in one batch per host. Null when the caller aborted while output was being captured.
 */
async function settlePanes(
	deps: PaneWaitDeps,
	request: MultiPaneWaitRequest,
	planned: readonly PlannedWait[],
	finished: readonly FinishedPane[],
): Promise<SettledPane[] | null> {
	const { signal } = request;
	const outputEligibleCount = request.includeOutput
		? finished.filter(({ result }) => result.outcome !== "closed").length
		: 0;
	const perPaneMaxChars = Math.floor(MAX_CAPTURE_OUTPUT_CHARS / Math.max(1, outputEligibleCount));
	const outputs = await mapBounded(
		finished,
		REX_PROBE_CONCURRENCY,
		({ index, result }) => captureWaitOutput(deps, planned[index]!.entry, result, request, perPaneMaxChars),
		() => Boolean(signal?.aborted),
	);
	if (signal?.aborted) return null;

	const toClose = finished
		.filter(({ index, result }) => shouldAutoClose(planned[index]!.entry, request.closeOn, result))
		.map(({ index }) => planned[index]!.entry);
	// Each pane's suppression ended when its wait settled; cover the close so the watcher does not announce it.
	const releases = toClose.map(({ blockId, host }) =>
		deps.suppressBlockEvents?.(blockId, host !== undefined ? { host } : undefined),
	);
	let closeWarnings: ReadonlyMap<string, string>;
	try {
		closeWarnings = await closeOwnedPanes(deps, toClose, "pane");
	} finally {
		for (const release of releases) release?.();
	}

	return finished.map((pane, i): SettledPane => {
		const p = planned[pane.index]!;
		const { blockId, host } = p.entry;
		const key = paneKey(blockId, host);
		const closeWarning = closeWarnings.get(key);
		return {
			...pane,
			planned: p,
			output: outputs[i] ?? "",
			closed:
				pane.result.outcome === "closed" ||
				(toClose.some((closing) => paneKey(closing.blockId, closing.host) === key) && closeWarning === undefined),
			...(closeWarning ? { closeWarning } : {}),
			lastStatus:
				pane.result.outcome === "timed_out"
					? (deps.registry.get(blockId, { host })?.programStatus ?? null)
					: null,
		};
	});
}

function settledSectionLines(panes: readonly SettledPane[], request: MultiPaneWaitRequest): string[] {
	const lines: string[] = [];
	for (const settled of panes) {
		const { entry, condition, alreadyExited } = settled.planned;
		lines.push(
			describeEntryResult(formatPaneRef(entry.label, entry.blockId), entry.blockId, settled.result, {
				condition,
				timeoutSeconds: request.timeoutSeconds,
				closed: settled.closed,
				alreadyExited,
				lastStatus: settled.lastStatus,
				noteKeptOpen: false,
			}),
		);
		const cursorNote = describeCursorState(settled.cursor);
		if (cursorNote) lines.push(cursorNote);
		if (settled.closeWarning) lines.push(`warning: ${settled.closeWarning}`);
	}
	for (const settled of panes) {
		if (settled.output.length === 0) continue;
		const { entry } = settled.planned;
		lines.push("", `Output from ${formatPaneRef(entry.label, entry.blockId)}:`, settled.output);
	}
	return lines;
}

function settledPaneDetails(settled: SettledPane): Record<string, unknown> {
	const { entry, condition, alreadyExited } = settled.planned;
	return {
		blockId: entry.blockId,
		label: entry.label,
		waitFor: condition.kind,
		...outcomeDetails(settled.result, settled.lastStatus, settled.cursor),
		alreadyExited,
		closed: settled.closed,
		...(settled.output.length > 0 ? { output: settled.output } : {}),
		...(settled.closeWarning ? { closeWarning: settled.closeWarning } : {}),
	};
}

/** Summary line for a pane that never settled; one that left the registry is reported as closed. */
function unsettledPaneLine(deps: PaneWaitDeps, planned: PlannedWait): string {
	const live = deps.registry.get(planned.entry.blockId, { host: planned.entry.host });
	return live
		? formatPaneSummary(live, "  ")
		: `  - ${planned.entry.label} [${shortBlockId(planned.entry.blockId)}] (closed)`;
}

/** Compact live registry state of a pane that has not (yet) settled. */
function unsettledPaneDetails(
	deps: PaneWaitDeps,
	planned: PlannedWait,
	outcome: "pending" | "timed_out",
): Record<string, unknown> {
	const base = {
		blockId: planned.entry.blockId,
		label: planned.entry.label,
		waitFor: planned.condition.kind,
		alreadyExited: planned.alreadyExited,
	};
	const live = deps.registry.get(planned.entry.blockId, { host: planned.entry.host });
	if (!live) return { ...base, outcome: "closed", state: "closed" };
	return {
		...base,
		outcome,
		state: live.state,
		...(live.lastExit ? { exitCode: live.lastExit.exitCode } : {}),
		...(live.programStatus ? { status: live.programStatus } : {}),
		...(live.ports.length > 0 ? { ports: live.ports } : {}),
	};
}

/**
 * Waits on several panes at once under one shared timeout. `all` lets every pane run to its own
 * outcome; `any` stops as soon as the first pane settles and aborts the rest. Every pane that
 * settles is recorded, reported, and (when eligible) auto-closed; ready outcomes and watched
 * panes never close.
 */
export async function runMultiPaneWait(deps: PaneWaitDeps, request: MultiPaneWaitRequest): Promise<PaneWaitReport> {
	const { signal, timers, returnWhen } = request;
	const planned: PlannedWait[] = request.entries.map((entry) => ({
		entry,
		condition: resolveWaitCondition(request.spec, entry.workerMode),
		alreadyExited: isAlreadyExited(entry),
	}));
	const totalCount = planned.length;

	for (const p of planned) {
		const missingSession = remoteSessionError(p.entry, p.condition);
		if (missingSession) return { ok: false, error: missingSession };
	}
	// Only a local pane that waits by session needs the local one; remote panes wait in their own.
	let sessionId = request.sessionId;
	if (!sessionId && planned.some((p) => p.entry.host === undefined && needsSession(p.entry, p.condition))) {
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
	let progress: ReturnType<typeof startFaninWaitProgress> | undefined;
	try {
		planned.forEach((p, i) => {
			releases[i] = deps.suppressBlockEvents?.(p.entry.blockId, suppressionOptions(p.entry, p.condition));
		});
		if (signal?.aborted) fanInAbort.abort();
		else signal?.addEventListener("abort", forwardAbort, { once: true });

		if (request.onProgress) {
			progress = startFaninWaitProgress({
				entries: request.entries,
				timers,
				signal: fanInAbort.signal,
				onProgress: request.onProgress,
			});
		}

		const results: PaneWaitResult[] = planned.map(() => ({ outcome: "aborted" }));
		const cursorResets: boolean[] = planned.map(() => false);
		// Panes in the order their waits ended on their own.
		const finishOrder: number[] = [];
		try {
			await Promise.all(
				planned.map(async (p, i) => {
					let result: PaneWaitResult;
					try {
						result = await runWaitCondition(deps, waitSessionFor(p.entry, sessionId), p.entry, {
							condition: p.condition,
							timeoutSeconds: request.timeoutSeconds,
							timers,
							signal: fanInAbort.signal,
							onCursorReset: () => {
								cursorResets[i] = true;
							},
						});
					} catch (err) {
						result = { outcome: "error", error: err instanceof Error ? err.message : String(err) };
					}
					results[i] = result;
					// Timed-out and aborted panes are still running; every other result ends that pane's wait.
					if (result.outcome === "timed_out" || result.outcome === "aborted") return;
					finishOrder.push(i);
					// This pane's wait is over for good: record it and stop suppressing its events now.
					let handled = false;
					if (!p.alreadyExited) {
						applyWaitResult(deps, p.entry.blockId, result, timers.nowMs, { host: p.entry.host });
						handled = waitHandledExit(result);
					}
					recordMatchCursor(deps, p.entry.blockId, result, { host: p.entry.host });
					release(i, handled);
					if (result.outcome === "error") progress?.markFailed(i);
					else progress?.markSettled(i);
					if (returnWhen === "any") fanInAbort.abort();
				}),
			);
		} finally {
			progress?.stop();
		}
		// Panes still waiting (aborted losers, timeouts) never settled; let their events flow again.
		planned.forEach((_, i) => release(i, false));
		if (signal?.aborted) return { ok: false, error: MULTI_WAIT_ABORTED };

		const toFinished = (index: number): FinishedPane => ({
			index,
			result: results[index]!,
			cursor: patternCursorState(
				planned[index]!.condition,
				planned[index]!.entry.readCursor !== undefined,
				cursorResets[index]!,
			),
		});

		if (returnWhen === "any") {
			if (finishOrder.length === 0) {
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
					details: { returnWhen, timedOut: true, settledCount: 0, totalCount, results: timedOutResults },
				};
			}

			const settled = await settlePanes(deps, request, planned, finishOrder.map(toFinished));
			if (!settled) return { ok: false, error: MULTI_WAIT_ABORTED };
			const winner = planned[finishOrder[0]!]!.entry;
			const lines = [
				`Waited on ${totalCount} panes (any): ${formatPaneRef(winner.label, winner.blockId)} settled first.`,
				...settledSectionLines(settled, request),
			];
			const remaining = planned.filter((_, i) => !finishOrder.includes(i));
			if (remaining.length > 0) {
				lines.push("", "Remaining panes:");
				for (const p of remaining) lines.push(unsettledPaneLine(deps, p));
			}
			const byIndex = new Map(settled.map((s) => [s.index, s]));
			return {
				ok: true,
				text: lines.join("\n"),
				details: {
					returnWhen,
					timedOut: false,
					winnerBlockId: winner.blockId,
					settledCount: settled.length,
					totalCount,
					results: planned.map((p, i) => {
						const s = byIndex.get(i);
						return s ? settledPaneDetails(s) : unsettledPaneDetails(deps, p, "pending");
					}),
				},
			};
		}

		const settled = await settlePanes(
			deps,
			request,
			planned,
			planned.map((_, i) => toFinished(i)),
		);
		if (!settled) return { ok: false, error: MULTI_WAIT_ABORTED };

		const timedOutCount = settled.filter((s) => s.result.outcome === "timed_out").length;
		const failedCount = settled.filter((s) => s.result.outcome === "error").length;
		const settledCount = totalCount - timedOutCount - failedCount;
		const header =
			`Waited on ${totalCount} panes (all): ${settledCount} settled` +
			(failedCount > 0 ? `, ${failedCount} failed` : "") +
			(timedOutCount > 0 ? `, ${timedOutCount} timed out after ${request.timeoutSeconds}s` : "") +
			".";
		return {
			ok: true,
			text: [header, ...settledSectionLines(settled, request)].join("\n"),
			details: {
				returnWhen,
				timedOut: timedOutCount > 0,
				settledCount,
				failedCount,
				timedOutCount,
				totalCount,
				results: settled.map(settledPaneDetails),
			},
		};
	} finally {
		signal?.removeEventListener("abort", forwardAbort);
		planned.forEach((_, i) => release(i, false));
	}
}
