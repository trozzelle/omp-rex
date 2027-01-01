import { REX_PROBE_CONCURRENCY, mapBounded } from "./concurrency.ts";
import { cursorFromLines, formatPaneLines, normalizeCaptureLines } from "./pane-output.ts";
import {
	formatPaneRef,
	paneKey,
	paneServerScope,
	type PaneEntry,
	type PaneHostScope,
	type PaneRegistry,
} from "./pane-registry.ts";
import {
	isAlreadyExited,
	needsSession,
	remoteSessionError,
	runWaitCondition,
	waitSessionFor,
	type PaneWaitResult,
	type PaneWaitTimers,
	type WaitCondition,
	type WaitPrimitiveDeps,
} from "./pane-wait-primitives.ts";
import {
	describeCursorState,
	describeResult,
	outcomeDetails,
	patternCursorState,
} from "./pane-wait-report.ts";
import { startSingleWaitProgress, type PaneWaitProgressCallback } from "./pane-wait-progress.ts";
import type { ReleaseBlockSuppression, SuppressBlockEventsOptions } from "./pane-watcher.ts";
import type { RexClient, RexServerScope } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export interface PaneWaitDeps extends WaitPrimitiveDeps {
	readonly rex: WaitPrimitiveDeps["rex"] & Pick<RexClient, "closeBlocks">;
	readonly registry: PaneRegistry;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	/** Blocks of the local session that closed; a closed remote pane is never reported, as its ID may be a local sibling's. */
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (
		blockId: string,
		options?: SuppressBlockEventsOptions,
	) => ReleaseBlockSuppression;
}

export type CloseOn = "clean" | "any_exit" | "never";

export function removeClosedBlock(
	deps: Pick<PaneWaitDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	pane: Pick<PaneEntry, "blockId" | "host">,
): void {
	deps.registry.remove(pane.blockId, { host: pane.host });
	// Only a block of the local session can be one of its siblings: a pane on another host may share its ID.
	if (pane.host === undefined) deps.onBlocksClosed?.([pane.blockId]);
	deps.onRegistryChanged();
}

/**
 * Captures a pane and formats its bounded tail. `onCaptured` sees the lines of every successful
 * capture so callers can advance a read cursor over exactly the output they return.
 */
export async function captureBoundedTail(
	rex: Pick<RexClient, "captureBlock">,
	blockId: string,
	maxLines: number,
	signal?: AbortSignal,
	maxChars?: number,
	onCaptured?: (lines: readonly string[], truncated: boolean) => void,
	scope?: RexServerScope,
): Promise<string> {
	const captured = await rex.captureBlock(blockId, signal, scope);
	if (!captured.ok) return "";
	const lines = normalizeCaptureLines(captured.text);
	onCaptured?.(lines, captured.truncated === true);
	const formatted = formatPaneLines(lines, {
		maxLines,
		...(maxChars !== undefined ? { maxChars } : {}),
		scrollbackTruncated: captured.truncated === true,
	});
	if (!formatted.banner) return formatted.text;
	return formatted.text.length > 0 ? `${formatted.banner}\n${formatted.text}` : formatted.banner;
}

/**
 * Brings the registry in line with a finished wait (exit recorded, closed pane dropped, final status kept).
 * `scope` names the host of the pane waited on, so a pane of another host that shares its block ID is left alone.
 */
export function applyWaitResult(
	deps: Pick<PaneWaitDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
	result: PaneWaitResult,
	nowMs: () => number,
	scope?: PaneHostScope,
): void {
	switch (result.outcome) {
		case "exited":
			deps.registry.hydrateExit(
				blockId,
				{
					exitCode: result.exitCode,
					...(result.error ? { error: result.error } : {}),
					at: nowMs(),
				},
				scope,
			);
			return;
		case "closed": {
			const pane = deps.registry.get(blockId, scope);
			if (pane) removeClosedBlock(deps, pane);
			return;
		}
		case "status_done":
		case "status_error":
		case "status_blocked":
		case "status_idle":
			deps.registry.recordProgramStatus(blockId, result.status, nowMs(), { suppressUnread: true }, scope);
			return;
		case "port_ready":
			deps.registry.recordPorts(blockId, result.ports, scope);
			return;
		case "pattern_matched":
			if (result.exitedAfterMatch && deps.registry.get(blockId, scope)?.state !== "exited") {
				deps.registry.hydrateExit(blockId, { ...result.exitedAfterMatch, at: nowMs() }, scope);
			}
			return;
		default:
			return;
	}
}

