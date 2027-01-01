import path from "node:path";
import { isValidPaneSpawnPlacement, type PaneSpawnPlacement } from "./config.ts";
import {
	REX_TERMINAL_CREATOR,
	MAX_TERMINAL_PWD_CHARS,
	asRecord,
	isValidRexBlock,
	isValidRexHost,
	normalizeRexHost,
	sameRexHost,
	type RexBlockInfo,
	type RexClient,
	type RexForegroundProcess,
	type RexListeningPort,
	type RexProgramStatus,
	type RexServerScope,
	type RexTerminalProgress,
	type RexTerminalProgressState,
} from "./rex.ts";
import { describeProgramStatus, formatProgramState, normalizeProgramState } from "./program-status.ts";
import type { PaneReadCursor } from "./pane-output.ts";
import { sanitizeSingleLine } from "./text.ts";

const PWD_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;

export const PANES_ENTRY_TYPE = "omp-rex:panes";
const MAX_UNREAD_EVENTS_PER_PANE = 10;
const MAX_ORPHANED_EVENTS = 30;
const MIN_SUFFIX_TARGET_LEN = 4;
const INTERACTIVE_SHELLS: Readonly<Record<string, true>> = {
	zsh: true,
	bash: true,
	fish: true,
	nu: true,
	nushell: true,
	sh: true,
	dash: true,
	ash: true,
	ksh: true,
	csh: true,
	tcsh: true,
	pwsh: true,
	login: true,
};

/** Where a pane lives: the Rex host it runs on, absent for a pane in the local session. */
export type PaneHostScope = { readonly host?: string };

/**
 * The key a pane is tracked under. Block IDs are only unique within one Rex server, so a pane is
 * identified by its host together with its block ID; hosts compare without regard to case.
 */
export function paneKey(blockId: string, host?: string): string {
	return `${normalizeRexHost(host)}\0${blockId}`;
}

export type PaneRole = "owned" | "watched";
export type PanePlacement = PaneSpawnPlacement | "existing";

export const WORKER_MODES = ["interactive", "print"] as const;
export type WorkerMode = (typeof WORKER_MODES)[number];
const VALID_WORKER_MODES: ReadonlySet<string> = new Set(WORKER_MODES);

export function isValidWorkerMode(value: unknown): value is WorkerMode {
	return typeof value === "string" && VALID_WORKER_MODES.has(value);
}

export interface PaneExitInfo {
	readonly exitCode: number;
	readonly error?: string;
	readonly at: number;
}

/** An OSC 9;4 progress report that is still showing; a `remove` report clears it instead. */
export type ActiveTerminalProgress = {
	readonly state: Exclude<RexTerminalProgressState, "remove">;
	readonly progress?: number;
};

export interface PaneEventRecord {
	readonly at: number;
	readonly kind: "exited" | "process_finished" | "status_changed" | "closed" | "bell" | "notification";
	readonly summary: string;
}

export interface DrainedPaneEvent {
	readonly blockId: string;
	readonly label: string;
	readonly event: PaneEventRecord;
}

export interface PaneWorktreeInfo {
	readonly path: string;
	readonly branch: string;
	readonly repoRoot: string;
}

export interface PaneEntry {
	readonly blockId: string;
	readonly label: string;
	readonly role: PaneRole;
	readonly workerMode?: WorkerMode;
	readonly writable: boolean;
	readonly wakeOnFail: boolean;
	readonly placement: PanePlacement;
	readonly command?: readonly string[];
	readonly cwd?: string;
	/** Managed Git worktree created for this local worker pane; absent for regular panes. */
	readonly worktree?: PaneWorktreeInfo;
	/** Rex host the pane runs on; absent for panes in the local OMP session. */
	readonly host?: string;
	/** Session on `host` that holds the pane; only ever set together with `host`. */
	readonly sessionId?: string;
	readonly createdAt: number;
	readonly state: "running" | "exited";
	readonly lastExit?: PaneExitInfo;
	readonly foreground?: RexForegroundProcess | null;
	readonly programStatus?: RexProgramStatus | null;
	readonly lastDispatchedAt?: number;
	readonly lastDispatchedStatusAt?: string;
	readonly ports: readonly RexListeningPort[];
	readonly unreadEvents: readonly PaneEventRecord[];
	/** In-memory only; never persisted into `omp-rex:panes`. */
	readonly readCursor?: PaneReadCursor;
	/** The terminal title the pane last reported. In-memory only; never persisted. */
	readonly title?: string;
	/** The pane's active OSC 9;4 progress report; null or absent when none. In-memory only; never persisted. */
	readonly progress?: ActiveTerminalProgress | null;
	/** Whether the pane is detached from its window layout (parked). In-memory only; never persisted. */
	readonly parked?: boolean;
}

export interface PersistedPaneItemV1 {
	readonly blockId: string;
	readonly label: string;
	readonly role: PaneRole;
	readonly workerMode?: WorkerMode;
	readonly writable: boolean;
	readonly wakeOnFail: boolean;
	readonly placement: PanePlacement;
	readonly command?: readonly string[];
	readonly cwd?: string;
	readonly worktree?: PaneWorktreeInfo;
	/** Remote panes only; local panes omit both so their persisted shape never changes. */
	readonly host?: string;
	readonly sessionId?: string;
	readonly createdAt: number;
}

export interface PersistedPanesEntryV1 {
	readonly version: 1;
	readonly sessionId: string;
	readonly panes: readonly PersistedPaneItemV1[];
}

export type TargetFailureReason = "empty" | "ambiguous" | "not_found";

