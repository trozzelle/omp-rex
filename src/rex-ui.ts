import type { AgentRadarEntry } from "./rex-agents.ts";
import { shortBlockId, type PaneEntry, type PaneRole } from "./pane-registry.ts";
import type { WatcherStatus } from "./pane-watcher.ts";
import { formatProgramState, formatStatusDetail, normalizeProgramState } from "./program-status.ts";
import type { RexBlockInfo } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export interface RexUiTheme {
	fg?(color: string, text: string): string;
}

export interface RexUiComponent {
	render(width: number): string[];
	invalidate(): void;
}

export interface PaneEventCardDetails {
	readonly blockId: string;
	readonly label: string;
	readonly role: PaneRole;
	readonly reason: string;
	readonly tail?: string;
	readonly truncated?: boolean;
}

export interface PickerItem {
	readonly id: string;
	readonly label: string;
	/** The Rex host of a pane tracked on one; absent for blocks of the local server. A block ID names a pane only together with its host. */
	readonly host?: string;
}

const MAX_LABEL_CHARS = 64;
const MAX_REASON_CHARS = 160;
const MAX_DETAIL_CHARS = 80;
const MAX_CARD_TAIL_LINES = 40;
const TAIL_INDENT = "  ";
const EXPAND_HINT = "(expand for output tail)";
const DEFAULT_CARD_WIDTH = 80;

function paint(theme: RexUiTheme | undefined, color: string, text: string): string {
	return theme?.fg ? theme.fg(color, text) : text;
}

function programState(entry: PaneEntry) {
	return entry.programStatus ? normalizeProgramState(entry.programStatus.state) : "unknown";
}

function isErrored(entry: PaneEntry): boolean {
	return (
		programState(entry) === "error" ||
		(entry.state === "exited" && (entry.lastExit?.exitCode ?? 0) !== 0)
	);
}

export function formatRexStatusBar(
	entries: readonly PaneEntry[],
	watcherStatus: WatcherStatus,
	theme?: RexUiTheme,
): string | undefined {
	if (entries.length === 0) return undefined;
	const total = entries.length;
	let blocked = 0;
	let errored = 0;
	let working = 0;
	for (const entry of entries) {
		const state = programState(entry);
		if (state === "blocked") blocked++;
		if (isErrored(entry)) errored++;
		if (state === "working") working++;
	}
	const base = `rex: ${total} ${total === 1 ? "pane" : "panes"}`;
	if (blocked > 0) return paint(theme, "warning", `${base} · ${blocked} blocked!`);
	if (errored > 0) {
		return paint(theme, "error", `${base} · ${errored} ${errored === 1 ? "error" : "errors"}`);
	}
	if (working > 0) return paint(theme, "accent", `${base} · ${working} working`);
	if (watcherStatus === "reconnecting") return paint(theme, "warning", `${base} (reconnecting)`);
	return paint(theme, "dim", base);
}

function clip(text: string, width: number): string {
	const chars = Array.from(text);
	if (chars.length <= width) return text;
	return width <= 1 ? chars.slice(0, width).join("") : `${chars.slice(0, width - 1).join("")}…`;
}

function isCardDetails(value: unknown): value is Record<string, unknown> & {
	readonly blockId: string;
	readonly label: string;
	readonly reason: string;
} {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.blockId === "string" && typeof v.label === "string" && typeof v.reason === "string"
	);
}

