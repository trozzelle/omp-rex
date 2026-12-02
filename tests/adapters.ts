import type {
	ProcessExecOptions,
	ProcessExecResult,
	RexEventStreamHandle,
	RexProcessPort,
} from "../src/rex.ts";

export interface FakeEventStream extends RexEventStreamHandle {
	readonly bin: string;
	readonly args: readonly string[];
	killed: boolean;
	emitLine(line: string): void;
	emitClose(code?: number | null, error?: string): void;
}

export interface MemoryRexProcessAdapter extends RexProcessPort {
	readonly calls: Array<{
		bin: string;
		args: readonly string[];
		timeoutMs: number;
		options?: ProcessExecOptions;
	}>;
	readonly eventStreams: FakeEventStream[];
}

export function createMemoryRexProcessAdapter(opts: {
	platform?: NodeJS.Platform;
	binaries?: Iterable<string>;
	exec: (
		bin: string,
		args: readonly string[],
		timeoutMs: number,
		signal?: AbortSignal,
		options?: ProcessExecOptions,
	) => Promise<ProcessExecResult> | ProcessExecResult;
}): MemoryRexProcessAdapter {
	const bins = new Set<string>(opts.binaries ?? []);
	const calls: Array<{
		bin: string;
		args: readonly string[];
		timeoutMs: number;
		options?: ProcessExecOptions;
	}> = [];
	const eventStreams: FakeEventStream[] = [];

	return {
		platform: opts.platform ?? "darwin",
		calls,
		eventStreams,
		async exec(bin, args, timeoutMs, signal, options) {
			calls.push({ bin, args: [...args], timeoutMs, ...(options ? { options } : {}) });
			if (signal?.aborted) return { ok: false, error: "aborted" };
			return opts.exec(bin, args, timeoutMs, signal, options);
		},
		spawnEvents(bin, args) {
			const lineCbs: Array<(line: string) => void> = [];
			const closeCbs: Array<(code: number | null, error?: string) => void> = [];
			let closed = false;
			const stream: FakeEventStream = {
				bin,
				args: [...args],
				killed: false,
				onLine(cb) {
					lineCbs.push(cb);
				},
				onClose(cb) {
					closeCbs.push(cb);
				},
				kill() {
					stream.killed = true;
					if (!closed) {
						closed = true;
						for (const cb of closeCbs) cb(null);
					}
				},
				emitLine(line) {
					if (closed) return;
					for (const cb of lineCbs) cb(line);
				},
				emitClose(code = null, error?: string) {
					if (closed) return;
					closed = true;
					for (const cb of closeCbs) cb(code, error);
				},
			};
			eventStreams.push(stream);
			return stream;
		},
		hasBinary: (binPath) => bins.has(binPath),
	};
}
