import { isValidPaneSpawnPlacement, type PaneSpawnPlacement } from "./config.ts";
import {
	REX_TERMINAL_CREATOR,
	asRecord,
	isValidRexBlock,
	isValidRexHost,
	type RexBlockInfo,
	type RexClient,
	type RexForegroundProcess,
	type RexListeningPort,
	type RexProgramStatus,
	type RexServerScope,
} from "./rex.ts";
import { describeProgramStatus, formatProgramState, normalizeProgramState } from "./program-status.ts";
import type { PaneReadCursor } from "./pane-output.ts";
import { sanitizeSingleLine } from "./text.ts";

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
export interface PaneEventRecord {
	readonly at: number;
	readonly kind: "exited" | "process_finished" | "status_changed" | "closed";
	readonly summary: string;
}

export interface DrainedPaneEvent {
	readonly blockId: string;
	readonly label: string;
	readonly event: PaneEventRecord;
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
	get(blockId: string): PaneEntry | undefined;
	has(blockId: string): boolean;
	liveCount(): number;
	addOwned(input: AddOwnedPaneInput): PaneEntry;
	upsertWatched(input: UpsertWatchedPaneInput): PaneEntry;
	remove(blockId: string): PaneEntry | undefined;
	recordClosed(blockId: string, at: number): PaneEntry | undefined;
	clear(): void;
	resolveTarget(target: string): TargetResolution;
	canRead(blockId: string): boolean;
	canWrite(blockId: string): boolean;
	canClose(blockId: string): boolean;
	recordExit(blockId: string, exit: PaneExitInfo): PaneEventRecord | null;
	hydrateExit(blockId: string, exit: PaneExitInfo): void;
	recordForeground(
		blockId: string,
		foreground: RexForegroundProcess | null,
		at: number,
	): PaneEventRecord | null;
	/** Records the root status record; callers drop child records (see RexSessionEvent.root). */
	recordProgramStatus(
		blockId: string,
		status: RexProgramStatus | null,
		at: number,
		options?: { readonly suppressUnread?: boolean },
	): PaneEventRecord | null;
	recordDispatched(blockId: string, at: number): void;
	recordPorts(blockId: string, ports: readonly RexListeningPort[]): void;
	recordReadCursor(blockId: string, cursor: PaneReadCursor): void;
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
	const hostTag =
		entry.host !== undefined ? `, host=${sanitizeSingleLine(entry.host, MAX_HOST_DISPLAY_CHARS)}` : "";
	return `${indent}- ${entry.label} [${shortBlockId(entry.blockId)}] (${roleTag}, ${mode}${wake}, ${state}${statusTag}${ports}${hostTag})`;
}

export function getUntrackedSiblingTerminals(
	blocks: readonly RexBlockInfo[],
	selfBlockId: string | null,
	registry: PaneRegistry,
): RexBlockInfo[] {
	return blocks.filter((b) => {
		// `blocks` are the local session's. Block IDs are only unique within one Rex server, so a pane tracked
		// on another host that happens to share an ID does not make the local block tracked.
		const tracked = registry.get(b.blockId);
		const trackedLocally = tracked !== undefined && tracked.host === undefined;
		return b.blockId !== selfBlockId && !trackedLocally && b.creatorName === REX_TERMINAL_CREATOR;
	});
}

export function formatSiblingTerminalSummary(block: RexBlockInfo, indent = ""): string {
	return `${indent}- ${block.label || "(unlabeled)"} [${shortBlockId(block.blockId)}] (${block.blockId})`;
}
export function resolveBlockTarget<T extends { readonly blockId: string; readonly label: string }>(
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

	const exact = items.find((item) => item.blockId === trimmed);
	if (exact) return { ok: true, item: exact };

	const lower = trimmed.toLowerCase();
	const labelMatches = items.filter((item) => item.label.toLowerCase() === lower);
	const suffixMatches =
		trimmed.length >= MIN_SUFFIX_TARGET_LEN
			? items.filter((item) => item.blockId.toLowerCase().endsWith(lower))
			: [];

	const combined = new Map<string, T>();
	for (const item of labelMatches) combined.set(item.blockId, item);
	for (const item of suffixMatches) combined.set(item.blockId, item);

	if (combined.size === 1) {
		return { ok: true, item: combined.values().next().value! };
	}
	if (combined.size > 1) {
		const desc = [...combined.values()]
			.map((item) => `${item.label || "(unlabeled)"} [${shortBlockId(item.blockId)}]`)
			.join(", ");
		return {
			ok: false,
			reason: "ambiguous",
			error: `Target "${trimmed}" is ambiguous (matches: ${desc}). Use full block ID or short ID.`,
		};
	}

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
): Promise<void> {
	const scope = paneServerScope(registry.get(blockId));
	const [procRes, portsRes] = await Promise.all([
		rex.queryBlockProcess(blockId, signal, scope),
		rex.queryBlockPorts(blockId, signal, scope),
	]);
	if (procRes.ok) {
		registry.recordForeground(blockId, procRes.foreground, at);
		if (procRes.lastExit && procRes.foreground === null) {
			registry.hydrateExit(blockId, { ...procRes.lastExit, at });
		}
	}
	if (portsRes.ok) registry.recordPorts(blockId, portsRes.ports);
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
		...remoteLocation(item.host, item.sessionId),
		createdAt: item.createdAt,
		state: "running",
		ports: [],
		unreadEvents: [],
	};
}

