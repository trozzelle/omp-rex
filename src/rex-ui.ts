import type { OmpRexShortcutsConfig, PaneWidgetMode } from "./config.ts";
import type { AgentRadarEntry } from "./rex-agents.ts";
import { describeTerminalProgress, paneKey, shortBlockId, type PaneEntry, type PaneRole } from "./pane-registry.ts";
import type { WatcherStatus } from "./pane-watcher.ts";
import { formatProgramState, formatStatusDetail, normalizeProgramState } from "./program-status.ts";
import type { LayoutPreset } from "./rex-layout.ts";
import { asRecord, type RexBlockInfo } from "./rex.ts";
import { sanitizeBodyLine, sanitizeSingleLine } from "./text.ts";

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
	const running = entry.foreground ? `running: ${sanitizeSingleLine(entry.foreground.name, 32)}` : "running";
	return entry.progress ? `${running} (${describeTerminalProgress(entry.progress)})` : running;
}

function trackedPaneLabel(entry: PaneEntry): string {
	const name = displayLabel(entry.label, entry.blockId);
	const where = entry.host !== undefined ? `, host: ${sanitizeSingleLine(entry.host, MAX_HOST_CHARS)}` : "";
	return `${name} [${shortBlockId(entry.blockId)}] (${paneRoleTag(entry)}, ${paneStateText(entry)}${where})`;
}

function siblingLabel(block: RexBlockInfo): string {
	const name = sanitizeSingleLine(block.label, MAX_LABEL_CHARS) || "(unlabeled)";
	return `${name} [${shortBlockId(block.blockId)}] (untracked)`;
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
	const { glyph, color } = resolveResultStatus(result, details);
	const header = `${glyph} ${headline}`;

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

function renderColoredSegments(
	segments: readonly ColoredSegment[],
	width: number,
	theme?: RexUiTheme,
): string {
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
	const full = merged.map((s) => s.text).join("");
	const clippedChars = Array.from(clip(full, width));
	let offset = 0;
	let out = "";
	for (const seg of merged) {
		const segLen = Array.from(seg.text).length;
		if (segLen === 0) continue;
		const part = clippedChars.slice(offset, offset + segLen).join("");
		offset += segLen;
		if (!part) break;
		out += seg.color ? paint(theme, seg.color, part) : part;
	}
	return out;
}

function nonNegativeInt(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function widgetPaneGlyph(entry: PaneEntry): { readonly glyph: string; readonly color: string } {
	if (programState(entry) === "blocked") return { glyph: "!", color: "warning" };
	if (isErrored(entry)) return { glyph: "✗", color: "error" };
	if (
		programState(entry) === "working" ||
		entry.progress?.state === "set" ||
		entry.progress?.state === "indeterminate"
	) {
		return { glyph: "●", color: "accent" };
	}
	return { glyph: "○", color: "dim" };
}

function widgetPaneRowSegments(entry: PaneEntry): readonly ColoredSegment[] {
	const { glyph, color } = widgetPaneGlyph(entry);
	const cleanId = sanitizeSingleLine(entry.blockId, MAX_DETAIL_CHARS) || entry.blockId;
	const name = displayLabel(entry.label, cleanId);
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
		{ text: `  ${glyph} ${name} [${shortBlockId(cleanId)}]${tagText}`, color },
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
		return makeLineComponent((w) => [paint(theme, "dim", clip("Rex panes: none tracked (/rex watch)", w))]);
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

	const sorted = [...entries].sort((a, b) => paneRank(a) - paneRank(b));
	const visible = sorted.slice(0, MAX_WIDGET_PANES);
	const overflow = Math.max(0, sorted.length - MAX_WIDGET_PANES);
	const footer = widgetFooterText(overflow, options.shortcuts);

	return makeLineComponent((w) => {
		const lines = [renderColoredSegments(headerSegments, w, theme)];
		for (const entry of visible) {
			lines.push(renderColoredSegments(widgetPaneRowSegments(entry), w, theme));
		}
		lines.push(paint(theme, "dim", clip(footer, w)));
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

function computePeekViewportRows(host: RexUiHostLike): number {
	const rows = host.size().rows;
	if (typeof rows !== "number" || !Number.isFinite(rows)) {
		return DEFAULT_PEEK_VIEWPORT_ROWS;
	}
	return Math.max(6, Math.min(30, Math.floor(rows) - 8));
}

function formatPeekHeader(left: string, right: string, width: number): string {
	const leftLen = Array.from(left).length;
	const rightLen = Array.from(right).length;
	if (leftLen + 2 + rightLen <= width) {
		return `${left}${" ".repeat(width - leftLen - rightLen)}${right}`;
	}
	if (rightLen + 4 <= width) {
		return `${clip(left, width - rightLen - 2)}  ${right}`;
	}
	return clip(`${left}  ${right}`, width);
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

	const initialViewport = computePeekViewportRows(options.host);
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
				const viewport = computePeekViewportRows(options.host);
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
			const viewport = computePeekViewportRows(options.host);
			const maxScroll = Math.max(0, lines.length - viewport);
			if (pinnedToBottom) {
				scrollOffset = maxScroll;
			} else if (scrollOffset > maxScroll) {
				scrollOffset = maxScroll;
				pinnedToBottom = scrollOffset >= maxScroll;
			}
			const visible = lines.slice(scrollOffset, scrollOffset + viewport);
			const statusParts: string[] = [
				lines.length === 0
					? "empty"
					: `lines ${scrollOffset + 1}-${scrollOffset + visible.length} of ${lines.length}`,
			];
			if (truncated) statusParts.push("(truncated)");
			if (refreshing) statusParts.push("refreshing…");
			const out: string[] = [paint(theme, "accent", formatPeekHeader(left, statusParts.join(" "), w))];
			if (errorMessage !== undefined) {
				out.push(paint(theme, "error", clip(errorMessage, w)));
			}
			if (lines.length === 0) {
				out.push(paint(theme, "dim", clip("(no output)", w)));
			} else {
				for (const line of visible) {
					out.push(paint(theme, "toolOutput", clip(line, w)));
				}
			}
			out.push(paint(theme, "dim", clip(footerText, w)));
			return out;
		},
		handleInput(data: string): void {
			if (closed) return;
			const viewport = computePeekViewportRows(options.host);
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

			switch (data) {
				case "j":
				case "\x1b[B":
					setScroll(scrollOffset + 1);
					return;
				case "k":
				case "\x1b[A":
					setScroll(scrollOffset - 1);
					return;
				case "d":
				case "\x1b[6~":
					setScroll(scrollOffset + pageStep);
					return;
				case "u":
				case "\x1b[5~":
					setScroll(scrollOffset - pageStep);
					return;
				case "g":
					setScroll(0);
					return;
				case "G":
					setScroll(maxScroll);
					return;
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
					finish({ action: "focus" });
					return;
				case "q":
				case "\x1b":
				case "\x03":
					finish({ action: "close" });
					return;
				default:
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
