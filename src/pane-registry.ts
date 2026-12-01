import type { PaneSpawnPlacement } from "./config.ts";
import type { RexBlockInfo } from "./rex.ts";

export const PANES_ENTRY_TYPE = "omp-rex:panes";
export const MAX_UNREAD_EVENTS_PER_PANE = 10;

const INTERACTIVE_SHELLS: ReadonlySet<string> = new Set([
	"zsh",
	"bash",
	"fish",
	"nu",
	"nushell",
	"sh",
	"dash",
	"ash",
	"ksh",
	"csh",
	"tcsh",
	"pwsh",
	"login",
]);

export type PaneRole = "owned" | "watched";
export type PanePlacement = PaneSpawnPlacement | "existing";

export interface PanePortInfo {
	readonly address: string;
	readonly port: number;
	readonly protocol: string;
	readonly pid?: number;
}

export interface PaneForegroundInfo {
	readonly pid: number;
	readonly name: string;
	readonly cwd?: string;
}

export interface PaneExitInfo {
	readonly exitCode: number;
	readonly error?: string;
	readonly at: number;
}

export interface PaneProgramStatusInfo {
	readonly state: string;
	readonly app?: string;
	readonly message?: string;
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
	readonly writable: boolean;
	readonly wakeOnFail: boolean;
	readonly placement: PanePlacement;
	readonly command?: readonly string[];
	readonly cwd?: string;
	readonly createdAt: number;
	readonly state: "running" | "exited" | "closed";
	readonly lastExit?: PaneExitInfo;
	readonly foreground?: PaneForegroundInfo | null;
	readonly programStatus?: PaneProgramStatusInfo | null;
	readonly ports: readonly PanePortInfo[];
	readonly unreadEvents: readonly PaneEventRecord[];
}

export interface PersistedPaneItemV1 {
	readonly blockId: string;
	readonly label: string;
	readonly role: PaneRole;
	readonly writable: boolean;
	readonly wakeOnFail: boolean;
	readonly placement: PanePlacement;
	readonly command?: readonly string[];
	readonly cwd?: string;
	readonly createdAt: number;
}

export interface PersistedPanesEntryV1 {
	readonly version: 1;
	readonly sessionId: string;
	readonly panes: readonly PersistedPaneItemV1[];
}

export type TargetResolution =
	| { readonly ok: true; readonly entry: PaneEntry }
	| { readonly ok: false; readonly error: string };

export interface AddOwnedPaneInput {
	readonly blockId: string;
	readonly label: string;
	readonly placement: PaneSpawnPlacement;
	readonly command?: readonly string[];
	readonly cwd?: string;
	readonly wakeOnFail?: boolean;
	readonly createdAt: number;
}

export interface UpsertWatchedPaneInput {
	readonly blockId: string;
	readonly label: string;
	readonly writable?: boolean;
	readonly wakeOnFail?: boolean;
	readonly cwd?: string;
	readonly createdAt: number;
}

export interface ReconcileResult {
	readonly restored: string[];
	readonly pruned: string[];
}

export interface PaneRegistry {
	list(): readonly PaneEntry[];
	get(blockId: string): PaneEntry | undefined;
	has(blockId: string): boolean;
	liveCount(): number;
	addOwned(input: AddOwnedPaneInput): PaneEntry;
	upsertWatched(input: UpsertWatchedPaneInput): PaneEntry;
	updateOwnedWake(blockId: string, wakeOnFail: boolean): PaneEntry | undefined;
	remove(blockId: string): PaneEntry | undefined;
	clearOwned(): readonly PaneEntry[];
	resolveTarget(target: string): TargetResolution;
	canRead(blockId: string): boolean;
	canWrite(blockId: string): boolean;
	canClose(blockId: string): boolean;
	recordExit(blockId: string, exit: PaneExitInfo): PaneEventRecord | null;
	recordForeground(
		blockId: string,
		foreground: PaneForegroundInfo | null,
		at: number,
	): PaneEventRecord | null;
	recordProgramStatus(
		blockId: string,
		status: PaneProgramStatusInfo | null,
		at: number,
	): PaneEventRecord | null;
	recordPorts(blockId: string, ports: readonly PanePortInfo[]): void;
	drainUnreadEvents(): readonly DrainedPaneEvent[];
	toPersistedEntry(sessionId: string): PersistedPanesEntryV1;
	reconcileFromPersisted(
		persisted: PersistedPanesEntryV1,
		liveBlocks: readonly RexBlockInfo[],
	): ReconcileResult;
}

export function shortBlockId(blockId: string): string {
	const cleaned = blockId.replace(/^block:/, "");
	return cleaned.length <= 6 ? cleaned : cleaned.slice(-6);
}

function isInteractiveShellName(name: string): boolean {
	const normalized = name.replace(/^-/, "").toLowerCase();
	return INTERACTIVE_SHELLS.has(normalized);
}

