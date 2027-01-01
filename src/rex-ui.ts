import os from "node:os";
import type { OmpRexShortcutsConfig, PaneWidgetMode } from "./config.ts";
import type { AgentRadarEntry } from "./rex-agents.ts";
import { describeTerminalProgress, paneKey, shortBlockId, type PaneEntry, type PaneRole } from "./pane-registry.ts";
import type { WatcherStatus } from "./pane-watcher.ts";
import { formatProgramState, formatStatusDetail, normalizeProgramState } from "./program-status.ts";
import type { LayoutPreset } from "./rex-layout.ts";
import type { ManagedWorktreeStatus } from "./rex-worktrees.ts";
import { asRecord, type RexBlockInfo } from "./rex.ts";
import { sanitizeBodyLine, sanitizeSingleLine, stripUnpairedSurrogates } from "./text.ts";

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
	/** Optional Rex session ID on `host` (set for remote watch candidates so duplicate block IDs across sessions resolve unambiguously). */
	readonly sessionId?: string;
}

export interface RemoteWatchCandidate {
	readonly block: RexBlockInfo;
	readonly sessionId: string;
	readonly sessionLabel: string;
}
export interface AmbientRadarSummary {
	readonly otherBlocked: number;
	readonly otherErrored: number;
}

export interface ToolRenderOptions {
	readonly expanded?: boolean;
	readonly isPartial?: boolean;
	readonly spinnerFrame?: number;
}

export interface ToolResultLike {
	readonly content: readonly { readonly type: string; readonly text?: string }[];
	readonly details?: Record<string, unknown>;
	readonly isError?: boolean;
}

const MAX_LABEL_CHARS = 64;
const MAX_REASON_CHARS = 160;
const MAX_DETAIL_CHARS = 80;
const MAX_HOST_CHARS = 64;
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
		entry.progress?.state === "error" ||
		(entry.state === "exited" && (entry.lastExit?.exitCode ?? 0) !== 0)
	);
}

