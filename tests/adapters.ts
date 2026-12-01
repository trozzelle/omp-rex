import type { ProcessExecResult, RexProcessPort } from "../src/rex.ts";

export interface MemoryRexProcessAdapter extends RexProcessPort {
	readonly calls: Array<{ bin: string; args: readonly string[]; timeoutMs: number }>;
}

export function createMemoryRexProcessAdapter(opts: {
	platform?: NodeJS.Platform;
	binaries?: Iterable<string>;
	exec: (
		bin: string,
		args: readonly string[],
		timeoutMs: number,
	) => Promise<ProcessExecResult> | ProcessExecResult;
}): MemoryRexProcessAdapter {
	const bins = new Set<string>(opts.binaries ?? []);
	const calls: Array<{ bin: string; args: readonly string[]; timeoutMs: number }> = [];

	return {
		platform: opts.platform ?? "darwin",
		calls,
		async exec(bin, args, timeoutMs) {
			calls.push({ bin, args: [...args], timeoutMs });
			return opts.exec(bin, args, timeoutMs);
		},
		hasBinary: (binPath) => bins.has(binPath),
	};
}
