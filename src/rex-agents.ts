import {
	formatPaneRef,
	formatProgramState,
	isValidWorkerMode,
	normalizeProgramState,
	shortBlockId,
	WORKER_MODES,
	type NormalizedProgramState,
	type PaneRegistry,
	type PaneRole,
	type WorkerMode,
} from "./pane-registry.ts";
import {
	REX_TERMINAL_CREATOR,
	type RexBlockInfo,
	type RexClient,
	type RexProgramStatus,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export const AGENT_RADAR_SCOPES = ["session", "server"] as const;
export type AgentRadarScope = (typeof AGENT_RADAR_SCOPES)[number];

export const AGENT_RADAR_STATES = ["all", "blocked", "working", "done", "error", "idle"] as const;
export type AgentRadarStateFilter = (typeof AGENT_RADAR_STATES)[number];

export const WORKER_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"auto",
] as const;
export type WorkerThinkingLevel = (typeof WORKER_THINKING_LEVELS)[number];

export const WORKER_APPROVAL_MODES = [
	"always-ask",
	"always-ask-cached",
	"write",
	"yolo",
] as const;
export type WorkerApprovalMode = (typeof WORKER_APPROVAL_MODES)[number];

export const MAX_AGENT_SCAN_BLOCKS = 64;

const SESSION_LIST_CONCURRENCY = 4;
const STATUS_PROBE_CONCURRENCY = 6;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const VALID_AGENT_RADAR_SCOPES: ReadonlySet<string> = new Set(AGENT_RADAR_SCOPES);
const VALID_AGENT_RADAR_STATES: ReadonlySet<string> = new Set(AGENT_RADAR_STATES);
const VALID_WORKER_THINKING_LEVELS: ReadonlySet<string> = new Set(WORKER_THINKING_LEVELS);
const VALID_WORKER_APPROVAL_MODES: ReadonlySet<string> = new Set(WORKER_APPROVAL_MODES);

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

function isValidWorkerThinkingLevel(v: unknown): v is WorkerThinkingLevel {
	return typeof v === "string" && VALID_WORKER_THINKING_LEVELS.has(v);
}

function isValidWorkerApprovalMode(v: unknown): v is WorkerApprovalMode {
	return typeof v === "string" && VALID_WORKER_APPROVAL_MODES.has(v);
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
	/** Set when title/message were dropped (see ScanAgentsOptions.redactForeignText). */
	readonly textRedacted?: true;
}

export interface ScanAgentsDeps {
	readonly rex: Pick<
		RexClient,
		"listSessions" | "listBlocks" | "inspectSession" | "queryBlockProgramStatus"
	>;
	readonly registry?: Pick<PaneRegistry, "get">;
	readonly currentSessionId: string | null;
	readonly currentBlockId: string | null;
}

export interface ScanAgentsOptions {
	readonly scope?: AgentRadarScope;
	readonly state?: AgentRadarStateFilter;
	readonly includeSelf?: boolean;
	/**
	 * Drop status title/message from untracked panes in other sessions. Any program can set that
	 * text through OSC 7501, so it must not reach the model unmarked.
	 */
	readonly redactForeignText?: boolean;
	readonly signal?: AbortSignal;
}

