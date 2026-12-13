import { listBlocksForSessions } from "./rex-agents.ts";
import {
	isValidRexHost,
	type RexBlockInfo,
	type RexClient,
	type RexSessionSummary,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

const MAX_HOST_DISPLAY_CHARS = 64;
const MAX_SESSION_DISPLAY_CHARS = 64;
const MAX_ERROR_DISPLAY_CHARS = 180;

export type HostSessionFlagParseResult =
	| {
			readonly ok: true;
			readonly host?: string;
			readonly session?: string;
			readonly rest: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

export interface RemoteHostBlockEntry {
	readonly block: RexBlockInfo;
	readonly sessionId: string;
	readonly sessionLabel: string;
}

export type RemoteSessionsResolution =
	| { readonly ok: true; readonly sessions: readonly RexSessionSummary[] }
	| { readonly ok: false; readonly error: string };

export type RemoteHostBlocksResult =
	| {
			readonly ok: true;
			readonly sessions: readonly RexSessionSummary[];
			readonly blocks: readonly RemoteHostBlockEntry[];
			readonly warnings: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

function display(value: string, maxChars: number): string {
	return sanitizeSingleLine(value, maxChars);
}

/**
 * Extracts optional `--host <host>` / `--host=<host>` and `--session <session>` /
 * `--session=<session>` flags from a `/rex` subcommand's arguments (excluding the subcommand name).
 * Rejects missing/duplicate values, invalid host labels/addresses, and `--session` without `--host`.
 */
export function parseHostSessionFlags(tokens: readonly string[]): HostSessionFlagParseResult {
	let host: string | undefined;
	let session: string | undefined;
	const rest: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		const lower = token.toLowerCase();

		if (lower === "--host" || lower.startsWith("--host=")) {
			if (host !== undefined) {
				return { ok: false, error: "Duplicate --host flag." };
			}
			let value: string | undefined;
			if (lower === "--host") {
				const next = tokens[i + 1];
				if (next === undefined || next.startsWith("-")) {
					return { ok: false, error: "--host requires a Rex host label or server address." };
				}
				value = next;
				i++;
			} else {
				value = token.slice("--host=".length);
			}
			if (!isValidRexHost(value)) {
				return {
					ok: false,
					error: `Invalid --host value "${display(value, MAX_HOST_DISPLAY_CHARS)}". Expected a Rex host label or server address.`,
				};
			}
			host = value;
			continue;
		}

		if (lower === "--session" || lower.startsWith("--session=")) {
			if (session !== undefined) {
				return { ok: false, error: "Duplicate --session flag." };
			}
			let value: string | undefined;
			if (lower === "--session") {
				const next = tokens[i + 1];
				if (next === undefined || next.startsWith("-")) {
					return { ok: false, error: "--session requires a Rex session ID or label." };
				}
				value = next;
				i++;
			} else {
				value = token.slice("--session=".length);
			}
			if (!value || value.trim().length === 0) {
				return { ok: false, error: "--session requires a non-empty Rex session ID or label." };
			}
			session = value;
			continue;
		}

		rest.push(token);
	}

	if (session !== undefined && host === undefined) {
		return { ok: false, error: "--session requires --host <host>." };
	}

	return {
		ok: true,
		...(host !== undefined ? { host } : {}),
		...(session !== undefined ? { session } : {}),
		rest,
	};
}

/**
 * Lists sessions on `host`, optionally narrowing to a single session matched by exact ID or
 * case-insensitive label.
 */
export async function resolveRemoteSessionsForHost(
	rex: Pick<RexClient, "listSessions">,
	host: string,
	sessionFilter?: string,
	signal?: AbortSignal,
): Promise<RemoteSessionsResolution> {
	const listed = await rex.listSessions(signal, { server: host });
	if (!listed.ok) {
		return {
			ok: false,
			error: `Failed to list Rex sessions on host ${display(host, MAX_HOST_DISPLAY_CHARS)}: ${display(listed.error, MAX_ERROR_DISPLAY_CHARS)}`,
		};
	}

	if (sessionFilter === undefined) {
		return { ok: true, sessions: listed.sessions };
	}

	const exactId = listed.sessions.filter((s) => s.sessionId === sessionFilter);
	if (exactId.length === 1) {
		return { ok: true, sessions: exactId };
	}

	const wanted = sessionFilter.toLowerCase();
	const matches = listed.sessions.filter((s) => s.label.toLowerCase() === wanted);
	if (matches.length === 1) {
		return { ok: true, sessions: matches };
	}

	const hostRef = display(host, MAX_HOST_DISPLAY_CHARS);
	const sessionRef = display(sessionFilter, MAX_SESSION_DISPLAY_CHARS);
	if (matches.length === 0) {
		const known = listed.sessions
			.map((s) => display(s.label, MAX_SESSION_DISPLAY_CHARS) || display(s.sessionId, MAX_SESSION_DISPLAY_CHARS))
			.slice(0, 8);
		const suffix =
			known.length > 0 ? ` (sessions: ${known.join(", ")})` : " (it has no sessions)";
		return {
			ok: false,
			error: `Rex host ${hostRef} has no session "${sessionRef}"${suffix}.`,
		};
	}

	return {
		ok: false,
		error: `Session "${sessionRef}" matches ${matches.length} sessions on Rex host ${hostRef}; pass the session ID.`,
	};
}

/**
 * Lists blocks across all (or one filtered) session on a remote Rex host with bounded concurrency.
 */
export async function listRemoteHostBlocks(
	rex: Pick<RexClient, "listSessions" | "listBlocks">,
	host: string,
	sessionFilter?: string,
	signal?: AbortSignal,
): Promise<RemoteHostBlocksResult> {
	const resolved = await resolveRemoteSessionsForHost(rex, host, sessionFilter, signal);
	if (!resolved.ok) return resolved;

	if (resolved.sessions.length === 0) {
		return { ok: true, sessions: [], blocks: [], warnings: [] };
	}

	const listed = await listBlocksForSessions(rex, resolved.sessions, signal, { server: host });
	if (listed.aborted) {
		return { ok: false, error: "Operation aborted." };
	}

	const blocks: RemoteHostBlockEntry[] = [];
	const warnings: string[] = [];
	let okSessions = 0;

	for (const { session, res } of listed.listings) {
		if (res.ok) {
			okSessions++;
			for (const block of res.blocks) {
				blocks.push({
					block,
					sessionId: session.sessionId,
					sessionLabel: session.label,
				});
			}
		} else {
			const sName =
				display(session.label, MAX_SESSION_DISPLAY_CHARS) ||
				display(session.sessionId, MAX_SESSION_DISPLAY_CHARS);
			warnings.push(`session ${sName}: ${display(res.error, MAX_ERROR_DISPLAY_CHARS)}`);
		}
	}

	if (okSessions === 0 && warnings.length > 0) {
		return {
			ok: false,
			error: `Failed to list blocks on host ${display(host, MAX_HOST_DISPLAY_CHARS)}: ${warnings[0]}`,
		};
	}

	return { ok: true, sessions: resolved.sessions, blocks, warnings };
}