/** A `sinceLastRead` match moves the read cursor past the matched line, so the next such wait cannot match it again. */
export function recordMatchCursor(
	deps: Pick<PaneWaitDeps, "registry">,
	blockId: string,
	result: PaneWaitResult,
	scope?: PaneHostScope,
): void {
	if (result.outcome === "pattern_matched" && result.readCursor) {
		deps.registry.recordReadCursor(blockId, result.readCursor, scope);
	}
}

/**
 * Closes owned panes with one `rex block close` per host: a close addresses a single Rex server.
 * When a batch of several fails (one block may already be gone), each pane of that host is closed
 * on its own so the rest still close. Returns a warning for every pane left open, keyed by `paneKey`:
 * panes on different hosts may share a block ID.
 */
export async function closeOwnedPanes(
	deps: Pick<PaneWaitDeps, "rex" | "registry" | "onBlocksClosed" | "onRegistryChanged">,
	panes: readonly Pick<PaneEntry, "blockId" | "host">[],
	subject: string,
): Promise<ReadonlyMap<string, string>> {
	const warnings = new Map<string, string>();
	const blockIdsByHost = new Map<string | undefined, string[]>();
	for (const { blockId, host } of panes) {
		const blockIds = blockIdsByHost.get(host);
		if (blockIds) blockIds.push(blockId);
		else blockIdsByHost.set(host, [blockId]);
	}
	await Promise.all(
		[...blockIdsByHost].map(([host, blockIds]) => closeHostPanes(deps, host, blockIds, subject, warnings)),
	);
	return warnings;
}

async function closeHostPanes(
	deps: Pick<PaneWaitDeps, "rex" | "registry" | "onBlocksClosed" | "onRegistryChanged">,
	host: string | undefined,
	blockIds: readonly string[],
	subject: string,
	warnings: Map<string, string>,
): Promise<void> {
	const scope = paneServerScope({ host });
	const warn = (blockId: string, error: string): void => {
		warnings.set(paneKey(blockId, host), `Could not auto-close ${subject} (${error}); pane remains tracked.`);
	};
	let closedIds: readonly string[] = blockIds;
	const batch = await deps.rex.closeBlocks(blockIds, undefined, undefined, scope);
	if (!batch.ok) {
		if (blockIds.length === 1) {
			warn(blockIds[0]!, batch.error);
			closedIds = [];
		} else {
			const singles = await mapBounded(blockIds, REX_PROBE_CONCURRENCY, (id) =>
				deps.rex.closeBlocks([id], undefined, undefined, scope),
			);
			closedIds = blockIds.filter((id, i) => {
				const res = singles[i];
				if (res?.ok) return true;
				warn(id, res ? res.error : batch.error);
				return false;
			});
		}
	}
	if (closedIds.length > 0) {
		for (const id of closedIds) deps.registry.remove(id, { host });
		// Only blocks of the local session can be its siblings: a pane on another host may share an ID.
		if (host === undefined) deps.onBlocksClosed?.(closedIds);
		deps.onRegistryChanged();
	}
}

/** Owned panes close after a clean finish (exit 0 or status=done), or after any exit with `any_exit`. Ready outcomes never close. */
export function shouldAutoClose(entry: PaneEntry, closeOn: CloseOn, result: PaneWaitResult): boolean {
	if (closeOn === "never" || entry.role !== "owned") return false;
	if (result.outcome === "exited") return closeOn === "any_exit" || result.exitCode === 0;
	return result.outcome === "status_done";
}