export type TargetResolution =
	| { readonly ok: true; readonly entry: PaneEntry }
	| { readonly ok: false; readonly reason: TargetFailureReason; readonly error: string };

export interface AddOwnedPaneInput {
	readonly blockId: string;
	readonly label: string;
	readonly placement: PaneSpawnPlacement;
	readonly workerMode?: WorkerMode;
	readonly command?: readonly string[];
	readonly cwd?: string;
	readonly worktree?: PaneWorktreeInfo;
	/** Where a remote pane lives; `sessionId` only counts together with `host`. */
	readonly host?: string;
	readonly sessionId?: string;
	readonly wakeOnFail?: boolean;
	readonly createdAt: number;
}

export interface UpsertWatchedPaneInput {
	readonly blockId: string;
	readonly label: string;
	readonly writable?: boolean;
	readonly wakeOnFail?: boolean;
	readonly cwd?: string;
	/** Where a remote pane lives; `sessionId` only counts together with `host`. */
	readonly host?: string;
	readonly sessionId?: string;
	readonly createdAt: number;
}

export interface ReconcileResult {
	readonly restored: string[];
	readonly pruned: string[];
	/**
	 * Persisted panes of remote hosts. A local reconcile can say nothing about them, so it neither
	 * restores nor prunes them; hand them to `reconcileRemoteGroup` once their host answers.
	 */
	readonly pendingRemote: readonly PersistedPaneItemV1[];
}

export interface PaneRegistry {
	list(): readonly PaneEntry[];
	/**
	 * Panes are found by block ID and host together, since IDs are only unique within one Rex server. With
	 * a `scope`, exactly the pane of that host (no host: the local session). Without one, the local pane with
	 * that ID, else the only pane with it on any host; panes of several remote hosts that share the ID are
	 * ambiguous, so none is found. Every method that takes a block ID follows this rule.
	 */
	get(blockId: string, scope?: PaneHostScope): PaneEntry | undefined;
	has(blockId: string, scope?: PaneHostScope): boolean;
	liveCount(): number;
	addOwned(input: AddOwnedPaneInput): PaneEntry;
	/** Without `input.host`, a re-watch finds its pane as `get` does and keeps it where it lives. */
	upsertWatched(input: UpsertWatchedPaneInput): PaneEntry;
	remove(blockId: string, scope?: PaneHostScope): PaneEntry | undefined;
	recordClosed(blockId: string, at: number, scope?: PaneHostScope): PaneEntry | undefined;
	clear(): void;
	/** Resolves across every tracked pane; a target that several panes answer to, on different hosts too, is ambiguous. */
	resolveTarget(target: string): TargetResolution;
	canRead(blockId: string, scope?: PaneHostScope): boolean;
	canWrite(blockId: string, scope?: PaneHostScope): boolean;
	canClose(blockId: string, scope?: PaneHostScope): boolean;
	recordExit(blockId: string, exit: PaneExitInfo, scope?: PaneHostScope): PaneEventRecord | null;
	hydrateExit(blockId: string, exit: PaneExitInfo, scope?: PaneHostScope): void;
	recordForeground(
		blockId: string,
		foreground: RexForegroundProcess | null,
		at: number,
		scope?: PaneHostScope,
	): PaneEventRecord | null;
	/** Records the root status record; callers drop child records (see RexSessionEvent.root). */
	recordProgramStatus(
		blockId: string,
		status: RexProgramStatus | null,
		at: number,
		options?: { readonly suppressUnread?: boolean },
		scope?: PaneHostScope,
	): PaneEventRecord | null;
	/** Returns whether the working directory changed; a change is never an unread event. */
	recordPwd(blockId: string, pwd: string, scope?: PaneHostScope): boolean;
	/** Sanitizes and stores the terminal title (empty clears it). Returns whether it changed. */
	recordTitle(blockId: string, title: string, scope?: PaneHostScope): boolean;
	/** Stores the active OSC 9;4 progress; a `remove` report clears it. Returns whether it changed. */
	recordProgress(blockId: string, report: RexTerminalProgress, scope?: PaneHostScope): boolean;
	/** Marks the pane parked (detached from its layout) or docked. Returns whether it changed. */
	recordParked(blockId: string, parked: boolean, scope?: PaneHostScope): boolean;
	recordBell(blockId: string, at: number, scope?: PaneHostScope): PaneEventRecord | null;
	/** Null when the sanitized notification has neither title nor body. */
	recordNotification(
		blockId: string,
		notification: { readonly title: string; readonly body: string },
		at: number,
		scope?: PaneHostScope,
	): PaneEventRecord | null;
	recordDispatched(blockId: string, at: number, scope?: PaneHostScope): void;
	recordPorts(blockId: string, ports: readonly RexListeningPort[], scope?: PaneHostScope): void;
	recordReadCursor(blockId: string, cursor: PaneReadCursor, scope?: PaneHostScope): void;
	clearReadCursor(blockId: string, scope?: PaneHostScope): void;
	drainUnreadEvents(): readonly DrainedPaneEvent[];
	toPersistedEntry(sessionId: string): PersistedPanesEntryV1;
	/**
	 * Restores and prunes the persisted panes of the local session. Remote panes are neither
	 * restored nor pruned here: they come back in `pendingRemote` for `reconcileRemoteGroup`.
	 * Without `preserveExisting` the whole registry is replaced, remote entries included.
	 */
	reconcileFromPersisted(
		persisted: PersistedPanesEntryV1,
		liveBlocks: readonly RexBlockInfo[],
		options?: { readonly preserveExisting?: boolean },
	): ReconcileResult;
	/**
	 * Restores and prunes the persisted panes of one remote `(host, sessionId)` against the blocks
	 * that session lists. Items of other hosts or sessions are ignored; without `preserveExisting`
	 * the entries tracked for that group are replaced, and nobody else's are touched.
	 */
	reconcileRemoteGroup(
		items: readonly PersistedPaneItemV1[],
		host: string,
		sessionId: string,
		liveBlocks: readonly RexBlockInfo[],
		options?: { readonly preserveExisting?: boolean },
	): { readonly restored: string[]; readonly pruned: string[] };
}
export function shortBlockId(blockId: string): string {
	const cleaned = blockId.replace(/^block:/, "");
	return cleaned.length <= 6 ? cleaned : cleaned.slice(-6);
}

