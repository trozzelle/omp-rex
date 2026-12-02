import { formatPaneSummary, type DrainedPaneEvent, type PaneEntry } from "./pane-registry.ts";
import { sanitizeSingleLine } from "./text.ts";

export const REX_CONTEXT_MARKER = "<!-- omp-rex:context -->";
export const REX_CONTEXT_END_MARKER = "<!-- /omp-rex:context -->";

const MAX_CONTEXT_LINE_CHARS = 240;
const START_LINE_RE = /^<!-- omp-rex:context -->\r?$/gm;
const END_LINE_RE = /^<!-- \/omp-rex:context -->\r?$/gm;

export interface RexContextData {
	readonly rexBlock: string;
	readonly sessionId?: string | null;
	readonly panes?: readonly PaneEntry[];
	readonly recentEvents?: readonly DrainedPaneEvent[];
}

function sanitizeContextLine(raw: string, maxChars = MAX_CONTEXT_LINE_CHARS): string {
	let cleaned = sanitizeSingleLine(raw, Number.MAX_SAFE_INTEGER);
	let prev: string;
	do {
		prev = cleaned;
		cleaned = cleaned
			.replaceAll(REX_CONTEXT_MARKER, "")
			.replaceAll(REX_CONTEXT_END_MARKER, "")
			.replace(/<!--|-->/g, "");
	} while (cleaned !== prev);
	return sanitizeSingleLine(cleaned, maxChars);
}

export function buildRexContextBlock(input: string | RexContextData): string {
	const data: RexContextData = typeof input === "string" ? { rexBlock: input } : input;
	const sessionPart = data.sessionId ? `, session=${sanitizeContextLine(data.sessionId, 128)}` : "";
	const lines: string[] = [
		REX_CONTEXT_MARKER,
		`This OMP session is running inside a Rex terminal pane (REX_BLOCK=${sanitizeContextLine(data.rexBlock, 128)}${sessionPart}).`,
		"When using the `rex` CLI, commands default to this Rex session and pane unless you target another one explicitly.",
	];

	if (data.panes && data.panes.length > 0) {
		lines.push("Tracked Rex panes (use `rex_pane` tool to read/interact):");
		for (const entry of data.panes) {
			lines.push(sanitizeContextLine(formatPaneSummary(entry)));
		}
	}

	if (data.recentEvents && data.recentEvents.length > 0) {
		lines.push("Recent Rex pane events:");
		for (const item of data.recentEvents.slice(-15)) {
			lines.push(`- ${sanitizeContextLine(item.event.summary)}`);
		}
	}

	lines.push(REX_CONTEXT_END_MARKER);
	return lines.join("\n");
}

function findLastStandaloneBlockRange(prompt: string): { start: number; end: number } | null {
	const starts: number[] = [];
	const ends: Array<{ start: number; end: number }> = [];
	for (const match of prompt.matchAll(START_LINE_RE)) {
		if (match.index !== undefined) starts.push(match.index);
	}
	for (const match of prompt.matchAll(END_LINE_RE)) {
		if (match.index !== undefined) {
			ends.push({ start: match.index, end: match.index + match[0].length });
		}
	}
	if (starts.length === 0 || ends.length === 0) return null;
	const lastEnd = ends[ends.length - 1];
	for (let i = starts.length - 1; i >= 0; i--) {
		if (starts[i] < lastEnd.start) {
			return { start: starts[i], end: lastEnd.end };
		}
	}
	return null;
}

function replaceExistingBlockInString(prompt: string, block: string): string | null {
	const range = findLastStandaloneBlockRange(prompt);
	if (!range) return null;
	return `${prompt.slice(0, range.start)}${block}${prompt.slice(range.end)}`;
}

export function appendRexContext(
	systemPrompt: string | string[] | undefined,
	input: string | RexContextData,
): string | string[] | undefined {
	if (systemPrompt === undefined) return undefined;
	const block = buildRexContextBlock(input);

	if (Array.isArray(systemPrompt)) {
		for (let i = systemPrompt.length - 1; i >= 0; i--) {
			const part = systemPrompt[i];
			if (typeof part !== "string") continue;
			const nextPart = replaceExistingBlockInString(part, block);
			if (nextPart !== null) {
				const replaced = [...systemPrompt];
				replaced[i] = nextPart;
				return replaced;
			}
		}
		return [...systemPrompt, block];
	}

	if (typeof systemPrompt !== "string") return undefined;

	const replaced = replaceExistingBlockInString(systemPrompt, block);
	if (replaced !== null) {
		return replaced;
	}
	return systemPrompt.length > 0 ? `${systemPrompt}\n\n${block}` : block;
}