export function renderPaneEventCard(
	details: unknown,
	expanded: boolean,
	theme?: RexUiTheme,
): RexUiComponent | undefined {
	if (!isCardDetails(details)) return undefined;
	const blockId = sanitizeSingleLine(details.blockId, MAX_DETAIL_CHARS);
	const shortId = shortBlockId(blockId);
	const label = sanitizeSingleLine(details.label, MAX_LABEL_CHARS) || shortId;
	const reason = sanitizeSingleLine(details.reason, MAX_REASON_CHARS);
	const roleLabel = details.role === "owned" ? "companion pane" : "watched pane";
	const rawTail = typeof details.tail === "string" ? details.tail : "";
	const tailLines = rawTail
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n")
		.split("\n")
		.map((line) => sanitizeSingleLine(line, 1000));
	while (tailLines.length > 0 && tailLines[tailLines.length - 1] === "") tailLines.pop();
	while (tailLines.length > 0 && tailLines[0] === "") tailLines.shift();
	const shownTail = tailLines.slice(-MAX_CARD_TAIL_LINES);
	const hasTail = shownTail.length > 0;
	const truncated = details.truncated === true;
	const header = `⚠ Rex ${roleLabel} "${label}" [${shortId}] ${reason}`.trimEnd();

	return {
		invalidate() {},
		render(width: number): string[] {
			const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : DEFAULT_CARD_WIDTH;
			if (!expanded) {
				const hint = hasTail ? ` ${EXPAND_HINT}` : "";
				const clipped = clip(`${header}${hint}`, w);
				const clippedChars = Array.from(clipped);
				const headerPart = clippedChars.slice(0, Array.from(header).length).join("");
				const hintPart = clippedChars.slice(Array.from(header).length).join("");
				return [
					paint(theme, "warning", headerPart) + (hintPart ? paint(theme, "dim", hintPart) : ""),
				];
			}
			const headerText = hasTail && truncated ? `${header} (output truncated)` : header;
			const lines = [paint(theme, "warning", clip(headerText, w))];
			for (const line of shownTail) {
				lines.push(paint(theme, "toolOutput", clip(`${TAIL_INDENT}${line}`, w)));
			}
			return lines;
		},
	};
}

function displayLabel(label: string, blockId: string): string {
	return sanitizeSingleLine(label, MAX_LABEL_CHARS) || shortBlockId(blockId);
}

type LabelAllocator = (label: string, blockId: string) => string;

/** Ensures every picker label is unique so a selected label maps back to exactly one block. */
function createLabelAllocator(): LabelAllocator {
	const used = new Set<string>();
	return (label, blockId) => {
		let candidate = label;
		if (used.has(candidate)) {
			candidate = `${label} (${sanitizeSingleLine(blockId, MAX_DETAIL_CHARS)})`;
		}
		for (let n = 2; used.has(candidate); n++) {
			candidate = `${label} (${sanitizeSingleLine(blockId, MAX_DETAIL_CHARS)} #${n})`;
		}
		used.add(candidate);
		return candidate;
	};
}

function paneRank(entry: PaneEntry): number {
	if (programState(entry) === "blocked") return 0;
	if (isErrored(entry)) return 1;
	if (programState(entry) === "working") return 2;
	return 3;
}

function paneRoleTag(entry: PaneEntry): string {
	return entry.role === "owned" && entry.workerMode ? `worker:${entry.workerMode}` : entry.role;
}

function paneStateText(entry: PaneEntry): string {
	if (entry.programStatus) {
		const detail = formatStatusDetail(entry.programStatus);
		return `${formatProgramState(entry.programStatus)}${detail ? `: ${detail}` : ""}`;
	}
	if (entry.state === "exited") {
		return entry.lastExit ? `exited(${entry.lastExit.exitCode})` : "exited";
	}
	return entry.foreground ? `running: ${sanitizeSingleLine(entry.foreground.name, 32)}` : "running";
}

function trackedPaneLabel(entry: PaneEntry): string {
	const name = displayLabel(entry.label, entry.blockId);
	return `${name} [${shortBlockId(entry.blockId)}] (${paneRoleTag(entry)}, ${paneStateText(entry)})`;
}

function siblingLabel(block: RexBlockInfo): string {
	const name = sanitizeSingleLine(block.label, MAX_LABEL_CHARS) || "(unlabeled)";
	return `${name} [${shortBlockId(block.blockId)}] (untracked)`;
}

function dedupeByBlockId<T extends { readonly blockId: string }>(items: readonly T[]): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		if (seen.has(item.blockId)) continue;
		seen.add(item.blockId);
		out.push(item);
	}
	return out;
}