export function formatPaneRef(label: string, blockId: string): string {
	return `"${label}" [${shortBlockId(blockId)}]`;
}

const MAX_HOST_DISPLAY_CHARS = 128;
const MAX_TITLE_CHARS = 120;
const MAX_SUMMARY_TITLE_CHARS = 64;
const MAX_NOTIFICATION_TITLE_CHARS = 80;
const MAX_NOTIFICATION_BODY_CHARS = 160;
const MAX_EVENT_LABEL_CHARS = 80;

function safeLabel(entry: Pick<PaneEntry, "label" | "blockId">): string {
	return sanitizeSingleLine(entry.label, MAX_EVENT_LABEL_CHARS) || shortBlockId(entry.blockId);
}

/** `42%`, `busy`, `paused`, `paused 42%`, `error`, or `error 42%` for an active OSC 9;4 report. */
export function describeTerminalProgress(progress: ActiveTerminalProgress): string {
	const pct = progress.progress !== undefined ? `${progress.progress}%` : undefined;
	switch (progress.state) {
		case "set":
			return pct ?? "busy";
		case "indeterminate":
			return "busy";
		case "pause":
			return pct ? `paused ${pct}` : "paused";
		case "error":
			return pct ? `error ${pct}` : "error";
	}
}

export function formatPaneSummary(entry: PaneEntry, indent = ""): string {
	const roleTag =
		entry.role === "owned" && entry.workerMode ? `worker:${entry.workerMode}` : entry.role;
	const mode = entry.writable ? "rw" : "ro";
	const wake = entry.wakeOnFail ? ", wake" : "";
	const state =
		entry.state === "exited" && entry.lastExit
			? `exited(${entry.lastExit.exitCode})`
			: entry.foreground
				? `running: ${entry.foreground.name}`
				: entry.state;
	const statusTag = entry.programStatus ? `, status=${formatProgramState(entry.programStatus)}` : "";
	const ports =
		entry.ports.length > 0
			? `, ports: ${entry.ports.map((p) => `${p.address}:${p.port}`).join(", ")}`
			: "";
	const titleTag =
		entry.title && entry.title.toLowerCase() !== entry.label.toLowerCase()
			? `, title=${JSON.stringify(sanitizeSingleLine(entry.title, MAX_SUMMARY_TITLE_CHARS))}`
			: "";
	const progressTag = entry.progress ? `, progress=${describeTerminalProgress(entry.progress)}` : "";
	const parkedTag = entry.parked === true ? ", parked" : "";
	const worktreeTag = entry.worktree
		? `, wt=${sanitizeSingleLine(entry.worktree.branch, 64)}`
		: "";
	const hostTag =
		entry.host !== undefined ? `, host=${sanitizeSingleLine(entry.host, MAX_HOST_DISPLAY_CHARS)}` : "";
	return `${indent}- ${entry.label} [${shortBlockId(entry.blockId)}] (${roleTag}, ${mode}${wake}, ${state}${statusTag}${titleTag}${progressTag}${parkedTag}${worktreeTag}${ports}${hostTag})`;
}

export function getUntrackedSiblingTerminals(
	blocks: readonly RexBlockInfo[],
	selfBlockId: string | null,
	registry: PaneRegistry,
): RexBlockInfo[] {
	return blocks.filter((b) => {
		// `blocks` are the local session's: a pane tracked on another host that happens to share an ID does not
		// make the local block tracked.
		const trackedLocally = registry.has(b.blockId, { host: undefined });
		return b.blockId !== selfBlockId && !trackedLocally && b.creatorName === REX_TERMINAL_CREATOR;
	});
}

export function formatSiblingTerminalSummary(block: RexBlockInfo, indent = ""): string {
	return `${indent}- ${block.label || "(unlabeled)"} [${shortBlockId(block.blockId)}] (${block.blockId})`;
}

function ambiguousTarget<T extends { readonly blockId: string; readonly label: string; readonly host?: string }>(
	trimmed: string,
	matches: readonly T[],
): { readonly ok: false; readonly reason: "ambiguous"; readonly error: string } {
	const sharedId = new Set(matches.map((item) => item.blockId)).size < matches.length;
	const showHosts = matches.some((item) => item.host !== undefined);
	const desc = matches
		.map((item) => {
			const where = !showHosts
				? ""
				: item.host !== undefined
					? ` on ${sanitizeSingleLine(item.host, MAX_HOST_DISPLAY_CHARS)}`
					: " (local)";
			return `${item.label || "(unlabeled)"} [${shortBlockId(item.blockId)}]${where}`;
		})
		.join(", ");
	const hint = sharedId
		? "Block IDs are only unique within one Rex host: use a pane label that only one of them has."
		: "Use full block ID or short ID.";
	return { ok: false, reason: "ambiguous", error: `Target "${trimmed}" is ambiguous (matches: ${desc}). ${hint}` };
}

