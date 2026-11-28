import fs from "node:fs";

export type TerminalWriteSink = (sequence: string) => boolean;

export interface TerminalPort {
	isInteractiveTty(): boolean;
	writeOsc(sequence: string): boolean;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
	if (ms > 0) Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

export function hasInteractiveTty(): boolean {
	return Boolean(process.stdout.isTTY || process.stderr.isTTY);
}

export function writeBufferToFd(
	fd: number,
	buf: Buffer,
	deps: {
		writeSync?: (fd: number, buffer: Uint8Array, offset: number, length: number) => number;
		sleepMs?: (ms: number) => void;
		nowMs?: () => number;
		maxRetryMs?: number;
	} = {},
): boolean {
	const writeFn = deps.writeSync ?? fs.writeSync;
	const sleep = deps.sleepMs ?? sleepSync;
	const now = deps.nowMs ?? Date.now;
	const maxRetryMs = deps.maxRetryMs ?? 200;

	let offset = 0;
	let retryStartMs: number | null = null;
	let eintrCount = 0;
	let backoffMs = 1;

	while (offset < buf.length) {
		try {
			const written = writeFn(fd, buf, offset, buf.length - offset);
			if (written <= 0) return false;
			offset += written;
			retryStartMs = null;
			eintrCount = 0;
			backoffMs = 1;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code === "EINTR") {
				if (++eintrCount > 32) return false;
				continue;
			}
			if (code === "EAGAIN" || code === "EWOULDBLOCK") {
				const t = now();
				if (retryStartMs === null) retryStartMs = t;
				const elapsed = t - retryStartMs;
				if (elapsed >= maxRetryMs) return false;
				sleep(Math.min(backoffMs, maxRetryMs - elapsed));
				backoffMs = Math.min(backoffMs * 2, 16);
				continue;
			}
			return false;
		}
	}
	return true;
}

export function writeOscAtomic(sequence: string, sink?: TerminalWriteSink): boolean {
	if (sink) {
		try {
			return sink(sequence);
		} catch {
			return false;
		}
	}

	// OMP redirects OS fd 2 (stderr) in interactive TUI mode to keep native logs
	// off-screen while keeping process.stderr.isTTY true. Always prefer stdout
	// (fd 1), matching OMP's own OSC 7501 emitter.
	const fd = process.stdout.isTTY
		? process.stdout.fd
		: process.stderr.isTTY
			? process.stderr.fd
			: -1;
	if (fd < 0) return false;

	return writeBufferToFd(fd, Buffer.from(sequence, "utf8"));
}

export const nodeTerminalAdapter: TerminalPort = {
	isInteractiveTty: hasInteractiveTty,
	writeOsc: (sequence) => writeOscAtomic(sequence),
};
