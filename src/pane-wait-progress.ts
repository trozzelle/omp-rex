import { formatPatternDisplay } from "./pane-output.ts";
import { formatPaneRef, shortBlockId, type PaneEntry } from "./pane-registry.ts";
import type { PaneWaitTimers, WaitCondition } from "./pane-wait-primitives.ts";
import { formatProgramState, formatStatusDetail } from "./program-status.ts";
import { sanitizeSingleLine } from "./text.ts";

export const DEFAULT_PROGRESS_INTERVAL_MS = 2000;

const MAX_CAPTURE_DETAIL_CHARS = 100;
const MAX_FANIN_LABELS = 4;

export type PaneWaitAction = "spawn" | "wait" | "worker" | "handoff";

export interface PaneWaitProgressDetails {
	readonly progress: true;
	readonly action: PaneWaitAction;
	readonly elapsedSeconds: number;
	readonly label?: string;
	readonly blockId?: string;
	readonly condition?: string;
	readonly latestLine?: string;
	readonly settledCount?: number;
	readonly failedCount?: number;
	readonly totalCount?: number;
}

export interface PaneWaitProgressUpdate {
	readonly text: string;
	readonly details: PaneWaitProgressDetails;
}

export type PaneWaitProgressCallback = (update: PaneWaitProgressUpdate) => void;

/** Formats a non-negative integer second count as `42s`, `1m05s`, or `61m01s`. */
export function formatElapsed(seconds: number): string {
	const clamped = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
	if (clamped < 60) return `${clamped}s`;
	const mins = Math.floor(clamped / 60);
	const secs = clamped % 60;
	return `${mins}m${String(secs).padStart(2, "0")}s`;
}

function formatConditionDesc(condition: WaitCondition): string {
	switch (condition.kind) {
		case "exit":
			return "exit";
		case "status":
			return "status";
		case "port":
			return condition.port !== undefined ? `port ${condition.port}` : "any port";
		case "pattern":
			return `pattern ${formatPatternDisplay(condition.pattern)}`;
	}
}

function elapsedSecondsSince(timers: PaneWaitTimers, startMs: number): number {
	return Math.max(0, Math.floor((timers.nowMs() - startMs) / 1000));
}

function emitSafely(onProgress: PaneWaitProgressCallback, update: PaneWaitProgressUpdate): void {
	try {
		onProgress(update);
	} catch {
		// Progress callbacks are best-effort and must never crash the underlying wait.
	}
}

function createProgressScheduler(
	timers: PaneWaitTimers,
	intervalMs: number,
	signal: AbortSignal | undefined,
	onTick: () => void | Promise<void>,
): {
	readonly isStopped: () => boolean;
	readonly schedule: () => void;
	readonly stop: () => void;
} {
	let stopped = Boolean(signal?.aborted);
	let hasPendingTimer = false;
	let timerHandle: unknown = undefined;

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		signal?.removeEventListener("abort", stop);
		if (hasPendingTimer) {
			hasPendingTimer = false;
			const handle = timerHandle;
			timerHandle = undefined;
			timers.clearTimer(handle);
		}
	};

	if (!stopped) {
		signal?.addEventListener("abort", stop, { once: true });
	}

	const schedule = (): void => {
		if (stopped || signal?.aborted || hasPendingTimer) return;
		hasPendingTimer = true;
		timerHandle = timers.setTimer(() => {
			hasPendingTimer = false;
			timerHandle = undefined;
			if (stopped || signal?.aborted) return;
			let pending: void | Promise<void>;
			try {
				pending = onTick();
			} catch (err) {
				schedule();
				throw err;
			}
			if (pending && typeof (pending as Promise<void>).then === "function") {
				void pending.then(schedule, schedule);
			} else {
				schedule();
			}
		}, intervalMs);
	};

	return {
		isStopped: () => stopped || Boolean(signal?.aborted),
		schedule,
		stop,
	};
}

function resolveIntervalMs(intervalMs: number | undefined): number {
	return intervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs > 0
		? intervalMs
		: DEFAULT_PROGRESS_INTERVAL_MS;
}

/**
 * Emits an immediate 0s progress update for a single-pane wait and periodic updates with the
 * pane's live OSC 7501 status or latest captured output line until `stop()` is called or aborted.
 */
