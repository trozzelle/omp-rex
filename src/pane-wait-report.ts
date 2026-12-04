import { formatPatternDisplay } from "./pane-output.ts";
import { shortBlockId } from "./pane-registry.ts";
import type { PaneWaitResult, WaitCondition } from "./pane-wait-primitives.ts";
import { describeProgramStatus } from "./program-status.ts";
import type { RexProgramStatus } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

/**
 * Where a `sinceLastRead` pattern wait started searching: after the read cursor (`found`), from
 * the top of the buffer because the pane had no cursor (`none`), or after the output present when
 * the cursor could not be located (`reset`).
 */
export type PatternCursorState = "found" | "none" | "reset";

export function patternCursorState(
	condition: WaitCondition,
	hadCursor: boolean,
	cursorReset: boolean,
): PatternCursorState | undefined {
	if (condition.kind !== "pattern" || !condition.sinceLastRead) return undefined;
	if (cursorReset) return "reset";
	return hadCursor ? "found" : "none";
}

export function describeCursorState(state: PatternCursorState | undefined): string | undefined {
	switch (state) {
		case "none":
			return "note: the pane had no read cursor, so its whole buffer was searched; read it first to search only new output.";
		case "reset":
			return "note: the read cursor was not found in the pane output (cleared, redrawn, or scrolled away), so output already on screen was treated as read and only output after it was searched.";
		default:
			return undefined;
	}
}

type FinishedWait = Exclude<PaneWaitResult, { readonly outcome: "aborted" | "error" }>;

export interface DescribeContext {
	readonly condition: WaitCondition;
	readonly timeoutSeconds: number;
	readonly closed: boolean;
	readonly alreadyExited: boolean;
	readonly lastStatus: RexProgramStatus | null;
	/** Handoffs say whether the pane stayed open, since they close on exit by default. */
	readonly noteKeptOpen: boolean;
}

function describeTimeout(subject: string, paneRef: string, context: DescribeContext): string {
	const target = `${subject.toLowerCase()} ${paneRef}`;
	const { condition, timeoutSeconds } = context;
	switch (condition.kind) {
		case "port": {
			const what = condition.port !== undefined ? `port ${condition.port}` : "any port";
			return `Timed out waiting for ${target} to listen on ${what} after ${timeoutSeconds}s.`;
		}
		case "pattern":
			return `Timed out waiting for ${target} output to match ${formatPatternDisplay(condition.pattern)} after ${timeoutSeconds}s.`;
		case "status": {
			const last = context.lastStatus
				? ` Last status: ${describeProgramStatus(context.lastStatus)}.`
				: " No status reported.";
			return `Timed out waiting for ${target} status after ${timeoutSeconds}s.${last}`;
		}
		case "exit": {
			const last = context.lastStatus ? ` Last status: ${describeProgramStatus(context.lastStatus)}.` : "";
			return `Timed out waiting for ${target} after ${timeoutSeconds}s.${last}`;
		}
	}
}

export function describeResult(
	subject: string,
	paneRef: string,
	blockId: string,
	result: FinishedWait,
	context: DescribeContext,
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
		case "timed_out":
			return describeTimeout(subject, paneRef, context);
	}
}

export function describeEntryResult(
	paneRef: string,
	blockId: string,
	result: PaneWaitResult,
	context: DescribeContext,
): string {
	if (result.outcome === "error") return `Pane ${paneRef} failed: ${sanitizeSingleLine(result.error, 200)}`;
	if (result.outcome === "aborted") return `Pane ${paneRef} wait was interrupted.`;
	return describeResult("Pane", paneRef, blockId, result, context);
}

export function outcomeDetails(
	result: PaneWaitResult,
	lastStatus: RexProgramStatus | null,
	cursor: PatternCursorState | undefined,
): Record<string, unknown> {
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
		...(cursor ? { cursor } : {}),
	};
}
