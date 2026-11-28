import type { HostPort } from "../src/program-resume.ts";
import type { ProcessExecResult, RexProcessPort } from "../src/rex.ts";
import type { TerminalPort } from "../src/terminal.ts";

export interface MemoryHostAdapter extends HostPort {
	setPlatform(platform: NodeJS.Platform): void;
	setUid(uid: number): void;
	setNowMs(nowMs: number): void;
	addFile(filePath: string): void;
	removeFile(filePath: string): void;
}

export function createMemoryHostAdapter(
	opts: {
		platform?: NodeJS.Platform;
		pid?: number;
		uid?: number;
		nowMs?: number;
		env?: NodeJS.ProcessEnv;
		homeDir?: string;
		existingFiles?: Iterable<string>;
		fileExists?: (filePath: string) => boolean;
	} = {},
): MemoryHostAdapter {
	let platform: NodeJS.Platform = opts.platform ?? "darwin";
	let uid = opts.uid ?? 501;
	let nowMs = opts.nowMs ?? 1_795_543_200_000;
	const files = new Set<string>(opts.existingFiles ?? []);
	const env = opts.env ?? {};
	const homeDir = opts.homeDir ?? "/home/u";
	const pid = opts.pid ?? 4242;

	return {
		get platform() {
			return platform;
		},
		pid,
		env,
		homeDir,
		getUid: () => uid,
		nowMs: () => nowMs,
		fileExists: (p) => (opts.fileExists ? opts.fileExists(p) : files.has(p)),
		setPlatform(next) {
			platform = next;
		},
		setUid(next) {
			uid = next;
		},
		setNowMs(next) {
			nowMs = next;
		},
		addFile(p) {
			files.add(p);
		},
		removeFile(p) {
			files.delete(p);
		},
	};
}

export interface MemoryTerminalAdapter extends TerminalPort {
	readonly writes: string[];
	setTty(tty: boolean): void;
	setAllowWrite(allow: boolean): void;
}

export function createMemoryTerminalAdapter(
	opts: {
		tty?: boolean;
		allowWrite?: boolean;
	} = {},
): MemoryTerminalAdapter {
	let tty = opts.tty ?? true;
	let allowWrite = opts.allowWrite ?? true;
	const writes: string[] = [];

	return {
		writes,
		isInteractiveTty: () => tty,
		writeOsc(sequence: string) {
			if (!allowWrite) return false;
			writes.push(sequence);
			return true;
		},
		setTty(next) {
			tty = next;
		},
		setAllowWrite(next) {
			allowWrite = next;
		},
	};
}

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
