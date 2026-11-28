import { createRequire } from "node:module";
import path from "node:path";

export const STATE_SYMBOL = Symbol.for("omp-rex");

export const SESSION_ENV_VARS = [
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CODING_AGENT_DIR",
	"PI_CONFIG_DIR",
	"PI_CONFIG_FILES",
] as const;

export type SessionEnvVar = (typeof SESSION_ENV_VARS)[number];

const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;

export interface ResumeReportRecord {
	argv: string[];
	cwd: string;
	timestamp: number;
	sessionId: string;
	sequenceBytes: number;
}

export interface OmpRexState {
	readonly token: string | null;
	readonly tokenCaptured: boolean;
	readonly tokenCEnvironScrubbed: boolean;
	readonly tokenInvalid: boolean;
	readonly launchCwd: string;
	readonly launchExecBasename: string;
	readonly launchArgv: readonly string[];
	readonly launchEnvFlags: Readonly<Record<SessionEnvVar, boolean>>;
	readonly nestedTerminal: string | null;
	lastTime: number;
	hasReported: boolean;
	lastReport: ResumeReportRecord | null;
	lastSkipReason: string | null;
	pendingSessionId: string | null;
	warnedUntrusted: boolean;
	inlinePromptWarning: boolean;
}

function detectNestedTerminal(env: NodeJS.ProcessEnv): string | null {
	if (env.TMUX) return "tmux";
	if (env.STY) return "screen";
	if (env.SCRIPT) return "script";
	return null;
}

const MUSL_ARCH_MAP: Record<string, string> = {
	x64: "x86_64",
	arm64: "aarch64",
	arm: "armhf",
	ia32: "i386",
	riscv64: "riscv64",
	s390x: "s390x",
	ppc64: "powerpc64le",
};

export function getLibcCandidates(
	platform: NodeJS.Platform,
	arch: string,
	suffix: string,
): string[] {
	if (platform === "darwin") return [`libSystem.${suffix}`];
	if (platform === "freebsd") return [`libc.${suffix}.7`, `libc.${suffix}`];
	const muslArch = MUSL_ARCH_MAP[arch] ?? arch;
	return [
		`libc.${suffix}.6`,
		`libc.musl-${muslArch}.${suffix}.1`,
		`ld-musl-${muslArch}.${suffix}.1`,
		`libc.${suffix}`,
	];
}

// Note: POSIX unsetenv() is MT-Unsafe if native threads read getenv() concurrently.
// This is invoked at most once during synchronous startup module initialization
// before tool/MCP/subagent execution to minimize any concurrency window.
function unsetProcessCEnviron(name: string): boolean {
	if (process.platform === "win32") return false;
	try {
		const req = createRequire(import.meta.url);
		const ffi = req("bun:ffi") as {
			dlopen: (
				lib: string,
				symbols: Record<string, { args: unknown[]; returns: unknown }>,
			) => { symbols: { unsetenv: (buf: Buffer) => number }; close?: () => void };
			FFIType: { cstring: unknown; int: unknown };
			suffix: string;
		};
		const candidates = getLibcCandidates(process.platform, process.arch, ffi.suffix);
		const nameBuf = Buffer.from(`${name}\0`, "utf8");
		for (const libName of candidates) {
			try {
				const lib = ffi.dlopen(libName, {
					unsetenv: { args: [ffi.FFIType.cstring], returns: ffi.FFIType.int },
				});
				try {
					return lib.symbols.unsetenv(nameBuf) === 0;
				} finally {
					lib.close?.();
				}
			} catch {
				// Try next candidate library name.
			}
		}
	} catch {
		// Non-Bun runtime or FFI unavailable.
	}
	return false;
}

export function captureAndScrubState(
	env: NodeJS.ProcessEnv = process.env,
	cwd: string = process.cwd(),
	execPath: string = process.execPath,
	argv: string[] = process.argv,
): OmpRexState {
	const rawToken = env.OSC7577_TOKEN;
	let tokenCEnvironScrubbed = false;
	if (rawToken !== undefined) {
		delete env.OSC7577_TOKEN;
		if (env === process.env) {
			if (typeof Bun !== "undefined" && Bun.env && Bun.env !== process.env) {
				delete Bun.env.OSC7577_TOKEN;
			}
			// In Bun, `delete process.env.X` does not call POSIX unsetenv() on C
			// `environ`, so OMP's native Rust shell/PTY still inherits the token
			// unless we clear C `environ` explicitly.
			tokenCEnvironScrubbed = unsetProcessCEnviron("OSC7577_TOKEN");
		}
	}

	let token: string | null = null;
	let tokenCaptured = false;
	let tokenInvalid = false;

	if (typeof rawToken === "string" && rawToken.length > 0) {
		if (TOKEN_RE.test(rawToken)) {
			token = rawToken;
			tokenCaptured = true;
		} else {
			tokenInvalid = true;
		}
	}

	const launchEnvFlags = {} as Record<SessionEnvVar, boolean>;
	for (const key of SESSION_ENV_VARS) {
		launchEnvFlags[key] = typeof env[key] === "string" && env[key]!.length > 0;
	}
	const frozenLaunchArgv = Object.freeze([...argv]);
	const frozenLaunchEnvFlags = Object.freeze(launchEnvFlags);

	const state = {
		lastTime: 0,
		hasReported: false,
		lastReport: null,
		lastSkipReason: null,
		pendingSessionId: null,
		warnedUntrusted: false,
		inlinePromptWarning: false,
	} as OmpRexState;

	Object.defineProperties(state, {
		token: { value: token, writable: false, enumerable: false, configurable: false },
		tokenCaptured: { value: tokenCaptured, writable: false, enumerable: true, configurable: false },
		tokenCEnvironScrubbed: {
			value: tokenCEnvironScrubbed,
			writable: false,
			enumerable: true,
			configurable: false,
		},
		tokenInvalid: { value: tokenInvalid, writable: false, enumerable: true, configurable: false },
		launchCwd: { value: cwd, writable: false, enumerable: true, configurable: false },
		launchExecBasename: {
			value: path.basename(execPath),
			writable: false,
			enumerable: true,
			configurable: false,
		},
		launchArgv: { value: frozenLaunchArgv, writable: false, enumerable: true, configurable: false },
		launchEnvFlags: {
			value: frozenLaunchEnvFlags,
			writable: false,
			enumerable: true,
			configurable: false,
		},
		nestedTerminal: {
			value: detectNestedTerminal(env),
			writable: false,
			enumerable: true,
			configurable: false,
		},
	});

	return state;
}

export function getOrInitState(): OmpRexState {
	const host = globalThis as Record<symbol, OmpRexState | undefined>;
	const existing = host[STATE_SYMBOL];
	if (existing) return existing;

	const created = captureAndScrubState();
	Object.defineProperty(globalThis, STATE_SYMBOL, {
		value: created,
		writable: false,
		enumerable: false,
		configurable: false,
	});
	return created;
}

export function nextMonotonicTime(state: OmpRexState, nowMs: number = Date.now()): number {
	const sec = Math.floor(nowMs / 1000);
	const clamped = sec >= state.lastTime ? sec : state.lastTime;
	state.lastTime = clamped;
	return clamped;
}
