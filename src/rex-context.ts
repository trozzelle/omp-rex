import { shortBlockId, type DrainedPaneEvent, type PaneEntry } from "./pane-registry.ts";

export const REX_CONTEXT_MARKER = "<!-- omp-rex:context -->";
export const REX_CONTEXT_END_MARKER = "<!-- /omp-rex:context -->";

export interface RexContextData {
	readonly rexBlock: string;
	readonly sessionId?: string | null;
	readonly panes?: readonly PaneEntry[];
	readonly recentEvents?: readonly DrainedPaneEvent[];
}

function formatTrackedPaneSummary(entry: PaneEntry): string {
	const mode = entry.writable ? "rw" : "ro";
	const wake = entry.wakeOnFail ? ", wake" : "";
	const state =
		entry.state === "exited" && entry.lastExit
			? `exited(${entry.lastExit.exitCode})`
			: entry.foreground
				? `running: ${entry.foreground.name}`
				: entry.state;
	const ports =
		entry.ports.length > 0
			? `, ports: ${entry.ports.map((p) => `${p.address}:${p.port}`).join(", ")}`
			: "";
	return `- ${entry.label} [${shortBlockId(entry.blockId)}] (${entry.role}, ${mode}${wake}, ${state}${ports})`;
}

export function buildRexContextBlock(input: string | RexContextData): string {
	const data: RexContextData = typeof input === "string" ? { rexBlock: input } : input;
	const sessionPart = data.sessionId ? `, session=${data.sessionId}` : "";
	const lines: string[] = [
		REX_CONTEXT_MARKER,
		`This OMP session is running inside a Rex terminal pane (REX_BLOCK=${data.rexBlock}${sessionPart}).`,
		"When using the `rex` CLI, commands default to this Rex session and pane unless you target another one explicitly.",
	];

	if (data.panes && data.panes.length > 0) {
		lines.push("Tracked Rex panes (use `rex_pane` tool to read/interact):");
		for (const entry of data.panes) {
			lines.push(formatTrackedPaneSummary(entry));
		}
	}

	if (data.recentEvents && data.recentEvents.length > 0) {
		lines.push("Recent Rex pane events:");
		for (const item of data.recentEvents.slice(-15)) {
			lines.push(`- ${item.event.summary}`);
		}
	}

	lines.push(REX_CONTEXT_END_MARKER);
	return lines.join("\n");
}

function replaceExistingBlockInString(prompt: string, block: string): string | null {
	const startIdx = prompt.indexOf(REX_CONTEXT_MARKER);
	if (startIdx === -1) return null;
	const endIdx = prompt.indexOf(REX_CONTEXT_END_MARKER, startIdx);
	if (endIdx !== -1) {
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
			replaced[existingIdx] = block;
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