export function resolveBlockTarget<
	T extends { readonly blockId: string; readonly label: string; readonly host?: string },
>(
	target: string,
	items: readonly T[],
	notFoundError: (trimmed: string) => string,
): { readonly ok: true; readonly item: T } | {
	readonly ok: false;
	readonly reason: TargetFailureReason;
	readonly error: string;
} {
	const trimmed = target.trim();
	if (trimmed.length === 0) {
		return { ok: false, reason: "empty", error: "Target pane identifier is required." };
	}

	// Items of different hosts may share a block ID, so a match is identified by host and block together.
	const exact = items.filter((item) => item.blockId === trimmed);
	if (exact.length === 1) return { ok: true, item: exact[0]! };
	if (exact.length > 1) return ambiguousTarget(trimmed, exact);

	const lower = trimmed.toLowerCase();
	const labelMatches = items.filter((item) => item.label.toLowerCase() === lower);
	const suffixMatches =
		trimmed.length >= MIN_SUFFIX_TARGET_LEN
			? items.filter((item) => item.blockId.toLowerCase().endsWith(lower))
			: [];

	const combined = new Map<string, T>();
	for (const item of labelMatches) combined.set(paneKey(item.blockId, item.host), item);
	for (const item of suffixMatches) combined.set(paneKey(item.blockId, item.host), item);

	if (combined.size === 1) {
		return { ok: true, item: combined.values().next().value! };
	}
	if (combined.size > 1) return ambiguousTarget(trimmed, [...combined.values()]);

	return { ok: false, reason: "not_found", error: notFoundError(trimmed) };
}

/** The `-S` scope that routes Rex calls for a pane to its host; absent for panes in the local session. */
export function paneServerScope(entry: Pick<PaneEntry, "host"> | undefined): RexServerScope | undefined {
	return entry?.host !== undefined ? { server: entry.host } : undefined;
}

export async function refreshPaneMetadata(
	rex: Pick<RexClient, "queryBlockProcess" | "queryBlockPorts">,
	registry: PaneRegistry,
	blockId: string,
	at: number,
	signal?: AbortSignal,
	scope?: PaneHostScope,
): Promise<void> {
	const entry = registry.get(blockId, scope);
	// A tracked pane says where it lives; for a block the registry does not know, the caller's scope does.
	const where: PaneHostScope = entry !== undefined ? { host: entry.host } : (scope ?? {});
	const server = paneServerScope(where);
	const [procRes, portsRes] = await Promise.all([
		rex.queryBlockProcess(blockId, signal, server),
		rex.queryBlockPorts(blockId, signal, server),
	]);
	// The caller gave up while the host was answering: its answers describe a moment it no longer cares about.
	if (signal?.aborted) return;
	if (procRes.ok) {
		registry.recordForeground(blockId, procRes.foreground, at, where);
		if (procRes.lastExit && procRes.foreground === null) {
			registry.hydrateExit(blockId, { ...procRes.lastExit, at }, where);
		}
	}
	if (portsRes.ok) registry.recordPorts(blockId, portsRes.ports, where);
}

function isInteractiveShellName(name: string): boolean {
	const normalized = name.replace(/^-/, "").toLowerCase();
	return Object.hasOwn(INTERACTIVE_SHELLS, normalized);
}

function appendBoundedEvent(
	existing: readonly PaneEventRecord[],
	event: PaneEventRecord,
): readonly PaneEventRecord[] {
	const next = [...existing, event];
	if (next.length <= MAX_UNREAD_EVENTS_PER_PANE) return next;
	return next.slice(next.length - MAX_UNREAD_EVENTS_PER_PANE);
}

/** `host`/`sessionId` of a remote pane. Local panes carry neither, so their persisted shape never changes. */
function remoteLocation(
	host: string | undefined,
	sessionId: string | undefined,
): { readonly host?: string; readonly sessionId?: string } {
	if (host === undefined) return {};
	return sessionId === undefined ? { host } : { host, sessionId };
}

/** The entry a persisted pane comes back as: running again, with fresh runtime state. */
function restoredEntry(item: PersistedPaneItemV1, live: RexBlockInfo): PaneEntry {
	return {
		blockId: item.blockId,
		label: live.label || item.label || shortBlockId(item.blockId),
		role: item.role,
		...(item.role === "owned" && isValidWorkerMode(item.workerMode)
			? { workerMode: item.workerMode }
			: {}),
		writable: item.role === "owned" ? true : item.writable,
		wakeOnFail: item.wakeOnFail,
		placement: item.placement,
		...(item.command ? { command: [...item.command] } : {}),
		...(item.cwd ? { cwd: item.cwd } : {}),
		...(item.host === undefined && item.worktree ? { worktree: { ...item.worktree } } : {}),
		...remoteLocation(item.host, item.sessionId),
		createdAt: item.createdAt,
		state: "running",
		ports: [],
		unreadEvents: [],
	};
}