export type ScanAgentsResult =
	| {
			readonly ok: true;
			readonly scope: AgentRadarScope;
			readonly stateFilter: AgentRadarStateFilter;
			readonly agents: readonly AgentRadarEntry[];
			readonly scannedBlocks: number;
			readonly truncated: boolean;
			readonly skippedBlocks: number;
			readonly warnings: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

interface CandidateBlock {
	readonly sessionId: string;
	readonly sessionLabel: string;
	readonly block: RexBlockInfo;
}

async function mapBounded<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
	shouldStop: () => boolean,
): Promise<Array<R | undefined>> {
	const results = new Array<R | undefined>(items.length);
	if (items.length === 0) return results;
	const workerCount = Math.max(1, Math.min(limit, items.length));
	let nextIndex = 0;

	async function worker(): Promise<void> {
		while (true) {
			if (shouldStop()) return;
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	}

	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return results;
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

	const aTs = parseTimestampMs(a.status.updatedAt);
	const bTs = parseTimestampMs(b.status.updatedAt);
	if (aTs !== null && bTs !== null) {
		if (aTs !== bTs) return bTs - aTs;
	} else if (aTs !== null) {
		return -1;
	} else if (bTs !== null) {
		return 1;
	}

	return a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0;
}

export async function scanAgents(
	deps: ScanAgentsDeps,
	options: ScanAgentsOptions = {},
): Promise<ScanAgentsResult> {
	const scope: AgentRadarScope = options.scope ?? "session";
	const stateFilter: AgentRadarStateFilter = options.state ?? "all";
	const includeSelf = options.includeSelf === true;
	const signal = options.signal;

	if (signal?.aborted) {
		return { ok: false, error: "aborted" };
	}

	const warnings: string[] = [];
	const rawCandidates: CandidateBlock[] = [];
	let sawAborted = false;
	const isAborted = (): boolean => Boolean(signal?.aborted || sawAborted);

	if (scope === "session") {
		if (!deps.currentSessionId) {
			return { ok: false, error: "Could not resolve current Rex session." };
		}
		const sessionId = deps.currentSessionId;
		const [sessionRes, blocksRes] = await Promise.all([
			deps.rex.inspectSession(sessionId, signal),
			deps.rex.listBlocks(sessionId, signal),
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
		const sessionsRes = await deps.rex.listSessions(signal);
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
			if (deps.currentSessionId !== null && s.sessionId === deps.currentSessionId) {
				currentFirst.push(s);
			} else {
				others.push(s);
			}
		}
		const orderedSessions = [...currentFirst, ...others];

		const blockResults = await mapBounded(
			orderedSessions,
			SESSION_LIST_CONCURRENCY,
			async (session) => {
				const res = await deps.rex.listBlocks(session.sessionId, signal);
				if (!res.ok && res.error === "aborted") {
					sawAborted = true;
				}
				return { session, res };
			},
			isAborted,
		);

		if (isAborted()) {
			return { ok: false, error: "aborted" };
		}

		let failedSessions = 0;
		for (const item of blockResults) {
			if (!item) continue;
			if (!item.res.ok) {
				failedSessions++;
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
		if (!includeSelf && deps.currentBlockId !== null && candidate.block.blockId === deps.currentBlockId) {
			continue;
		}
		if (seenBlockIds.has(candidate.block.blockId)) continue;
		seenBlockIds.add(candidate.block.blockId);
		if (deps.currentSessionId !== null && candidate.sessionId === deps.currentSessionId) {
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
	for (const item of statusResults) {
		if (!item || !item.res.ok || !item.res.root) continue;
		const status = item.res.root;
		const state = normalizeProgramState(status.state);
		if (stateFilter !== "all" && state !== stateFilter) {
			continue;
		}
		const { candidate } = item;
		const tracked = deps.registry?.get(candidate.block.blockId);
		const trackedRole: PaneRole | null = tracked ? tracked.role : null;
		const workerMode = tracked?.workerMode;
		const isSelf = deps.currentBlockId !== null && candidate.block.blockId === deps.currentBlockId;
		const redact =
			options.redactForeignText === true &&
			trackedRole === null &&
			!isSelf &&
			candidate.sessionId !== deps.currentSessionId &&
			(status.title !== undefined || status.message !== undefined);
		const { title: _title, message: _message, ...statusWithoutText } = status;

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
			status: redact ? statusWithoutText : status,
			...(redact ? { textRedacted: true as const } : {}),
		});
	}

	agents.sort((a, b) => compareAgentEntries(a, b, deps.currentSessionId));

	return {
		ok: true,
		scope,
		stateFilter,
		agents,
		scannedBlocks: toScan.length,
		truncated,
		skippedBlocks,
		warnings,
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

export function formatStatusDetail(status: RexProgramStatus): string {
	const title = status.title ? sanitizeSingleLine(status.title, 160) : "";
	const message = status.message ? sanitizeSingleLine(status.message, 160) : "";
	if (title && message && title !== message) {
		return sanitizeSingleLine(`${title} — ${message}`, 160);
	}
	return title || message;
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
			let stateLabel = formatProgramState(entry.status, { upperCase: true });
			if (entry.status.progress !== undefined && Number.isFinite(entry.status.progress)) {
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
			const detail = formatStatusDetail(entry.status);
			const detailSuffix = detail ? `: ${detail}` : "";
			lines.push(`- ${stateLabel} ${app} ${paneRef}${metaSuffix}${detailSuffix}`);
		}
	}

	if (result.truncated) {
		lines.push(
			`Note: scanned first ${MAX_AGENT_SCAN_BLOCKS} terminal blocks (${result.skippedBlocks} skipped).`,
		);
	}
	if (result.agents.some((a) => a.textRedacted)) {
		lines.push(
			"Note: status text from untracked panes in other Rex sessions is omitted; run /rex agents --all to see it.",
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

export interface OmpWorkerOptions {
	readonly prompt: string;
	readonly mode: WorkerMode;
	readonly model?: string;
	readonly thinking?: WorkerThinkingLevel;
	readonly approvalMode?: WorkerApprovalMode;
	readonly noSession?: boolean;
	readonly maxTime?: string;
	readonly maxCost?: number;
}

export type ParseOmpWorkerOptionsResult =
	| { readonly ok: true; readonly options: OmpWorkerOptions }
	| { readonly ok: false; readonly error: string };

/** The one validation layer for model-supplied worker arguments. */
export function parseOmpWorkerOptions(
	raw: Readonly<Record<string, unknown>>,
): ParseOmpWorkerOptionsResult {
	const fail = (error: string): ParseOmpWorkerOptionsResult => ({ ok: false, error });

	if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
		return fail("worker requires a non-empty string prompt.");
	}
	if (raw.prompt.includes("\0")) {
		return fail("worker prompt must not contain null bytes.");
	}
	if (raw.mode !== undefined && !isValidWorkerMode(raw.mode)) {
		return fail(`Invalid worker mode "${String(raw.mode)}". Expected one of: ${WORKER_MODES.join(", ")}.`);
	}

	let model: string | undefined;
	if (raw.model !== undefined) {
		if (typeof raw.model !== "string" || CONTROL_CHAR_RE.test(raw.model)) {
			return fail("worker model must be a string without control characters or newlines.");
		}
		model = raw.model.trim();
		if (model.length === 0) return fail("worker model must not be empty.");
	}

	if (raw.thinking !== undefined && !isValidWorkerThinkingLevel(raw.thinking)) {
		return fail(
			`Invalid worker thinking level "${String(raw.thinking)}". Expected one of: ${WORKER_THINKING_LEVELS.join(", ")}.`,
		);
	}
	if (raw.approvalMode !== undefined && !isValidWorkerApprovalMode(raw.approvalMode)) {
		return fail(
			`Invalid worker approval mode "${String(raw.approvalMode)}". Expected one of: ${WORKER_APPROVAL_MODES.join(", ")}.`,
		);
	}
	if (raw.noSession !== undefined && typeof raw.noSession !== "boolean") {
		return fail("worker noSession must be a boolean.");
	}

	let maxTime: string | undefined;
	if (raw.maxTime !== undefined) {
		if (typeof raw.maxTime !== "string" || CONTROL_CHAR_RE.test(raw.maxTime)) {
			return fail("worker maxTime must be a string without control characters.");
		}
		maxTime = raw.maxTime.trim();
		if (maxTime.length === 0 || /\s/.test(maxTime)) {
			return fail("worker maxTime must be a non-empty duration without whitespace.");
		}
	}

	if (
		raw.maxCost !== undefined &&
		(typeof raw.maxCost !== "number" || !Number.isFinite(raw.maxCost) || raw.maxCost <= 0)
	) {
		return fail("worker maxCost must be a finite number greater than 0.");
	}

	return {
		ok: true,
		options: {
			prompt: raw.prompt,
			mode: raw.mode ?? "interactive",
			...(model !== undefined ? { model } : {}),
			...(raw.thinking !== undefined ? { thinking: raw.thinking } : {}),
			...(raw.approvalMode !== undefined ? { approvalMode: raw.approvalMode } : {}),
			...(raw.noSession !== undefined ? { noSession: raw.noSession } : {}),
			...(maxTime !== undefined ? { maxTime } : {}),
			...(raw.maxCost !== undefined ? { maxCost: raw.maxCost } : {}),
		},
	};
}

/** argv for a visible omp worker: flags as `--flag=value` tokens and `--` before the prompt. */
export function buildOmpWorkerCommand(ompBinPath: string, options: OmpWorkerOptions): readonly string[] {
	const flags: string[] = [];
	if (options.model !== undefined) flags.push(`--model=${options.model}`);
	if (options.thinking !== undefined) flags.push(`--thinking=${options.thinking}`);
	if (options.approvalMode !== undefined) flags.push(`--approval-mode=${options.approvalMode}`);
	if (options.noSession) flags.push("--no-session");
	if (options.maxTime !== undefined) flags.push(`--max-time=${options.maxTime}`);
	if (options.maxCost !== undefined) flags.push(`--max-cost=${options.maxCost}`);
	return [ompBinPath, ...(options.mode === "print" ? ["-p"] : []), ...flags, "--", options.prompt];
}