function appendBoundedEvent(
	existing: readonly PaneEventRecord[],
	event: PaneEventRecord,
): readonly PaneEventRecord[] {
	const next = [...existing, event];
	if (next.length <= MAX_UNREAD_EVENTS_PER_PANE) return next;
	return next.slice(next.length - MAX_UNREAD_EVENTS_PER_PANE);
}

export function createPaneRegistry(selfBlockId?: string): PaneRegistry {
	const entries = new Map<string, PaneEntry>();

	function assertNotSelf(blockId: string): void {
		if (selfBlockId && blockId === selfBlockId) {
			throw new Error(`Refusing to track self pane (${selfBlockId})`);
		}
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
			let count = 0;
			for (const entry of entries.values()) {
				if (entry.state !== "closed") count++;
			}
			return count;
		},

		addOwned(input: AddOwnedPaneInput): PaneEntry {
			assertNotSelf(input.blockId);
			const entry: PaneEntry = {
				blockId: input.blockId,
				label: input.label,
				role: "owned",
				writable: true,
				wakeOnFail: input.wakeOnFail ?? false,
				placement: input.placement,
				...(input.command ? { command: [...input.command] } : {}),
				...(input.cwd ? { cwd: input.cwd } : {}),
				createdAt: input.createdAt,
				state: "running",
				ports: [],
				unreadEvents: [],
			};
			entries.set(input.blockId, entry);
			return entry;
		},

		upsertWatched(input: UpsertWatchedPaneInput): PaneEntry {
			assertNotSelf(input.blockId);
			const prev = entries.get(input.blockId);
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
				createdAt: prev?.createdAt ?? input.createdAt,
				state: prev?.state ?? "running",
				lastExit: prev?.lastExit,
				foreground: prev?.foreground,
				programStatus: prev?.programStatus,
				ports: prev?.ports ?? [],
				unreadEvents: prev?.unreadEvents ?? [],
			};
			entries.set(input.blockId, entry);
			return entry;
		},

		updateOwnedWake(blockId: string, wakeOnFail: boolean): PaneEntry | undefined {
			const prev = entries.get(blockId);
			if (!prev || prev.role !== "owned") return undefined;
			const updated: PaneEntry = { ...prev, wakeOnFail };
			entries.set(blockId, updated);
			return updated;
		},

		remove(blockId: string): PaneEntry | undefined {
			const prev = entries.get(blockId);
			entries.delete(blockId);
			return prev;
		},

		clearOwned(): readonly PaneEntry[] {
			const removed: PaneEntry[] = [];
			for (const [id, entry] of entries.entries()) {
				if (entry.role === "owned") {
					removed.push(entry);
					entries.delete(id);
				}
			}
			return removed;
		},

		resolveTarget(target: string): TargetResolution {
			const trimmed = target.trim();
			if (trimmed.length === 0) {
				return { ok: false, error: "Target pane identifier is required." };
			}
			const exact = entries.get(trimmed);
			if (exact) return { ok: true, entry: exact };

			const lower = trimmed.toLowerCase();
			const suffixMatches: PaneEntry[] = [];
			for (const entry of entries.values()) {
				if (entry.blockId.toLowerCase().endsWith(lower)) {
					suffixMatches.push(entry);
				}
			}
			if (suffixMatches.length === 1) {
				return { ok: true, entry: suffixMatches[0] };
			}
			if (suffixMatches.length > 1) {
				const desc = suffixMatches
					.map((e) => `${e.label} (${shortBlockId(e.blockId)})`)
					.join(", ");
				return {
					ok: false,
					error: `Target "${trimmed}" is ambiguous (matches: ${desc}). Use full block ID.`,
				};
			}

			const labelMatches: PaneEntry[] = [];
			for (const entry of entries.values()) {
				if (entry.label.toLowerCase() === lower) {
					labelMatches.push(entry);
				}
			}
			if (labelMatches.length === 1) {
				return { ok: true, entry: labelMatches[0] };
			}
			if (labelMatches.length > 1) {
				const desc = labelMatches
					.map((e) => `${e.label} (${shortBlockId(e.blockId)})`)
					.join(", ");
				return {
					ok: false,
					error: `Label "${trimmed}" is ambiguous (matches: ${desc}). Use block ID or short ID.`,
				};
			}

			return {
				ok: false,
				error: `Pane "${trimmed}" is not tracked. Use rex_pane list or /rex watch <block>.`,
			};
		},

		canRead(blockId: string): boolean {
			if (selfBlockId && blockId === selfBlockId) return false;
			return entries.has(blockId);
		},

		canWrite(blockId: string): boolean {
			if (selfBlockId && blockId === selfBlockId) return false;
			const entry = entries.get(blockId);
			return Boolean(entry && entry.writable);
		},

		canClose(blockId: string): boolean {
			if (selfBlockId && blockId === selfBlockId) return false;
			const entry = entries.get(blockId);
			return Boolean(entry && entry.role === "owned");
		},

		recordExit(blockId: string, exit: PaneExitInfo): PaneEventRecord | null {
			const prev = entries.get(blockId);
			if (!prev) return null;
			const detail = exit.error ? ` (${exit.error})` : "";
			const event: PaneEventRecord = {
				at: exit.at,
				kind: "exited",
				summary: `${prev.label} [${shortBlockId(blockId)}] exited with exit ${exit.exitCode}${detail}`,
			};
			entries.set(blockId, {
				...prev,
				state: "exited",
				lastExit: exit,
				unreadEvents: appendBoundedEvent(prev.unreadEvents, event),
			});
			return event;
		},

		recordForeground(
			blockId: string,
			foreground: PaneForegroundInfo | null,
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
			status: PaneProgramStatusInfo | null,
			at: number,
		): PaneEventRecord | null {
			const prev = entries.get(blockId);
			if (!prev) return null;
			const prevState = prev.programStatus?.state;
			let event: PaneEventRecord | null = null;
			if (
				status &&
				(status.state === "failed" || status.state === "blocked") &&
				prevState !== status.state
			) {
				const msgSuffix = status.message ? `: ${status.message}` : "";
				event = {
					at,
					kind: "status_changed",
					summary: `${prev.label} [${shortBlockId(blockId)}] status=${status.state}${msgSuffix}`,
				};
			}
			entries.set(blockId, {
				...prev,
				programStatus: status,
				unreadEvents: event ? appendBoundedEvent(prev.unreadEvents, event) : prev.unreadEvents,
			});
			return event;
		},

		recordPorts(blockId: string, ports: readonly PanePortInfo[]): void {
			const prev = entries.get(blockId);
			if (!prev) return;
			entries.set(blockId, { ...prev, ports: [...ports] });
		},

		drainUnreadEvents(): readonly DrainedPaneEvent[] {
			const drained: DrainedPaneEvent[] = [];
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
				if (entry.state === "closed") continue;
				panes.push({
					blockId: entry.blockId,
					label: entry.label,
					role: entry.role,
					writable: entry.writable,
					wakeOnFail: entry.wakeOnFail,
					placement: entry.placement,
					...(entry.command ? { command: [...entry.command] } : {}),
					...(entry.cwd ? { cwd: entry.cwd } : {}),
					createdAt: entry.createdAt,
				});
			}
			return { version: 1, sessionId, panes };
		},

		reconcileFromPersisted(
			persisted: PersistedPanesEntryV1,
			liveBlocks: readonly RexBlockInfo[],
		): ReconcileResult {
			const liveMap = new Map<string, RexBlockInfo>(liveBlocks.map((b) => [b.blockId, b]));
			entries.clear();
			const restored: string[] = [];
			const pruned: string[] = [];

			for (const item of persisted.panes) {
				if (selfBlockId && item.blockId === selfBlockId) {
					pruned.push(item.blockId);
					continue;
				}
				const live = liveMap.get(item.blockId);
				if (!live) {
					pruned.push(item.blockId);
					continue;
				}
				entries.set(item.blockId, {
					blockId: item.blockId,
					label: live.label || item.label || shortBlockId(item.blockId),
					role: item.role,
					writable: item.role === "owned" ? true : item.writable,
					wakeOnFail: item.wakeOnFail,
					placement: item.placement,
					...(item.command ? { command: [...item.command] } : {}),
					...(item.cwd ? { cwd: item.cwd } : {}),
					createdAt: item.createdAt,
					state: "running",
					ports: [],
					unreadEvents: [],
				});
				restored.push(item.blockId);
			}
			return { restored, pruned };
		},
	};
}