export function createPaneRegistry(selfBlockId?: string): PaneRegistry {
	/** Tracked panes by `paneKey` (host and block ID), in the order they were added. */
	const entries = new Map<string, PaneEntry>();
	let orphanedEvents: DrainedPaneEvent[] = [];

	/** Whether a pane is the OMP pane itself: only a pane of the local session can be, as another host's block may share its ID. */
	function isSelfPane(blockId: string, host: string | undefined): boolean {
		return host === undefined && Boolean(selfBlockId) && blockId === selfBlockId;
	}

	function assertNotSelf(blockId: string, host: string | undefined): void {
		if (isSelfPane(blockId, host)) {
			throw new Error(`Refusing to track self pane (${selfBlockId})`);
		}
	}

	/**
	 * The pane `blockId` names under `scope`: exactly that host's pane when a scope is given (no host: the local
	 * session), else the local pane, else the only pane with that ID on any host. Panes of several remote hosts
	 * that share the ID cannot be told apart without a host, so none is found.
	 */
	function find(blockId: string, scope?: PaneHostScope): PaneEntry | undefined {
		if (scope !== undefined) return entries.get(paneKey(blockId, scope.host));
		const local = entries.get(paneKey(blockId));
		if (local !== undefined) return local;
		let only: PaneEntry | undefined;
		for (const entry of entries.values()) {
			if (entry.blockId !== blockId) continue;
			if (only !== undefined) return undefined;
			only = entry;
		}
		return only;
	}

	/** Swaps a tracked pane for its updated self; the pane keeps its place and key. */
	function replace(prev: PaneEntry, next: PaneEntry): void {
		entries.set(paneKey(prev.blockId, prev.host), next);
	}

	function pushOrphaned(items: readonly DrainedPaneEvent[]): void {
		if (items.length === 0) return;
		orphanedEvents.push(...items);
		if (orphanedEvents.length > MAX_ORPHANED_EVENTS) {
			orphanedEvents = orphanedEvents.slice(orphanedEvents.length - MAX_ORPHANED_EVENTS);
		}
	}

	/** Restores persisted panes that `liveBlocks` still lists and reports the rest as pruned. */
	function reconcileItems(
		items: readonly PersistedPaneItemV1[],
		liveBlocks: readonly RexBlockInfo[],
		preserveExisting: boolean,
	): { readonly restored: string[]; readonly pruned: string[] } {
		const liveMap = new Map<string, RexBlockInfo>(liveBlocks.map((b) => [b.blockId, b]));
		const restored: string[] = [];
		const pruned: string[] = [];
		for (const item of items) {
			if (isSelfPane(item.blockId, item.host)) {
				pruned.push(item.blockId);
				continue;
			}
			const live = liveMap.get(item.blockId);
			if (!live) {
				pruned.push(item.blockId);
				continue;
			}
			const key = paneKey(item.blockId, item.host);
			if (preserveExisting && entries.has(key)) {
				continue;
			}
			entries.set(key, restoredEntry(item, live));
			restored.push(item.blockId);
		}
		return { restored, pruned };
	}

	return {
		list(): readonly PaneEntry[] {
			return [...entries.values()];
		},

		get(blockId: string, scope?: PaneHostScope): PaneEntry | undefined {
			return find(blockId, scope);
		},

		has(blockId: string, scope?: PaneHostScope): boolean {
			return find(blockId, scope) !== undefined;
		},

		liveCount(): number {
			return entries.size;
		},

		addOwned(input: AddOwnedPaneInput): PaneEntry {
			assertNotSelf(input.blockId, input.host);
			const entry: PaneEntry = {
				blockId: input.blockId,
				label: input.label,
				role: "owned",
				...(isValidWorkerMode(input.workerMode) ? { workerMode: input.workerMode } : {}),
				writable: true,
				wakeOnFail: input.wakeOnFail ?? false,
				placement: input.placement,
				...(input.command ? { command: [...input.command] } : {}),
				...(input.cwd ? { cwd: input.cwd } : {}),
				...(input.host === undefined && input.worktree ? { worktree: { ...input.worktree } } : {}),
				...remoteLocation(input.host, input.sessionId),
				createdAt: input.createdAt,
				state: "running",
				ports: [],
				unreadEvents: [],
			};
			entries.set(paneKey(entry.blockId, entry.host), entry);
			return entry;
		},

		upsertWatched(input: UpsertWatchedPaneInput): PaneEntry {
			const prev = find(input.blockId, input.host !== undefined ? { host: input.host } : undefined);
			// A re-watch that names no host keeps the pane it finds where it lives, so that is where this pane lives.
			assertNotSelf(input.blockId, input.host ?? prev?.host);
			if (prev && prev.role === "owned") {
				const updated: PaneEntry = {
					...prev,
					label: input.label || prev.label,
					wakeOnFail: input.wakeOnFail ?? prev.wakeOnFail,
				};
				replace(prev, updated);
				return updated;
			}
			const entry: PaneEntry = {
				blockId: input.blockId,
				label: input.label || prev?.label || shortBlockId(input.blockId),
				role: "watched",
				writable: input.writable ?? prev?.writable ?? false,
				wakeOnFail: input.wakeOnFail ?? prev?.wakeOnFail ?? false,
				placement: "existing",
				...(input.cwd ?? prev?.cwd ? { cwd: input.cwd ?? prev?.cwd } : {}),
				...(input.host !== undefined
					? remoteLocation(input.host, input.sessionId)
					: remoteLocation(prev?.host, prev?.sessionId)),
				createdAt: prev?.createdAt ?? input.createdAt,
				state: prev?.state ?? "running",
				lastExit: prev?.lastExit,
				foreground: prev?.foreground,
				programStatus: prev?.programStatus,
				lastDispatchedAt: prev?.lastDispatchedAt,
				lastDispatchedStatusAt: prev?.lastDispatchedStatusAt,
				ports: prev?.ports ?? [],
				unreadEvents: prev?.unreadEvents ?? [],
				...(prev?.readCursor ? { readCursor: prev.readCursor } : {}),
				...(prev?.title ? { title: prev.title } : {}),
				...(prev?.progress ? { progress: prev.progress } : {}),
				...(prev?.parked ? { parked: true } : {}),
			};
			entries.set(paneKey(entry.blockId, entry.host), entry);
			return entry;
		},

		remove(blockId: string, scope?: PaneHostScope): PaneEntry | undefined {
			const prev = find(blockId, scope);
			if (prev) entries.delete(paneKey(prev.blockId, prev.host));
			return prev;
		},

		recordClosed(blockId: string, at: number, scope?: PaneHostScope): PaneEntry | undefined {
			const prev = find(blockId, scope);
			if (!prev) return undefined;
			entries.delete(paneKey(prev.blockId, prev.host));
			const carried: DrainedPaneEvent[] = prev.unreadEvents.map((event) => ({
				blockId,
				label: prev.label,
				event,
			}));
			carried.push({
				blockId,
				label: prev.label,
				event: {
					at,
					kind: "closed",
					summary: `${prev.label} [${shortBlockId(blockId)}] closed`,
				},
			});
			pushOrphaned(carried);
			return prev;
		},

		clear(): void {
			entries.clear();
			orphanedEvents = [];
		},

		resolveTarget(target: string): TargetResolution {
			const res = resolveBlockTarget(
				target,
				[...entries.values()],
				(trimmed) =>
					`Pane "${trimmed}" is not tracked. Use rex_pane list or /rex watch <block>.`,
			);
			return res.ok ? { ok: true, entry: res.item } : res;
		},

		canRead(blockId: string, scope?: PaneHostScope): boolean {
			const entry = find(blockId, scope);
			return entry !== undefined && !isSelfPane(blockId, entry.host);
		},

		canWrite(blockId: string, scope?: PaneHostScope): boolean {
			const entry = find(blockId, scope);
			return entry !== undefined && !isSelfPane(blockId, entry.host) && entry.writable;
		},

		canClose(blockId: string, scope?: PaneHostScope): boolean {
			const entry = find(blockId, scope);
			return entry !== undefined && !isSelfPane(blockId, entry.host) && entry.role === "owned";
		},

		recordExit(blockId: string, exit: PaneExitInfo, scope?: PaneHostScope): PaneEventRecord | null {
			const prev = find(blockId, scope);
			if (!prev) return null;
			const detail = exit.error ? ` (${exit.error})` : "";
			const event: PaneEventRecord = {
				at: exit.at,
				kind: "exited",
				summary: `${prev.label} [${shortBlockId(blockId)}] exited with code ${exit.exitCode}${detail}`,
			};
			const { parked: _parked, ...rest } = prev;
			replace(prev, {
				...rest,
				state: "exited",
				lastExit: exit,
				programStatus: null,
				progress: null,
				unreadEvents: appendBoundedEvent(prev.unreadEvents, event),
			});
			return event;
		},

		hydrateExit(blockId: string, exit: PaneExitInfo, scope?: PaneHostScope): void {
			const prev = find(blockId, scope);
			if (!prev) return;
			if (prev.state === "exited") {
				// A late progress/status report can land after the exit was recorded; the exit still clears it.
				if (prev.progress != null || prev.programStatus != null || prev.parked !== undefined) {
					const { parked: _parked, ...rest } = prev;
					replace(prev, { ...rest, programStatus: null, progress: null });
				}
				return;
			}
			const { parked: _parked, ...rest } = prev;
			replace(prev, {
				...rest,
				state: "exited",
				lastExit: exit,
				programStatus: null,
				progress: null,
			});
		},

		recordForeground(
			blockId: string,
			foreground: RexForegroundProcess | null,
			at: number,
			scope?: PaneHostScope,
		): PaneEventRecord | null {
			const prev = find(blockId, scope);
			if (!prev) return null;
			const prevFg = prev.foreground ?? null;
			let event: PaneEventRecord | null = null;
			const prevWasProgram = prevFg !== null && !isInteractiveShellName(prevFg.name);
			const nextIsShellOrEmpty = foreground === null || isInteractiveShellName(foreground.name);
			if (prevWasProgram && nextIsShellOrEmpty) {
				event = {
					at,
					kind: "process_finished",
					summary: `${prevFg.name} finished in ${prev.label} [${shortBlockId(blockId)}]`,
				};
			}
			replace(prev, {
				...prev,
				foreground,
				...(foreground?.cwd ? { cwd: foreground.cwd } : {}),
				unreadEvents: event ? appendBoundedEvent(prev.unreadEvents, event) : prev.unreadEvents,
			});
			return event;
		},

		recordProgramStatus(
			blockId: string,
			status: RexProgramStatus | null,
			at: number,
			options?: { readonly suppressUnread?: boolean },
			scope?: PaneHostScope,
		): PaneEventRecord | null {
			const prev = find(blockId, scope);
			if (!prev) return null;
			const prevState = prev.programStatus
				? normalizeProgramState(prev.programStatus.state)
				: null;
			const normalized = status ? normalizeProgramState(status.state) : null;
			let event: PaneEventRecord | null = null;
			const alertable =
				normalized === "blocked" ||
				normalized === "error" ||
				(normalized === "done" && prev.workerMode !== undefined);
			if (status && alertable && prevState !== normalized) {
				event = {
					at,
					kind: "status_changed",
					summary: `${prev.label} [${shortBlockId(blockId)}] status=${describeProgramStatus(status)}`,
				};
			}
			replace(prev, {
				...prev,
				programStatus: status,
				unreadEvents:
					event && !options?.suppressUnread
						? appendBoundedEvent(prev.unreadEvents, event)
						: prev.unreadEvents,
			});
			return event;
		},

		recordPwd(blockId: string, pwd: string, scope?: PaneHostScope): boolean {
			if (pwd.length === 0 || pwd.length > MAX_TERMINAL_PWD_CHARS || PWD_CONTROL_CHARS_RE.test(pwd)) return false;
			const prev = find(blockId, scope);
			if (!prev || prev.cwd === pwd) return false;
			replace(prev, { ...prev, cwd: pwd });
			return true;
		},

		recordTitle(blockId: string, title: string, scope?: PaneHostScope): boolean {
			const prev = find(blockId, scope);
			if (!prev) return false;
			const clean = sanitizeSingleLine(title, MAX_TITLE_CHARS);
			if ((prev.title ?? "") === clean) return false;
			const { title: _previous, ...rest } = prev;
			replace(prev, clean ? { ...rest, title: clean } : rest);
			return true;
		},

		recordProgress(blockId: string, report: RexTerminalProgress, scope?: PaneHostScope): boolean {
			const prev = find(blockId, scope);
			if (!prev) return false;
			// An exited pane has no live program left to report progress.
			if (prev.state === "exited" && report.state !== "remove") return false;
			if (report.state === "remove") {
				if (!prev.progress) return false;
				replace(prev, { ...prev, progress: null });
				return true;
			}
			const next: ActiveTerminalProgress = {
				state: report.state,
				...(report.progress !== undefined ? { progress: report.progress } : {}),
			};
			if (prev.progress?.state === next.state && prev.progress.progress === next.progress) return false;
			replace(prev, { ...prev, progress: next });
			return true;
		},

		recordParked(blockId: string, parked: boolean, scope?: PaneHostScope): boolean {
			const prev = find(blockId, scope);
			if (!prev || Boolean(prev.parked) === parked) return false;
			const { parked: _previous, ...rest } = prev;
			replace(prev, parked ? { ...rest, parked: true } : rest);
			return true;
		},

		recordBell(blockId: string, at: number, scope?: PaneHostScope): PaneEventRecord | null {
			const prev = find(blockId, scope);
			if (!prev) return null;
			const event: PaneEventRecord = {
				at,
				kind: "bell",
				summary: `${safeLabel(prev)} [${shortBlockId(blockId)}] rang bell`,
			};
			replace(prev, { ...prev, unreadEvents: appendBoundedEvent(prev.unreadEvents, event) });
			return event;
		},

		recordNotification(
			blockId: string,
			notification: { readonly title: string; readonly body: string },
			at: number,
			scope?: PaneHostScope,
		): PaneEventRecord | null {
			const prev = find(blockId, scope);
			if (!prev) return null;
			const title = sanitizeSingleLine(notification.title, MAX_NOTIFICATION_TITLE_CHARS);
			const body = sanitizeSingleLine(notification.body, MAX_NOTIFICATION_BODY_CHARS);
			if (!title && !body) return null;
			const detail = title && body ? `${title}: ${body}` : title || body;
			const event: PaneEventRecord = {
				at,
				kind: "notification",
				summary: `${safeLabel(prev)} [${shortBlockId(blockId)}] notification: ${detail}`,
			};
			replace(prev, { ...prev, unreadEvents: appendBoundedEvent(prev.unreadEvents, event) });
			return event;
		},

		recordDispatched(blockId: string, at: number, scope?: PaneHostScope): void {
			const prev = find(blockId, scope);
			if (!prev) return;
			replace(prev, {
				...prev,
				lastDispatchedAt: at,
				lastDispatchedStatusAt: prev.programStatus?.updatedAt,
			});
		},

		recordPorts(blockId: string, ports: readonly RexListeningPort[], scope?: PaneHostScope): void {
			const prev = find(blockId, scope);
			if (!prev) return;
			replace(prev, { ...prev, ports: [...ports] });
		},

		recordReadCursor(blockId: string, cursor: PaneReadCursor, scope?: PaneHostScope): void {
			const prev = find(blockId, scope);
			if (!prev) return;
			replace(prev, { ...prev, readCursor: cursor });
		},

		clearReadCursor(blockId: string, scope?: PaneHostScope): void {
			const prev = find(blockId, scope);
			if (!prev || prev.readCursor === undefined) return;
			const { readCursor: _dropped, ...rest } = prev;
			replace(prev, rest);
		},

		drainUnreadEvents(): readonly DrainedPaneEvent[] {
			const drained: DrainedPaneEvent[] = orphanedEvents;
			orphanedEvents = [];
			for (const [key, entry] of entries.entries()) {
				if (entry.unreadEvents.length === 0) continue;
				for (const event of entry.unreadEvents) {
					drained.push({ blockId: entry.blockId, label: entry.label, event });
				}
				entries.set(key, { ...entry, unreadEvents: [] });
			}
			drained.sort((a, b) => a.event.at - b.event.at);
			return drained;
		},

		toPersistedEntry(sessionId: string): PersistedPanesEntryV1 {
			const panes: PersistedPaneItemV1[] = [];
			for (const entry of entries.values()) {
				panes.push({
					blockId: entry.blockId,
					label: entry.label,
					role: entry.role,
					...(entry.role === "owned" && isValidWorkerMode(entry.workerMode)
						? { workerMode: entry.workerMode }
						: {}),
					writable: entry.writable,
					wakeOnFail: entry.wakeOnFail,
					placement: entry.placement,
					...(entry.command ? { command: [...entry.command] } : {}),
					...(entry.cwd ? { cwd: entry.cwd } : {}),
					...(entry.host === undefined && entry.worktree ? { worktree: { ...entry.worktree } } : {}),
					...remoteLocation(entry.host, entry.sessionId),
					createdAt: entry.createdAt,
				});
			}
			return { version: 1, sessionId, panes };
		},

		reconcileFromPersisted(
			persisted: PersistedPanesEntryV1,
			liveBlocks: readonly RexBlockInfo[],
			options?: { readonly preserveExisting?: boolean },
		): ReconcileResult {
			const preserveExisting = options?.preserveExisting === true;
			if (!preserveExisting) {
				entries.clear();
				orphanedEvents = [];
			}
			const local: PersistedPaneItemV1[] = [];
			const pendingRemote: PersistedPaneItemV1[] = [];
			for (const item of persisted.panes) {
				if (item.host === undefined) local.push(item);
				else if (item.sessionId !== undefined) pendingRemote.push(item);
			}
			return { ...reconcileItems(local, liveBlocks, preserveExisting), pendingRemote };
		},

		reconcileRemoteGroup(
			items: readonly PersistedPaneItemV1[],
			host: string,
			sessionId: string,
			liveBlocks: readonly RexBlockInfo[],
			options?: { readonly preserveExisting?: boolean },
		): { readonly restored: string[]; readonly pruned: string[] } {
			const preserveExisting = options?.preserveExisting === true;
			if (!preserveExisting) {
				for (const [key, entry] of entries) {
					if (sameRexHost(entry.host, host) && entry.sessionId === sessionId) entries.delete(key);
				}
			}
			const group = items.filter((item) => sameRexHost(item.host, host) && item.sessionId === sessionId);
			return reconcileItems(group, liveBlocks, preserveExisting);
		},
	};
}