function trackedPaneItem(entry: PaneEntry, unique: LabelAllocator): PickerItem {
	return {
		id: entry.blockId,
		label: unique(trackedPaneLabel(entry), entry.blockId),
		...(entry.host !== undefined ? { host: entry.host } : {}),
	};
}

export function buildFocusPickerItems(
	tracked: readonly PaneEntry[],
	siblings: readonly RexBlockInfo[],
): PickerItem[] {
	const unique = createLabelAllocator();
	const ranked = [...dedupeByBlockId(tracked)].sort((a, b) => paneRank(a) - paneRank(b));
	// Siblings are blocks of the local session: only a pane tracked locally is one of them, not a remote pane that shares its ID.
	const trackedLocally = new Set(ranked.filter((e) => e.host === undefined).map((e) => e.blockId));
	const items: PickerItem[] = ranked.map((entry) => trackedPaneItem(entry, unique));
	for (const block of dedupeByBlockId(siblings)) {
		if (trackedLocally.has(block.blockId)) continue;
		items.push({ id: block.blockId, label: unique(siblingLabel(block), block.blockId) });
	}
	return items;
}

function agentLabel(agent: AgentRadarEntry): string {
	const state = formatProgramState(agent.status);
	const app =
		sanitizeSingleLine(agent.status.app ?? agent.status.owner?.name ?? "agent", 32) || "agent";
	const name = displayLabel(agent.label, agent.blockId);
	const meta: string[] = [state, app];
	const session = sanitizeSingleLine(agent.sessionLabel, 40);
	if (session) meta.push(`session ${session}`);
	const detail = formatStatusDetail(agent.status);
	return `${name} [${shortBlockId(agent.blockId)}] (${meta.join(", ")})${detail ? `: ${detail}` : ""}`;
}

export function buildServerFocusPickerItems(
	agents: readonly AgentRadarEntry[],
	tracked: readonly PaneEntry[],
): PickerItem[] {
	const unique = createLabelAllocator();
	const items: PickerItem[] = [];
	const seen = new Set<string>();
	for (const agent of agents) {
		if (seen.has(agent.blockId)) continue;
		seen.add(agent.blockId);
		items.push({ id: agent.blockId, label: unique(agentLabel(agent), agent.blockId) });
	}
	// A scanned agent is a block of the local server: it stands for the pane tracked locally under its ID, not for
	// a remote pane that shares it.
	const extra = dedupeByBlockId(tracked)
		.filter((entry) => entry.host !== undefined || !seen.has(entry.blockId))
		.sort((a, b) => paneRank(a) - paneRank(b));
	for (const entry of extra) {
		items.push(trackedPaneItem(entry, unique));
	}
	return items;
}

function watchedPaneLabel(entry: PaneEntry): string {
	const name = displayLabel(entry.label, entry.blockId);
	return `${name} [${shortBlockId(entry.blockId)}] (${paneRoleTag(entry)}, ${entry.writable ? "rw" : "ro"}${entry.wakeOnFail ? ", wake" : ""})`;
}

export function buildWatchPickerItems(
	untrackedSiblings: readonly RexBlockInfo[],
	watched: readonly PaneEntry[],
): PickerItem[] {
	const unique = createLabelAllocator();
	const siblings = dedupeByBlockId(untrackedSiblings);
	if (siblings.length > 0) {
		return siblings.map((block) => ({
			id: block.blockId,
			label: unique(siblingLabel(block), block.blockId),
		}));
	}
	return dedupeByBlockId(watched).map((entry) => ({
		id: entry.blockId,
		label: unique(watchedPaneLabel(entry), entry.blockId),
	}));
}

export function buildUnwatchPickerItems(watched: readonly PaneEntry[]): PickerItem[] {
	const unique = createLabelAllocator();
	return dedupeByBlockId(watched)
		.filter((entry) => entry.role === "watched")
		.map((entry) => ({ id: entry.blockId, label: unique(watchedPaneLabel(entry), entry.blockId) }));
}