export function formatRexStatusBar(
	entries: readonly PaneEntry[],
	watcherStatus: WatcherStatus,
	theme?: RexUiTheme,
	ambient?: AmbientRadarSummary,
): string | undefined {
	const otherBlocked = Math.max(0, Math.trunc(ambient?.otherBlocked ?? 0));
	const otherErrored = Math.max(0, Math.trunc(ambient?.otherErrored ?? 0));
	if (entries.length === 0) {
		if (otherBlocked > 0) return paint(theme, "warning", `rex: ${otherBlocked} other blocked!`);
		if (otherErrored > 0) {
			return paint(
				theme,
				"error",
				`rex: ${otherErrored} other ${otherErrored === 1 ? "error" : "errors"}`,
			);
		}
		return undefined;
	}
	const total = entries.length;
	let blocked = 0;
	let errored = 0;
	let working = 0;
	const workingPercents: number[] = [];
	let determinateSet = 0;
	let busy = 0;
	let paused = 0;
	for (const entry of entries) {
		const state = programState(entry);
		if (state === "blocked") blocked++;
		if (isErrored(entry)) errored++;
		const progress = entry.progress;
		if (state === "working") {
			working++;
			const pct =
				entry.programStatus?.progress ?? (progress?.state === "set" ? progress.progress : undefined);
			if (pct !== undefined) workingPercents.push(pct);
		} else if (progress?.state === "set") {
			busy++;
			if (progress.progress !== undefined) {
				determinateSet++;
				workingPercents.push(progress.progress);
			}
		} else if (progress?.state === "indeterminate") {
			busy++;
		} else if (progress?.state === "pause") {
			paused++;
		}
	}
	const base = `rex: ${total} ${total === 1 ? "pane" : "panes"}`;
	if (blocked > 0) {
		const suffix = otherBlocked > 0 ? ` (+${otherBlocked} other)` : "";
		return paint(theme, "warning", `${base} · ${blocked} blocked!${suffix}`);
	}
	if (otherBlocked > 0) {
		const errPrefix =
			errored > 0 ? ` · ${errored} ${errored === 1 ? "error" : "errors"}` : "";
		return paint(theme, "warning", `${base}${errPrefix} · ${otherBlocked} other blocked!`);
	}
	if (errored > 0) {
		const suffix = otherErrored > 0 ? ` (+${otherErrored} other)` : "";
		return paint(theme, "error", `${base} · ${errored} ${errored === 1 ? "error" : "errors"}${suffix}`);
	}
	if (otherErrored > 0) {
		return paint(
			theme,
			"error",
			`${base} · ${otherErrored} other ${otherErrored === 1 ? "error" : "errors"}`,
		);
	}
	if (working > 0) {
		const pct = workingPercents.length === 1 ? ` (${workingPercents[0]}%)` : "";
		return paint(theme, "accent", `${base} · ${working} working${pct}`);
	}
	if (busy > 0) {
		const text = busy === 1 && determinateSet === 1 ? `${workingPercents[0]}%` : `${busy} busy`;
		return paint(theme, "accent", `${base} · ${text}`);
	}
	if (paused > 0) return paint(theme, "dim", `${base} · ${paused} paused`);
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

function safeShortBlockId(blockId: string): string {
	const clean = sanitizeSingleLine(blockId, MAX_DETAIL_CHARS);
	return (clean ? sanitizeSingleLine(shortBlockId(clean), 32) : "") || "pane";
}

function displayLabel(label: string, blockId: string): string {
	return sanitizeSingleLine(label, MAX_LABEL_CHARS) || safeShortBlockId(blockId);
}

type LabelAllocator = (label: string, blockId: string) => string;

/** Ensures every picker label is unique so a selected label maps back to exactly one block. */
function createLabelAllocator(): LabelAllocator {
	const used = new Set<string>();
	return (label, blockId) => {
		const safeId = sanitizeSingleLine(blockId, MAX_DETAIL_CHARS) || "pane";
		let candidate = label;
		if (used.has(candidate)) {
			candidate = `${label} (${safeId})`;
		}
		for (let n = 2; used.has(candidate); n++) {
			candidate = `${label} (${safeId} #${n})`;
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
	const running = entry.foreground ? `running: ${sanitizeSingleLine(entry.foreground.name, 32)}` : "running";
	return entry.progress ? `${running} (${describeTerminalProgress(entry.progress)})` : running;
}

function trackedPaneLabel(entry: PaneEntry): string {
	const name = displayLabel(entry.label, entry.blockId);
	const where = entry.host !== undefined ? `, host: ${sanitizeSingleLine(entry.host, MAX_HOST_CHARS)}` : "";
	return `${name} [${safeShortBlockId(entry.blockId)}] (${paneRoleTag(entry)}, ${paneStateText(entry)}${where})`;
}

function siblingLabel(block: RexBlockInfo): string {
	const name = sanitizeSingleLine(block.label, MAX_LABEL_CHARS) || "(unlabeled)";
	return `${name} [${safeShortBlockId(block.blockId)}] (untracked)`;
}

/** Keeps the first of the items that name one pane: a block ID is only unique within one Rex host. */
function dedupeByPane<T extends { readonly blockId: string; readonly host?: string }>(items: readonly T[]): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		const key = paneKey(item.blockId, item.host);
		if (seen.has(key)) continue;
		seen.add(key);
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
	const ranked = [...dedupeByPane(tracked)].sort((a, b) => paneRank(a) - paneRank(b));
	// Siblings are blocks of the local session: only a pane tracked locally is one of them, not a remote pane that shares its ID.
	const trackedLocally = new Set(ranked.filter((e) => e.host === undefined).map((e) => e.blockId));
	const items: PickerItem[] = ranked.map((entry) => trackedPaneItem(entry, unique));
	for (const block of dedupeByPane(siblings)) {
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
	if (normalizeProgramState(agent.status.state) !== agent.state) {
		const urgentChild = (agent.children ?? []).find((c) => normalizeProgramState(c.state) === agent.state);
		meta.push(`child ${urgentChild ? formatProgramState(urgentChild) : agent.state}`);
	}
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
	const extra = dedupeByPane(tracked)
		.filter((entry) => entry.host !== undefined || !seen.has(entry.blockId))
		.sort((a, b) => paneRank(a) - paneRank(b));
	for (const entry of extra) {
		items.push(trackedPaneItem(entry, unique));
	}
	return items;
}

function watchedPaneLabel(entry: PaneEntry): string {
	const name = displayLabel(entry.label, entry.blockId);
	const where = entry.host !== undefined ? `, host: ${sanitizeSingleLine(entry.host, MAX_HOST_CHARS)}` : "";
	return `${name} [${shortBlockId(entry.blockId)}] (${paneRoleTag(entry)}, ${entry.writable ? "rw" : "ro"}${entry.wakeOnFail ? ", wake" : ""}${where})`;
}

function watchedPaneItem(entry: PaneEntry, unique: LabelAllocator): PickerItem {
	return {
		id: entry.blockId,
		label: unique(watchedPaneLabel(entry), entry.blockId),
		...(entry.host !== undefined ? { host: entry.host } : {}),
	};
}

export function buildWatchPickerItems(
	untrackedSiblings: readonly RexBlockInfo[],
	watched: readonly PaneEntry[],
): PickerItem[] {
	const unique = createLabelAllocator();
	const siblings = dedupeByPane(untrackedSiblings);
	if (siblings.length > 0) {
		return siblings.map((block) => ({
			id: block.blockId,
			label: unique(siblingLabel(block), block.blockId),
		}));
	}
	return dedupeByPane(watched).map((entry) => watchedPaneItem(entry, unique));
}

function remoteCandidateLabel(
	candidate: RemoteWatchCandidate,
	host: string,
	showSession: boolean,
): string {
	const name = sanitizeSingleLine(candidate.block.label, MAX_LABEL_CHARS) || "(unlabeled)";
	const meta: string[] = ["untracked"];
	if (showSession) {
		const session =
			sanitizeSingleLine(candidate.sessionLabel, 40) || sanitizeSingleLine(candidate.sessionId, 40);
		meta.push(`session ${session}`);
	}
	meta.push(`host: ${sanitizeSingleLine(host, MAX_HOST_CHARS)}`);
	return `${name} [${shortBlockId(candidate.block.blockId)}] (${meta.join(", ")})`;
}

export function buildRemoteWatchPickerItems(
	host: string,
	untracked: readonly RemoteWatchCandidate[],
	watched: readonly PaneEntry[],
	showSession: boolean,
): PickerItem[] {
	const unique = createLabelAllocator();
	if (untracked.length > 0) {
		const seen = new Set<string>();
		const items: PickerItem[] = [];
		for (const candidate of untracked) {
			const key = `${candidate.sessionId}\0${candidate.block.blockId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			items.push({
				id: candidate.block.blockId,
				label: unique(remoteCandidateLabel(candidate, host, showSession), candidate.block.blockId),
				host,
				sessionId: candidate.sessionId,
			});
		}
		return items;
	}
	return dedupeByPane(watched).map((entry) => ({
		...watchedPaneItem(entry, unique),
		...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
	}));
}
export function buildUnwatchPickerItems(watched: readonly PaneEntry[]): PickerItem[] {
	const unique = createLabelAllocator();
	return dedupeByPane(watched)
		.filter((entry) => entry.role === "watched")
		.map((entry) => watchedPaneItem(entry, unique));
}

const MAX_PICKER_PRESET_PANES = 8;

/** One picker item per project layout preset, e.g. `dev (3 panes: api, web, tests) — API server`; the id is the preset name. */
export function buildLayoutPresetPickerItems(presets: readonly LayoutPreset[]): PickerItem[] {
	const unique = createLabelAllocator();
	return presets.map((preset) => {
		const name = sanitizeSingleLine(preset.name, MAX_LABEL_CHARS);
		const shown = preset.paneLabels
			.slice(0, MAX_PICKER_PRESET_PANES)
			.map((label) => sanitizeSingleLine(label, MAX_LABEL_CHARS));
		const hidden = preset.paneLabels.length - shown.length;
		if (hidden > 0) shown.push(`+${hidden} more`);
		const description = preset.description ? sanitizeSingleLine(preset.description, MAX_REASON_CHARS) : "";
		const noun = preset.paneCount === 1 ? "pane" : "panes";
		const label = `${name} (${preset.paneCount} ${noun}: ${shown.join(", ")})${description ? ` — ${description}` : ""}`;
		return { id: preset.name, label: unique(label, name) };
	});
}

const MAX_RESULT_BODY_LINES = 60;
const MAX_LINE_CHARS = 1000;
const MAX_COMMAND_CHARS = 80;
const MAX_TARGET_PREVIEW_CHARS = 64;
const MAX_ENDPOINT_CHARS = 80;

function cleanOptional(value: unknown, maxChars = MAX_DETAIL_CHARS): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = sanitizeSingleLine(value, maxChars);
	return cleaned.length > 0 ? cleaned : undefined;
}

function cleanStringList(value: unknown, maxItems: number, maxItemChars: number): string[] {
	if (!Array.isArray(value)) return [];
	const items: string[] = [];
	for (const entry of value) {
		if (items.length >= maxItems) break;
		const cleaned = cleanOptional(entry, maxItemChars);
		if (cleaned) items.push(cleaned);
	}
	return items;
}

function cleanSpecsList(value: unknown): string | undefined {
	if (typeof value === "string") return cleanOptional(value, MAX_ENDPOINT_CHARS);
	const items = cleanStringList(value, 6, MAX_ENDPOINT_CHARS);
	return items.length > 0 ? sanitizeSingleLine(items.join(","), MAX_ENDPOINT_CHARS) : undefined;
}

function joinCommand(value: unknown): string | undefined {
	if (!Array.isArray(value)) return undefined;
	const parts: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const cleaned = sanitizeSingleLine(entry, MAX_COMMAND_CHARS);
		if (cleaned) parts.push(cleaned);
	}
	if (parts.length === 0) return undefined;
	return sanitizeSingleLine(parts.join(" "), MAX_COMMAND_CHARS);
}

function finiteInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function lineNoun(count: number): string {
	return count === 1 ? "line" : "lines";
}

function renderTwoToneLine(
	head: string,
	headColor: string,
	tail: string,
	tailColor: string,
	width: number,
	theme?: RexUiTheme,
): string {
	const clipped = clip(`${head}${tail}`, width);
	const clippedChars = Array.from(clipped);
	const headLen = Array.from(head).length;
	const headPart = clippedChars.slice(0, headLen).join("");
	const tailPart = clippedChars.slice(headLen).join("");
	return paint(theme, headColor, headPart) + (tailPart ? paint(theme, tailColor, tailPart) : "");
}

function makeLineComponent(renderFn: (width: number) => string[]): RexUiComponent {
	return {
		invalidate() {},
		render(width: number): string[] {
			const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : DEFAULT_CARD_WIDTH;
			return renderFn(w);
		},
	};
}

function makeCallComponent(
	toolName: string,
	action: string,
	tailParts: readonly string[],
	theme?: RexUiTheme,
): RexUiComponent {
	const head = `${toolName} ${action}`;
	const tail = tailParts.length > 0 ? ` ${tailParts.join(" ")}` : "";
	return makeLineComponent((w) => [renderTwoToneLine(head, "accent", tail, "dim", w, theme)]);
}

function formatWaitCondition(rec: Record<string, unknown>): string | undefined {
	const port = finiteInt(rec.port);
	if (port !== undefined) return `(port ${port})`;
	const pattern = cleanOptional(rec.pattern, 48);
	if (pattern) return `(pattern "${pattern}")`;
	const waitFor = cleanOptional(rec.waitFor, 24);
	return waitFor ? `(${waitFor})` : undefined;
}

function formatPaneReadHint(rec: Record<string, unknown>): string | undefined {
	const hints: string[] = [];
	if (rec.sinceLastRead === true) hints.push("sinceLastRead");
	const lines = finiteInt(rec.lines);
	if (lines !== undefined) hints.push(`${lines} ${lineNoun(lines)}`);
	return hints.length > 0 ? `(${hints.join(", ")})` : undefined;
}

function formatPaneSendHint(rec: Record<string, unknown>): string | undefined {
	const hints: string[] = [];
	if (typeof rec.text === "string" && rec.text.length > 0) hints.push("text");
	const keyCount = Array.isArray(rec.keys)
		? rec.keys.filter((k) => typeof k === "string" && k.length > 0).length
		: 0;
	if (keyCount > 0) hints.push(`${keyCount} ${keyCount === 1 ? "key" : "keys"}`);
	return hints.length > 0 ? `(${hints.join(", ")})` : undefined;
}

/** Renders a concise, single-line summary for a `rex_pane` tool call. */
export function renderRexPaneCall(
	args: unknown,
	_options: ToolRenderOptions | undefined,
	theme?: RexUiTheme,
): RexUiComponent | undefined {
	const rec = asRecord(args);
	if (!rec || typeof rec.action !== "string") return undefined;
	const action = sanitizeSingleLine(rec.action, 32);
	if (!action) return undefined;

	const host = cleanOptional(rec.host, MAX_HOST_CHARS);
	const hostTag = host ? `@${host}` : undefined;
	const label = cleanOptional(rec.label, MAX_LABEL_CHARS);
	const placement = cleanOptional(rec.placement, 24);
	const target = cleanOptional(rec.target, MAX_TARGET_PREVIEW_CHARS);
	const parts: string[] = [];

	switch (action) {
		case "spawn": {
			if (label) parts.push(`"${label}"`);
			if (placement) parts.push(`[${placement}]`);
			if (hostTag) parts.push(hostTag);
			const cmd = joinCommand(rec.command);
			if (cmd) parts.push(`· ${cmd}`);
			if (rec.wait === true) parts.push("(wait)");
			break;
		}
		case "worker": {
			if (label) parts.push(`"${label}"`);
			const mode = cleanOptional(rec.mode, 24);
			if (mode) parts.push(`(${mode})`);
			if (placement) parts.push(`[${placement}]`);
			if (rec.worktree === true) {
				parts.push("wt");
			} else if (typeof rec.worktree === "string") {
				const wtName = cleanOptional(rec.worktree, MAX_DETAIL_CHARS);
				if (wtName) parts.push(`wt:${wtName}`);
			}
			if (hostTag) parts.push(hostTag);
			if (rec.wait === true) parts.push("(wait)");
			break;
		}
		case "handoff": {
			if (label) parts.push(`"${label}"`);
			parts.push("[float]");
			if (hostTag) parts.push(hostTag);
			const cmd = joinCommand(rec.command);
			if (cmd) parts.push(`· ${cmd}`);
			break;
		}
		case "wait": {
			if (target) {
				parts.push(target);
			} else {
				const targets = cleanStringList(rec.targets, 8, MAX_TARGET_PREVIEW_CHARS);
				if (targets.length > 0) parts.push(`[${sanitizeSingleLine(targets.join(", "), MAX_TARGET_PREVIEW_CHARS)}]`);
			}
			if (hostTag) parts.push(hostTag);
			const condition = formatWaitCondition(rec);
			if (condition) parts.push(condition);
			break;
		}
		case "read":
		case "send":
		case "inspect":
		case "reset":
		case "clipboard":
		case "close": {
			if (target) parts.push(target);
			if (hostTag) parts.push(hostTag);
			if (action === "read") {
				const hint = formatPaneReadHint(rec);
				if (hint) parts.push(hint);
			} else if (action === "send") {
				const hint = formatPaneSendHint(rec);
				if (hint) parts.push(hint);
			} else if (action === "clipboard") {
				const clipboardId = finiteInt(rec.clipboardId);
				if (clipboardId !== undefined && clipboardId > 0) parts.push(`(id ${clipboardId})`);
			}
			break;
		}
		case "layout": {
			const op = cleanOptional(rec.op, 24);
			if (op) parts.push(op);
			const anchor = cleanOptional(rec.anchor, MAX_TARGET_PREVIEW_CHARS);
			if (target && anchor) parts.push(`${target} -> ${anchor}`);
			else if (target) parts.push(target);
			else if (anchor) parts.push(anchor);
			if (hostTag) parts.push(hostTag);
			break;
		}
		case "agents":
		case "list": {
			if (action === "agents") {
				const scope = cleanOptional(rec.scope, 24);
				const state = cleanOptional(rec.state, 24);
				if (scope) parts.push(scope);
				if (state) parts.push(state);
			}
			if (hostTag) parts.push(hostTag);
			break;
		}
		default: {
			if (target) parts.push(target);
			if (hostTag) parts.push(hostTag);
			break;
		}
	}

	return makeCallComponent("rex_pane", action, parts, theme);
}

/** Renders a concise, single-line summary for a `rex_remote` tool call. */
export function renderRexRemoteCall(
	args: unknown,
	_options: ToolRenderOptions | undefined,
	theme?: RexUiTheme,
): RexUiComponent | undefined {
	const rec = asRecord(args);
	if (!rec || typeof rec.action !== "string") return undefined;
	const action = sanitizeSingleLine(rec.action, 32);
	if (!action) return undefined;

	const host = cleanOptional(rec.host, MAX_HOST_CHARS);
	const hostTag = host ? `@${host}` : undefined;
	const parts: string[] = [];

	switch (action) {
		case "hosts": {
			if (rec.check === true) parts.push("--check");
			if (hostTag) parts.push(hostTag);
			break;
		}
		case "open": {
			const url = cleanOptional(rec.url, MAX_ENDPOINT_CHARS);
			const filePath = cleanOptional(rec.path, MAX_ENDPOINT_CHARS);
			const target = cleanOptional(rec.target, MAX_TARGET_PREVIEW_CHARS);
			const port = finiteInt(rec.port);
			if (url) parts.push(url);
			else if (filePath) parts.push(filePath);
			else if (target) parts.push(port !== undefined ? `${target}:${port}` : target);
			else if (port !== undefined) parts.push(`:${port}`);
			if (hostTag) parts.push(hostTag);
			break;
		}
		case "forward": {
			const op = cleanOptional(rec.op, 24);
			if (op) parts.push(op);
			if (hostTag) parts.push(hostTag);
			const local = cleanSpecsList(rec.local);
			if (local) parts.push(`-L ${local}`);
			const remote = cleanSpecsList(rec.remote);
			if (remote) parts.push(`-R ${remote}`);
			const target = cleanOptional(rec.target, MAX_TARGET_PREVIEW_CHARS);
			const port = finiteInt(rec.port);
			if (target) parts.push(port !== undefined ? `${target}:${port}` : target);
			else if (port !== undefined) parts.push(`:${port}`);
			const forwardId = cleanOptional(rec.forwardId, MAX_TARGET_PREVIEW_CHARS);
			if (forwardId) parts.push(forwardId);
			if (rec.all === true) parts.push("--all");
			if (rec.orphaned === true) parts.push("--orphaned");
			break;
		}
		case "cp": {
			const direction = cleanOptional(rec.direction, 24);
			if (direction) parts.push(direction);
			if (hostTag) parts.push(hostTag);
			if (rec.recursive === true) parts.push("-r");
			const source = cleanOptional(rec.source, MAX_ENDPOINT_CHARS);
			const destination = cleanOptional(rec.destination, MAX_ENDPOINT_CHARS);
			if (source && destination) parts.push(`${source} -> ${destination}`);
			else if (source) parts.push(source);
			else if (destination) parts.push(`-> ${destination}`);
			break;
		}
		default: {
			if (hostTag) parts.push(hostTag);
			break;
		}
	}

	return makeCallComponent("rex_remote", action, parts, theme);
}

function extractFirstText(result: ToolResultLike): string {
	for (const item of result.content) {
		if (item && item.type === "text" && typeof item.text === "string") {
			return item.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		}
	}
	return "";
}

function resolveResultStatus(
	result: ToolResultLike,
	details: Record<string, unknown> | null,
): { readonly glyph: string; readonly color: string } {
	const outcome = details?.outcome;
	const failedExit = outcome === "exited" && typeof details?.exitCode === "number" && details.exitCode !== 0;
	const faninResults = Array.isArray(details?.results) ? details.results : [];
	let faninFailed = typeof details?.failedCount === "number" && details.failedCount > 0;
	let faninWarn = details?.timedOut === true || (typeof details?.timedOutCount === "number" && details.timedOutCount > 0);
	for (const rawItem of faninResults) {
		const item = asRecord(rawItem);
		if (!item) continue;
		const itemOutcome = item.outcome;
		if (
			itemOutcome === "error" ||
			itemOutcome === "status_error" ||
			(itemOutcome === "exited" && typeof item.exitCode === "number" && item.exitCode !== 0)
		) {
			faninFailed = true;
		} else if (
			itemOutcome === "timed_out" ||
			itemOutcome === "status_blocked" ||
			itemOutcome === "status_idle"
		) {
			faninWarn = true;
		}
	}
	if (result.isError === true || outcome === "error" || outcome === "status_error" || failedExit || faninFailed) {
		return { glyph: "✗", color: "error" };
	}
	if (outcome === "timed_out" || outcome === "status_blocked" || outcome === "status_idle" || faninWarn) {
		return { glyph: "⚠", color: "warning" };
	}
	return { glyph: "✓", color: "success" };
}

function resolveFallbackHeadline(toolName: string, args: unknown): string {
	const rec = asRecord(args);
	const action = rec ? cleanOptional(rec.action, 32) : undefined;
	return action ? `${toolName} ${action}` : "done";
}

function renderToolResult(
	toolName: string,
	result: ToolResultLike,
	options: ToolRenderOptions | undefined,
	theme?: RexUiTheme,
	args?: unknown,
): RexUiComponent | undefined {
	if (!result || typeof result !== "object" || !Array.isArray(result.content)) return undefined;
	const details = asRecord(result.details);
	const rawText = extractFirstText(result);
	const fallback = resolveFallbackHeadline(toolName, args);

	if (options?.isPartial === true || details?.progress === true) {
		const single = sanitizeSingleLine(rawText, MAX_LINE_CHARS) || fallback;
		return makeLineComponent((w) => [paint(theme, "accent", clip(single, w))]);
	}

	const rawLines = rawText.split("\n");
	let start = 0;
	while (start < rawLines.length && sanitizeSingleLine(rawLines[start]!, MAX_LINE_CHARS) === "") {
		start++;
	}
	let end = rawLines.length - 1;
	while (end >= start && sanitizeBodyLine(rawLines[end]!, MAX_LINE_CHARS) === "") {
		end--;
	}
	const headline = start <= end ? sanitizeSingleLine(rawLines[start]!, MAX_LINE_CHARS) || fallback : fallback;
	const bodyLines =
		start < end
			? rawLines.slice(start + 1, end + 1).map((line) => sanitizeBodyLine(line, MAX_LINE_CHARS))
			: [];
	const wtRecord = toolName === "rex_pane" ? asRecord(details?.worktree) : null;
	const wtBranch = wtRecord ? cleanOptional(wtRecord.branch, MAX_DETAIL_CHARS) : undefined;
	const wtSummary = wtBranch ? ` · wt:${wtBranch}` : "";
	const { glyph, color } = resolveResultStatus(result, details);
	const header = `${glyph} ${headline}${wtSummary}`;

	return makeLineComponent((w) => {
		if (!options?.expanded) {
			const hint =
				bodyLines.length > 0 ? ` (expand for ${bodyLines.length} ${lineNoun(bodyLines.length)})` : "";
			return [renderTwoToneLine(header, color, hint, "dim", w, theme)];
		}

		const rendered = [paint(theme, color, clip(header, w))];
		const shown = bodyLines.slice(0, MAX_RESULT_BODY_LINES);
		for (const line of shown) {
			rendered.push(paint(theme, "toolOutput", clip(`${TAIL_INDENT}${line}`, w)));
		}
		const hiddenCount = bodyLines.length - shown.length;
		if (hiddenCount > 0) {
			rendered.push(
				paint(theme, "dim", clip(`${TAIL_INDENT}… (+${hiddenCount} more ${lineNoun(hiddenCount)})`, w)),
			);
		}
		return rendered;
	});
}

/** Renders a collapsed/expanded/partial card for a `rex_pane` tool result. */
export function renderRexPaneResult(
	result: ToolResultLike,
	options: ToolRenderOptions | undefined,
	theme?: RexUiTheme,
	args?: unknown,
): RexUiComponent | undefined {
	return renderToolResult("rex_pane", result, options, theme, args);
}

/** Renders a collapsed/expanded/partial card for a `rex_remote` tool result. */
export function renderRexRemoteResult(
	result: ToolResultLike,
	options: ToolRenderOptions | undefined,
	theme?: RexUiTheme,
	args?: unknown,
): RexUiComponent | undefined {
	return renderToolResult("rex_remote", result, options, theme, args);
}

export const MAX_WIDGET_PANES = 5;
export const DEFAULT_PEEK_VIEWPORT_ROWS = 20;

export interface RexUiHostLike {
	requestRender(): void;
	size(): { readonly columns: number; readonly rows: number };
}

export interface InteractiveRexUiComponent extends RexUiComponent {
	handleInput(data: string): void;
	dispose(): void;
}

export interface PaneWidgetRenderOptions {
	readonly mode: PaneWidgetMode;
	readonly ambient?: AmbientRadarSummary;
	readonly shortcuts?: OmpRexShortcutsConfig;
}

interface ColoredSegment {
	readonly text: string;
	readonly color?: string;
}

const GRAPHEME_SEGMENTER: Intl.Segmenter | null =
	typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
		? new Intl.Segmenter(undefined, { granularity: "grapheme" })
		: null;
const ZERO_WIDTH_ONLY_RE = /^[\p{Mn}\p{Me}\p{Cf}\uFE00-\uFE0F\u200D]+$/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const REGIONAL_INDICATOR_RE = /^[\u{1F1E6}-\u{1F1FF}]/u;

function splitGraphemes(text: string): string[] {
	const safe = stripUnpairedSurrogates(text);
	if (!safe) return [];
	if (GRAPHEME_SEGMENTER) {
		const out: string[] = [];
		for (const part of GRAPHEME_SEGMENTER.segment(safe)) {
			if (part.segment) out.push(part.segment);
		}
		return out;
	}
	return Array.from(safe);
}

function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3040 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1b000 && cp <= 0x1b2ff) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

function graphemeCellWidth(grapheme: string): number {
	if (!grapheme || ZERO_WIDTH_ONLY_RE.test(grapheme)) return 0;
	if (REGIONAL_INDICATOR_RE.test(grapheme)) return 2;
	if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) && !grapheme.includes("\uFE0E")) return 2;
	for (const ch of grapheme) {
		if (ZERO_WIDTH_ONLY_RE.test(ch)) continue;
		const cp = ch.codePointAt(0);
		if (cp === undefined) return 0;
		return isWideCodePoint(cp) ? 2 : 1;
	}
	return 0;
}

/** Visible terminal cell width of plain (non-ANSI) text, accounting for graphemes and wide characters. */
export function displayCellWidth(text: string): number {
	let width = 0;
	for (const g of splitGraphemes(text)) {
		width += graphemeCellWidth(g);
	}
	return width;
}

/** Clips plain (non-ANSI) text on whole grapheme boundaries to at most `maxCells` terminal cells. */
export function clipCells(text: string, maxCells: number): string {
	const limit = Number.isFinite(maxCells) ? Math.max(0, Math.floor(maxCells)) : DEFAULT_CARD_WIDTH;
	if (limit <= 0) return "";
	const graphemes = splitGraphemes(text);
	let total = 0;
	for (const g of graphemes) total += graphemeCellWidth(g);
	if (total <= limit) return graphemes.join("");
	if (limit === 1) return "…";
	const budget = limit - 1;
	let used = 0;
	let out = "";
	for (const g of graphemes) {
		const w = graphemeCellWidth(g);
		if (used + w > budget) break;
		out += g;
		used += w;
	}
	return `${out}…`;
}

function renderColoredSegments(
	segments: readonly ColoredSegment[],
	width: number,
	theme?: RexUiTheme,
): string {
	const limit = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : DEFAULT_CARD_WIDTH;
	if (limit <= 0) return "";
	const merged: ColoredSegment[] = [];
	for (const seg of segments) {
		if (!seg.text) continue;
		const prev = merged[merged.length - 1];
		if (prev && prev.color === seg.color) {
			merged[merged.length - 1] = { text: `${prev.text}${seg.text}`, color: prev.color };
		} else {
			merged.push(seg);
		}
	}
	const segmented = merged.map((seg) => {
		const graphemes = splitGraphemes(seg.text);
		let cells = 0;
		for (const g of graphemes) cells += graphemeCellWidth(g);
		return { color: seg.color, graphemes, cells };
	});
	const totalCells = segmented.reduce((sum, s) => sum + s.cells, 0);
	if (totalCells <= limit) {
		return segmented
			.map((s) => {
				const text = s.graphemes.join("");
				return s.color ? paint(theme, s.color, text) : text;
			})
			.join("");
	}
	if (limit === 1) {
		const firstColor = segmented[0]?.color;
		return firstColor ? paint(theme, firstColor, "…") : "…";
	}
	const budget = limit - 1;
	let used = 0;
	let out = "";
	let lastColor: string | undefined;
	for (const seg of segmented) {
		let part = "";
		for (const g of seg.graphemes) {
			const w = graphemeCellWidth(g);
			if (used + w > budget) {
				if (part) {
					out += seg.color ? paint(theme, seg.color, part) : part;
					lastColor = seg.color;
				}
				const ellipsisColor = seg.color ?? lastColor;
				out += ellipsisColor ? paint(theme, ellipsisColor, "…") : "…";
				return out;
			}
			part += g;
			used += w;
		}
		if (part) {
			out += seg.color ? paint(theme, seg.color, part) : part;
			lastColor = seg.color;
		}
	}
	out += lastColor ? paint(theme, lastColor, "…") : "…";
	return out;
}

function nonNegativeInt(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function isProgressActive(entry: PaneEntry): boolean {
	return entry.progress?.state === "set" || entry.progress?.state === "indeterminate";
}

function widgetPaneRank(entry: PaneEntry): number {
	if (programState(entry) === "blocked") return 0;
	if (isErrored(entry)) return 1;
	if (programState(entry) === "working" || isProgressActive(entry)) return 2;
	return 3;
}

function widgetPaneGlyph(entry: PaneEntry): { readonly glyph: string; readonly color: string } {
	const rank = widgetPaneRank(entry);
	if (rank === 0) return { glyph: "!", color: "warning" };
	if (rank === 1) return { glyph: "✗", color: "error" };
	if (rank === 2) return { glyph: "●", color: "accent" };
	return { glyph: "○", color: "dim" };
}

function widgetPaneRowSegments(entry: PaneEntry): readonly ColoredSegment[] {
	const { glyph, color } = widgetPaneGlyph(entry);
	const cleanShortId = safeShortBlockId(entry.blockId);
	const name = displayLabel(entry.label, entry.blockId);
	const tags: string[] = [];
	if (entry.role === "owned" && entry.workerMode) {
		tags.push("worker");
	} else if (entry.role === "watched") {
		tags.push("watched");
	}
	if (entry.host !== undefined) {
		const cleanHost = sanitizeSingleLine(entry.host, MAX_HOST_CHARS);
		if (cleanHost) tags.push(`@${cleanHost}`);
	}
	const tagText = tags.length > 0 ? ` ${tags.join(" ")}` : "";
	const ports = entry.ports
		.filter((p) => Number.isFinite(p.port))
		.slice(0, 3)
		.map((p) => String(Math.trunc(p.port)));
	const portsText = ports.length > 0 ? ` · ports: ${ports.join(",")}` : "";
	return [
		{ text: `  ${glyph} ${name} [${cleanShortId}]${tagText}`, color },
		{ text: ` · ${paneStateText(entry)}${portsText}`, color: "dim" },
	];
}

function widgetFooterText(overflow: number, shortcuts?: OmpRexShortcutsConfig): string {
	const hints: string[] = [];
	if (shortcuts?.focus) {
		const focusKey = sanitizeSingleLine(shortcuts.focus, 32);
		if (focusKey) hints.push(`${focusKey} focus`);
	}
	hints.push("/rex peek <pane>");
	if (shortcuts?.widget) {
		const widgetKey = sanitizeSingleLine(shortcuts.widget, 32);
		if (widgetKey) hints.push(`${widgetKey} hide`);
	}
	const joined = hints.join(" · ");
	return overflow > 0 ? `… +${overflow} more · ${joined}` : joined;
}

/** Renders the persistent above-editor Rex pane summary widget, or `undefined` when inactive. */
export function renderRexPaneWidget(
	entries: readonly PaneEntry[],
	watcherStatus: WatcherStatus,
	options: PaneWidgetRenderOptions,
	theme?: RexUiTheme,
): RexUiComponent | undefined {
	if (options.mode === "off") return undefined;
	const otherBlocked = nonNegativeInt(options.ambient?.otherBlocked);
	const otherErrored = nonNegativeInt(options.ambient?.otherErrored);
	const hasAmbient = otherBlocked > 0 || otherErrored > 0;

	if (options.mode === "auto" && entries.length === 0 && !hasAmbient) return undefined;
	if (options.mode === "always" && entries.length === 0 && !hasAmbient) {
		return makeLineComponent((w) => [
			paint(theme, "dim", clipCells("Rex panes: none tracked (/rex watch)", w)),
		]);
	}

	const headerSegments: ColoredSegment[] = [
		{ text: entries.length > 0 ? `Rex panes (${entries.length})` : "Rex panes", color: "accent" },
	];
	if (watcherStatus === "reconnecting") {
		headerSegments.push({ text: " (reconnecting)", color: "warning" });
	}
	if (otherBlocked > 0) {
		headerSegments.push({ text: ` · ${otherBlocked} other blocked!`, color: "warning" });
	} else if (otherErrored > 0) {
		headerSegments.push({
			text: ` · ${otherErrored} other ${otherErrored === 1 ? "error" : "errors"}`,
			color: "error",
		});
	}

	const sorted = [...entries].sort((a, b) => widgetPaneRank(a) - widgetPaneRank(b));
	const visible = sorted.slice(0, MAX_WIDGET_PANES);
	const overflow = Math.max(0, sorted.length - MAX_WIDGET_PANES);
	const footer = widgetFooterText(overflow, options.shortcuts);

	return makeLineComponent((w) => {
		const lines = [renderColoredSegments(headerSegments, w, theme)];
		for (const entry of visible) {
			lines.push(renderColoredSegments(widgetPaneRowSegments(entry), w, theme));
		}
		lines.push(paint(theme, "dim", clipCells(footer, w)));
		return lines;
	});
}

export type PeekOverlayResult = { readonly action: "close" } | { readonly action: "focus" };
export type PeekRefreshResult =
	| { readonly ok: true; readonly lines: readonly string[]; readonly truncated?: boolean }
	| { readonly ok: false; readonly error: string };

export interface PeekOverlayOptions {
	readonly title: string;
	readonly subtitle?: string;
	readonly initialLines: readonly string[];
	readonly truncated?: boolean;
	readonly onRefresh?: (signal: AbortSignal) => Promise<PeekRefreshResult>;
	readonly host: RexUiHostLike;
	readonly theme?: RexUiTheme;
	readonly done: (result: PeekOverlayResult) => void;
}

type OverlayKey =
	| "down"
	| "up"
	| "page_down"
	| "page_up"
	| "top"
	| "bottom"
	| "enter"
	| "r"
	| "f"
	| "p"
	| "b"
	| "l"
	| "x"
	| "close";

type PeekAction =
	| "down"
	| "up"
	| "page_down"
	| "page_up"
	| "top"
	| "bottom"
	| "refresh"
	| "focus"
	| "close";

const KITTY_CSI_U_RE = /^\x1b\[(\d+)(?::\d*)*(?:;(\d+)(?::(\d+))?)?u$/;
const KITTY_CSI_ARROW_RE = /^\x1b\[1;(\d+)(?::(\d+))?([AB])$/;
const KITTY_CSI_TILDE_RE = /^\x1b\[([56]);(\d+)(?::(\d+))?~$/;
const KITTY_LOCK_BITS = 64 | 128; // CapsLock=64, NumLock=128

function normalizeKittyMods(rawModsStr: string | undefined, eventTypeStr: string | undefined): number | null {
	const rawMods = rawModsStr !== undefined ? Number.parseInt(rawModsStr, 10) : 1;
	const eventType = eventTypeStr !== undefined ? Number.parseInt(eventTypeStr, 10) : 1;
	// Ignore Kitty key-release events (3).
	if (eventType === 3) return null;
	// Kitty modifier bitmask is (rawMods - 1); mask out lock bits (CapsLock=64, NumLock=128).
	return Math.max(0, rawMods - 1) & ~KITTY_LOCK_BITS;
}

/**
 * Normalizes raw terminal input for interactive overlays across legacy VT sequences,
 * application-cursor arrows, and Kitty keyboard disambiguation encodings.
 * Rejects bracketed paste sequences, key-release events, and unrelated modified chords.
 */
function normalizeOverlayKey(data: string): OverlayKey | null {
	if (!data || data.includes("\x1b[200~") || data.includes("\x1b[201~")) return null;
	switch (data) {
		case "j":
		case "\x1b[B":
		case "\x1bOB":
			return "down";
		case "k":
		case "\x1b[A":
		case "\x1bOA":
			return "up";
		case "d":
		case "\x1b[6~":
			return "page_down";
		case "u":
		case "\x1b[5~":
			return "page_up";
		case "g":
			return "top";
		case "G":
			return "bottom";
		case "\r":
		case "\n":
			return "enter";
		case "r":
			return "r";
		case "f":
			return "f";
		case "p":
			return "p";
		case "b":
			return "b";
		case "l":
			return "l";
		case "x":
			return "x";
		case "q":
		case "\x1b":
		case "\x03":
			return "close";
		default:
			break;
	}

	const arrow = KITTY_CSI_ARROW_RE.exec(data);
	if (arrow) {
		const mods = normalizeKittyMods(arrow[1], arrow[2]);
		if (mods !== 0) return null;
		return arrow[3] === "B" ? "down" : "up";
	}

	const tilde = KITTY_CSI_TILDE_RE.exec(data);
	if (tilde) {
		const mods = normalizeKittyMods(tilde[2], tilde[3]);
		if (mods !== 0) return null;
		return tilde[1] === "6" ? "page_down" : "page_up";
	}

	const kitty = KITTY_CSI_U_RE.exec(data);
	if (!kitty) return null;
	const codepoint = Number.parseInt(kitty[1]!, 10);
	const mods = normalizeKittyMods(kitty[2], kitty[3]);
	if (mods === null) return null;

	if (codepoint === 13 && mods === 0) return "enter"; // Enter
	if (codepoint === 27 && mods === 0) return "close"; // Escape
	if ((codepoint === 99 || codepoint === 67) && mods === 4) return "close"; // Ctrl+C
	if (codepoint === 113 && mods === 0) return "close"; // q
	if (codepoint === 102 && mods === 0) return "f"; // unmodified f
	if (codepoint === 114 && mods === 0) return "r"; // r
	if (codepoint === 112 && mods === 0) return "p"; // p
	if (codepoint === 98 && mods === 0) return "b"; // b
	if (codepoint === 108 && mods === 0) return "l"; // l
	if (codepoint === 120 && mods === 0) return "x"; // unmodified x
	if (codepoint === 106 && mods === 0) return "down"; // j
	if (codepoint === 107 && mods === 0) return "up"; // k
	if (codepoint === 100 && mods === 0) return "page_down"; // d
	if (codepoint === 117 && mods === 0) return "page_up"; // u
	if (codepoint === 103 && mods === 0) return "top"; // g
	if ((codepoint === 103 && mods === 1) || (codepoint === 71 && (mods === 0 || mods === 1))) {
		return "bottom"; // G / Shift+g
	}
	return null;
}

function normalizePeekAction(data: string): PeekAction | null {
	const key = normalizeOverlayKey(data);
	switch (key) {
		case "down":
		case "up":
		case "page_down":
		case "page_up":
		case "top":
		case "bottom":
		case "close":
			return key;
		case "r":
			return "refresh";
		case "f":
			return "focus";
		default:
			return null;
	}
}

function resolveHostRows(host: RexUiHostLike, fallbackChromeRows = 2): number {
	const rawRows = host.size().rows;
	return typeof rawRows === "number" && Number.isFinite(rawRows)
		? Math.max(1, Math.floor(rawRows))
		: DEFAULT_PEEK_VIEWPORT_ROWS + fallbackChromeRows;
}

function computePeekViewportRows(host: RexUiHostLike, chromeRows = 2): number {
	const rows = host.size().rows;
	if (typeof rows !== "number" || !Number.isFinite(rows)) {
		return DEFAULT_PEEK_VIEWPORT_ROWS;
	}
	const totalRows = Math.max(1, Math.floor(rows));
	const maxAvailable = Math.max(1, totalRows - chromeRows);
	const comfortable = Math.max(1, totalRows - Math.max(chromeRows, 8));
	const preferred = maxAvailable <= 6 ? maxAvailable : Math.max(6, comfortable);
	return Math.min(30, maxAvailable, preferred);
}

function syncListScroll(
	selectedIndex: number,
	currentScroll: number,
	itemCount: number,
	viewportRows: number,
): number {
	if (itemCount <= 0 || viewportRows <= 0) return 0;
	const maxScroll = Math.max(0, itemCount - viewportRows);
	let next = Math.max(0, Math.min(maxScroll, currentScroll));
	if (selectedIndex < next) {
		next = selectedIndex;
	} else if (selectedIndex >= next + viewportRows) {
		next = selectedIndex - viewportRows + 1;
	}
	return Math.max(0, Math.min(maxScroll, next));
}

function formatOverlayHeader(left: string, right: string, width: number): string {
	const safeLeft = stripUnpairedSurrogates(left);
	const safeRight = stripUnpairedSurrogates(right);
	const leftWidth = displayCellWidth(safeLeft);
	const rightWidth = displayCellWidth(safeRight);
	if (leftWidth + 2 + rightWidth <= width) {
		return `${safeLeft}${" ".repeat(width - leftWidth - rightWidth)}${safeRight}`;
	}
	if (rightWidth + 4 <= width) {
		const clippedLeft = clipCells(safeLeft, width - rightWidth - 2);
		const gap = Math.max(2, width - displayCellWidth(clippedLeft) - rightWidth);
		return `${clippedLeft}${" ".repeat(gap)}${safeRight}`;
	}
	return clipCells(`${safeLeft}  ${safeRight}`, width);
}

/** Creates an interactive scrollable inline peek overlay for captured pane output. */
export function createPeekOverlay(options: PeekOverlayOptions): InteractiveRexUiComponent {
	const title = sanitizeSingleLine(options.title, MAX_LABEL_CHARS) || "Rex pane";
	const subtitle = options.subtitle ? sanitizeSingleLine(options.subtitle, MAX_DETAIL_CHARS) : "";
	const left = subtitle ? `${title} · ${subtitle}` : title;
	const theme = options.theme;

	let lines = options.initialLines.map((line) => sanitizeBodyLine(line, MAX_LINE_CHARS));
	let truncated = options.truncated === true;
	let errorMessage: string | undefined;
	let refreshing = false;
	let closed = false;
	let activeRefreshController: AbortController | undefined;

	const currentChromeRows = (): number => 2 + (errorMessage !== undefined ? 1 : 0);
	const initialViewport = computePeekViewportRows(options.host, currentChromeRows());
	let scrollOffset = Math.max(0, lines.length - initialViewport);
	let pinnedToBottom = true;

	const finish = (result: PeekOverlayResult): void => {
		if (closed) return;
		closed = true;
		activeRefreshController?.abort();
		activeRefreshController = undefined;
		refreshing = false;
		options.done(result);
	};

	const runRefresh = async (controller: AbortController): Promise<void> => {
		try {
			const result = await options.onRefresh!(controller.signal);
			if (closed || activeRefreshController !== controller) return;
			if (result.ok) {
				lines = result.lines.map((line) => sanitizeBodyLine(line, MAX_LINE_CHARS));
				truncated = result.truncated === true;
				errorMessage = undefined;
				const viewport = computePeekViewportRows(options.host, currentChromeRows());
				const nextMaxScroll = Math.max(0, lines.length - viewport);
				if (pinnedToBottom) {
					scrollOffset = nextMaxScroll;
				} else {
					scrollOffset = Math.min(scrollOffset, nextMaxScroll);
					pinnedToBottom = scrollOffset >= nextMaxScroll;
				}
			} else {
				errorMessage = sanitizeSingleLine(result.error, MAX_REASON_CHARS) || "Refresh failed";
			}
		} catch (err) {
			if (closed || activeRefreshController !== controller) return;
			const msg = err instanceof Error ? err.message : String(err);
			errorMessage = sanitizeSingleLine(msg, MAX_REASON_CHARS) || "Refresh failed";
		} finally {
			if (!closed && activeRefreshController === controller) {
				refreshing = false;
				activeRefreshController = undefined;
				options.host.requestRender();
			}
		}
	};

	const footerText = options.onRefresh
		? "j/k ↑/↓ scroll · u/d page · g/G top/end · r refresh · f focus · q/Esc close"
		: "j/k ↑/↓ scroll · u/d page · g/G top/end · f focus · q/Esc close";

	return {
		invalidate() {},
		render(width: number): string[] {
			const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : DEFAULT_CARD_WIDTH;
			const rawRows = options.host.size().rows;
			const hostRows =
				typeof rawRows === "number" && Number.isFinite(rawRows)
					? Math.max(1, Math.floor(rawRows))
					: DEFAULT_PEEK_VIEWPORT_ROWS + currentChromeRows();
			const chromeRows = currentChromeRows();
			const bodyCapacity = Math.max(0, hostRows - chromeRows);
			const viewport = bodyCapacity === 0 ? 0 : computePeekViewportRows(options.host, chromeRows);
			const maxScroll = Math.max(0, lines.length - Math.max(1, viewport));
			if (pinnedToBottom) {
				scrollOffset = maxScroll;
			} else if (scrollOffset > maxScroll) {
				scrollOffset = maxScroll;
				pinnedToBottom = scrollOffset >= maxScroll;
			}
			const visible = viewport > 0 ? lines.slice(scrollOffset, scrollOffset + viewport) : [];
			const statusParts: string[] = [
				lines.length === 0
					? "empty"
					: visible.length === 0
						? `${lines.length} lines`
						: `lines ${scrollOffset + 1}-${scrollOffset + visible.length} of ${lines.length}`,
			];
			if (truncated) statusParts.push("(truncated)");
			if (refreshing) statusParts.push("refreshing…");
			const headerLine = paint(theme, "accent", formatOverlayHeader(left, statusParts.join(" "), w));
			if (hostRows <= 1) return [headerLine];
			const footerLine = paint(theme, "dim", clipCells(footerText, w));
			if (hostRows === 2) {
				return [
					headerLine,
					errorMessage !== undefined ? paint(theme, "error", clipCells(errorMessage, w)) : footerLine,
				];
			}
			const out: string[] = [headerLine];
			if (errorMessage !== undefined) {
				out.push(paint(theme, "error", clipCells(errorMessage, w)));
			}
			if (bodyCapacity > 0) {
				if (lines.length === 0) {
					out.push(paint(theme, "dim", clipCells("(no output)", w)));
				} else {
					for (const line of visible) {
						out.push(paint(theme, "toolOutput", clipCells(line, w)));
					}
				}
			}
			out.push(footerLine);
			return out;
		},
		handleInput(data: string): void {
			if (closed) return;
			const action = normalizePeekAction(data);
			if (!action) return;
			const viewport = computePeekViewportRows(options.host, currentChromeRows());
			const maxScroll = Math.max(0, lines.length - viewport);
			const pageStep = Math.max(1, Math.floor(viewport / 2));

			const setScroll = (next: number): void => {
				const clamped = Math.max(0, Math.min(maxScroll, next));
				pinnedToBottom = clamped >= maxScroll;
				if (clamped !== scrollOffset) {
					scrollOffset = clamped;
					options.host.requestRender();
				}
			};

			switch (action) {
				case "down":
					setScroll(scrollOffset + 1);
					return;
				case "up":
					setScroll(scrollOffset - 1);
					return;
				case "page_down":
					setScroll(scrollOffset + pageStep);
					return;
				case "page_up":
					setScroll(scrollOffset - pageStep);
					return;
				case "top":
					setScroll(0);
					return;
				case "bottom":
					setScroll(maxScroll);
					return;
				case "refresh": {
					if (!options.onRefresh || refreshing) return;
					const controller = new AbortController();
					activeRefreshController = controller;
					refreshing = true;
					options.host.requestRender();
					void runRefresh(controller);
					return;
				}
				case "focus":
					finish({ action: "focus" });
					return;
				case "close":
					finish({ action: "close" });
					return;
			}
		},
		dispose(): void {
			if (closed) return;
			closed = true;
			activeRefreshController?.abort();
			activeRefreshController = undefined;
			refreshing = false;
		},
	};
}

export type AgentsOverlayResult =
	| { readonly action: "close" }
	| { readonly action: "focus"; readonly agent: AgentRadarEntry }
	| { readonly action: "peek"; readonly agent: AgentRadarEntry };

export type AgentsRefreshResult =
	| {
			readonly ok: true;
			readonly agents: readonly AgentRadarEntry[];
			readonly warnings?: readonly string[];
			readonly incomplete?: boolean;
	  }
	| { readonly ok: false; readonly error: string };

export interface AgentsOverlayOptions {
	readonly title: string;
	readonly initialAgents: readonly AgentRadarEntry[];
	readonly initialFilterBlocked?: boolean;
	readonly initialWarnings?: readonly string[];
	readonly initialIncomplete?: boolean;
	readonly nowMs?: () => number;
	readonly onRefresh?: (signal: AbortSignal) => Promise<AgentsRefreshResult>;
	readonly host: RexUiHostLike;
	readonly theme?: RexUiTheme;
	readonly done: (result: AgentsOverlayResult) => void;
}

function agentStateGlyph(state: AgentRadarEntry["state"]): { readonly glyph: string; readonly color: string } {
	if (state === "blocked") return { glyph: "!", color: "warning" };
	if (state === "error") return { glyph: "✗", color: "error" };
	if (state === "working") return { glyph: "●", color: "accent" };
	return { glyph: "○", color: "dim" };
}

function formatRelativeAge(updatedAt: string | undefined, nowMs: number): string | null {
	if (!updatedAt) return null;
	const ts = Date.parse(updatedAt);
	if (!Number.isFinite(ts)) return null;
	const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
	const diffSec = Math.max(0, Math.floor((safeNow - ts) / 1000));
	if (diffSec < 5) return "just now";
	if (diffSec < 60) return `${diffSec}s ago`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHours = Math.floor(diffMin / 60);
	if (diffHours < 24) return `${diffHours}h ago`;
	const diffDays = Math.floor(diffHours / 24);
	return `${diffDays}d ago`;
}

function sanitizeOverlayWarnings(raw: readonly string[] | undefined): string[] {
	if (!raw || raw.length === 0) return [];
	const out: string[] = [];
	for (const item of raw) {
		const cleaned = sanitizeSingleLine(item, MAX_REASON_CHARS);
		if (cleaned) out.push(cleaned);
	}
	return out;
}

function agentRowSegments(
	entry: AgentRadarEntry,
	selected: boolean,
	multiSession: boolean,
	nowMs: number,
): readonly ColoredSegment[] {
	const { glyph, color } = agentStateGlyph(entry.state);
	const shortId = safeShortBlockId(entry.blockId);
	const name = displayLabel(entry.label, entry.blockId);
	const app = sanitizeSingleLine(entry.status.app ?? entry.status.owner?.name ?? "agent", 32) || "agent";
	let stateText = formatProgramState(entry.status);
	if (entry.rootless !== true && entry.status.progress !== undefined && Number.isFinite(entry.status.progress)) {
		stateText = `${stateText} ${Math.trunc(entry.status.progress)}%`;
	}
	if (normalizeProgramState(entry.status.state) !== entry.state) {
		const urgentChild = (entry.children ?? []).find((c) => normalizeProgramState(c.state) === entry.state);
		stateText = `${stateText} (child ${urgentChild ? formatProgramState(urgentChild) : entry.state})`;
	}
	let sessionText = "";
	if (multiSession) {
		const cleanedId = entry.sessionId.replace(/^session:/, "");
		const fallbackSession =
			sanitizeSingleLine(cleanedId.length <= 8 ? cleanedId : cleanedId.slice(-8), 16) || "session";
		const sessionName = sanitizeSingleLine(entry.sessionLabel, 32) || fallbackSession;
		sessionText = ` · session ${sessionName}`;
	}
	const age = formatRelativeAge(entry.status.updatedAt, nowMs);
	const ageText = age ? ` · ${age}` : "";
	const detail = formatStatusDetail(entry.status);
	const detailText = detail ? `: ${detail}` : "";

	return selected
		? [
				{ text: "▸ ", color: "accent" },
				{ text: `${glyph} ${name} [${shortId}]`, color },
				{ text: ` · ${app} · ${stateText}${sessionText}${ageText}${detailText}`, color: "dim" },
			]
		: [
				{ text: `  ${glyph} ${name} [${shortId}]`, color },
				{ text: ` · ${app} · ${stateText}${sessionText}${ageText}${detailText}`, color: "dim" },
			];
}

/** Creates an interactive scrollable inline overlay for Agent Radar entries. */
export function createAgentsOverlay(options: AgentsOverlayOptions): InteractiveRexUiComponent {
	const title = sanitizeSingleLine(options.title, MAX_LABEL_CHARS) || "Rex agents";
	const theme = options.theme;
	const nowMsFn = options.nowMs ?? Date.now;

	let agents: readonly AgentRadarEntry[] = [...options.initialAgents];
	let filterBlocked = options.initialFilterBlocked === true;
	let warnings: string[] = sanitizeOverlayWarnings(options.initialWarnings);
	let incomplete = options.initialIncomplete === true;
	let errorMessage: string | undefined;
	let refreshing = false;
	let closed = false;
	let activeRefreshController: AbortController | undefined;
	let selectedIndex = 0;
	let scrollOffset = 0;

	const filteredAgents = (): readonly AgentRadarEntry[] =>
		filterBlocked ? agents.filter((entry) => entry.state === "blocked") : agents;

	const hasMultipleSessions = (): boolean => {
		if (agents.length <= 1) return false;
		const first = agents[0]!.sessionId;
		for (let i = 1; i < agents.length; i++) {
			if (agents[i]!.sessionId !== first) return true;
		}
		return false;
	};

	const bannerInfo = (): { readonly text: string; readonly color: string } | undefined => {
		if (errorMessage !== undefined) {
			return { text: errorMessage, color: "error" };
		}
		if (warnings.length > 0) {
			const text =
				warnings.length === 1
					? `Warning: ${warnings[0]}`
					: `Warning: ${warnings[0]} (+${warnings.length - 1} more)`;
			return { text, color: "warning" };
		}
		return undefined;
	};

	const currentChromeRows = (): number => 2 + (bannerInfo() !== undefined ? 1 : 0);

	const selectedAgent = (): AgentRadarEntry | undefined => {
		const list = filteredAgents();
		if (list.length === 0) return undefined;
		const idx = Math.max(0, Math.min(list.length - 1, selectedIndex));
		return list[idx];
	};

	const clampSelectionAndScroll = (viewport: number): void => {
		const list = filteredAgents();
		if (list.length === 0) {
			selectedIndex = 0;
			scrollOffset = 0;
			return;
		}
		selectedIndex = Math.max(0, Math.min(list.length - 1, selectedIndex));
		scrollOffset = syncListScroll(selectedIndex, scrollOffset, list.length, Math.max(1, viewport));
	};

	const finish = (result: AgentsOverlayResult): void => {
		if (closed) return;
		closed = true;
		activeRefreshController?.abort();
		activeRefreshController = undefined;
		refreshing = false;
		options.done(result);
	};

	const runRefresh = async (controller: AbortController): Promise<void> => {
		try {
			const result = await options.onRefresh!(controller.signal);
			if (closed || activeRefreshController !== controller) return;
			if (result.ok) {
				const prev = selectedAgent();
				agents = [...result.agents];
				warnings = sanitizeOverlayWarnings(result.warnings);
				incomplete = result.incomplete === true;
				errorMessage = undefined;
				const nextList = filteredAgents();
				if (prev) {
					const idx = nextList.findIndex(
						(entry) => entry.blockId === prev.blockId && entry.sessionId === prev.sessionId,
					);
					selectedIndex = idx >= 0 ? idx : Math.max(0, Math.min(selectedIndex, nextList.length - 1));
				} else {
					selectedIndex = 0;
				}
				const viewport = computePeekViewportRows(options.host, currentChromeRows());
				clampSelectionAndScroll(viewport);
			} else {
				errorMessage = sanitizeSingleLine(result.error, MAX_REASON_CHARS) || "Refresh failed";
			}
		} catch (err) {
			if (closed || activeRefreshController !== controller) return;
			const msg = err instanceof Error ? err.message : String(err);
			errorMessage = sanitizeSingleLine(msg, MAX_REASON_CHARS) || "Refresh failed";
		} finally {
			if (!closed && activeRefreshController === controller) {
				refreshing = false;
				activeRefreshController = undefined;
				options.host.requestRender();
			}
		}
	};

	const footerText = options.onRefresh
		? "j/k ↑/↓ move · Enter/f focus · p peek · b blocked · r refresh · q/Esc close"
		: "j/k ↑/↓ move · Enter/f focus · p peek · b blocked · q/Esc close";

	return {
		invalidate() {},
		render(width: number): string[] {
			const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : DEFAULT_CARD_WIDTH;
			const chromeRows = currentChromeRows();
			const hostRows = resolveHostRows(options.host, chromeRows);
			const bodyCapacity = Math.max(0, hostRows - chromeRows);
			const viewport = bodyCapacity === 0 ? 0 : computePeekViewportRows(options.host, chromeRows);
			clampSelectionAndScroll(viewport);

			let blockedCount = 0;
			let errorCount = 0;
			for (const entry of agents) {
				if (entry.state === "blocked") blockedCount++;
				else if (entry.state === "error") errorCount++;
			}
			const countParts = [`${agents.length} ${agents.length === 1 ? "agent" : "agents"}`];
			if (blockedCount > 0) countParts.push(`${blockedCount} blocked`);
			if (errorCount > 0) countParts.push(`${errorCount} ${errorCount === 1 ? "error" : "errors"}`);
			const statusParts = [countParts.join(" · ")];
			if (filterBlocked) statusParts.push("[blocked only]");
			if (incomplete) statusParts.push("(incomplete)");
			if (errorMessage !== undefined) statusParts.push("[refresh failed]");
			if (refreshing) statusParts.push("refreshing…");

			const headerLine = paint(theme, "accent", formatOverlayHeader(title, statusParts.join(" "), w));
			if (hostRows <= 1) return [headerLine];
			const banner = bannerInfo();
			const footerLine = paint(theme, "dim", clipCells(footerText, w));
			const list = filteredAgents();
			const multiSession = hasMultipleSessions();
			const nowMs = nowMsFn();
			const renderSelectedRow = (): string =>
				renderColoredSegments(
					agentRowSegments(list[selectedIndex]!, true, multiSession, nowMs),
					w,
					theme,
				);
			const emptyText =
				filterBlocked && incomplete
					? "No blocked agents in checked panes (scan incomplete; press b to show all)."
					: filterBlocked && agents.length > 0
						? "No blocked agents (press b to show all)."
						: incomplete
							? "No active agents in checked panes (scan incomplete)."
							: "No active agents found.";

			// In 2-row terminals (or 3-row terminals with a banner), prioritize showing the selected agent
			// over footer chrome so users always see what Enter/f/p will act on.
			if (hostRows === 2) {
				if (list.length > 0) return [headerLine, renderSelectedRow()];
				return [
					headerLine,
					banner !== undefined
						? paint(theme, banner.color, clipCells(banner.text, w))
						: paint(theme, "dim", clipCells(emptyText, w)),
				];
			}
			if (hostRows === 3 && banner !== undefined) {
				return [
					headerLine,
					paint(theme, banner.color, clipCells(banner.text, w)),
					list.length > 0 ? renderSelectedRow() : paint(theme, "dim", clipCells(emptyText, w)),
				];
			}

			const out: string[] = [headerLine];
			if (banner !== undefined) {
				out.push(paint(theme, banner.color, clipCells(banner.text, w)));
			}
			if (bodyCapacity > 0 && viewport > 0) {
				if (list.length === 0) {
					out.push(paint(theme, "dim", clipCells(emptyText, w)));
				} else {
					const visible = list.slice(scrollOffset, scrollOffset + viewport);
					for (let i = 0; i < visible.length; i++) {
						const absIdx = scrollOffset + i;
						out.push(
							renderColoredSegments(
								agentRowSegments(visible[i]!, absIdx === selectedIndex, multiSession, nowMs),
								w,
								theme,
							),
						);
					}
				}
			}
			out.push(footerLine);
			return out;
		},
		handleInput(data: string): void {
			if (closed) return;
			const key = normalizeOverlayKey(data);
			if (!key) return;
			const chromeRows = currentChromeRows();
			const hostRows = resolveHostRows(options.host, chromeRows);
			const list = filteredAgents();
			const selectionVisible = hostRows >= 2 && list.length > 0;
			const viewport = computePeekViewportRows(options.host, chromeRows);
			const pageStep = Math.max(1, Math.floor(viewport / 2));

			const moveSelection = (nextIdx: number): void => {
				if (!selectionVisible) return;
				const clamped = Math.max(0, Math.min(list.length - 1, nextIdx));
				const nextScroll = syncListScroll(clamped, scrollOffset, list.length, Math.max(1, viewport));
				if (clamped !== selectedIndex || nextScroll !== scrollOffset) {
					selectedIndex = clamped;
					scrollOffset = nextScroll;
					options.host.requestRender();
				}
			};

			switch (key) {
				case "down":
					moveSelection(selectedIndex + 1);
					return;
				case "up":
					moveSelection(selectedIndex - 1);
					return;
				case "page_down":
					moveSelection(selectedIndex + pageStep);
					return;
				case "page_up":
					moveSelection(selectedIndex - pageStep);
					return;
				case "top":
					moveSelection(0);
					return;
				case "bottom":
					moveSelection(Math.max(0, list.length - 1));
					return;
				case "b": {
					const prev = selectedAgent();
					filterBlocked = !filterBlocked;
					const nextList = filteredAgents();
					if (prev) {
						const idx = nextList.findIndex(
							(entry) => entry.blockId === prev.blockId && entry.sessionId === prev.sessionId,
						);
						selectedIndex = idx >= 0 ? idx : 0;
					} else {
						selectedIndex = 0;
					}
					scrollOffset = 0;
					clampSelectionAndScroll(viewport);
					options.host.requestRender();
					return;
				}
				case "r": {
					if (!options.onRefresh || refreshing) return;
					const controller = new AbortController();
					activeRefreshController = controller;
					refreshing = true;
					options.host.requestRender();
					void runRefresh(controller);
					return;
				}
				case "f":
				case "enter": {
					if (!selectionVisible) return;
					const agent = selectedAgent();
					if (!agent) return;
					finish({ action: "focus", agent });
					return;
				}
				case "p": {
					if (!selectionVisible) return;
					const agent = selectedAgent();
					if (!agent) return;
					finish({ action: "peek", agent });
					return;
				}
				case "close":
					finish({ action: "close" });
					return;
			}
		},
		dispose(): void {
			if (closed) return;
			closed = true;
			activeRefreshController?.abort();
			activeRefreshController = undefined;
			refreshing = false;
		},
	};
}

export type LayoutOverlayResult =
	| { readonly action: "cancel" }
	| { readonly action: "launch"; readonly presetName: string };

export interface LayoutOverlayOptions {
	readonly title?: string;
	readonly presets: readonly LayoutPreset[];
	readonly renderPreview: (preset: LayoutPreset) => readonly string[];
	readonly host: RexUiHostLike;
	readonly theme?: RexUiTheme;
	readonly done: (result: LayoutOverlayResult) => void;
}

interface LayoutViewportPlan {
	readonly listRows: number;
	readonly showDivider: boolean;
	readonly previewRows: number;
}

function computeLayoutViewport(
	hostRows: number,
	presetCount: number,
	previewCount: number,
): LayoutViewportPlan {
	if (hostRows <= 2) {
		return { listRows: 0, showDivider: false, previewRows: 0 };
	}
	if (hostRows === 3) {
		return { listRows: 1, showDivider: false, previewRows: 0 };
	}
	const bodyBudget = Math.min(30, hostRows - 2);
	if (presetCount <= 0) {
		return { listRows: 1, showDivider: false, previewRows: 0 };
	}
	if (bodyBudget <= 2) {
		return { listRows: Math.min(presetCount, bodyBudget), showDivider: false, previewRows: 0 };
	}
	const effectivePreview = Math.max(1, previewCount);
	const minPreviewRows = Math.min(effectivePreview, Math.max(1, Math.floor(bodyBudget / 2)));
	const listRows = Math.min(presetCount, Math.max(1, bodyBudget - 1 - minPreviewRows));
	const previewRows = Math.max(1, bodyBudget - listRows - 1);
	return { listRows, showDivider: true, previewRows };
}

function layoutPresetRowSegments(preset: LayoutPreset, selected: boolean): readonly ColoredSegment[] {
	const name = sanitizeSingleLine(preset.name, MAX_LABEL_CHARS) || "preset";
	const paneCount = Math.max(0, Math.trunc(preset.paneCount));
	const readyCount = Math.max(0, Math.trunc(preset.readyCount));
	const paneNoun = paneCount === 1 ? "pane" : "panes";
	const desc = preset.description ? sanitizeSingleLine(preset.description, MAX_REASON_CHARS) : "";
	const meta = ` (${paneCount} ${paneNoun}, ${readyCount} ready)${desc ? ` — ${desc}` : ""}`;
	return selected
		? [
				{ text: "▸ ", color: "accent" },
				{ text: name, color: "accent" },
				{ text: meta, color: "dim" },
			]
		: [
				{ text: `  ${name}` },
				{ text: meta, color: "dim" },
			];
}

/** Creates an interactive layout preset selector overlay with live split-tree preview. */
export function createLayoutOverlay(options: LayoutOverlayOptions): InteractiveRexUiComponent {
	const baseTitle = options.title ? sanitizeSingleLine(options.title, MAX_LABEL_CHARS) || "Rex layouts" : "Rex layouts";
	const presets = [...options.presets];
	const theme = options.theme;

	let selectedIndex = 0;
	let listScrollOffset = 0;
	let closed = false;

	const sanitizePreview = (preset: LayoutPreset): string[] =>
		options.renderPreview(preset).map((line) => sanitizeBodyLine(line, MAX_LINE_CHARS));

	let cachedPreviewIdx = presets.length > 0 ? 0 : -1;
	let cachedPreviewLines: string[] = presets.length > 0 ? sanitizePreview(presets[0]!) : [];

	const getPreviewLines = (): readonly string[] => {
		if (presets.length === 0) return [];
		if (cachedPreviewIdx !== selectedIndex) {
			cachedPreviewIdx = selectedIndex;
			cachedPreviewLines = sanitizePreview(presets[selectedIndex]!);
		}
		return cachedPreviewLines;
	};

	const finish = (result: LayoutOverlayResult): void => {
		if (closed) return;
		closed = true;
		options.done(result);
	};

	const footerText = "j/k ↑/↓ select · Enter/l launch · q/Esc cancel";
	const headerLeft = `${baseTitle} (${presets.length})`;

	return {
		invalidate() {
			if (presets.length > 0) {
				cachedPreviewIdx = selectedIndex;
				cachedPreviewLines = sanitizePreview(presets[selectedIndex]!);
			}
		},
		render(width: number): string[] {
			const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : DEFAULT_CARD_WIDTH;
			const hostRows = resolveHostRows(options.host, 2);
			const rightText = presets.length > 0 ? `${selectedIndex + 1}/${presets.length}` : "empty";
			const headerLine = paint(theme, "accent", formatOverlayHeader(headerLeft, rightText, w));
			if (hostRows <= 1) return [headerLine];
			const footerLine = paint(theme, "dim", clipCells(footerText, w));
			// On a 2-row terminal, prioritize displaying the selected preset over the footer so users
			// never trigger Enter/l on an invisible preset.
			if (hostRows === 2) {
				if (presets.length === 0) return [headerLine, footerLine];
				return [
					headerLine,
					renderColoredSegments(layoutPresetRowSegments(presets[selectedIndex]!, true), w, theme),
				];
			}

			const previewLines = getPreviewLines();
			const plan = computeLayoutViewport(hostRows, presets.length, previewLines.length);
			const out: string[] = [headerLine];

			if (presets.length === 0) {
				out.push(paint(theme, "dim", clipCells("No layout presets found.", w)));
				out.push(footerLine);
				return out;
			}

			listScrollOffset = syncListScroll(selectedIndex, listScrollOffset, presets.length, plan.listRows);
			const visiblePresets = presets.slice(listScrollOffset, listScrollOffset + plan.listRows);
			for (let i = 0; i < visiblePresets.length; i++) {
				const absIdx = listScrollOffset + i;
				out.push(
					renderColoredSegments(
						layoutPresetRowSegments(visiblePresets[i]!, absIdx === selectedIndex),
						w,
						theme,
					),
				);
			}

			if (plan.showDivider) {
				out.push(paint(theme, "dim", "─".repeat(w)));
			}

			if (plan.previewRows > 0) {
				if (previewLines.length === 0) {
					out.push(paint(theme, "dim", clipCells("(empty preview)", w)));
				} else if (previewLines.length <= plan.previewRows) {
					for (const line of previewLines) {
						out.push(paint(theme, "toolOutput", clipCells(line, w)));
					}
				} else if (plan.previewRows === 1) {
					out.push(
						paint(
							theme,
							"dim",
							clipCells(`… +${previewLines.length} more ${lineNoun(previewLines.length)}`, w),
						),
					);
				} else {
					const shownCount = plan.previewRows - 1;
					const hiddenCount = previewLines.length - shownCount;
					for (let i = 0; i < shownCount; i++) {
						out.push(paint(theme, "toolOutput", clipCells(previewLines[i]!, w)));
					}
					out.push(
						paint(theme, "dim", clipCells(`… +${hiddenCount} more ${lineNoun(hiddenCount)}`, w)),
					);
				}
			}

			out.push(footerLine);
			return out;
		},
		handleInput(data: string): void {
			if (closed) return;
			const key = normalizeOverlayKey(data);
			if (!key) return;
			const hostRows = resolveHostRows(options.host, 2);
			const selectionVisible = hostRows >= 2 && presets.length > 0;
			const previewLines = getPreviewLines();
			const plan = computeLayoutViewport(hostRows, presets.length, previewLines.length);
			const visibleListRows = hostRows === 2 ? 1 : Math.max(1, plan.listRows);
			const pageStep = Math.max(1, Math.floor(visibleListRows / 2));

			const moveSelection = (nextIdx: number): void => {
				if (!selectionVisible) return;
				const clamped = Math.max(0, Math.min(presets.length - 1, nextIdx));
				const nextScroll = syncListScroll(clamped, listScrollOffset, presets.length, visibleListRows);
				if (clamped !== selectedIndex || nextScroll !== listScrollOffset) {
					selectedIndex = clamped;
					listScrollOffset = nextScroll;
					options.host.requestRender();
				}
			};

			switch (key) {
				case "down":
					moveSelection(selectedIndex + 1);
					return;
				case "up":
					moveSelection(selectedIndex - 1);
					return;
				case "page_down":
					moveSelection(selectedIndex + pageStep);
					return;
				case "page_up":
					moveSelection(selectedIndex - pageStep);
					return;
				case "top":
					moveSelection(0);
					return;
				case "bottom":
					moveSelection(Math.max(0, presets.length - 1));
					return;
				case "enter":
				case "l":
					if (!selectionVisible) return;
					finish({ action: "launch", presetName: presets[selectedIndex]!.name });
					return;
				case "close":
					finish({ action: "cancel" });
					return;
			}
		},
		dispose(): void {
			if (closed) return;
			closed = true;
		},
	};
}

export type WorktreesOverlayResult =
	| { readonly action: "close" }
	| { readonly action: "focus"; readonly blockId: string; readonly label: string }
	| { readonly action: "remove"; readonly worktree: ManagedWorktreeStatus };

export type WorktreesRefreshResult =
	| {
			readonly ok: true;
			readonly worktrees: readonly ManagedWorktreeStatus[];
			readonly warnings?: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

export interface WorktreesOverlayOptions {
	readonly title: string;
	readonly initialWorktrees: readonly ManagedWorktreeStatus[];
	readonly initialWarnings?: readonly string[];
	readonly onRefresh?: (signal: AbortSignal) => Promise<WorktreesRefreshResult>;
	readonly host: RexUiHostLike;
	readonly theme?: RexUiTheme;
	readonly done: (result: WorktreesOverlayResult) => void;
}

function shortenWorktreePath(rawPath: string): string {
	const cleaned = sanitizeSingleLine(rawPath, 160);
	if (!cleaned) return "(unknown path)";
	const home = sanitizeSingleLine(os.homedir(), 160).replace(/[\\/]+$/, "");
	if (
		home.length > 1 &&
		(cleaned === home || cleaned.startsWith(`${home}/`) || cleaned.startsWith(`${home}\\`))
	) {
		return `~${cleaned.slice(home.length)}`;
	}
	return cleaned;
}

function worktreeStateGlyph(entry: ManagedWorktreeStatus): { readonly glyph: string; readonly color: string } {
	if (entry.activePanes.length > 0) return { glyph: "●", color: "accent" };
	if (!entry.safeToRemove) return { glyph: "△", color: "warning" };
	return { glyph: "○", color: "dim" };
}

function worktreeProtectedSummary(entry: ManagedWorktreeStatus): string {
	const reasons = entry.protectedReasons
		.map((r) => sanitizeSingleLine(r, MAX_REASON_CHARS))
		.filter((r) => r.length > 0)
		.join("; ");
	return reasons || "protected";
}

function worktreeRowSegments(entry: ManagedWorktreeStatus, selected: boolean): readonly ColoredSegment[] {
	const { glyph, color } = worktreeStateGlyph(entry);
	const slug = sanitizeSingleLine(entry.slug, MAX_LABEL_CHARS) || "worktree";
	const branch = entry.branch ? sanitizeSingleLine(entry.branch, MAX_DETAIL_CHARS) || "(detached)" : "(detached)";
	const statusText = entry.safeToRemove ? "clean" : worktreeProtectedSummary(entry);
	const shortPath = shortenWorktreePath(entry.path);
	return selected
		? [
				{ text: "▸ ", color: "accent" },
				{ text: `${glyph} ${slug} [${branch}]`, color },
				{ text: ` · ${statusText} · ${shortPath}`, color: "dim" },
			]
		: [
				{ text: `  ${glyph} ${slug} [${branch}]`, color },
				{ text: ` · ${statusText} · ${shortPath}`, color: "dim" },
			];
}

/** Creates an interactive scrollable inline overlay for managed worker Git worktrees. */
export function createWorktreesOverlay(options: WorktreesOverlayOptions): InteractiveRexUiComponent {
	const title = sanitizeSingleLine(options.title, MAX_LABEL_CHARS) || "Rex worktrees";
	const theme = options.theme;

	let worktrees: readonly ManagedWorktreeStatus[] = [...options.initialWorktrees];
	let warnings: string[] = sanitizeOverlayWarnings(options.initialWarnings);
	let errorMessage: string | undefined;
	let notice: { readonly text: string; readonly color: string } | undefined;
	let refreshing = false;
	let closed = false;
	let activeRefreshController: AbortController | undefined;
	let selectedIndex = 0;
	let scrollOffset = 0;
	let lastRenderedWidth = Math.max(1, Math.floor(options.host.size().columns || DEFAULT_CARD_WIDTH));

	const bannerInfo = (): { readonly text: string; readonly color: string } | undefined => {
		if (notice !== undefined) return notice;
		if (errorMessage !== undefined) return { text: errorMessage, color: "error" };
		if (warnings.length > 0) {
			const text =
				warnings.length === 1
					? `Warning: ${warnings[0]}`
					: `Warning: ${warnings[0]} (+${warnings.length - 1} more)`;
			return { text, color: "warning" };
		}
		return undefined;
	};

	const currentChromeRows = (): number => 2 + (bannerInfo() !== undefined ? 1 : 0);

	const selectedWorktree = (): ManagedWorktreeStatus | undefined => {
		if (worktrees.length === 0) return undefined;
		const idx = Math.max(0, Math.min(worktrees.length - 1, selectedIndex));
		return worktrees[idx];
	};

	const clampSelectionAndScroll = (viewport: number): void => {
		if (worktrees.length === 0) {
			selectedIndex = 0;
			scrollOffset = 0;
			return;
		}
		selectedIndex = Math.max(0, Math.min(worktrees.length - 1, selectedIndex));
		scrollOffset = syncListScroll(selectedIndex, scrollOffset, worktrees.length, Math.max(1, viewport));
	};

	const finish = (result: WorktreesOverlayResult): void => {
		if (closed) return;
		closed = true;
		activeRefreshController?.abort();
		activeRefreshController = undefined;
		refreshing = false;
		options.done(result);
	};

	const runRefresh = async (controller: AbortController): Promise<void> => {
		try {
			const result = await options.onRefresh!(controller.signal);
			if (closed || activeRefreshController !== controller) return;
			if (result.ok) {
				const prevPath = selectedWorktree()?.path;
				worktrees = [...result.worktrees];
				warnings = sanitizeOverlayWarnings(result.warnings);
				errorMessage = undefined;
				notice = undefined;
				if (prevPath !== undefined) {
					const idx = worktrees.findIndex((wt) => wt.path === prevPath);
					selectedIndex = idx >= 0 ? idx : Math.max(0, Math.min(selectedIndex, worktrees.length - 1));
				} else {
					selectedIndex = 0;
				}
				const viewport = computePeekViewportRows(options.host, currentChromeRows());
				clampSelectionAndScroll(viewport);
			} else {
				errorMessage = sanitizeSingleLine(result.error, MAX_REASON_CHARS) || "Refresh failed";
			}
		} catch (err) {
			if (closed || activeRefreshController !== controller) return;
			const msg = err instanceof Error ? err.message : String(err);
			errorMessage = sanitizeSingleLine(msg, MAX_REASON_CHARS) || "Refresh failed";
		} finally {
			if (!closed && activeRefreshController === controller) {
				refreshing = false;
				activeRefreshController = undefined;
				options.host.requestRender();
			}
		}
	};

	const footerText = options.onRefresh
		? "j/k ↑/↓ move · Enter/f focus · x remove clean · r refresh · q/Esc close"
		: "j/k ↑/↓ move · Enter/f focus · x remove clean · q/Esc close";

	return {
		invalidate() {},
		render(width: number): string[] {
			const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : DEFAULT_CARD_WIDTH;
			const chromeRows = currentChromeRows();
			const hostRows = resolveHostRows(options.host, chromeRows);
			const bodyCapacity = Math.max(0, hostRows - chromeRows);
			const viewport = bodyCapacity === 0 ? 0 : computePeekViewportRows(options.host, chromeRows);
			clampSelectionAndScroll(viewport);

			let cleanCount = 0;
			let protectedCount = 0;
			for (const entry of worktrees) {
				if (entry.safeToRemove) cleanCount++;
				else protectedCount++;
			}
			lastRenderedWidth = w;
			const noun = worktrees.length === 1 ? "worktree" : "worktrees";
			const countText = `${worktrees.length} ${noun} · ${cleanCount} clean · ${protectedCount} protected`;
			const banner = bannerInfo();
			const bannerVisible = hostRows >= 3 || (hostRows === 2 && worktrees.length === 0);
			let headerLine: string;
			if (errorMessage !== undefined && !bannerVisible) {
				// Prioritize refresh failure indicator at the front of the compact header so narrow clipping never hides it.
				const compact = `[refresh failed] · ${title} (${worktrees.length})`;
				headerLine = paint(theme, "error", clipCells(compact, w));
			} else {
				const statusParts = [countText];
				if (errorMessage !== undefined) statusParts.push("[refresh failed]");
				if (refreshing) statusParts.push("refreshing…");
				headerLine = paint(theme, "accent", formatOverlayHeader(title, statusParts.join(" "), w));
			}
			if (hostRows <= 1) return [headerLine];
			const footerLine = paint(theme, "dim", clipCells(footerText, w));
			const renderSelectedRow = (): string =>
				renderColoredSegments(worktreeRowSegments(worktrees[selectedIndex]!, true), w, theme);
			const emptyText = "No managed worktrees found.";

			if (hostRows === 2) {
				if (worktrees.length > 0) return [headerLine, renderSelectedRow()];
				return [
					headerLine,
					banner !== undefined
						? paint(theme, banner.color, clipCells(banner.text, w))
						: paint(theme, "dim", clipCells(emptyText, w)),
				];
			}
			if (hostRows === 3 && banner !== undefined) {
				return [
					headerLine,
					paint(theme, banner.color, clipCells(banner.text, w)),
					worktrees.length > 0 ? renderSelectedRow() : paint(theme, "dim", clipCells(emptyText, w)),
				];
			}

			const out: string[] = [headerLine];
			if (banner !== undefined) {
				out.push(paint(theme, banner.color, clipCells(banner.text, w)));
			}
			if (bodyCapacity > 0 && viewport > 0) {
				if (worktrees.length === 0) {
					out.push(paint(theme, "dim", clipCells(emptyText, w)));
				} else {
					const visible = worktrees.slice(scrollOffset, scrollOffset + viewport);
					for (let i = 0; i < visible.length; i++) {
						const absIdx = scrollOffset + i;
						out.push(
							renderColoredSegments(worktreeRowSegments(visible[i]!, absIdx === selectedIndex), w, theme),
						);
					}
				}
			}
			out.push(footerLine);
			return out;
		},
		handleInput(data: string): void {
			if (closed) return;
			const key = normalizeOverlayKey(data);
			if (!key) return;
			const chromeRows = currentChromeRows();
			const hostRows = resolveHostRows(options.host, chromeRows);
			const hostCols = options.host.size().columns;
			const effectiveWidth =
				typeof hostCols === "number" && Number.isFinite(hostCols)
					? Math.min(lastRenderedWidth, Math.floor(hostCols))
					: lastRenderedWidth;
			// Require both a visible selected row (hostRows >= 2) and enough width to display an identifiable
			// part of the selected worktree slug beyond the `▸ ○ ` prefix (minimum 12 terminal cells).
			const selectionVisible = hostRows >= 2 && effectiveWidth >= 12 && worktrees.length > 0;
			const viewport = computePeekViewportRows(options.host, chromeRows);
			const pageStep = Math.max(1, Math.floor(viewport / 2));

			const moveSelection = (nextIdx: number): void => {
				if (!selectionVisible) return;
				const clamped = Math.max(0, Math.min(worktrees.length - 1, nextIdx));
				const nextScroll = syncListScroll(clamped, scrollOffset, worktrees.length, Math.max(1, viewport));
				if (clamped !== selectedIndex || nextScroll !== scrollOffset) {
					selectedIndex = clamped;
					scrollOffset = nextScroll;
					notice = undefined;
					options.host.requestRender();
				}
			};

			switch (key) {
				case "down":
					moveSelection(selectedIndex + 1);
					return;
				case "up":
					moveSelection(selectedIndex - 1);
					return;
				case "page_down":
					moveSelection(selectedIndex + pageStep);
					return;
				case "page_up":
					moveSelection(selectedIndex - pageStep);
					return;
				case "top":
					moveSelection(0);
					return;
				case "bottom":
					moveSelection(Math.max(0, worktrees.length - 1));
					return;
				case "f":
				case "enter": {
					if (!selectionVisible) return;
					const wt = selectedWorktree();
					if (!wt) return;
					const pane = wt.activePanes[0];
					if (pane) {
						finish({ action: "focus", blockId: pane.blockId, label: pane.label });
						return;
					}
					const slug = sanitizeSingleLine(wt.slug, MAX_LABEL_CHARS) || "worktree";
					notice = { text: `No active pane in ${slug}.`, color: "warning" };
					options.host.requestRender();
					return;
				}
				case "x": {
					if (!selectionVisible) return;
					const wt = selectedWorktree();
					if (!wt) return;
					if (wt.safeToRemove) {
						finish({ action: "remove", worktree: wt });
						return;
					}
					const slug = sanitizeSingleLine(wt.slug, MAX_LABEL_CHARS) || "worktree";
					notice = {
						text: `Protected: ${worktreeProtectedSummary(wt)}. Use /rex worktrees rm ${slug} --force`,
						color: "warning",
					};
					options.host.requestRender();
					return;
				}
				case "r": {
					if (!options.onRefresh || refreshing) return;
					notice = undefined;
					const controller = new AbortController();
					activeRefreshController = controller;
					refreshing = true;
					options.host.requestRender();
					void runRefresh(controller);
					return;
				}
				case "close":
					finish({ action: "close" });
					return;
			}
		},
		dispose(): void {
			if (closed) return;
			closed = true;
			activeRefreshController?.abort();
			activeRefreshController = undefined;
			refreshing = false;
		},
	};
}