/** Bounded tail of a finished pane's output, advancing its read cursor over exactly what is returned. */
export async function captureWaitOutput(
	deps: PaneWaitDeps,
	entry: PaneEntry,
	result: PaneWaitResult,
	options: { readonly includeOutput: boolean; readonly maxLines: number; readonly signal?: AbortSignal },
	maxChars?: number,
): Promise<string> {
	if (!options.includeOutput || result.outcome === "closed") return "";
	return captureBoundedTail(
		deps.rex,
		entry.blockId,
		options.maxLines,
		options.signal,
		maxChars,
		(lines, truncated) =>
			deps.registry.recordReadCursor(entry.blockId, cursorFromLines(lines, truncated), { host: entry.host }),
		paneServerScope(entry),
	);
}

/**
 * What a wait asks the watcher to mute for `entry`: its own mute settings (status waits) and, for a pane on
 * a remote host, that host, so the same block ID on another host keeps announcing itself.
 */
export function suppressionOptions(entry: PaneEntry, condition: WaitCondition): SuppressBlockEventsOptions | undefined {
	const mute: SuppressBlockEventsOptions | undefined =
		!isAlreadyExited(entry) && condition.kind === "status"
			? { muteStatus: true, keepBlockedNotifications: !condition.stopOnBlocked }
			: undefined;
	return entry.host === undefined ? mute : { ...mute, host: entry.host };
}

/** True when the wait itself observed (and so reported) the pane's exit. */
export function waitHandledExit(result: PaneWaitResult): boolean {
	return (
		result.outcome === "exited" ||
		(result.outcome === "pattern_matched" && result.exitedAfterMatch !== undefined)
	);
}

export interface PaneWaitRequest {
	readonly action: "spawn" | "wait" | "worker" | "handoff";
	readonly entry: PaneEntry;
	/**
	 * Known local session; resolved through deps.resolveSessionId when absent (exit and status waits
	 * only). A pane on a remote host always waits in its own session.
	 */
	readonly sessionId?: string;
	readonly condition: WaitCondition;
	readonly timeoutSeconds: number;
	/** Auto-close an owned pane after a clean finish (exit 0 or status=done), after any exit, or never. Ready outcomes never close. */
	readonly closeOn: CloseOn;
	readonly includeOutput: boolean;
	readonly maxLines: number;
	/** Shown as `warning:` lines after the outcome (e.g. from spawning the pane). */
	readonly warnings?: readonly string[];
	readonly extraDetails?: Record<string, unknown>;
	readonly timers: PaneWaitTimers;
	readonly signal?: AbortSignal;
	readonly onProgress?: PaneWaitProgressCallback;
}

export type PaneWaitReport =
	| { readonly ok: true; readonly text: string; readonly details: Record<string, unknown> }
	| { readonly ok: false; readonly error: string };

function abortErrorFor(action: PaneWaitRequest["action"], paneRef: string): string {
	switch (action) {
		case "worker":
		case "spawn":
			return `rex_pane ${action} aborted while waiting on ${paneRef} (pane remains open and tracked).`;
		case "handoff":
			return `Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`;
		case "wait":
			return "rex_pane wait aborted.";
	}
}

