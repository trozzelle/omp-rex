import { formatPaneSummary, type DrainedPaneEvent, type PaneEntry } from "./pane-registry.ts";

export const REX_CONTEXT_MARKER = "<!-- omp-rex:context -->";
export const REX_CONTEXT_END_MARKER = "<!-- /omp-rex:context -->";

const MAX_CONTEXT_LINE_CHARS = 240;

export interface RexContextData {
	readonly rexBlock: string;
	readonly sessionId?: string | null;
	readonly panes?: readonly PaneEntry[];
	readonly recentEvents?: readonly DrainedPaneEvent[];
}

function sanitizeContextLine(raw: string, maxChars = MAX_CONTEXT_LINE_CHARS): string {
	const cleaned = raw
		.replaceAll(REX_CONTEXT_MARKER, "")
		.replaceAll(REX_CONTEXT_END_MARKER, "")
		.replace(/<!--|-->/g, "")
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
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

function replaceExistingBlockInString(prompt: string, block: string): string | null {
	const startIdx = prompt.indexOf(REX_CONTEXT_MARKER);
	if (startIdx === -1) return null;
	const endIdx = prompt.lastIndexOf(REX_CONTEXT_END_MARKER);
	if (endIdx !== -1 && endIdx >= startIdx) {
		const afterEnd = endIdx + REX_CONTEXT_END_MARKER.length;
		return `${prompt.slice(0, startIdx)}${block}${prompt.slice(afterEnd)}`;
	}
	return `${prompt.slice(0, startIdx)}${block}`;
}

export function appendRexContext(
	systemPrompt: string | string[] | undefined,
	input: string | RexContextData,
): string | string[] | undefined {
	if (systemPrompt === undefined) return undefined;
	const block = buildRexContextBlock(input);

	if (Array.isArray(systemPrompt)) {
		const existingIdx = systemPrompt.findIndex(
			(part) => typeof part === "string" && part.includes(REX_CONTEXT_MARKER),
		);
		if (existingIdx !== -1) {
			const replaced = [...systemPrompt];
			replaced[existingIdx] = replaceExistingBlockInString(systemPrompt[existingIdx], block) ?? block;
			return replaced;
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