const VALID_PLACEMENTS: ReadonlySet<string> = new Set([
	"split-right",
	"split-below",
	"split-left",
	"split-above",
	"window",
	"float",
	"existing",
]);

function parsePersistedPaneItem(raw: unknown): PersistedPaneItemV1 | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.blockId !== "string" || rec.blockId.length === 0) return null;
	if (rec.role !== "owned" && rec.role !== "watched") return null;
	const placement =
		typeof rec.placement === "string" && VALID_PLACEMENTS.has(rec.placement)
			? (rec.placement as PanePlacement)
			: "existing";
	return {
		blockId: rec.blockId,
		label: typeof rec.label === "string" ? rec.label : shortBlockId(rec.blockId),
		role: rec.role,
		writable: rec.role === "owned" ? true : rec.writable === true,
		wakeOnFail: rec.wakeOnFail === true,
		placement,
		...(Array.isArray(rec.command) ? { command: rec.command.map(String) } : {}),
		...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
		createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
	};
}

export function extractLatestPersistedPanes(
	entries: readonly unknown[],
	sessionId?: string,
): PersistedPanesEntryV1 | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const raw = entries[i];
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const rec = raw as Record<string, unknown>;
		if (rec.customType !== PANES_ENTRY_TYPE) continue;
		const data = rec.data;
		if (!data || typeof data !== "object" || Array.isArray(data)) continue;
		const payload = data as Record<string, unknown>;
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