/** Where a persisted pane lives: a valid host with its session, or neither. Anything else is corrupt. */
function parsePersistedLocation(
	rec: Record<string, unknown>,
): { readonly host?: string; readonly sessionId?: string } | null {
	if (rec.host === undefined && rec.sessionId === undefined) return {};
	if (isValidRexHost(rec.host) && typeof rec.sessionId === "string" && isValidRexBlock(rec.sessionId)) {
		return { host: rec.host, sessionId: rec.sessionId };
	}
	return null;
}

function parsePersistedWorktree(raw: unknown): PaneWorktreeInfo | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	if (
		typeof rec.path !== "string" ||
		rec.path.trim().length === 0 ||
		rec.path.length > MAX_TERMINAL_PWD_CHARS ||
		PWD_CONTROL_CHARS_RE.test(rec.path) ||
		!path.isAbsolute(rec.path)
	) {
		return undefined;
	}
	if (
		typeof rec.branch !== "string" ||
		!rec.branch.startsWith("omp-rex/") ||
		rec.branch.length <= "omp-rex/".length ||
		rec.branch.length > 128 ||
		/\s/.test(rec.branch) ||
		rec.branch.includes("..") ||
		PWD_CONTROL_CHARS_RE.test(rec.branch)
	) {
		return undefined;
	}
	if (
		typeof rec.repoRoot !== "string" ||
		rec.repoRoot.trim().length === 0 ||
		rec.repoRoot.length > MAX_TERMINAL_PWD_CHARS ||
		PWD_CONTROL_CHARS_RE.test(rec.repoRoot) ||
		!path.isAbsolute(rec.repoRoot)
	) {
		return undefined;
	}
	return { path: rec.path, branch: rec.branch, repoRoot: rec.repoRoot };
}