/** Runs a wait, worker wait, or handoff wait end to end: wait, registry update, output capture, auto-close, report. */
export async function runPaneWait(deps: PaneWaitDeps, request: PaneWaitRequest): Promise<PaneWaitReport> {
	const { entry, signal, timers, condition } = request;
	const where: PaneHostScope = { host: entry.host };
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const subject = request.action === "handoff" ? "Handoff pane" : "Pane";
	const abortError = abortErrorFor(request.action, paneRef);
	const alreadyExited = isAlreadyExited(entry);

	const missingSession = remoteSessionError(entry, condition);
	if (missingSession) return { ok: false, error: missingSession };
	let sessionId = waitSessionFor(entry, request.sessionId);
	if (!sessionId && needsSession(entry, condition)) {
		const resolved = await deps.resolveSessionId();
		if (signal?.aborted) return { ok: false, error: `rex_pane ${request.action} aborted.` };
		if (!resolved) return { ok: false, error: "Unable to resolve current Rex session for REX_BLOCK." };
		sessionId = resolved;
	}

	let release = deps.suppressBlockEvents?.(entry.blockId, suppressionOptions(entry, condition));
	let exitHandled = false;
	const releaseSuppression = (): void => {
		const fn = release;
		release = undefined;
		fn?.({ exitHandled });
	};
	let cursorReset = false;
	let stopProgress: (() => void) | undefined;
	let progressAbort: AbortController | undefined;
	const onOuterAbort = (): void => {
		progressAbort?.abort();
	};
	try {
		if (request.onProgress) {
			progressAbort = new AbortController();
			if (signal?.aborted) progressAbort.abort();
			else signal?.addEventListener("abort", onOuterAbort, { once: true });
			const progressSignal = progressAbort.signal;
			stopProgress = startSingleWaitProgress({
				action: request.action,
				entry,
				condition,
				getEntry: () => deps.registry.get(entry.blockId, where),
				...(request.includeOutput
					? {
							captureTailLine: async () => {
								const res = await deps.rex.captureBlock(entry.blockId, progressSignal, paneServerScope(entry));
								if (!res.ok) return undefined;
								const lines = normalizeCaptureLines(res.text);
								for (let i = lines.length - 1; i >= 0; i--) {
									const clean = sanitizeSingleLine(lines[i]!, 100);
									if (clean.length > 0) return clean;
								}
								return undefined;
							},
						}
					: {}),
				timers,
				signal: progressSignal,
				onProgress: request.onProgress,
			});
		}
		let result: PaneWaitResult;
		try {
			result = await runWaitCondition(deps, sessionId, entry, {
				condition,
				timeoutSeconds: request.timeoutSeconds,
				timers,
				signal,
				onCursorReset: () => {
					cursorReset = true;
				},
			});
		} finally {
			signal?.removeEventListener("abort", onOuterAbort);
			progressAbort?.abort();
			stopProgress?.();
		}
		if (result.outcome === "aborted") return { ok: false, error: abortError };
		if (result.outcome === "error") {
			return { ok: false, error: `Failed waiting for pane ${paneRef}: ${result.error}` };
		}

		if (!alreadyExited) {
			exitHandled = waitHandledExit(result);
			applyWaitResult(deps, entry.blockId, result, timers.nowMs, where);
		}
		recordMatchCursor(deps, entry.blockId, result, where);
		const autoClose = shouldAutoClose(entry, request.closeOn, result);
		// The pane is still running (ready, status, or timeout) and will not be closed: an exit
		// while output is captured is news, so let the watcher toast and wake as usual.
		if (!exitHandled && result.outcome !== "closed" && !autoClose) releaseSuppression();

		const output = await captureWaitOutput(deps, entry, result, request);
		if (signal?.aborted) return { ok: false, error: abortError };

		let closed = result.outcome === "closed";
		let closeWarning: string | undefined;
		if (autoClose) {
			closeWarning = (await closeOwnedPanes(deps, [entry], subject.toLowerCase())).get(
				paneKey(entry.blockId, entry.host),
			);
			closed = closeWarning === undefined;
		}

		const lastStatus =
			result.outcome === "timed_out" ? (deps.registry.get(entry.blockId, where)?.programStatus ?? null) : null;
		const cursor = patternCursorState(condition, entry.readCursor !== undefined, cursorReset);
		const lines = [
			describeResult(subject, paneRef, entry.blockId, result, {
				condition,
				timeoutSeconds: request.timeoutSeconds,
				closed,
				alreadyExited,
				lastStatus,
				noteKeptOpen: request.action === "handoff",
			}),
		];
		const cursorNote = describeCursorState(cursor);
		if (cursorNote) lines.push(cursorNote);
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
				waitFor: condition.kind,
				...outcomeDetails(result, lastStatus, cursor),
				alreadyExited,
				closed,
				...(output.length > 0 ? { output } : {}),
			},
		};
	} finally {
		releaseSuppression();
	}
}
