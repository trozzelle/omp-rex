import { createRequire } from "node:module";
import path from "node:path";
import { formatOsc7577Clear, formatOsc7577Report } from "./osc7577.ts";

export const STATE_SYMBOL = Symbol.for("omp-rex");

export const SESSION_ENV_VARS = [
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CODING_AGENT_DIR",
	"PI_CONFIG_DIR",
	"PI_CONFIG_FILES",
] as const;

export type SessionEnvVar = (typeof SESSION_ENV_VARS)[number];
export type NestedTerminal = "tmux" | "screen" | "script";
export type TokenStatus = "scrubbed" | "js_only" | "invalid" | "absent";

const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;

export interface LaunchSnapshot {
	readonly cwd: string;
	readonly execBasename: string;
	readonly argv: readonly string[];
	readonly envFlags: Readonly<Record<SessionEnvVar, boolean>>;
	readonly nestedTerminal: NestedTerminal | null;
}

export interface ResumeReportRecord {
	readonly argv: readonly string[];
	readonly cwd: string;
	readonly timestamp: number;
	readonly sessionId: string;
	readonly sequenceBytes: number;
}

export interface LedgerSnapshot {
	readonly tokenCaptured: boolean;
	readonly tokenCEnvironScrubbed: boolean;
	readonly tokenInvalid: boolean;
	readonly tokenStatus: TokenStatus;
	readonly launch: LaunchSnapshot;
	readonly hasReported: boolean;
	readonly lastReport: ResumeReportRecord | null;
	readonly lastSkipReason: string | null;
	readonly pendingSessionId: string | null;
	readonly warnedUntrusted: boolean;
}

export type MintSequenceRequest =
	| {
			readonly kind: "report";
			readonly pid: number;
			readonly argv: readonly string[];
			readonly cwd: string;
			readonly nowMs?: number;
	  }
	| {
			readonly kind: "clear";
			readonly pid: number;
			readonly nowMs?: number;
	  };

export type MintSequenceResult =
	| {
			readonly ok: true;
			readonly sequence: string;
			readonly bytes: number;
			readonly timestamp: number;
	  }
	| { readonly ok: false; readonly reason: string };

export type LedgerTransition =
	| { readonly kind: "reported"; readonly report: ResumeReportRecord }
	| {
			readonly kind: "cleared";
			readonly reason: string;
			readonly pendingSessionId?: string | null;
	  }
	| {
			readonly kind: "skipped";
			readonly reason: string;
			readonly pendingSessionId?: string | null;
	  }
	| { readonly kind: "pending_cleared"; readonly ifNotSessionId?: string }
	| { readonly kind: "trust_latched" };

export interface ProcessCaptureInput {
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly execPath?: string;
	readonly argv?: readonly string[];
}

export interface ProcessLedger {
	/** Readable directly on globalThis[Symbol.for("omp-rex")] for scripts/omp/smoke-load.sh. */
	readonly tokenCaptured: boolean;
	readonly launch: LaunchSnapshot;
	snapshot(): LedgerSnapshot;
	mintSequence(req: MintSequenceRequest): MintSequenceResult;
	record(transition: LedgerTransition): void;
}

function detectNestedTerminal(env: NodeJS.ProcessEnv): NestedTerminal | null {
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

export function createProcessLedger(input: ProcessCaptureInput = {}): ProcessLedger {
	const env = input.env ?? process.env;
	const cwd = input.cwd ?? process.cwd();
	const execPath = input.execPath ?? process.execPath;
	const argv = input.argv ?? process.argv;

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

	// Token stays strictly inside this closure — never stored as a property.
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

	const tokenStatus: TokenStatus = tokenCaptured
		? tokenCEnvironScrubbed
			? "scrubbed"
			: "js_only"
		: tokenInvalid
			? "invalid"
			: "absent";

	const envFlags = {} as Record<SessionEnvVar, boolean>;
	for (const key of SESSION_ENV_VARS) {
		envFlags[key] = typeof env[key] === "string" && env[key]!.length > 0;
	}

	const launch: LaunchSnapshot = Object.freeze({
		cwd,
		execBasename: path.basename(execPath),
		argv: Object.freeze([...argv]),
		envFlags: Object.freeze(envFlags),
		nestedTerminal: detectNestedTerminal(env),
	});

	let lastTime = 0;
	let hasReported = false;
	let lastReport: ResumeReportRecord | null = null;
	let lastSkipReason: string | null = null;
	let pendingSessionId: string | null = null;
	let warnedUntrusted = false;

	function computeNextTime(nowMs: number): number {
		const sec = Math.floor(nowMs / 1000);
		return sec >= lastTime ? sec : lastTime;
	}

	const ledger: ProcessLedger = {
		tokenCaptured,
		launch,

		snapshot(): LedgerSnapshot {
			return Object.freeze({
				tokenCaptured,
				tokenCEnvironScrubbed,
				tokenInvalid,
				tokenStatus,
				launch,
				hasReported,
				lastReport,
				lastSkipReason,
				pendingSessionId,
				warnedUntrusted,
			});
		},

		mintSequence(req: MintSequenceRequest): MintSequenceResult {
			if (!token) {
				return {
					ok: false,
					reason: tokenInvalid ? "invalid_osc7577_token" : "no_osc7577_token",
				};
			}
			if (req.kind === "clear" && !hasReported) {
				return { ok: false, reason: "not_reported" };
			}

			const timestamp = computeNextTime(req.nowMs ?? Date.now());
			const formatted =
				req.kind === "clear"
					? formatOsc7577Clear({ pid: req.pid, time: timestamp, token })
					: formatOsc7577Report({
							pid: req.pid,
							time: timestamp,
							argv: [...req.argv],
							cwd: req.cwd,
							token,
						});

			if (!formatted.ok) {
				return formatted;
			}

			lastTime = timestamp;
			return {
				ok: true,
				sequence: formatted.sequence,
				bytes: formatted.bytes,
				timestamp,
			};
		},

		record(transition: LedgerTransition): void {
			switch (transition.kind) {
				case "reported":
					hasReported = true;
					lastReport = Object.freeze({
						...transition.report,
						argv: Object.freeze([...transition.report.argv]),
					});
					lastSkipReason = null;
					pendingSessionId = null;
					break;
				case "cleared":
					hasReported = false;
					lastReport = null;
					lastSkipReason = transition.reason;
					pendingSessionId = transition.pendingSessionId ?? null;
					break;
				case "skipped":
					lastSkipReason = transition.reason;
					if (transition.pendingSessionId !== undefined) {
						pendingSessionId = transition.pendingSessionId;
					}
					break;
				case "pending_cleared":
					if (
						pendingSessionId !== null &&
						(transition.ifNotSessionId === undefined ||
							pendingSessionId !== transition.ifNotSessionId)
					) {
						pendingSessionId = null;
					}
					break;
				case "trust_latched":
					warnedUntrusted = true;
					break;
			}
		},
	};

	return Object.freeze(ledger);
}

export function getProcessLedger(): ProcessLedger {
	const host = globalThis as Record<symbol, ProcessLedger | undefined>;
	const existing = host[STATE_SYMBOL];
	if (existing) return existing;

	const created = createProcessLedger();
	Object.defineProperty(globalThis, STATE_SYMBOL, {
		value: created,
		writable: false,
		enumerable: false,
		configurable: false,
	});
	return created;
}