function parsePersistedPaneItem(raw: unknown): PersistedPaneItemV1 | null {
	const rec = asRecord(raw);
	if (!rec) return null;
	if (typeof rec.blockId !== "string" || rec.blockId.length === 0) return null;
	if (rec.role !== "owned" && rec.role !== "watched") return null;
	const location = parsePersistedLocation(rec);
	if (!location) return null;
	const placement: PanePlacement =
		rec.placement === "existing" || isValidPaneSpawnPlacement(rec.placement)
			? rec.placement
			: "existing";
	const worktree =
		location.host === undefined && rec.role === "owned" && isValidWorkerMode(rec.workerMode)
			? parsePersistedWorktree(rec.worktree)
			: undefined;
	return {
		blockId: rec.blockId,
		label: typeof rec.label === "string" ? rec.label : shortBlockId(rec.blockId),
		role: rec.role,
		...(rec.role === "owned" && isValidWorkerMode(rec.workerMode)
			? { workerMode: rec.workerMode }
			: {}),
		writable: rec.role === "owned" ? true : rec.writable === true,
		wakeOnFail: rec.wakeOnFail === true,
		placement,
		...(Array.isArray(rec.command) ? { command: rec.command.map(String) } : {}),
		...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
		...(worktree ? { worktree } : {}),
		...location,
		createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
	};
}

export function extractLatestPersistedPanes(
	entries: readonly unknown[],
	sessionId?: string,
): PersistedPanesEntryV1 | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const rec = asRecord(entries[i]);
		if (!rec || rec.customType !== PANES_ENTRY_TYPE) continue;
		const payload = asRecord(rec.data);
		if (!payload) continue;
		if (payload.version !== 1 || typeof payload.sessionId !== "string") continue;
		if (sessionId && payload.sessionId !== sessionId) continue;
		if (!Array.isArray(payload.panes)) continue;
		const panes: PersistedPaneItemV1[] = [];
		for (const item of payload.panes) {
			const parsed = parsePersistedPaneItem(item);
			if (parsed) panes.push(parsed);
		}
		return { version: 1, sessionId: payload.sessionId, panes };
	}
	return null;
}
