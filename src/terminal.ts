import fs from "node:fs";

export type TerminalWriteSink = (sequence: string) => boolean;

export function hasInteractiveTty(): boolean {
	return Boolean(process.stderr.isTTY || process.stdout.isTTY);
}

export function writeOscAtomic(sequence: string, sink?: TerminalWriteSink): boolean {
	if (sink) {
		try {
			return sink(sequence);
		} catch {
			return false;
		}
	}

	const fd = process.stderr.isTTY
		? process.stderr.fd
		: process.stdout.isTTY
			? process.stdout.fd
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
