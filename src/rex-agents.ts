import { REX_PROBE_CONCURRENCY, mapBounded } from "./concurrency.ts";
import {
	formatPaneRef,
	paneServerScope,
	shortBlockId,
	type PaneRegistry,
	type PaneRole,
	type WorkerMode,
} from "./pane-registry.ts";
import {
	formatProgramState,
	formatStatusDetail,
	normalizeProgramState,
	type NormalizedProgramState,
} from "./program-status.ts";
import {
	REX_TERMINAL_CREATOR,
	sameRexHost,
	type RexBlockInfo,
	type RexBlockListResult,
	type RexClient,
	type RexProgramStatus,
	type RexServerScope,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export const AGENT_RADAR_SCOPES = ["session", "server"] as const;
export type AgentRadarScope = (typeof AGENT_RADAR_SCOPES)[number];

export const AGENT_RADAR_STATES = ["all", "blocked", "working", "done", "error", "idle"] as const;
export type AgentRadarStateFilter = (typeof AGENT_RADAR_STATES)[number];

export const MAX_AGENT_SCAN_BLOCKS = 64;

/** Most child status records one radar entry lists; the rest collapse into `(+N more)`. */
export const MAX_AGENT_CHILDREN_DISPLAY = 6;

export const SESSION_LIST_CONCURRENCY = 4;
export const STATUS_PROBE_CONCURRENCY = REX_PROBE_CONCURRENCY;

const VALID_AGENT_RADAR_SCOPES: ReadonlySet<string> = new Set(AGENT_RADAR_SCOPES);
const VALID_AGENT_RADAR_STATES: ReadonlySet<string> = new Set(AGENT_RADAR_STATES);

const STATE_RANK: Readonly<Record<NormalizedProgramState, number>> = {
	blocked: 0,
	error: 1,
	working: 2,
	done: 3,
	idle: 4,
	unknown: 5,
};

export function isValidAgentRadarScope(v: unknown): v is AgentRadarScope {
	return typeof v === "string" && VALID_AGENT_RADAR_SCOPES.has(v);
}

export function isValidAgentRadarStateFilter(v: unknown): v is AgentRadarStateFilter {
	return typeof v === "string" && VALID_AGENT_RADAR_STATES.has(v);
}

export interface AgentRadarEntry {
	readonly sessionId: string;
	readonly sessionLabel: string;
	readonly blockId: string;
	readonly label: string;
	readonly windowId?: string;
	readonly isSelf: boolean;
	readonly trackedRole: PaneRole | null;
	readonly workerMode?: WorkerMode;
	readonly state: NormalizedProgramState;
	readonly status: RexProgramStatus;
	/** Child status records (those with an `id`); present only when non-empty. */
	readonly children?: readonly RexProgramStatus[];
	/** Set when the block had child records but no root record; `status` is then the most urgent child. */
	readonly rootless?: true;
	/** Set when title/message were dropped (see ScanAgentsOptions.redactForeignText). */
	readonly textRedacted?: true;
}

export interface ScanAgentsDeps {
	readonly rex: Pick<
		RexClient,
		"listSessions" | "listBlocks" | "inspectSession" | "queryBlockProgramStatus"
	>;
	readonly registry?: Pick<PaneRegistry, "get">;
	/** The local OMP session and pane: neither applies to a scan of a remote `host`. */
	readonly currentSessionId: string | null;
	readonly currentBlockId: string | null;
}

export interface ScanAgentsOptions {
	readonly scope?: AgentRadarScope;
	readonly state?: AgentRadarStateFilter;
	readonly includeSelf?: boolean;
	/**
	 * Drop status title/message from untracked panes other than this one. Any program, including
	 * one on a remote host over SSH, can set that text through OSC 7501, so it must not reach the
	 * model unmarked.
	 */
	readonly redactForeignText?: boolean;
	/**
	 * Scans this Rex host (label or server address) instead of the local server. Its sessions and
	 * blocks are its own, so the local session and pane never apply there: the scope defaults to
	 * `server`, no pane counts as this one, and only panes tracked for that host count as tracked.
	 */
	readonly host?: string;
	/**
	 * The session `scope: "session"` scans, and the one a `server` scan lists first. Defaults to
	 * the local session; a remote `host` has no default, so its session scan must name one.
	 */
	readonly sessionId?: string;
	readonly signal?: AbortSignal;
}

export type ScanAgentsResult =
	| {
			readonly ok: true;
			readonly scope: AgentRadarScope;
			readonly stateFilter: AgentRadarStateFilter;
			readonly agents: readonly AgentRadarEntry[];
			/** Labels for all terminal blocks observed in the scanned scope (including idle blocks). */
			readonly blockLabels?: ReadonlyMap<string, string>;
			readonly scannedBlocks: number;
			readonly truncated: boolean;
			readonly skippedBlocks: number;
			readonly warnings: readonly string[];
			/** Per-block status probes that failed (omitted when 0). */
			readonly failedProbes?: number;
			/** Blocks listed but not successfully probed: failed probes or truncated tail (omitted when empty). */
			readonly unverifiedBlockIds?: ReadonlySet<string>;
			/** Sessions in scope whose block listing failed (omitted when empty). */
			readonly failedSessionIds?: ReadonlySet<string>;
	  }
	| { readonly ok: false; readonly error: string };

interface CandidateBlock {
	readonly sessionId: string;
	readonly sessionLabel: string;
	readonly block: RexBlockInfo;
}

export interface SessionBlocksListing<S> {
	readonly session: S;
	readonly res: RexBlockListResult;
}

/** Lists blocks for many sessions with bounded concurrency, stopping early once aborted. */
export async function listBlocksForSessions<S extends { readonly sessionId: string }>(
	rex: Pick<RexClient, "listBlocks">,
	sessions: readonly S[],
	signal?: AbortSignal,
	scope?: RexServerScope,
): Promise<{ readonly aborted: boolean; readonly listings: readonly SessionBlocksListing<S>[] }> {
	let aborted = false;
	const results = await mapBounded(
		sessions,
		SESSION_LIST_CONCURRENCY,
		async (session) => {
			const res = await rex.listBlocks(session.sessionId, signal, scope);
			if (!res.ok && res.error === "aborted") aborted = true;
			return { session, res };
		},
		() => aborted || Boolean(signal?.aborted),
	);
	return {
		aborted: aborted || Boolean(signal?.aborted),
		listings: results.filter((item): item is SessionBlocksListing<S> => item !== undefined),
	};
}

function shortSessionId(sessionId: string): string {
	const cleaned = sessionId.replace(/^session:/, "");
	return cleaned.length <= 8 ? cleaned : cleaned.slice(-8);
}

function parseTimestampMs(raw: string | undefined): number | null {
	if (!raw) return null;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : null;
}

function newestUpdatedAtMs(records: readonly RexProgramStatus[]): number | null {
	let newest: number | null = null;
	for (const r of records) {
		const ts = parseTimestampMs(r.updatedAt);
		if (ts !== null && (newest === null || ts > newest)) newest = ts;
	}
	return newest;
}

function compareAgentEntries(
	a: AgentRadarEntry,
	b: AgentRadarEntry,
	currentSessionId: string | null,
): number {
	const rankDiff = STATE_RANK[a.state] - STATE_RANK[b.state];
	if (rankDiff !== 0) return rankDiff;

	const aIsCurrent = currentSessionId !== null && a.sessionId === currentSessionId;
	const bIsCurrent = currentSessionId !== null && b.sessionId === currentSessionId;
	if (aIsCurrent !== bIsCurrent) return aIsCurrent ? -1 : 1;

	const aTs = newestUpdatedAtMs([a.status, ...(a.children ?? [])]);
	const bTs = newestUpdatedAtMs([b.status, ...(b.children ?? [])]);
	if (aTs !== null && bTs !== null) {
		if (aTs !== bTs) return bTs - aTs;
	} else if (aTs !== null) {
		return -1;
	} else if (bTs !== null) {
		return 1;
	}

	return a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0;
}

/** Returns the highest-urgency normalized state across one or more OSC 7501 status records. */
export function effectiveProgramState(records: readonly RexProgramStatus[]): NormalizedProgramState {
	let state: NormalizedProgramState = "unknown";
	for (const r of records) {
		const s = normalizeProgramState(r.state);
		if (STATE_RANK[s] < STATE_RANK[state]) state = s;
	}
	return state;
}

/** The record with the lowest state rank; ties go to the newest valid `updatedAt`, then the earliest. */
export function mostUrgentRecord(records: readonly RexProgramStatus[]): RexProgramStatus {
	let best = records[0]!;
	let bestRank = STATE_RANK[normalizeProgramState(best.state)];
	let bestTs = parseTimestampMs(best.updatedAt);
	for (let i = 1; i < records.length; i++) {
		const r = records[i]!;
		const rank = STATE_RANK[normalizeProgramState(r.state)];
		const ts = parseTimestampMs(r.updatedAt);
		const better =
			rank !== bestRank
				? rank < bestRank
				: ts !== null && (bestTs === null || ts > bestTs);
		if (better) {
			best = r;
			bestRank = rank;
			bestTs = ts;
		}
	}
	return best;
}

function withoutText(status: RexProgramStatus): RexProgramStatus {
	const { title: _title, message: _message, ...rest } = status;
	return rest;
}

export async function scanAgents(
	deps: ScanAgentsDeps,
	options: ScanAgentsOptions = {},
): Promise<ScanAgentsResult> {
	const hostScope = paneServerScope({ host: options.host });
	const remote = options.host !== undefined;
	// A remote host's sessions and blocks are its own: the local session and pane never apply there.
	const currentSessionId = options.sessionId ?? (remote ? null : deps.currentSessionId);
	const currentBlockId = remote ? null : deps.currentBlockId;
	const scope: AgentRadarScope = options.scope ?? (remote ? "server" : "session");
	const stateFilter: AgentRadarStateFilter = options.state ?? "all";
	const includeSelf = options.includeSelf === true;
	const signal = options.signal;

	if (signal?.aborted) {
		return { ok: false, error: "aborted" };
	}

	const warnings: string[] = [];
	const rawCandidates: CandidateBlock[] = [];
	const failedSessionIds = new Set<string>();
	let sawAborted = false;
	const isAborted = (): boolean => Boolean(signal?.aborted || sawAborted);

	if (scope === "session") {
		if (!currentSessionId) {
			return {
				ok: false,
				error: remote
					? "Scanning one session on a remote Rex host needs its session id; omit scope to scan the whole server."
					: "Could not resolve current Rex session.",
			};
		}
		const sessionId = currentSessionId;
		const [sessionRes, blocksRes] = await Promise.all([
			deps.rex.inspectSession(sessionId, signal, hostScope),
			deps.rex.listBlocks(sessionId, signal, hostScope),
		]);
		if (
			signal?.aborted ||
			(!blocksRes.ok && blocksRes.error === "aborted") ||
			(!sessionRes.ok && sessionRes.error === "aborted")
		) {
			return { ok: false, error: "aborted" };
		}
		if (!blocksRes.ok) {
			return { ok: false, error: blocksRes.error };
		}
		const sessionLabel = sessionRes.ok ? sessionRes.label : "";
		for (const block of blocksRes.blocks) {
			rawCandidates.push({ sessionId, sessionLabel, block });
		}
	} else {
		const sessionsRes = await deps.rex.listSessions(signal, hostScope);
		if (signal?.aborted || (!sessionsRes.ok && sessionsRes.error === "aborted")) {
			return { ok: false, error: "aborted" };
		}
		if (!sessionsRes.ok) {
			return { ok: false, error: sessionsRes.error };
		}

		// Deduplicate and put currentSessionId first while preserving relative order
		const seenSessions = new Set<string>();
		const currentFirst = [];
		const others = [];
		for (const s of sessionsRes.sessions) {
			if (seenSessions.has(s.sessionId)) continue;
			seenSessions.add(s.sessionId);
			if (currentSessionId !== null && s.sessionId === currentSessionId) {
				currentFirst.push(s);
			} else {
				others.push(s);
			}
		}
		const orderedSessions = [...currentFirst, ...others];

		const listed = await listBlocksForSessions(deps.rex, orderedSessions, signal, hostScope);
		if (listed.aborted) {
			return { ok: false, error: "aborted" };
		}

		let failedSessions = 0;
		for (const item of listed.listings) {
			if (!item.res.ok) {
				failedSessions++;
				failedSessionIds.add(item.session.sessionId);
				const sessionName =
					sanitizeSingleLine(item.session.label, 40) || shortSessionId(item.session.sessionId);
				const reason = sanitizeSingleLine(item.res.error, 120) || "unknown error";
				warnings.push(`Failed to list blocks for session ${sessionName}: ${reason}`);
				continue;
			}
			for (const block of item.res.blocks) {
				rawCandidates.push({
					sessionId: item.session.sessionId,
					sessionLabel: item.session.label,
					block,
				});
			}
		}

		if (orderedSessions.length > 0 && failedSessions === orderedSessions.length) {
			return { ok: false, error: warnings.join("; ") };
		}
	}

	if (isAborted()) {
		return { ok: false, error: "aborted" };
	}

	// Filter to terminal blocks, exclude self unless requested, deduplicate by blockId, prioritize current session
	const seenBlockIds = new Set<string>();
	const currentCandidates: CandidateBlock[] = [];
	const otherCandidates: CandidateBlock[] = [];
	for (const candidate of rawCandidates) {
		if (candidate.block.creatorName !== REX_TERMINAL_CREATOR) continue;
		if (!includeSelf && currentBlockId !== null && candidate.block.blockId === currentBlockId) {
			continue;
		}
		if (seenBlockIds.has(candidate.block.blockId)) continue;
		seenBlockIds.add(candidate.block.blockId);
		if (currentSessionId !== null && candidate.sessionId === currentSessionId) {
			currentCandidates.push(candidate);
		} else {
			otherCandidates.push(candidate);
		}
	}

	const orderedCandidates = [...currentCandidates, ...otherCandidates];
	const truncated = orderedCandidates.length > MAX_AGENT_SCAN_BLOCKS;
	const skippedBlocks = Math.max(0, orderedCandidates.length - MAX_AGENT_SCAN_BLOCKS);
	const toScan = truncated ? orderedCandidates.slice(0, MAX_AGENT_SCAN_BLOCKS) : orderedCandidates;

	const statusResults = await mapBounded(
		toScan,
		STATUS_PROBE_CONCURRENCY,
		async (candidate) => {
			const res = await deps.rex.queryBlockProgramStatus(
				candidate.sessionId,
				candidate.block.blockId,
				signal,
				hostScope,
			);
			if (!res.ok && res.error === "aborted") {
				sawAborted = true;
			}
			return { candidate, res };
		},
		isAborted,
	);

	if (isAborted()) {
		return { ok: false, error: "aborted" };
	}

	const agents: AgentRadarEntry[] = [];
	const unverifiedBlockIds = new Set<string>();
	for (const candidate of orderedCandidates.slice(toScan.length)) {
		unverifiedBlockIds.add(candidate.block.blockId);
	}
	let failedProbes = 0;
	for (const item of statusResults) {
		if (!item) continue;
		if (!item.res.ok) {
			failedProbes++;
			unverifiedBlockIds.add(item.candidate.block.blockId);
			continue;
		}
		const root = item.res.root;
		const rawChildren = item.res.children ?? [];
		if (!root && rawChildren.length === 0) continue;
		const allRecords = root ? [root, ...rawChildren] : rawChildren;
		if (
			stateFilter !== "all" &&
			!allRecords.some((r) => normalizeProgramState(r.state) === stateFilter)
		) {
			continue;
		}
		const state = effectiveProgramState(allRecords);
		const { candidate } = item;
		// Block ids are only unique within one server: a tracked pane counts only on its own host. The registry is
		// asked for that host's pane, and a registry that cannot tell hosts apart is not trusted to have answered for it.
		const found = deps.registry?.get(candidate.block.blockId, { host: options.host });
		const tracked = found && sameRexHost(found.host, options.host) ? found : undefined;
		const trackedRole: PaneRole | null = tracked ? tracked.role : null;
		const workerMode = tracked?.workerMode;
		const isSelf = currentBlockId !== null && candidate.block.blockId === currentBlockId;
		const redactText =
			options.redactForeignText === true && trackedRole === null && !isSelf;
		const redacted =
			redactText &&
			allRecords.some((r) => r.title !== undefined || r.message !== undefined);
		const shownRoot = root && redactText ? withoutText(root) : root;
		const shownChildren = redactText ? rawChildren.map(withoutText) : rawChildren;
		const status = shownRoot ?? mostUrgentRecord(shownChildren);

		agents.push({
			sessionId: candidate.sessionId,
			sessionLabel: candidate.sessionLabel,
			blockId: candidate.block.blockId,
			label: candidate.block.label,
			...(candidate.block.windowId !== undefined ? { windowId: candidate.block.windowId } : {}),
			isSelf,
			trackedRole,
			...(workerMode !== undefined ? { workerMode } : {}),
			state,
			status,
			...(shownChildren.length > 0 ? { children: shownChildren } : {}),
			...(!root ? { rootless: true as const } : {}),
			...(redacted ? { textRedacted: true as const } : {}),
		});
	}

	agents.sort((a, b) => compareAgentEntries(a, b, currentSessionId));

	const blockLabels = new Map<string, string>();
	for (const candidate of orderedCandidates) {
		if (candidate.block.label) {
			blockLabels.set(candidate.block.blockId, candidate.block.label);
		}
	}

	return {
		ok: true,
		scope,
		stateFilter,
		agents,
		...(blockLabels.size > 0 ? { blockLabels } : {}),
		scannedBlocks: toScan.length,
		truncated,
		skippedBlocks,
		warnings,
		...(failedProbes > 0 ? { failedProbes } : {}),
		...(unverifiedBlockIds.size > 0 ? { unverifiedBlockIds } : {}),
		...(failedSessionIds.size > 0 ? { failedSessionIds } : {}),
	};
}

function formatRelativeAge(updatedAt: string | undefined, nowMs: number): string | null {
	const ts = parseTimestampMs(updatedAt);
	if (ts === null) return null;
	const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
	if (diffSec < 5) return "just now";
	if (diffSec < 60) return `${diffSec}s ago`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHours = Math.floor(diffMin / 60);
	if (diffHours < 24) return `${diffHours}h ago`;
	const diffDays = Math.floor(diffHours / 24);
	return `${diffDays}d ago`;
}

export function formatAgentRadar(
	result: Extract<ScanAgentsResult, { ok: true }>,
	nowMs: number = Date.now(),
): string {
	const lines: string[] = [];

	if (result.agents.length === 0) {
		const scopePhrase =
			result.scope === "server" ? "across Rex sessions" : "in current Rex session";
		const filterPhrase =
			result.stateFilter !== "all" ? ` matching state=${result.stateFilter}` : "";
		lines.push(`No active agents found ${scopePhrase}${filterPhrase}.`);
	} else {
		let blockedCount = 0;
		let errorCount = 0;
		for (const entry of result.agents) {
			if (entry.state === "blocked") blockedCount++;
			else if (entry.state === "error") errorCount++;
		}

		const scopeDesc =
			result.stateFilter !== "all"
				? `${result.scope} scope, state=${result.stateFilter}`
				: `${result.scope} scope`;
		const highlights: string[] = [];
		if (blockedCount > 0) highlights.push(`${blockedCount} blocked`);
		if (errorCount > 0) highlights.push(`${errorCount} error`);
		const highlightSuffix = highlights.length > 0 ? ` (${highlights.join(", ")})` : "";
		lines.push(`Rex agents (${scopeDesc}): ${result.agents.length} found${highlightSuffix}`);

		for (const entry of result.agents) {
			const rootless = entry.rootless === true;
			let stateLabel = formatProgramState(entry.status, { upperCase: true });
			if (
				!rootless &&
				entry.status.progress !== undefined &&
				Number.isFinite(entry.status.progress)
			) {
				stateLabel = `${stateLabel} ${entry.status.progress}%`;
			}

			const app =
				sanitizeSingleLine(entry.status.app ?? entry.status.owner?.name ?? "agent", 32) || "agent";
			const paneRef = formatPaneRef(
				sanitizeSingleLine(entry.label, 64) || shortBlockId(entry.blockId),
				entry.blockId,
			);

			const meta: string[] = [];
			if (result.scope === "server") {
				const sessionTag =
					sanitizeSingleLine(entry.sessionLabel, 40) || shortSessionId(entry.sessionId);
				meta.push(`session=${sessionTag}`);
			}
			if (entry.isSelf) {
				meta.push("self");
			} else if (entry.trackedRole === "owned" && entry.workerMode) {
				meta.push(`worker:${entry.workerMode}`);
			} else if (entry.trackedRole) {
				meta.push(entry.trackedRole);
			}
			const age = formatRelativeAge(entry.status.updatedAt, nowMs);
			if (age) meta.push(age);

			const metaSuffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
			// A rootless pane's status is one of its children, which is listed below.
			const detail = rootless ? "" : formatStatusDetail(entry.status);
			const detailSuffix = detail ? `: ${detail}` : "";
			lines.push(`- ${stateLabel} ${app} ${paneRef}${metaSuffix}${detailSuffix}`);

			const children = entry.children ?? [];
			if (children.length === 0) continue;
			const shown =
				children.length <= MAX_AGENT_CHILDREN_DISPLAY
					? children
					: children
							.map((child, index) => ({ child, index }))
							.sort(
								(a, b) =>
									STATE_RANK[normalizeProgramState(a.child.state)] -
										STATE_RANK[normalizeProgramState(b.child.state)] || a.index - b.index,
							)
							.slice(0, MAX_AGENT_CHILDREN_DISPLAY)
							.map((x) => x.child);
			for (const child of shown) {
				let childLabel = formatProgramState(child, { upperCase: true });
				if (child.progress !== undefined && Number.isFinite(child.progress)) {
					childLabel = `${childLabel} ${child.progress}%`;
				}
				const childId = sanitizeSingleLine(child.id ?? "", 64);
				const childApp = child.app ? sanitizeSingleLine(child.app, 32) : "";
				const appSuffix = childApp && childApp !== app ? ` (${childApp})` : "";
				const childDetail = formatStatusDetail(child);
				lines.push(
					`  - ${childLabel} [${childId}]${appSuffix}${childDetail ? `: ${childDetail}` : ""}`,
				);
			}
			const extra = children.length - shown.length;
			if (extra > 0) lines.push(`  - (+${extra} more)`);
		}
	}

	if (result.truncated) {
		lines.push(
			`Note: scanned first ${MAX_AGENT_SCAN_BLOCKS} terminal blocks (${result.skippedBlocks} skipped).`,
		);
	}
	if (result.agents.some((a) => a.textRedacted)) {
		lines.push(
			"Note: status text from untracked panes is omitted; run /rex agents (or /rex agents --all) to see it.",
		);
	}
	for (const warning of result.warnings) {
		const cleaned = sanitizeSingleLine(warning, 200);
		if (cleaned) lines.push(`Warning: ${cleaned}`);
	}
	if (result.agents.some((a) => a.state === "blocked")) {
		lines.push("Use /rex focus <shortId> to jump to a blocked pane.");
	}

	return lines.join("\n");
}
