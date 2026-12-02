import type { RexProgramStatus } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export type NormalizedProgramState = "blocked" | "error" | "working" | "done" | "idle" | "unknown";

/**
 * Rex ignores reports with unrecognized states, so an unrecognized value can only come from a
 * newer server; it stays `unknown` rather than collapsing into `idle`.
 */
export function normalizeProgramState(state: string): NormalizedProgramState {
	switch (state.trim().toLowerCase()) {
		case "blocked":
			return "blocked";
		case "error":
			return "error";
		case "working":
			return "working";
		case "done":
			return "done";
		case "idle":
			return "idle";
		default:
			return "unknown";
	}
}

const MAX_STATE_LABEL_CHARS = 32;
const MAX_STATUS_DETAIL_CHARS = 160;

/** One label for a program status everywhere: `blocked(permission)`, `done`, or the raw unknown state. */
export function formatProgramState(
	status: Pick<RexProgramStatus, "state" | "kind">,
	options?: { readonly upperCase?: boolean },
): string {
	const normalized = normalizeProgramState(status.state);
	let state: string =
		normalized === "unknown"
			? sanitizeSingleLine(status.state, MAX_STATE_LABEL_CHARS) || "unknown"
			: normalized;
	if (options?.upperCase) state = state.toUpperCase();
	const kind =
		normalized === "blocked" && status.kind
			? sanitizeSingleLine(status.kind, MAX_STATE_LABEL_CHARS)
			: "";
	return kind ? `${state}(${kind})` : state;
}

/** Sanitized program-supplied title and message, joined once when both are present and differ. */
export function formatStatusDetail(status: Pick<RexProgramStatus, "title" | "message">): string {
	const title = status.title ? sanitizeSingleLine(status.title, MAX_STATUS_DETAIL_CHARS) : "";
	const message = status.message ? sanitizeSingleLine(status.message, MAX_STATUS_DETAIL_CHARS) : "";
	if (title && message && title !== message) {
		return sanitizeSingleLine(`${title} — ${message}`, MAX_STATUS_DETAIL_CHARS);
	}
	return title || message;
}

/** `state: detail`, e.g. `blocked(permission): Approve edit`. */
export function describeProgramStatus(status: RexProgramStatus): string {
	const detail = formatStatusDetail(status);
	return `${formatProgramState(status)}${detail ? `: ${detail}` : ""}`;
}
