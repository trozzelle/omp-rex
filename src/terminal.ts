import fs from "node:fs";

export type TerminalWriteSink = (sequence: string) => boolean;

export function hasInteractiveTty(): boolean {
	return Boolean(process.stdout.isTTY || process.stderr.isTTY);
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

	try {
		const buf = Buffer.from(sequence, "utf8");
		let offset = 0;
		while (offset < buf.length) {
			const written = fs.writeSync(fd, buf, offset, buf.length - offset);
			if (written <= 0) return false;
			offset += written;
		}
		return true;
	} catch {
		return false;
	}
}
