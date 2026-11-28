export { isValidRexBlock } from "./rex.ts";

export const REX_CONTEXT_MARKER = "<!-- omp-rex:context -->";

export function buildRexContextBlock(rexBlock: string): string {
	return [
		REX_CONTEXT_MARKER,
		`This OMP session is running inside a Rex terminal pane (REX_BLOCK=${rexBlock}).`,
		"When using the `rex` CLI, commands default to this Rex session and pane unless you target another one explicitly.",
	].join("\n");
}

export function appendRexContext(
	systemPrompt: string | string[] | undefined,
	rexBlock: string,
): string | string[] | undefined {
	if (systemPrompt === undefined) return undefined;
	const block = buildRexContextBlock(rexBlock);

	if (Array.isArray(systemPrompt)) {
		if (systemPrompt.some((part) => typeof part === "string" && part.includes(REX_CONTEXT_MARKER))) {
			return systemPrompt;
		}
		return [...systemPrompt, block];
	}

	if (typeof systemPrompt !== "string") return undefined;

	if (systemPrompt.includes(REX_CONTEXT_MARKER)) {
		return systemPrompt;
	}
	return systemPrompt.length > 0 ? `${systemPrompt}\n\n${block}` : block;
}