export function startSingleWaitProgress(options: {
	readonly action: PaneWaitAction;
	readonly entry: PaneEntry;
	readonly condition: WaitCondition;
	readonly getEntry: () => PaneEntry | undefined;
	readonly captureTailLine?: () => Promise<string | undefined>;
	readonly timers: PaneWaitTimers;
	readonly intervalMs?: number;
	readonly signal?: AbortSignal;
	readonly onProgress: PaneWaitProgressCallback;
}): () => void {
	const { action, entry, condition, getEntry, captureTailLine, timers, signal, onProgress } = options;
	const intervalMs = resolveIntervalMs(options.intervalMs);
	const startMs = timers.nowMs();
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const conditionDesc = formatConditionDesc(condition);

	const emitUpdate = (detail?: string): void => {
		const elapsedSeconds = elapsedSecondsSince(timers, startMs);
		const elapsed = formatElapsed(elapsedSeconds);
		const text = `Waiting on ${paneRef} (${conditionDesc} · ${elapsed})${detail ? ` · ${detail}` : ""}`;
		emitSafely(onProgress, {
			text,
			details: {
				progress: true,
				action,
				elapsedSeconds,
				label: entry.label,
				blockId: entry.blockId,
				condition: conditionDesc,
				...(detail ? { latestLine: detail } : {}),
			},
		});
	};

	const readCaptureDetail = async (): Promise<string | undefined> => {
		if (!captureTailLine) return undefined;
		try {
			const raw = await captureTailLine();
			if (!raw) return undefined;
			const sanitized = sanitizeSingleLine(raw, MAX_CAPTURE_DETAIL_CHARS);
			return sanitized.length > 0 ? sanitized : undefined;
		} catch {
			return undefined;
		}
	};

	const scheduler = createProgressScheduler(timers, intervalMs, signal, () => {
		if (scheduler.isStopped()) return;
		const ps = getEntry()?.programStatus;
		if (ps) {
			const state = formatProgramState(ps);
			const statusDetail = formatStatusDetail(ps);
			emitUpdate(statusDetail ? `${state}: ${statusDetail}` : state);
			return;
		}
		if (!captureTailLine) {
			emitUpdate();
			return;
		}
		return readCaptureDetail().then((detail) => {
			if (scheduler.isStopped()) return;
			emitUpdate(detail);
		});
	});

	if (!scheduler.isStopped()) {
		emitUpdate();
		scheduler.schedule();
	}

	return scheduler.stop;
}

function formatRemainingLabels(
	entries: readonly PaneEntry[],
	settled: ReadonlySet<number>,
	failed: ReadonlySet<number>,
): string {
	const remaining: string[] = [];
	for (let i = 0; i < entries.length; i++) {
		if (settled.has(i) || failed.has(i)) continue;
		const entry = entries[i]!;
		remaining.push(sanitizeSingleLine(entry.label, 40) || shortBlockId(entry.blockId));
	}
	if (remaining.length === 0) return "";
	if (remaining.length <= MAX_FANIN_LABELS) return remaining.join(", ");
	const shown = remaining.slice(0, MAX_FANIN_LABELS).join(", ");
	return `${shown} (+${remaining.length - MAX_FANIN_LABELS} more)`;
}

/**
 * Emits an immediate `0/N settled` update for a multi-pane wait, immediate updates whenever
 * `markSettled(index)` or `markFailed(index)` is called, and periodic elapsed-time ticks until `stop()` or abort.
 */
export function startFaninWaitProgress(options: {
	readonly entries: readonly PaneEntry[];
	readonly timers: PaneWaitTimers;
	readonly intervalMs?: number;
	readonly signal?: AbortSignal;
	readonly onProgress: PaneWaitProgressCallback;
}): {
	markSettled(index: number, summary?: string): void;
	markFailed(index: number, summary?: string): void;
	stop(): void;
} {
	const { entries, timers, signal, onProgress } = options;
	const intervalMs = resolveIntervalMs(options.intervalMs);
	const startMs = timers.nowMs();
	const totalCount = entries.length;
	const settled = new Set<number>();
	const failed = new Set<number>();

	const emitUpdate = (summary?: string): void => {
		const elapsedSeconds = elapsedSecondsSince(timers, startMs);
		const elapsed = formatElapsed(elapsedSeconds);
		const settledCount = settled.size;
		const failedCount = failed.size;
		const remaining = formatRemainingLabels(entries, settled, failed);
		const cleanSummary = summary ? sanitizeSingleLine(summary, MAX_CAPTURE_DETAIL_CHARS) : "";
		const paneNoun = totalCount === 1 ? "pane" : "panes";
		const countSummary =
			failedCount > 0
				? `${settledCount}/${totalCount} settled, ${failedCount} failed`
				: `${settledCount}/${totalCount} settled`;
		const parts = [`Waiting on ${totalCount} ${paneNoun} (${countSummary} · ${elapsed})`];
		if (remaining) parts.push(`remaining: ${remaining}`);
		if (cleanSummary) parts.push(cleanSummary);
		emitSafely(onProgress, {
			text: parts.join(" · "),
			details: {
				progress: true,
				action: "wait",
				elapsedSeconds,
				settledCount,
				...(failedCount > 0 ? { failedCount } : {}),
				totalCount,
				...(cleanSummary ? { latestLine: cleanSummary } : {}),
			},
		});
	};

	const scheduler = createProgressScheduler(timers, intervalMs, signal, () => {
		if (scheduler.isStopped()) return;
		emitUpdate();
	});

	if (!scheduler.isStopped()) {
		emitUpdate();
		scheduler.schedule();
	}

	return {
		markSettled(index: number, summary?: string): void {
			if (scheduler.isStopped()) return;
			if (!Number.isInteger(index) || index < 0 || index >= totalCount) return;
			if (settled.has(index) || failed.has(index)) return;
			settled.add(index);
			emitUpdate(summary);
		},
		markFailed(index: number, summary?: string): void {
			if (scheduler.isStopped()) return;
			if (!Number.isInteger(index) || index < 0 || index >= totalCount) return;
			if (settled.has(index) || failed.has(index)) return;
			failed.add(index);
			emitUpdate(summary);
		},
		stop: scheduler.stop,
	};
}