export function createPaneRegistry(selfBlockId?: string): PaneRegistry {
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
			if (preserveExisting && entries.has(item.blockId)) {
				continue;
			}
			entries.set(item.blockId, restoredEntry(item, live));
			restored.push(item.blockId);
		}
		return { restored, pruned };
	}

	return {
		list(): readonly PaneEntry[] {
			return [...entries.values()];
		},

		get(blockId: string): PaneEntry | undefined {
			return entries.get(blockId);
		},

		has(blockId: string): boolean {
			return entries.has(blockId);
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
				...remoteLocation(input.host, input.sessionId),
				createdAt: input.createdAt,
				state: "running",
				ports: [],
				unreadEvents: [],
			};
			entries.set(input.blockId, entry);
			return entry;
		},

		upsertWatched(input: UpsertWatchedPaneInput): PaneEntry {
			const prev = entries.get(input.blockId);
			// A re-watch that names no location keeps the pane's own, so that is where this pane lives.
			assertNotSelf(input.blockId, input.host ?? prev?.host);
			if (prev && prev.role === "owned") {
				const updated: PaneEntry = {
					...prev,
					label: input.label || prev.label,
					wakeOnFail: input.wakeOnFail ?? prev.wakeOnFail,
				};
				entries.set(input.blockId, updated);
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
			};
			entries.set(input.blockId, entry);
			return entry;
		},

		remove(blockId: string): PaneEntry | undefined {
			const prev = entries.get(blockId);
			entries.delete(blockId);
			return prev;
		},

		recordClosed(blockId: string, at: number): PaneEntry | undefined {
			const prev = entries.get(blockId);
			if (!prev) return undefined;
			entries.delete(blockId);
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

		canRead(blockId: string): boolean {
			const entry = entries.get(blockId);
			return entry !== undefined && !isSelfPane(blockId, entry.host);
		},

		canWrite(blockId: string): boolean {
			const entry = entries.get(blockId);
			return entry !== undefined && !isSelfPane(blockId, entry.host) && entry.writable;
		},

		canClose(blockId: string): boolean {
			const entry = entries.get(blockId);
			return entry !== undefined && !isSelfPane(blockId, entry.host) && entry.role === "owned";
		},

		recordExit(blockId: string, exit: PaneExitInfo): PaneEventRecord | null {
			const prev = entries.get(blockId);
			if (!prev) return null;
			const detail = exit.error ? ` (${exit.error})` : "";
			const event: PaneEventRecord = {
				at: exit.at,
				kind: "exited",
				summary: `${prev.label} [${shortBlockId(blockId)}] exited with code ${exit.exitCode}${detail}`,
			};
			entries.set(blockId, {
				...prev,
				state: "exited",
				lastExit: exit,
				programStatus: null,
				unreadEvents: appendBoundedEvent(prev.unreadEvents, event),
			});
			return event;
		},

		hydrateExit(blockId: string, exit: PaneExitInfo): void {
			const prev = entries.get(blockId);
			if (!prev || prev.state === "exited") return;
			entries.set(blockId, {
				...prev,
				state: "exited",
				lastExit: exit,
				programStatus: null,
			});
		},

		recordForeground(
			blockId: string,
			foreground: RexForegroundProcess | null,
			at: number,
		): PaneEventRecord | null {
			const prev = entries.get(blockId);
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
			entries.set(blockId, {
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
		): PaneEventRecord | null {
			const prev = entries.get(blockId);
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
			entries.set(blockId, {
				...prev,
				programStatus: status,
				unreadEvents:
					event && !options?.suppressUnread
						? appendBoundedEvent(prev.unreadEvents, event)
						: prev.unreadEvents,
			});
			return event;
		},

		recordDispatched(blockId: string, at: number): void {
			const prev = entries.get(blockId);
			if (!prev) return;
			entries.set(blockId, {
				...prev,
				lastDispatchedAt: at,
				lastDispatchedStatusAt: prev.programStatus?.updatedAt,
			});
		},

		recordPorts(blockId: string, ports: readonly RexListeningPort[]): void {
			const prev = entries.get(blockId);
			if (!prev) return;
			entries.set(blockId, { ...prev, ports: [...ports] });
		},

		recordReadCursor(blockId: string, cursor: PaneReadCursor): void {
			const prev = entries.get(blockId);
			if (!prev) return;
			entries.set(blockId, { ...prev, readCursor: cursor });
		},

		drainUnreadEvents(): readonly DrainedPaneEvent[] {
			const drained: DrainedPaneEvent[] = orphanedEvents;
			orphanedEvents = [];
			for (const [id, entry] of entries.entries()) {
				if (entry.unreadEvents.length === 0) continue;
				for (const event of entry.unreadEvents) {
					drained.push({ blockId: id, label: entry.label, event });
				}
				entries.set(id, { ...entry, unreadEvents: [] });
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
				for (const [blockId, entry] of entries) {
					if (entry.host === host && entry.sessionId === sessionId) entries.delete(blockId);
				}
			}
			const group = items.filter((item) => item.host === host && item.sessionId === sessionId);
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
