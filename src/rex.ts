import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OMP_FLAG_SPECS, getOmpFlagSpec, type FlagValuesArity } from "./cli-flags.ts";
import { clampInt, type PaneSpawnPlacement } from "./config.ts";
import { parseClientList, type RexClientListResult } from "./rex-clients.ts";
import { sanitizeSingleLine } from "./text.ts";

export type {
	RexClientInfo,
	RexClientKind,
	RexClientListResult,
	RexClientPlatform,
	RexConnectedClient,
} from "./rex-clients.ts";

export const MAC_APP_REX_BIN =
	"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
export const REX_TERMINAL_CREATOR = "com.superlogical.terminal";
export const OMP_TRUST_ENV_VARS = ["PI_CODING_AGENT_DIR", "OMP_PROFILE"] as const;
export const DEFAULT_CLIPBOARD_READ_BYTES = 49_152;
export const MAX_CLIPBOARD_READ_BYTES = 983_040;

const REX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_EVENT_LINE_BYTES = 1024 * 1024;
const CAPTURE_TAIL_BYTES = 2 * 1024 * 1024;
const KILL_ESCALATION_MS = 1500;
export type RuleVariant = "full" | "minimal";
export type RexFlagValuesArity = FlagValuesArity | "many";
export type RexFlagAction = "keep" | "drop" | "refuse";

export interface RexTrustFlagRule {
	readonly action: RexFlagAction;
	/** Omitted when a bare scalar override in `changes` inherits arity from the base rule. */
	readonly values?: RexFlagValuesArity;
}

export type RexSessionMatcher =
	| { readonly kind: "under"; readonly dir: string }
	| { readonly kind: "uuid" };

export interface RexTrustRule {
	readonly hasFlagsTable: boolean;
	readonly flags: Readonly<Record<string, RexTrustFlagRule>>;
	readonly program?: string;
	readonly allowedVerbs?: readonly ("--resume" | "--restore")[];
	readonly sessionMatcher?: RexSessionMatcher;
	readonly keptEnv?: readonly string[];
}

export interface RuleGenerationOptions {
	readonly ompBinPath?: string;
	readonly sessionsDir?: string;
	readonly includeEnvRules?: boolean;
}

export type RexTrustRuleQueryResult =
	| { readonly ok: true; readonly rule: RexTrustRule | null }
	| { readonly ok: false; readonly error: string };

export interface RexResumeRecord {
	readonly ownerPid: number | null;
	readonly trusted: boolean;
	readonly chosen?: boolean;
	readonly source?: string;
	readonly rule?: string;
	readonly untrustedReason?: string;
	readonly command?: readonly string[];
	readonly reportedCommand?: readonly string[];
}

export type ResumeRecordsQueryResult =
	| { readonly ok: true; readonly records: readonly RexResumeRecord[] }
	| { readonly ok: false; readonly error: string };

export interface RexBlockInfo {
	readonly blockId: string;
	readonly label: string;
	readonly creatorName: string;
	readonly flavor: string;
	readonly placement: string;
	readonly windowId?: string;
}

export type RexBlockInspectResult =
	| { readonly ok: true; readonly sessionId: string; readonly block: RexBlockInfo }
	| { readonly ok: false; readonly error: string };

export type RexBlockListResult =
	| { readonly ok: true; readonly blocks: readonly RexBlockInfo[] }
	| { readonly ok: false; readonly error: string };

export interface RexSpawnOptions {
	readonly sessionId: string;
	/** Omitted for remote spawns (and anywhere no local anchor exists): `-b` is then not passed. */
	readonly anchorBlockId?: string;
	readonly command: readonly string[];
	/** Omitted when the terminal should start in the host's default directory: `--cwd` is then not passed. */
	readonly cwd?: string;
	readonly label: string;
	readonly placement: PaneSpawnPlacement;
	readonly ratio?: number;
	readonly focus?: boolean;
	readonly keepOpen?: boolean;
	readonly shell?: "login" | "interactive" | "none";
	/**
	 * Extra terminal environment, passed as `--env NAME=VALUE` (check `supportsSpawnEnv` first:
	 * older CLIs reject the flag). Saved with the terminal: never secrets.
	 */
	readonly env?: Readonly<Record<string, string>>;
	/** Run against this Rex host (label or server address) via `-S`. */
	readonly server?: string;
}

export type RexSpawnResult =
	| {
			readonly ok: true;
			readonly blockId: string;
			readonly placement: PaneSpawnPlacement;
			readonly warning?: string;
	  }
	| { readonly ok: false; readonly error: string };

export type RexCaptureResult =
	| { readonly ok: true; readonly text: string; readonly truncated?: boolean }
	| { readonly ok: false; readonly error: string };

export type RexSimpleResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export type RexConfigCheckResult =
	| { readonly ok: true; readonly output: string }
	| { readonly ok: false; readonly error: string; readonly output?: string };

export type RexTerminfoStatusResult =
	| { readonly ok: true; readonly ready: boolean; readonly output: string }
	| { readonly ok: false; readonly error: string };

export type RexLayoutDirection = "horizontal" | "vertical";
export type RexLayoutSide = "before" | "after";

export type RexLayoutBlockNode = {
	readonly block: {
		readonly flavor: string;
		readonly label?: string;
		readonly options?: Readonly<Record<string, unknown>>;
	};
};

export type RexLayoutSplitNode = {
	readonly split: {
		readonly direction: RexLayoutDirection;
		readonly ratio?: number;
		readonly before: RexLayoutNode;
		readonly after: RexLayoutNode;
	};
};

export type RexLayoutNode = RexLayoutBlockNode | RexLayoutSplitNode;

export type RexZoomResult =
	| { readonly ok: true; readonly blockId: string; readonly zoomed: boolean }
	| { readonly ok: false; readonly error: string };

export type RexFloatResult =
	| { readonly ok: true; readonly layerId: string }
	| { readonly ok: false; readonly error: string };

export type RexCreateWindowLayoutResult =
	| { readonly ok: true; readonly windowId: string; readonly blockIds: readonly string[] }
	| { readonly ok: false; readonly error: string };

export interface RexHomeInfo {
	readonly label: string;
	readonly endpoint: string;
	readonly thisMachine: boolean;
	readonly reached: boolean;
}

export interface RexHostInfo {
	readonly label: string;
	readonly endpoint: string;
	readonly source?: string;
}

export type RexHostListResult =
	| {
			readonly ok: true;
			readonly home: RexHomeInfo | null;
			readonly hosts: readonly RexHostInfo[];
			readonly warnings: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

export interface RexHostCheckEntry {
	readonly label: string;
	readonly endpoint?: string;
	readonly status: string;
	readonly detail?: string;
}

export type RexHostCheckResult =
	| { readonly ok: true; readonly results: readonly RexHostCheckEntry[] }
	| { readonly ok: false; readonly error: string };

export type RexSessionCreateResult =
	| { readonly ok: true; readonly sessionId: string; readonly label: string }
	| { readonly ok: false; readonly error: string };

export interface RexCopyOptions {
	readonly host: string;
	readonly direction: "to-host" | "from-host";
	readonly source: string;
	readonly destination: string;
	readonly recursive?: boolean;
	readonly sessionId?: string;
}

export interface RexServerForwardInfo {
	readonly id: string;
	readonly sessionId?: string;
	readonly state: string;
	readonly direction?: string;
	readonly listen?: string;
	readonly target?: string;
}

export type RexForwardListResult =
	| { readonly ok: true; readonly forwards: readonly RexServerForwardInfo[] }
	| { readonly ok: false; readonly error: string };

export type RexOpenResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly error: string; readonly unsupported?: boolean };

export type RexForwardSpawnResult =
	| { readonly ok: true; readonly handle: RexEventStreamHandle }
	| { readonly ok: false; readonly error: string };

/** Selects the Rex host (label or server address) a call runs against; absent means local. */
export interface RexServerScope {
	readonly server?: string;
}

export interface RexWaitOptions {
	readonly timeoutSeconds?: number;
	readonly signal?: AbortSignal;
	/** Run against this Rex host via `-S`. */
	readonly server?: string;
}

export type RexWaitResult =
	| {
			readonly ok: true;
			readonly outcome: "exited";
			readonly exitCode: number;
			readonly error?: string;
	  }
	| { readonly ok: true; readonly outcome: "closed" }
	| { readonly ok: true; readonly outcome: "timed_out" }
	| { readonly ok: false; readonly error: string };

export type RexSessionWindowLayoutNode =
	| { readonly kind: "block"; readonly blockId: string }
	| {
			readonly kind: "split";
			readonly direction: RexLayoutDirection;
			readonly ratio: number;
			readonly before: RexSessionWindowLayoutNode;
			readonly after: RexSessionWindowLayoutNode;
	  };

export interface RexSessionWindowView {
	readonly windowId: string;
	readonly label: string;
	readonly focusedBlockId?: string;
	readonly tiledLayout?: RexSessionWindowLayoutNode;
	readonly blocks: readonly RexBlockInfo[];
}

export type RexSessionInspectResult =
	| {
			readonly ok: true;
			readonly sessionId: string;
			readonly label: string;
			readonly windowCount: number;
			readonly activeWindowId?: string;
			readonly windows?: readonly RexSessionWindowView[];
	  }
	| { readonly ok: false; readonly error: string };

export interface RexSessionSummary {
	readonly sessionId: string;
	readonly label: string;
}

export type RexSessionListResult =
	| { readonly ok: true; readonly sessions: readonly RexSessionSummary[] }
	| { readonly ok: false; readonly error: string };

export interface RexServerStatus {
	readonly rexVersion: string;
	readonly apiRevision: number;
	readonly hostId?: string;
}

export type RexServerStatusResult =
	| { readonly ok: true; readonly status: RexServerStatus }
	| { readonly ok: false; readonly error: string };

export interface RexServerActionInfo {
	readonly name: string;
	readonly kind?: string;
	readonly title?: string;
}

export type RexServerActionsResult =
	| { readonly ok: true; readonly actions: readonly RexServerActionInfo[] }
	| { readonly ok: false; readonly error: string };

export interface RexForegroundProcess {
	readonly pid: number;
	readonly name: string;
	readonly cwd?: string;
}

export interface RexLastExit {
	readonly exitCode: number;
	readonly error?: string;
}

export type RexBlockProcessResult =
	| {
			readonly ok: true;
			readonly foreground: RexForegroundProcess | null;
			readonly lastExit: RexLastExit | null;
	  }
	| { readonly ok: false; readonly error: string };

export interface RexListeningPort {
	readonly address: string;
	readonly port: number;
	readonly protocol: string;
	readonly pid?: number;
}

export type RexBlockPortsResult =
	| { readonly ok: true; readonly ports: readonly RexListeningPort[] }
	| { readonly ok: false; readonly error: string };

export interface RexProgramStatusOwner {
	readonly pid: number;
	readonly name: string;
}

export interface RexProgramStatus {
	readonly state: string;
	readonly id?: string;
	readonly app?: string;
	readonly kind?: string;
	readonly title?: string;
	readonly message?: string;
	readonly progress?: number;
	readonly updatedAt?: string;
	readonly owner?: RexProgramStatusOwner;
}

/** `root` is the record with an absent or empty `id`; `children` are the records with an `id`, in server order. */
export type RexBlockProgramStatusResult =
	| {
			readonly ok: true;
			readonly root: RexProgramStatus | null;
			readonly children?: readonly RexProgramStatus[];
	  }
	| { readonly ok: false; readonly error: string };

export interface RexTerminalInputMode {
	readonly echo: boolean;
	readonly canonical: boolean;
	readonly signals: boolean;
}

export type RexBlockInputModeResult =
	| { readonly ok: true; readonly inputMode: RexTerminalInputMode }
	| { readonly ok: false; readonly error: string };

export type RexTerminalScreen = "primary" | "alternate";

export interface RexTerminalModeEntry {
	readonly name: string;
	readonly number: number;
	readonly set: boolean;
	readonly ansi?: boolean;
	readonly default?: boolean;
}

export interface RexTerminalModes {
	readonly screen: RexTerminalScreen;
	readonly modes: readonly RexTerminalModeEntry[];
}

export type RexBlockModesResult =
	| { readonly ok: true; readonly modes: RexTerminalModes }
	| { readonly ok: false; readonly error: string };

export interface RexClipboardReadOptions {
	readonly id?: number;
	readonly offset?: number;
	readonly maxBytes?: number;
}

export interface RexClipboardRead {
	readonly id: number;
	readonly data: string;
	readonly total: number;
	readonly eof: boolean;
}

export type RexBlockClipboardResult =
	| { readonly ok: true; readonly clipboard: RexClipboardRead }
	| { readonly ok: false; readonly error: string };

export type RexTerminalProgressState = "set" | "indeterminate" | "pause" | "error" | "remove";

export interface RexTerminalProgress {
	readonly state: RexTerminalProgressState;
	/** Percentage in 0..100; only set when the terminal reported a valid one. */
	readonly progress?: number;
}

export type RexSessionEvent =
	| { readonly kind: "block_closed"; readonly blockId: string }
	| {
			readonly kind: "child_exited";
			readonly blockId: string;
			readonly exitCode: number;
			readonly error?: string;
	  }
	| {
			readonly kind: "process_changed";
			readonly blockId: string;
			readonly foreground: RexForegroundProcess | null;
	  }
	| {
			readonly kind: "program_status_changed";
			readonly blockId: string;
			/** True for the root record (absent or empty `id`); child records are false. */
			readonly root: boolean;
			readonly status: RexProgramStatus | null;
	  }
	| {
			readonly kind: "program_status_removed";
			readonly blockId: string;
			/** True when the removed `ids` include the root record (`""`). */
			readonly root: boolean;
	  }
	| {
			readonly kind: "ports_changed";
			readonly blockId: string;
			readonly ports: readonly RexListeningPort[];
	  }
	| {
			readonly kind: "pwd_changed";
			readonly blockId: string;
			/** The raw reported value; run it through `normalizeTerminalPwd` before use. */
			readonly pwd: string;
			readonly owner?: RexProgramStatusOwner;
	  }
	| {
			readonly kind: "title_changed";
			readonly blockId: string;
			readonly title: string;
			readonly owner?: RexProgramStatusOwner;
	  }
	| {
			readonly kind: "progress_report";
			readonly blockId: string;
			readonly progress: RexTerminalProgress;
	  }
	| { readonly kind: "bell"; readonly blockId: string }
	| {
			readonly kind: "desktop_notification";
			readonly blockId: string;
			readonly title: string;
			readonly body: string;
	  }
	/** A client attached to, detached from, or changed connection state on the session. */
	| { readonly kind: "clients_changed" }
	| { readonly kind: "other" };

export type RexServerEvent =
	| { readonly kind: "session_destroyed"; readonly sessionId: string }
	| { readonly kind: "block_closed"; readonly sessionId?: string; readonly blockId: string }
	| { readonly kind: "block_created"; readonly sessionId?: string; readonly blockId: string }
	| {
			readonly kind: "session_view_changed";
			readonly sessionId?: string;
			readonly revision?: number;
	  }
	| {
			readonly kind: "program_status_changed";
			readonly sessionId?: string;
			readonly blockId: string;
			/** Empty string for the root record, or the child record's `id`. */
			readonly recordId: string;
			readonly root: boolean;
			readonly status: RexProgramStatus | null;
	  }
	| {
			readonly kind: "program_status_removed";
			readonly sessionId?: string;
			readonly blockId: string;
			readonly ids: readonly string[];
			readonly root: boolean;
	  }
	| { readonly kind: "other"; readonly sessionId?: string };

export interface RexEventStreamHandle {
	onLine(cb: (line: string) => void): void;
	onClose(cb: (code: number | null, error?: string) => void): void;
	kill(): void;
}

export interface ProcessExecOptions {
	readonly maxTailBytes?: number;
}

export type ProcessExecResult =
	| { readonly ok: true; readonly stdout: string; readonly truncated?: boolean }
	| {
			readonly ok: false;
			readonly error: string;
			readonly enoent?: boolean;
			readonly stdout?: string;
			readonly exitCode?: number;
	  };

export interface RexProcessPort {
	readonly platform: NodeJS.Platform;
	exec(
		bin: string,
		args: readonly string[],
		timeoutMs: number,
		signal?: AbortSignal,
		options?: ProcessExecOptions,
	): Promise<ProcessExecResult>;
	spawnEvents(bin: string, args: readonly string[]): RexEventStreamHandle;
	hasBinary(binPath: string): boolean;
}
function createFailedEventStream(error: string): RexEventStreamHandle {
	return {
		onLine() {},
		onClose(cb) {
			cb(null, error);
		},
		kill() {},
	};
}

function isEnoentError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		(err as { code?: unknown }).code === "ENOENT"
	);
}

function formatSpawnError(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return isEnoentError(err) && !msg.includes("ENOENT") ? `ENOENT: ${msg}` : msg;
}

function createChildTerminator(child: ReturnType<typeof spawn>): {
	terminate: () => void;
	clearKillTimer: () => void;
} {
	let killTimer: ReturnType<typeof setTimeout> | null = null;
	let terminating = false;

	const clearKillTimer = () => {
		if (killTimer !== null) {
			clearTimeout(killTimer);
			killTimer = null;
		}
	};

	const terminate = () => {
		if (terminating) return;
		terminating = true;
		try {
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.kill("SIGTERM");
		} catch {
			// Process already exited.
		}
		if (child.exitCode === null && child.signalCode === null && killTimer === null) {
			killTimer = setTimeout(() => {
				killTimer = null;
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			}, KILL_ESCALATION_MS);
			killTimer.unref?.();
		}
	};

	return { terminate, clearKillTimer };
}

function execStreamingTail(
	bin: string,
	args: readonly string[],
	timeoutMs: number,
	maxTailBytes: number,
	signal?: AbortSignal,
): Promise<ProcessExecResult> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve({ ok: false, error: "aborted" });
			return;
		}
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
		} catch (err) {
			if (isEnoentError(err)) {
				resolve({ ok: false, error: "rex_not_found", enoent: true });
				return;
			}
			resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
			return;
		}

		const { terminate, clearKillTimer } = createChildTerminator(child);
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let stderrBuf = "";
		let settled = false;
		let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

		const onAbort = () => {
			terminate();
			finish({ ok: false, error: "aborted" });
		};

		const cleanupTimers = () => {
			if (timeoutHandle !== null) {
				clearTimeout(timeoutHandle);
				timeoutHandle = null;
			}
			if (signal) {
				signal.removeEventListener("abort", onAbort);
			}
		};

		const finish = (result: ProcessExecResult) => {
			if (settled) return;
			settled = true;
			cleanupTimers();
			resolve(result);
		};

		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}

		if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
			timeoutHandle = setTimeout(() => {
				timeoutHandle = null;
				terminate();
				finish({ ok: false, error: "rex_timeout" });
			}, timeoutMs);
			timeoutHandle.unref?.();
		}

		child.stdout?.on("error", () => {});
		child.stdout?.on("data", (rawChunk: Buffer | string) => {
			if (settled) return;
			const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
			if (chunk.length === 0) return;
			if (chunk.length >= maxTailBytes) {
				chunks.length = 0;
				chunks.push(chunk.subarray(chunk.length - maxTailBytes));
				totalBytes = maxTailBytes;
				truncated = true;
				return;
			}
			chunks.push(chunk);
			totalBytes += chunk.length;
			while (totalBytes > maxTailBytes && chunks.length > 0) {
				const excess = totalBytes - maxTailBytes;
				const head = chunks[0];
				if (head.length <= excess) {
					chunks.shift();
					totalBytes -= head.length;
				} else {
					chunks[0] = head.subarray(excess);
					totalBytes -= excess;
				}
				truncated = true;
			}
		});

		child.stderr?.setEncoding("utf8");
		child.stderr?.on("error", () => {});
		child.stderr?.on("data", (chunk: string) => {
			if (stderrBuf.length < 4096) {
				stderrBuf = (stderrBuf + chunk).slice(0, 4096);
			}
		});

		child.on("error", (err: Error) => {
			clearKillTimer();
			if (isEnoentError(err)) {
				finish({ ok: false, error: "rex_not_found", enoent: true });
				return;
			}
			finish({ ok: false, error: err.message });
		});

		child.on("close", (code: number | null, sig: NodeJS.Signals | null) => {
			clearKillTimer();
			if (settled) return;
			if (code === 0) {
				let combined = Buffer.concat(chunks, totalBytes);
				if (truncated) {
					let start = 0;
					while (start < combined.length && (combined[start] & 0xc0) === 0x80) {
						start++;
					}
					if (start > 0) combined = combined.subarray(start);
				}
				const stdout = combined.toString("utf8");
				finish(truncated ? { ok: true, stdout, truncated: true } : { ok: true, stdout });
				return;
			}
			const trimmedErr = stderrBuf.trim();
			const outText = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString("utf8") : undefined;
			finish({
				ok: false,
				error:
					trimmedErr.length > 0
						? trimmedErr
						: `rex exited with ${code !== null ? `code ${code}` : `signal ${sig ?? "unknown"}`}`,
				...(outText ? { stdout: outText } : {}),
				...(typeof code === "number" ? { exitCode: code } : {}),
			});
		});
	});
}

export const nodeRexProcessAdapter: RexProcessPort = {
	platform: process.platform,
	exec(bin, args, timeoutMs, signal, options) {
		if (options?.maxTailBytes && options.maxTailBytes > 0) {
			return execStreamingTail(bin, args, timeoutMs, options.maxTailBytes, signal);
		}
		return new Promise((resolve) => {
			if (signal?.aborted) {
				resolve({ ok: false, error: "aborted" });
				return;
			}
			try {
				execFile(
					bin,
					[...args],
					{
						timeout: timeoutMs,
						encoding: "utf8",
						maxBuffer: 4 * 1024 * 1024,
						...(signal ? { signal } : {}),
					},
					(err, stdout) => {
						if (err) {
							const code = err.code;
							if (code === "ENOENT") {
								resolve({ ok: false, error: "rex_not_found", enoent: true });
								return;
							}
							if (code === "ABORT_ERR" || signal?.aborted) {
								resolve({ ok: false, error: "aborted" });
								return;
							}
							if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
								resolve({ ok: false, error: "rex_output_too_large" });
								return;
							}
							if (err.killed) {
								resolve({ ok: false, error: "rex_timeout" });
								return;
							}
							resolve({
								ok: false,
								error: err.message,
								...(typeof stdout === "string" && stdout.length > 0 ? { stdout } : {}),
								...(typeof code === "number" ? { exitCode: code } : {}),
							});
							return;
						}
						resolve({ ok: true, stdout });
					},
				);
			} catch (err) {
				if (isEnoentError(err)) {
					resolve({ ok: false, error: "rex_not_found", enoent: true });
					return;
				}
				resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
			}
		});
	},
	spawnEvents(bin, args) {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
		} catch (err) {
			return createFailedEventStream(formatSpawnError(err));
		}
		const { terminate, clearKillTimer } = createChildTerminator(child);
		const lineListeners: Array<(line: string) => void> = [];
		const closeListeners: Array<(code: number | null, error?: string) => void> = [];
		let buffer = "";
		let closed = false;
		let stderrBuf = "";

		const emitClose = (code: number | null, error?: string) => {
			if (closed) return;
			closed = true;
			if (buffer.length > 0) {
				const trailing = buffer.replace(/\r$/, "");
				buffer = "";
				if (trailing.length > 0) {
					for (const cb of [...lineListeners]) cb(trailing);
				}
			}
			for (const cb of [...closeListeners]) cb(code, error);
		};

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("error", () => {});
		child.stdout?.on("data", (chunk: string) => {
			if (closed) return;
			buffer += chunk;
			if (buffer.length > MAX_EVENT_LINE_BYTES) {
				buffer = "";
				terminate();
				emitClose(null, "event_line_too_large");
				return;
			}
			const parts = buffer.split(/\r?\n/);
			buffer = parts.pop() ?? "";
			for (const line of parts) {
				if (closed) return;
				if (line.length === 0) continue;
				for (const cb of [...lineListeners]) cb(line);
			}
		});

		child.stderr?.setEncoding("utf8");
		child.stderr?.on("error", () => {});
		child.stderr?.on("data", (chunk: string) => {
			if (stderrBuf.length < 4096) {
				stderrBuf = (stderrBuf + chunk).slice(0, 4096);
			}
		});

		child.on("error", (err: Error) => {
			clearKillTimer();
			emitClose(null, formatSpawnError(err));
		});

		child.on("close", (code: number | null) => {
			clearKillTimer();
			const trimmedErr = stderrBuf.trim();
			emitClose(code, trimmedErr.length > 0 ? trimmedErr : undefined);
		});

		return {
			onLine(cb) {
				if (!closed) lineListeners.push(cb);
			},
			onClose(cb) {
				if (!closed) closeListeners.push(cb);
			},
			kill() {
				if (closed) return;
				closed = true;
				buffer = "";
				lineListeners.length = 0;
				closeListeners.length = 0;
				terminate();
			},
		};
	},
	hasBinary(binPath) {
		return fs.existsSync(binPath);
	},
};

export function isValidRexBlock(value: string | undefined): value is string {
	return typeof value === "string" && REX_ID_RE.test(value);
}

const REX_HOST_MAX_CHARS = 128;
const REX_HOST_FORBIDDEN_RE = /[\s\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;

/** A host label or server address that is safe to pass after `-S` (never a flag, no whitespace/controls). */
export function isValidRexHost(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= REX_HOST_MAX_CHARS &&
		!value.startsWith("-") &&
		!REX_HOST_FORBIDDEN_RE.test(value)
	);
}

/** The comparable form of a Rex host: host labels and addresses are case-insensitive, and an absent host (the local server) is "". */
export function normalizeRexHost(host?: string): string {
	return (host ?? "").toLowerCase();
}

/** Whether two hosts name the same Rex server; an absent host is the local one. */
export function sameRexHost(a?: string, b?: string): boolean {
	return normalizeRexHost(a) === normalizeRexHost(b);
}

/** Prepends `-S <server>` when a server is given; an invalid server is refused, never passed through. */
export function withServerArgs(
	args: readonly string[],
	server?: string,
):
	| { readonly ok: true; readonly args: readonly string[] }
	| { readonly ok: false; readonly error: "invalid_rex_host" } {
	if (server === undefined) return { ok: true, args };
	if (!isValidRexHost(server)) return { ok: false, error: "invalid_rex_host" };
	return { ok: true, args: ["-S", server, ...args] };
}

const MAX_REX_LABEL_CHARS = 64;

export function sanitizeRexLabel(raw: string): string | null {
	const stripped = sanitizeSingleLine(raw, Number.MAX_SAFE_INTEGER).replace(/^[-\s]+/, "");
	const cleaned = sanitizeSingleLine(stripped, MAX_REX_LABEL_CHARS);
	return cleaned.length > 0 ? cleaned : null;
}

const REX_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/;
const REX_PREVIEW_RE = /^preview\.(\d+)$/;

/**
 * True when the server is at least `0.1.0-preview.<minPreview>`, or reports `minApiRevision`
 * (a revision known to postdate that preview) or newer.
 */
function isRexServerAtLeast(
	status: Pick<RexServerStatus, "rexVersion" | "apiRevision">,
	minPreview: number,
	minApiRevision: number,
): boolean {
	if (typeof status.apiRevision === "number" && status.apiRevision >= minApiRevision) {
		return true;
	}
	const match = REX_VERSION_RE.exec(status.rexVersion.trim());
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	const prerelease = match[4];
	if (major > 0) return true;
	if (minor > 1) return true;
	if (minor < 1) return false;
	if (patch > 0) return true;
	if (prerelease === undefined) return true;
	const previewMatch = REX_PREVIEW_RE.exec(prerelease);
	if (!previewMatch) return false;
	return Number(previewMatch[1]) >= minPreview;
}

/** Resume trust rules accept `env` keep rules from Rex Server 0.1.0-preview.27 (API revision 30). */
export function supportsResumeEnvRules(
	status: Pick<RexServerStatus, "rexVersion" | "apiRevision">,
): boolean {
	return isRexServerAtLeast(status, 27, 30);
}

/**
 * `rex run`/`rex split` accept `--env NAME=VALUE` from 0.1.0-preview.26. That release's API
 * revision is not pinned here, so only preview.27's revision 30 counts on its own.
 */
export function supportsSpawnEnv(status: Pick<RexServerStatus, "rexVersion" | "apiRevision">): boolean {
	return isRexServerAtLeast(status, 26, 30);
}

// omp may run from source under a JS runtime; its execPath is then the runtime, not omp.
// `bun -p <text>` evaluates code, so never hand a runtime binary to anything that appends omp flags.
const JS_RUNTIME_BIN_RE = /^(?:bun|bunx|node|nodejs|deno)(?:\.exe)?$/i;

export function resolveOmpBinPath(execPath: string | undefined = process.execPath): string {
	if (
		!execPath ||
		execPath.startsWith("~") ||
		!path.isAbsolute(execPath) ||
		JS_RUNTIME_BIN_RE.test(path.basename(execPath))
	) {
		return "omp";
	}
	return execPath;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function resolveOmpSessionsDir(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
	const agentDir = env.PI_CODING_AGENT_DIR?.trim();
	if (agentDir && agentDir.length > 0) {
		return path.join(agentDir, "sessions");
	}
	const profile = (env.OMP_PROFILE || env.PI_PROFILE || "").trim();
	if (profile.length > 0 && SAFE_PROFILE_RE.test(profile)) {
		return `~/.omp/profiles/${profile}/agent/sessions`;
	}
	return "~/.omp/agent/sessions";
}

export function luaQuote(value: string): string {
	let out = '"';
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		const code = value.charCodeAt(i);
		if (ch === "\\") out += "\\\\";
		else if (ch === '"') out += '\\"';
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else if (code < 0x20 || code === 0x7f) {
			out += `\\${String(code).padStart(3, "0")}`;
		} else {
			out += ch;
		}
	}
	out += '"';
	return out;
}

function formatLuaFlagValue(action: "keep" | "drop", values: FlagValuesArity): string {
	if (values === 0) return `"${action}"`;
	if (values === 1) return `{ "${action}", values = 1 }`;
	return `{ "${action}", values = "optional" }`;
}

export function generateRexRuleLua(
	variant: RuleVariant = "full",
	options: RuleGenerationOptions = {},
): string {
	const ompBin = resolveOmpBinPath(options.ompBinPath);
	const sessionsDir = options.sessionsDir ?? "~/.omp/agent/sessions";
	const lines: string[] = [
		'-- Generated by omp-rex for omp >= 19.3.0. Load from ~/.config/rex/init.lua via: require("omp-resume")',
		"-- Do not edit: `/rex rule --write` overwrites this file. Put changes in init.lua",
		"-- after the require line, for example:",
		'--   rex.set("resume.trust.omp.dir", { "~/code", "~/Development" })',
		'--   rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep") -- Rex server >= 0.1.0-preview.27',
		'rex.set("resume.trust.omp", {',
		`  command = { ${luaQuote(ompBin)}, "--restore", rex.match.under(${luaQuote(sessionsDir)}) },`,
	];

	if (variant === "full") {
		lines.push("  flags = {");
		for (const spec of OMP_FLAG_SPECS) {
			if (spec.category === "refuse") continue;
			lines.push(
				`    [${luaQuote(spec.name)}] = ${formatLuaFlagValue(spec.category, spec.values)},`,
			);
		}
		lines.push("  },");
	}

	lines.push("})");
	if (options.includeEnvRules) {
		for (const envVar of OMP_TRUST_ENV_VARS) {
			lines.push(`rex.set(${luaQuote(`resume.trust.omp.env.${envVar}`)}, "keep")`);
		}
	}
	return `${lines.join("\n")}\n`;
}

function normalizeAction(raw: unknown): RexFlagAction | null {
	if (raw === false) return "refuse";
	if (raw === "keep" || raw === "drop" || raw === "refuse") return raw;
	return null;
}

function normalizeArity(raw: unknown): RexFlagValuesArity | null {
	if (raw === undefined || raw === null || raw === 0 || raw === "0" || raw === "none") return 0;
	if (raw === 1 || raw === "1") return 1;
	if (raw === "optional") return "optional";
	if (raw === "many") return "many";
	return null;
}

function parseFlagRuleEntry(raw: unknown, isBareOverride = false): RexTrustFlagRule | null {
	const scalarAction = normalizeAction(raw);
	if (scalarAction !== null) {
		if (isBareOverride && (scalarAction === "keep" || scalarAction === "drop")) {
			return { action: scalarAction };
		}
		return { action: scalarAction, values: 0 };
	}
	if (Array.isArray(raw)) {
		const action = normalizeAction(raw[0]);
		if (action !== null) {
			return { action, values: 0 };
		}
		return null;
	}
	const obj = asRecord(raw);
	if (obj) {
		const action = normalizeAction(obj["1"] ?? obj.action ?? obj.mode);
		const values = normalizeArity(obj.values);
		if (action !== null && values !== null) {
			return { action, values };
		}
	}
	return null;
}

const OMP_FLAG_CHANGE_PREFIX = "resume.trust.omp.flags.";

function extractOverriddenFlags(rawChanges: unknown): ReadonlySet<string> {
	const overridden = new Set<string>();
	if (!Array.isArray(rawChanges)) return overridden;
	for (const entry of rawChanges) {
		const rec = asRecord(entry);
		if (!rec || rec.removed === true || typeof rec.key !== "string") continue;
		if (rec.key.startsWith(OMP_FLAG_CHANGE_PREFIX)) {
			const flagName = rec.key.slice(OMP_FLAG_CHANGE_PREFIX.length);
			if (flagName.length > 0) overridden.add(flagName);
		}
	}
	return overridden;
}

function parseCommandProgram(rawCommand: unknown): string | undefined {
	if (!Array.isArray(rawCommand) || rawCommand.length < 1) return undefined;
	return typeof rawCommand[0] === "string" ? rawCommand[0] : undefined;
}

function parseAllowedVerbs(rawCommand: unknown): Array<"--resume" | "--restore"> | undefined {
	if (!Array.isArray(rawCommand) || rawCommand.length < 2) return undefined;
	const verbSlot = rawCommand[1];
	const candidates = Array.isArray(verbSlot)
		? verbSlot
		: typeof verbSlot === "string"
			? [verbSlot]
			: null;
	if (!candidates) return undefined;
	const verbs: Array<"--resume" | "--restore"> = [];
	for (const v of candidates) {
		if ((v === "--resume" || v === "--restore") && !verbs.includes(v)) {
			verbs.push(v);
		}
	}
	return verbs;
}

function parseSessionMatcher(rawCommand: unknown): RexSessionMatcher | undefined {
	if (!Array.isArray(rawCommand) || rawCommand.length < 3) return undefined;
	const rec = asRecord(rawCommand[2]);
	if (!rec) return undefined;
	if (rec.match === "under" && typeof rec.dir === "string") {
		return { kind: "under", dir: rec.dir };
	}
	if (rec.match === "uuid") {
		return { kind: "uuid" };
	}
	return undefined;
}

export function parseRexConfigCheck(rawJson: string): RexTrustRuleQueryResult {
	const obj = parseJsonObject(rawJson);
	if (!obj) return { ok: false, error: "invalid_rex_json" };
	const rawRules = obj.resume_rules ?? obj.resumeRules;
	let ompEntry: Record<string, unknown> | null = null;

	if (Array.isArray(rawRules)) {
		for (const item of rawRules) {
			const rec = asRecord(item);
			if (rec && rec.name === "omp") {
				ompEntry = rec;
				break;
			}
		}
	} else {
		ompEntry = asRecord(asRecord(rawRules)?.omp);
	}

	if (!ompEntry) return { ok: true, rule: null };

	const nestedRule = asRecord(ompEntry.rule) ?? ompEntry;
	if (ompEntry.enabled === false || nestedRule.enabled === false) {
		return { ok: true, rule: null };
	}

	const program = parseCommandProgram(nestedRule.command);
	const allowedVerbs = parseAllowedVerbs(nestedRule.command);
	const sessionMatcher = parseSessionMatcher(nestedRule.command);
	const rawFlags = asRecord(nestedRule.flags);
	const rawKeptEnv = ompEntry.kept_env ?? nestedRule.kept_env;
	let keptEnv: string[] | undefined;
	if (Array.isArray(rawKeptEnv)) {
		keptEnv = rawKeptEnv.filter((v): v is string => typeof v === "string" && v.length > 0);
	} else {
		const rawEnvObj = asRecord(nestedRule.env);
		if (rawEnvObj) {
			const kept: string[] = [];
			for (const [k, v] of Object.entries(rawEnvObj)) {
				if (v === "keep") kept.push(k);
			}
			keptEnv = kept;
		}
	}

	const baseRule = {
		...(program !== undefined ? { program } : {}),
		...(allowedVerbs !== undefined ? { allowedVerbs } : {}),
		...(sessionMatcher !== undefined ? { sessionMatcher } : {}),
		...(keptEnv !== undefined ? { keptEnv } : {}),
	};

	if (!rawFlags) {
		return {
			ok: true,
			rule: { ...baseRule, hasFlagsTable: false, flags: {} },
		};
	}

	const overriddenFlags = extractOverriddenFlags(ompEntry.changes);
	const flags: Record<string, RexTrustFlagRule> = {};
	for (const [k, v] of Object.entries(rawFlags)) {
		const parsed = parseFlagRuleEntry(v, overriddenFlags.has(k));
		if (parsed) flags[k] = parsed;
	}
	return {
		ok: true,
		rule: { ...baseRule, hasFlagsTable: true, flags },
	};
}

export function parseResumeRecords(rawJson: string, ownerPid: number): ResumeRecordsQueryResult {
	const data = parseJsonObject(rawJson);
	if (!data) return { ok: false, error: "invalid_rex_json" };
	const records = data.records;
	if (!Array.isArray(records)) {
		return { ok: false, error: "invalid_rex_json" };
	}

	const out: RexResumeRecord[] = [];
	for (const r of records) {
		const rec = asRecord(r);
		if (!rec) continue;
		const owner = asRecord(rec.owner);
		const pid = typeof owner?.pid === "number" ? owner.pid : null;
		if (pid !== ownerPid) continue;
		out.push({
			ownerPid: pid,
			trusted: rec.trusted === true,
			chosen: typeof rec.chosen === "boolean" ? rec.chosen : undefined,
			source: typeof rec.source === "string" ? rec.source : undefined,
			rule: typeof rec.rule === "string" ? rec.rule : undefined,
			untrustedReason:
				typeof rec.untrusted_reason === "string" ? rec.untrusted_reason : undefined,
			command: Array.isArray(rec.command) ? rec.command.map(String) : undefined,
			reportedCommand: Array.isArray(rec.reported_command)
				? rec.reported_command.map(String)
				: undefined,
		});
	}
	return { ok: true, records: out };
}

export function detectRuleDrift(
	rule: RexTrustRule,
	expected: RuleGenerationOptions = {},
): string[] {
	const diffs: string[] = [];
	const expectedBin = expected.ompBinPath ? resolveOmpBinPath(expected.ompBinPath) : undefined;
	if (rule.program !== undefined && expectedBin && rule.program !== expectedBin) {
		diffs.push(
			`command[0] is ${JSON.stringify(rule.program)} (expected ${JSON.stringify(expectedBin)} for omp >= 19.3.0; run /rex rule --write)`,
		);
	}
	if (rule.program !== undefined) {
		if (!rule.allowedVerbs || !rule.allowedVerbs.includes("--restore")) {
			diffs.push("command does not permit --restore");
		}
		if (!rule.sessionMatcher) {
			diffs.push(
				"session matcher is missing or unknown (expected rex.match.under for omp >= 19.3.0; run /rex rule --write)",
			);
		} else if (rule.sessionMatcher.kind !== "under") {
			diffs.push(
				`session matcher is ${rule.sessionMatcher.kind} (expected rex.match.under for omp >= 19.3.0; run /rex rule --write)`,
			);
		} else if (expected.sessionsDir && rule.sessionMatcher.dir !== expected.sessionsDir) {
			diffs.push(
				`session dir is ${JSON.stringify(rule.sessionMatcher.dir)} (expected ${JSON.stringify(expected.sessionsDir)})`,
			);
		}
	}

	if (expected.includeEnvRules) {
		const keptSet = new Set(rule.keptEnv ?? []);
		for (const envVar of OMP_TRUST_ENV_VARS) {
			if (!keptSet.has(envVar)) {
				diffs.push(`missing env keep for ${envVar} in Rex rule`);
			}
		}
	}

	if (!rule.hasFlagsTable) return diffs;
	for (const spec of OMP_FLAG_SPECS) {
		if (spec.category === "refuse") continue;
		const live = rule.flags[spec.name];
		if (!live) {
			diffs.push(`missing ${spec.name} in Rex rule`);
		} else if (live.action === "refuse") {
			continue;
		} else if (live.values !== undefined && live.values !== spec.values) {
			diffs.push(`${spec.name} arity differs (rule=${live.values}, catalog=${spec.values})`);
		} else if (spec.category === "drop" && live.action === "keep") {
			diffs.push(`${spec.name} action differs (rule=keep, catalog=drop)`);
		}
	}
	for (const [flagName, live] of Object.entries(rule.flags)) {
		const spec = getOmpFlagSpec(flagName);
		if (!spec) {
			diffs.push(`extra unknown flag ${flagName} in Rex rule`);
		} else if (spec.category === "refuse" && live.action !== "refuse") {
			diffs.push(`refused flag ${flagName} should not be in Rex rule`);
		}
	}
	return diffs;
}

export function resolveRexConfigDir(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	const rexConfig = env.REX_CONFIG?.trim();
	if (rexConfig && path.isAbsolute(rexConfig)) {
		return path.dirname(rexConfig);
	}
	return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith("/")
		? path.join(env.XDG_CONFIG_HOME, "rex")
		: path.join(homeDir, ".config", "rex");
}

export function resolveRexRuleFilePath(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	return path.join(resolveRexConfigDir(env, homeDir), "omp-resume.lua");
}

export function writeRexLuaFileAtomic(destPath: string, luaContent: string): string {
	const dir = path.dirname(destPath);
	try {
		const existingDir = fs.lstatSync(dir);
		if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
			throw new Error(`Refusing to write inside symlinked or non-directory config path: ${dir}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
			throw err;
		}
	}
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const dirStat = fs.lstatSync(dir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Refusing to write inside symlinked or non-directory config path: ${dir}`);
	}

	try {
		const existing = fs.lstatSync(destPath);
		if (existing.isSymbolicLink()) {
			throw new Error(`Refusing to overwrite symlink: ${destPath}`);
		}
		if (!existing.isFile()) {
			throw new Error(`Refusing to overwrite non-regular file: ${destPath}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
			throw err;
		}
	}

	const content = Buffer.from(luaContent, "utf8");
	const tmpPath = path.join(
		dir,
		`.${path.basename(destPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
	);
	const flags =
		fs.constants.O_WRONLY |
		fs.constants.O_CREAT |
		fs.constants.O_EXCL |
		(fs.constants.O_NOFOLLOW ?? 0);

	let fd: number | null = null;
	let renamed = false;
	try {
		fd = fs.openSync(tmpPath, flags, 0o600);
		fs.fchmodSync(fd, 0o600);
		let offset = 0;
		while (offset < content.length) {
			const written = fs.writeSync(fd, content, offset, content.length - offset);
			if (written <= 0) {
				throw new Error(`Short write while writing Rex Lua temp file: ${tmpPath}`);
			}
			offset += written;
		}
		if (typeof fs.fsyncSync === "function") fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(tmpPath, destPath);
		renamed = true;
		return destPath;
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort cleanup.
			}
		}
		if (!renamed) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup.
			}
		}
	}
}

export function writeRexRuleFile(
	variant: RuleVariant,
	targetPath?: string,
	options: RuleGenerationOptions = {},
): string {
	return writeRexLuaFileAtomic(
		targetPath ?? resolveRexRuleFilePath(),
		generateRexRuleLua(variant, options),
	);
}

export function asRecord(raw: unknown): Record<string, unknown> | null {
	return raw && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: null;
}

export function parseForegroundProcess(raw: unknown): RexForegroundProcess | null {
	const rec = asRecord(raw);
	if (!rec || typeof rec.pid !== "number" || typeof rec.name !== "string") return null;
	return {
		pid: rec.pid,
		name: rec.name,
		...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
	};
}

export function parseLastExit(raw: unknown): RexLastExit | null {
	const rec = asRecord(raw);
	if (!rec || typeof rec.exit_code !== "number") return null;
	return {
		exitCode: rec.exit_code,
		...(typeof rec.error === "string" ? { error: rec.error } : {}),
	};
}
export function parseListeningPorts(raw: unknown): RexListeningPort[] {
	if (!Array.isArray(raw)) return [];
	const ports: RexListeningPort[] = [];
	for (const item of raw) {
		const rec = asRecord(item);
		if (
			rec &&
			typeof rec.address === "string" &&
			typeof rec.port === "number" &&
			Number.isInteger(rec.port) &&
			rec.port >= 1 &&
			rec.port <= 65535 &&
			typeof rec.protocol === "string"
		) {
			ports.push({
				address: rec.address,
				port: rec.port,
				protocol: rec.protocol,
				...(typeof rec.pid === "number" ? { pid: rec.pid } : {}),
			});
		}
	}
	return ports;
}

function parseProgramStatusOwner(raw: unknown): RexProgramStatusOwner | undefined {
	const rec = asRecord(raw);
	return rec &&
		typeof rec.pid === "number" &&
		Number.isFinite(rec.pid) &&
		typeof rec.name === "string"
		? { pid: rec.pid, name: rec.name }
		: undefined;
}

export function parseProgramStatus(raw: unknown): RexProgramStatus | null {
	const rec = asRecord(raw);
	if (!rec || typeof rec.state !== "string") return null;
	const id = typeof rec.id === "string" && rec.id.length > 0 ? rec.id : undefined;
	const app =
		typeof rec.effective_app === "string" && rec.effective_app.length > 0
			? rec.effective_app
			: typeof rec.app === "string" && rec.app.length > 0
				? rec.app
				: undefined;
	const kind = typeof rec.kind === "string" && rec.kind.length > 0 ? rec.kind : undefined;
	const title = typeof rec.title === "string" && rec.title.length > 0 ? rec.title : undefined;
	const message =
		typeof rec.msg === "string"
			? rec.msg
			: typeof rec.message === "string"
				? rec.message
				: undefined;
	const progress =
		typeof rec.progress === "number" &&
		Number.isFinite(rec.progress) &&
		rec.progress >= 0 &&
		rec.progress <= 100
			? rec.progress
			: undefined;
	const updatedAt =
		typeof rec.updated_at === "string" && rec.updated_at.length > 0
			? rec.updated_at
			: typeof rec.updatedAt === "string" && rec.updatedAt.length > 0
				? rec.updatedAt
				: undefined;
	const owner = parseProgramStatusOwner(rec.owner);
	return {
		state: rec.state,
		...(id !== undefined ? { id } : {}),
		...(app !== undefined ? { app } : {}),
		...(kind !== undefined ? { kind } : {}),
		...(title !== undefined ? { title } : {}),
		...(message !== undefined ? { message } : {}),
		...(progress !== undefined ? { progress } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		...(owner !== undefined ? { owner } : {}),
	};
}

function parseBlockInfo(raw: unknown): RexBlockInfo | null {
	const rec = asRecord(raw);
	if (!rec || typeof rec.block_id !== "string" || rec.block_id.length === 0) return null;
	return {
		blockId: rec.block_id,
		label: typeof rec.label === "string" ? rec.label : "",
		creatorName: typeof rec.creator_name === "string" ? rec.creator_name : "",
		flavor: typeof rec.flavor === "string" ? rec.flavor : "",
		placement: typeof rec.placement === "string" ? rec.placement : "",
		...(typeof rec.window_id === "string" ? { windowId: rec.window_id } : {}),
	};
}

const MAX_SESSION_LAYOUT_PARSE_DEPTH = 32;

function parseSessionWindowLayoutNode(raw: unknown, depth: number): RexSessionWindowLayoutNode | null {
	if (depth > MAX_SESSION_LAYOUT_PARSE_DEPTH) return null;
	const rec = asRecord(raw);
	if (!rec) return null;
	if (typeof rec.block_id === "string" && rec.block_id.length > 0 && rec.split === undefined) {
		return { kind: "block", blockId: rec.block_id };
	}
	const split = asRecord(rec.split);
	if (!split) return null;
	const direction = split.direction;
	if (direction !== "horizontal" && direction !== "vertical") return null;
	const ratio = typeof split.ratio === "number" && Number.isFinite(split.ratio) ? split.ratio : 0.5;
	const before = parseSessionWindowLayoutNode(split.before, depth + 1);
	const after = parseSessionWindowLayoutNode(split.after, depth + 1);
	if (!before || !after) return null;
	return { kind: "split", direction, ratio, before, after };
}

function parseSessionWindowView(raw: unknown): RexSessionWindowView | null {
	const rec = asRecord(raw);
	if (!rec || typeof rec.window_id !== "string" || rec.window_id.length === 0) return null;
	const windowId = rec.window_id;
	const label = typeof rec.label === "string" ? rec.label : "";
	const focusedBlockId =
		typeof rec.focused_block_id === "string" && rec.focused_block_id.length > 0
			? rec.focused_block_id
			: undefined;
	const layers = Array.isArray(rec.layers) ? rec.layers : [];
	let tiledLayout: RexSessionWindowLayoutNode | undefined;
	const blocks: RexBlockInfo[] = [];
	const seenBlockIds = new Set<string>();
	for (const rawLayer of layers) {
		const layer = asRecord(rawLayer);
		if (!layer) continue;
		if (layer.kind === "tiled" && tiledLayout === undefined && layer.layout !== undefined) {
			const parsedLayout = parseSessionWindowLayoutNode(layer.layout, 1);
			if (parsedLayout) tiledLayout = parsedLayout;
		}
		if (Array.isArray(layer.blocks)) {
			for (const rawBlock of layer.blocks) {
				const parsedBlock = parseBlockInfo(rawBlock);
				if (!parsedBlock || seenBlockIds.has(parsedBlock.blockId)) continue;
				seenBlockIds.add(parsedBlock.blockId);
				blocks.push(parsedBlock.windowId ? parsedBlock : { ...parsedBlock, windowId });
			}
		}
	}
	return {
		windowId,
		label,
		...(focusedBlockId ? { focusedBlockId } : {}),
		...(tiledLayout ? { tiledLayout } : {}),
		blocks,
	};
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
	try {
		return asRecord(JSON.parse(raw));
	} catch {
		return null;
	}
}

const TERMINAL_PROGRESS_STATES: readonly RexTerminalProgressState[] = [
	"set",
	"indeterminate",
	"pause",
	"error",
	"remove",
];

const CLIENT_LIFECYCLE_EVENTS: readonly unknown[] = [
	"client_attached",
	"client_detached",
	"client_connected",
	"client_disconnected",
	"client_connection_changed",
];

/** Longest working directory (raw report or decoded path) a terminal may report. */
export const MAX_TERMINAL_PWD_CHARS = 4096;

/**
 * A working directory reported by the terminal (OSC 7 `file://` URL or a plain path) as a filesystem
 * path, or null when it is empty, carries control characters, or is not a decodable file URL.
 */
export function normalizeTerminalPwd(raw: string): string | null {
	if (raw.length === 0 || raw.length > MAX_TERMINAL_PWD_CHARS || CONTROL_CHARS_RE.test(raw)) return null;
	if (!/^file:\/\//i.test(raw)) return raw;
	let decoded: string;
	try {
		const url = new URL(raw);
		if (url.protocol !== "file:" || url.search.length > 0 || url.hash.length > 0) return null;
		decoded = decodeURIComponent(url.pathname);
	} catch {
		return null;
	}
	if (/^\/[A-Za-z]:(?:\/|$)/.test(decoded)) decoded = decoded.slice(1);
	return decoded.length === 0 || decoded.length > MAX_TERMINAL_PWD_CHARS || CONTROL_CHARS_RE.test(decoded)
		? null
		: decoded;
}

export function parseSessionEventLine(line: string): RexSessionEvent | null {
	const outer = parseJsonObject(line);
	if (!outer) return null;
	if (CLIENT_LIFECYCLE_EVENTS.includes(outer.type)) return { kind: "clients_changed" };
	if (outer.type !== "session_event") return null;
	const sessionPayload = asRecord(outer.payload);
	const innerRec = asRecord(sessionPayload?.event);
	if (!innerRec) return null;
	if (CLIENT_LIFECYCLE_EVENTS.includes(innerRec.type)) return { kind: "clients_changed" };

	if (innerRec.type === "block_closed") {
		const payload = asRecord(innerRec.payload);
		const blockId = typeof payload?.block_id === "string" ? payload.block_id : null;
		return blockId ? { kind: "block_closed", blockId } : { kind: "other" };
	}

	if (innerRec.type !== "block_event") return { kind: "other" };
	const ev = asRecord(innerRec.payload);
	if (!ev || ev.creator_name !== REX_TERMINAL_CREATOR) return { kind: "other" };
	const blockId = typeof ev.block_id === "string" ? ev.block_id : null;
	const name = typeof ev.name === "string" ? ev.name : null;
	if (!blockId || !name) return { kind: "other" };

	const payload = asRecord(ev.payload) ?? {};
	switch (name) {
		case "child_exited": {
			const exitCode = typeof payload.exit_code === "number" ? payload.exit_code : -1;
			const error = typeof payload.error === "string" ? payload.error : undefined;
			return {
				kind: "child_exited",
				blockId,
				exitCode,
				...(error !== undefined ? { error } : {}),
			};
		}
		case "process_changed":
			return {
				kind: "process_changed",
				blockId,
				foreground: parseForegroundProcess(payload.foreground),
			};
		case "program_status_changed": {
			const status = parseProgramStatus(payload.record);
			const recordId = typeof payload.id === "string" ? payload.id : "";
			return {
				kind: "program_status_changed",
				blockId,
				root: recordId.length === 0 && status?.id === undefined,
				status,
			};
		}
		case "program_status_removed":
			return {
				kind: "program_status_removed",
				blockId,
				root: Array.isArray(payload.ids) && payload.ids.includes(""),
			};
		case "ports_changed":
			return {
				kind: "ports_changed",
				blockId,
				ports: parseListeningPorts(payload.ports),
			};
		case "pwd_changed": {
			if (typeof payload.pwd !== "string") return { kind: "other" };
			const owner = parseProgramStatusOwner(payload.owner);
			return {
				kind: "pwd_changed",
				blockId,
				pwd: payload.pwd,
				...(owner !== undefined ? { owner } : {}),
			};
		}
		case "title_changed": {
			if (typeof payload.title !== "string") return { kind: "other" };
			const owner = parseProgramStatusOwner(payload.owner);
			return {
				kind: "title_changed",
				blockId,
				title: payload.title,
				...(owner !== undefined ? { owner } : {}),
			};
		}
		case "progress_report": {
			const state = TERMINAL_PROGRESS_STATES.find((s) => s === payload.state);
			if (state === undefined) return { kind: "other" };
			const progress =
				typeof payload.progress === "number" &&
				Number.isFinite(payload.progress) &&
				payload.progress >= 0 &&
				payload.progress <= 100
					? payload.progress
					: undefined;
			return {
				kind: "progress_report",
				blockId,
				progress: { state, ...(progress !== undefined ? { progress } : {}) },
			};
		}
		case "bell":
			return { kind: "bell", blockId };
		case "desktop_notification": {
			if (typeof payload.title !== "string" && typeof payload.body !== "string") {
				return { kind: "other" };
			}
			return {
				kind: "desktop_notification",
				blockId,
				title: typeof payload.title === "string" ? payload.title : "",
				body: typeof payload.body === "string" ? payload.body : "",
			};
		}
		default:
			return { kind: "other" };
	}
}

export function parseServerEventLine(line: string): RexServerEvent | null {
	const outer = parseJsonObject(line);
	if (!outer || typeof outer.type !== "string") return null;

	if (outer.type === "session_destroyed") {
		const payload = asRecord(outer.payload);
		const sessionId =
			typeof payload?.session_id === "string" && payload.session_id.length > 0
				? payload.session_id
				: null;
		return sessionId ? { kind: "session_destroyed", sessionId } : { kind: "other" };
	}

	if (outer.type !== "session_event") {
		return { kind: "other" };
	}

	const sessionPayload = asRecord(outer.payload);
	const sessionId =
		typeof sessionPayload?.session_id === "string" && sessionPayload.session_id.length > 0
			? sessionPayload.session_id
			: undefined;
	const innerRec = asRecord(sessionPayload?.event);
	if (!innerRec) return null;

	const sessionField = sessionId !== undefined ? { sessionId } : {};

	if (innerRec.type === "block_closed") {
		const payload = asRecord(innerRec.payload);
		const blockId =
			typeof payload?.block_id === "string" && payload.block_id.length > 0 ? payload.block_id : null;
		return blockId ? { kind: "block_closed", ...sessionField, blockId } : { kind: "other", ...sessionField };
	}

	if (innerRec.type === "block_created") {
		const payload = asRecord(innerRec.payload);
		const blockId =
			typeof payload?.block_id === "string" && payload.block_id.length > 0 ? payload.block_id : null;
		return blockId
			? { kind: "block_created", ...sessionField, blockId }
			: { kind: "other", ...sessionField };
	}

	if (innerRec.type === "session_view_changed") {
		const payload = asRecord(innerRec.payload);
		const revision =
			typeof payload?.revision === "number" &&
			Number.isInteger(payload.revision) &&
			payload.revision >= 0
				? payload.revision
				: undefined;
		return {
			kind: "session_view_changed",
			...sessionField,
			...(revision !== undefined ? { revision } : {}),
		};
	}

	if (innerRec.type !== "block_event") return { kind: "other", ...sessionField };
	const ev = asRecord(innerRec.payload);
	if (!ev || ev.creator_name !== REX_TERMINAL_CREATOR) return { kind: "other", ...sessionField };
	const blockId = typeof ev.block_id === "string" && ev.block_id.length > 0 ? ev.block_id : null;
	const name = typeof ev.name === "string" ? ev.name : null;
	if (!blockId || !name) return { kind: "other", ...sessionField };

	const payload = asRecord(ev.payload) ?? {};
	if (name === "program_status_changed") {
		const status = parseProgramStatus(payload.record);
		const rawId = typeof payload.id === "string" ? payload.id : "";
		const recordId = rawId.length > 0 ? rawId : (status?.id ?? "");
		return {
			kind: "program_status_changed",
			...sessionField,
			blockId,
			recordId,
			root: recordId.length === 0,
			status,
		};
	}

	if (name === "program_status_removed") {
		const ids = Array.isArray(payload.ids)
			? payload.ids.filter((id): id is string => typeof id === "string")
			: [];
		return {
			kind: "program_status_removed",
			...sessionField,
			blockId,
			ids,
			root: ids.includes(""),
		};
	}

	return { kind: "other", ...sessionField };
}
function splitDirectionForPlacement(
	placement: Exclude<PaneSpawnPlacement, "window" | "float">,
): string {
	return placement.slice("split-".length);
}

function parseWaitOutcome(res: ProcessExecResult): RexWaitResult {
	if (!res.ok && res.error === "aborted") {
		return { ok: false, error: "aborted" };
	}

	const trimmed = (res.ok ? res.stdout : (res.stdout ?? "")).trim();
	let parsed = trimmed.length > 0 ? parseJsonObject(trimmed) : null;
	if (!parsed && trimmed.includes("\n")) {
		const lines = trimmed
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
		const lastLine = lines.length > 0 ? lines[lines.length - 1] : "";
		parsed = lastLine.length > 0 ? parseJsonObject(lastLine) : null;
	}
	const payload = asRecord(parsed?.payload) ?? parsed;

	if (payload && typeof payload.exit_code === "number") {
		return {
			ok: true,
			outcome: "exited",
			exitCode: payload.exit_code,
			...(typeof payload.error === "string" ? { error: payload.error } : {}),
		};
	}
	if (parsed?.type === "timeout") {
		return { ok: true, outcome: "timed_out" };
	}
	const errBody = res.ok ? "" : res.error.replace(/^Command failed:[^\n]*\n?/, "");
	if (
		parsed &&
		(parsed.type === "block_closed" ||
			((res.ok || /\bclosed\b/i.test(errBody)) &&
				parsed.type === undefined &&
				typeof payload?.block_id === "string" &&
				payload.exit_code === undefined &&
				payload.error === undefined &&
				parsed.error === undefined))
	) {
		return { ok: true, outcome: "closed" };
	}
	if (res.ok) {
		return { ok: true, outcome: "exited", exitCode: 0 };
	}
	if (res.error === "rex_timeout" || /timed out|context deadline exceeded/i.test(errBody)) {
		return { ok: true, outcome: "timed_out" };
	}
	return { ok: false, error: res.error };
}
const DEFAULT_REX_TIMEOUT_MS = 2500;
const SPAWN_REX_TIMEOUT_MS = 5000;
const HOSTS_REX_TIMEOUT_MS = 15000;
const COPY_REX_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_FLOAT_BOUNDS: readonly [number, number, number, number] = [0.15, 0.12, 0.7, 0.7];
const MAX_REX_WINDOW_LABEL_CHARS = 128;

function isLayoutDirection(value: unknown): value is RexLayoutDirection {
	return value === "horizontal" || value === "vertical";
}

/** A split fraction Rex accepts: finite and strictly between 0 and 1. */
function isOpenUnitRatio(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1;
}

function isValidFloatBounds(value: unknown): value is readonly [number, number, number, number] {
	return (
		Array.isArray(value) &&
		value.length === 4 &&
		value.every((n) => typeof n === "number" && Number.isFinite(n)) &&
		value[2] > 0 &&
		value[3] > 0
	);
}

function isSafeOperand(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !CONTROL_CHARS_RE.test(value);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface RexClientOptions {
	readonly processPort?: RexProcessPort;
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir?: string;
	readonly execPath?: string;
}

export interface RexClient {
	queryTrustRule(): Promise<RexTrustRuleQueryResult>;
	queryResumeRecords(rexBlock: string, ownerPid: number): Promise<ResumeRecordsQueryResult>;
	renderRule(
		variant?: RuleVariant,
		options?: { readonly includeEnvRules?: boolean },
	): { readonly lua: string; readonly initLuaHint: string };
	detectRuleDrift(
		rule: RexTrustRule,
		options?: { readonly includeEnvRules?: boolean },
	): string[];
	writeRuleFile(
		variant: RuleVariant,
		targetPath?: string,
		options?: { readonly includeEnvRules?: boolean },
	): { readonly path: string; readonly initLuaPath: string };
	inspectBlock(blockId: string, signal?: AbortSignal): Promise<RexBlockInspectResult>;
	inspectSession(
		sessionId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSessionInspectResult>;
	listSessions(signal?: AbortSignal, scope?: RexServerScope): Promise<RexSessionListResult>;
	queryServerStatus(signal?: AbortSignal, scope?: RexServerScope): Promise<RexServerStatusResult>;
	queryServerActions(signal?: AbortSignal): Promise<RexServerActionsResult>;
	listBlocks(
		sessionId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockListResult>;
	spawnBlock(options: RexSpawnOptions, signal?: AbortSignal): Promise<RexSpawnResult>;
	focusBlock(
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	waitBlock(sessionId: string, blockId: string, options?: RexWaitOptions): Promise<RexWaitResult>;
	renameBlock(blockId: string, label: string, signal?: AbortSignal): Promise<RexSimpleResult>;
	renameSession(sessionId: string, label: string, signal?: AbortSignal): Promise<RexSimpleResult>;
	captureBlock(
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexCaptureResult>;
	sendText(
		blockId: string,
		text: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	sendKeys(
		blockId: string,
		keys: readonly string[],
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	closeBlocks(
		blockIds: readonly string[],
		signal?: AbortSignal,
		timeoutMs?: number,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	queryBlockProcess(
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockProcessResult>;
	queryBlockPorts(
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockPortsResult>;
	queryBlockProgramStatus(
		sessionId: string,
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockProgramStatusResult>;
	queryBlockInputMode(
		sessionId: string,
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockInputModeResult>;
	queryBlockModes(
		sessionId: string,
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockModesResult>;
	resetBlock(
		sessionId: string,
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	readBlockClipboard(
		sessionId: string,
		blockId: string,
		opts?: RexClipboardReadOptions,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexBlockClipboardResult>;
	subscribeSessionEvents(sessionId: string, scope?: RexServerScope): RexEventStreamHandle;
	subscribeServerEvents(scope?: RexServerScope): RexEventStreamHandle;
	listHosts(signal?: AbortSignal): Promise<RexHostListResult>;
	checkHosts(labels?: readonly string[], signal?: AbortSignal): Promise<RexHostCheckResult>;
	createSession(
		label?: string,
		scope?: RexServerScope,
		signal?: AbortSignal,
	): Promise<RexSessionCreateResult>;
	copyFiles(opts: RexCopyOptions, signal?: AbortSignal): Promise<RexSimpleResult>;
	openTarget(targets: readonly string[], signal?: AbortSignal): Promise<RexOpenResult>;
	listForwards(
		opts?: {
			readonly server?: string;
			readonly sessionId?: string;
			readonly all?: boolean;
		},
		signal?: AbortSignal,
	): Promise<RexForwardListResult>;
	listClients(
		opts?: { readonly sessionId?: string; readonly server?: string },
		signal?: AbortSignal,
	): Promise<RexClientListResult>;
	closeForwards(
		opts: {
			readonly server?: string;
			readonly sessionId?: string;
			readonly ids?: readonly string[];
			readonly all?: boolean;
			readonly orphaned?: boolean;
		},
		signal?: AbortSignal,
	): Promise<RexSimpleResult>;
	zoomBlock(
		sessionId: string,
		blockId: string,
		zoom?: boolean,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexZoomResult>;
	resizePane(
		sessionId: string,
		opts: {
			readonly direction: RexLayoutDirection;
			readonly beforeBlockId: string;
			readonly afterBlockId: string;
			readonly ratio: number;
		},
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	floatBlock(
		sessionId: string,
		blockId: string,
		bounds?: readonly [number, number, number, number],
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexFloatResult>;
	moveBlock(
		sessionId: string,
		opts: {
			readonly blockId: string;
			readonly anchorBlockId: string;
			readonly direction?: RexLayoutDirection;
			readonly side?: RexLayoutSide;
			readonly ratio?: number;
		},
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	swapBlocks(
		sessionId: string,
		blockId: string,
		otherBlockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	detachBlock(
		sessionId: string,
		blockId: string,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexSimpleResult>;
	createWindowLayout(
		sessionId: string,
		opts: {
			readonly windowLabel?: string;
			readonly focus?: boolean;
			readonly layout: RexLayoutNode;
		},
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<RexCreateWindowLayoutResult>;
	spawnForward(args: readonly string[], scope?: RexServerScope): RexForwardSpawnResult;
	checkConfig(signal?: AbortSignal): Promise<RexConfigCheckResult>;
	reloadConfig(signal?: AbortSignal): Promise<RexSimpleResult>;
	checkTerminfo(signal?: AbortSignal): Promise<RexTerminfoStatusResult>;
	setupTerminfo(signal?: AbortSignal): Promise<RexSimpleResult>;
}

export function createRexClient(options: RexClientOptions = {}): RexClient {
	const processPort = options.processPort ?? nodeRexProcessAdapter;
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const ruleOptions: RuleGenerationOptions = {
		ompBinPath: resolveOmpBinPath(options.execPath ?? process.execPath),
		sessionsDir: resolveOmpSessionsDir(env),
	};
	let resolvedBin = "rex";

	async function runRex(
		args: readonly string[],
		timeoutMs: number = DEFAULT_REX_TIMEOUT_MS,
		signal?: AbortSignal,
		execOptions?: ProcessExecOptions,
	): Promise<ProcessExecResult> {
		const bin = resolvedBin;
		const first = await processPort.exec(bin, args, timeoutMs, signal, execOptions);
		if (first.ok) return first;
		if (
			first.enoent &&
			bin === "rex" &&
			processPort.platform === "darwin" &&
			processPort.hasBinary(MAC_APP_REX_BIN)
		) {
			resolvedBin = MAC_APP_REX_BIN;
			const fallback = await processPort.exec(
				MAC_APP_REX_BIN,
				args,
				timeoutMs,
				signal,
				execOptions,
			);
			return fallback;
		}
		return first;
	}

	async function callBlockJson(
		blockId: string,
		method: string,
		signal?: AbortSignal,
		server?: string,
	): Promise<
		| { readonly ok: true; readonly data: Record<string, unknown> }
		| { readonly ok: false; readonly error: string }
	> {
		if (!isValidRexBlock(blockId)) {
			return { ok: false, error: "invalid_rex_block" };
		}
		const scoped = withServerArgs(["block", "call", "-b", blockId, method], server);
		if (!scoped.ok) return scoped;
		const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
		if (!res.ok) return res;
		const data = parseJsonObject(res.stdout);
		if (!data) return { ok: false, error: "invalid_rex_json" };
		return { ok: true, data };
	}

	async function callSessionApi(
		method: string,
		payload: Record<string, unknown>,
		signal?: AbortSignal,
		scope?: RexServerScope,
		timeoutMs: number = DEFAULT_REX_TIMEOUT_MS,
	): Promise<
		| { readonly ok: true; readonly data: Record<string, unknown> }
		| { readonly ok: false; readonly error: string }
	> {
		const scoped = withServerArgs(["api", "call", method, JSON.stringify(payload)], scope?.server);
		if (!scoped.ok) return scoped;
		const res = await runRex(scoped.args, timeoutMs, signal);
		if (!res.ok) return res;
		const data = parseJsonObject(res.stdout);
		if (!data) return { ok: false, error: "invalid_rex_json" };
		return { ok: true, data };
	}

	async function callTerminalApi(
		sessionId: string,
		blockId: string,
		methodSuffix: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		scope?: RexServerScope,
	): Promise<
		| { readonly ok: true; readonly data: Record<string, unknown> }
		| { readonly ok: false; readonly error: string }
	> {
		if (!isValidRexBlock(sessionId)) {
			return { ok: false, error: "invalid_rex_session" };
		}
		if (!isValidRexBlock(blockId)) {
			return { ok: false, error: "invalid_rex_block" };
		}
		return callSessionApi(
			`${REX_TERMINAL_CREATOR}.${methodSuffix}`,
			{ session_id: sessionId, block_id: blockId, args },
			signal,
			scope,
		);
	}

	function spawnEventStream(args: readonly string[]): RexEventStreamHandle {
		const bin = resolvedBin;
		const handle = processPort.spawnEvents(bin, args);
		handle.onClose((_code, error) => {
			if (
				bin === "rex" &&
				resolvedBin === "rex" &&
				error &&
				error.includes("ENOENT") &&
				processPort.platform === "darwin" &&
				processPort.hasBinary(MAC_APP_REX_BIN)
			) {
				resolvedBin = MAC_APP_REX_BIN;
			}
		});
		return handle;
	}

	async function renameTarget(
		kind: "block" | "session",
		id: string,
		label: string,
		signal?: AbortSignal,
	): Promise<RexSimpleResult> {
		if (!isValidRexBlock(id)) {
			return { ok: false, error: kind === "block" ? "invalid_rex_block" : "invalid_rex_session" };
		}
		const sanitized = sanitizeRexLabel(label);
		if (!sanitized) {
			return { ok: false, error: "invalid_label" };
		}
		const res = await runRex([kind, "rename", id, sanitized], DEFAULT_REX_TIMEOUT_MS, signal);
		return res.ok ? { ok: true } : { ok: false, error: res.error };
	}

	return {
		async queryTrustRule(): Promise<RexTrustRuleQueryResult> {
			const res = await runRex(["config", "check", "--json"]);
			if (!res.ok) return res;
			return parseRexConfigCheck(res.stdout);
		},

		async queryResumeRecords(
			rexBlock: string,
			ownerPid: number,
		): Promise<ResumeRecordsQueryResult> {
			if (!isValidRexBlock(rexBlock)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "call", "-b", rexBlock, "program_resume_records"]);
			if (!res.ok) return res;
			return parseResumeRecords(res.stdout, ownerPid);
		},

		renderRule(variant: RuleVariant = "full", opts?: { readonly includeEnvRules?: boolean }) {
			const initLuaHint = env.XDG_CONFIG_HOME?.startsWith("/")
				? path.join(resolveRexConfigDir(env, homeDir), "init.lua")
				: "~/.config/rex/init.lua";
			return { lua: generateRexRuleLua(variant, { ...ruleOptions, ...opts }), initLuaHint };
		},

		detectRuleDrift(rule: RexTrustRule, opts?: { readonly includeEnvRules?: boolean }) {
			return detectRuleDrift(rule, { ...ruleOptions, ...opts });
		},

		writeRuleFile(
			variant: RuleVariant,
			targetPath?: string,
			opts?: { readonly includeEnvRules?: boolean },
		) {
			const dest = writeRexRuleFile(
				variant,
				targetPath ?? resolveRexRuleFilePath(env, homeDir),
				{ ...ruleOptions, ...opts },
			);
			return { path: dest, initLuaPath: path.join(path.dirname(dest), "init.lua") };
		},

		async inspectSession(
			sessionId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSessionInspectResult> {
			if (!isValidRexBlock(sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const scoped = withServerArgs(["session", "inspect", sessionId, "--json"], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			const id = typeof obj?.session_id === "string" ? obj.session_id : null;
			if (!id) return { ok: false, error: "invalid_rex_json" };
			const label = typeof obj?.label === "string" ? obj.label : "";
			const windows = Array.isArray(obj?.windows) ? obj.windows : [];
			const parsedWindows = windows
				.map(parseSessionWindowView)
				.filter((w): w is RexSessionWindowView => w !== null);
			const activeWindowId =
				typeof obj?.active_window_id === "string" ? obj.active_window_id : undefined;
			return {
				ok: true,
				sessionId: id,
				label,
				windowCount: windows.length,
				...(activeWindowId ? { activeWindowId } : {}),
				...(parsedWindows.length > 0 ? { windows: parsedWindows } : {}),
			};
		},

		async listSessions(signal?: AbortSignal, scope?: RexServerScope): Promise<RexSessionListResult> {
			const scoped = withServerArgs(["ls", "--json"], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || !Array.isArray(obj.sessions)) {
				return { ok: false, error: "invalid_rex_session_list" };
			}
			const sessions: RexSessionSummary[] = [];
			for (const entry of obj.sessions) {
				const rec = asRecord(entry);
				if (!rec || typeof rec.session_id !== "string" || rec.session_id.length === 0) continue;
				sessions.push({
					sessionId: rec.session_id,
					label: typeof rec.label === "string" ? rec.label : "",
				});
			}
			return { ok: true, sessions };
		},

		async queryServerStatus(
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexServerStatusResult> {
			const scoped = withServerArgs(["server", "status", "--json"], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || typeof obj.rex_version !== "string" || typeof obj.api_revision !== "number") {
				return { ok: false, error: "invalid_rex_json" };
			}
			return {
				ok: true,
				status: {
					rexVersion: obj.rex_version,
					apiRevision: obj.api_revision,
					...(typeof obj.host_id === "string" ? { hostId: obj.host_id } : {}),
				},
			};
		},

		async queryServerActions(signal?: AbortSignal): Promise<RexServerActionsResult> {
			const res = await runRex(["actions", "--json"], DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || !Array.isArray(obj.actions)) {
				return { ok: false, error: "invalid_rex_actions" };
			}
			const actions: RexServerActionInfo[] = [];
			for (const entry of obj.actions) {
				const rec = asRecord(entry);
				if (!rec || typeof rec.name !== "string" || rec.name.length === 0) continue;
				actions.push({
					name: rec.name,
					...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
					...(typeof rec.title === "string" ? { title: rec.title } : {}),
				});
			}
			return { ok: true, actions };
		},

		async focusBlock(
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const scoped = withServerArgs(["block", "focus", blockId], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : { ok: false, error: res.error };
		},

		async waitBlock(
			sessionId: string,
			blockId: string,
			waitOpts: RexWaitOptions = {},
		): Promise<RexWaitResult> {
			if (!isValidRexBlock(sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const timeoutSeconds =
				typeof waitOpts.timeoutSeconds === "number" && Number.isFinite(waitOpts.timeoutSeconds)
					? clampInt(waitOpts.timeoutSeconds, 1, 3600)
					: 120;
			const procTimeoutMs = (timeoutSeconds + 5) * 1000;
			const scoped = withServerArgs(
				["wait", "-s", sessionId, blockId, "--for", `${timeoutSeconds}s`, "--json"],
				waitOpts.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, procTimeoutMs, waitOpts.signal);
			return parseWaitOutcome(res);
		},

		renameBlock(blockId: string, label: string, signal?: AbortSignal): Promise<RexSimpleResult> {
			return renameTarget("block", blockId, label, signal);
		},

		renameSession(
			sessionId: string,
			label: string,
			signal?: AbortSignal,
		): Promise<RexSimpleResult> {
			return renameTarget("session", sessionId, label, signal);
		},

		async inspectBlock(blockId: string, signal?: AbortSignal): Promise<RexBlockInspectResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "inspect", blockId, "--json"], DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			const sessionId = typeof obj?.session_id === "string" ? obj.session_id : null;
			const block = parseBlockInfo(obj?.block);
			if (!sessionId || !block) {
				return { ok: false, error: "invalid_rex_json" };
			}
			return { ok: true, sessionId, block };
		},

		async listBlocks(
			sessionId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockListResult> {
			if (!isValidRexBlock(sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const scoped = withServerArgs(
				["block", "ls", "-s", sessionId, "--json", "--short=false"],
				scope?.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			const rawBlocks = obj?.blocks;
			if (!Array.isArray(rawBlocks)) {
				return { ok: false, error: "invalid_rex_json" };
			}
			const blocks: RexBlockInfo[] = [];
			for (const entry of rawBlocks) {
				const parsed = parseBlockInfo(entry);
				if (parsed) blocks.push(parsed);
			}
			return { ok: true, blocks };
		},

		async spawnBlock(opts: RexSpawnOptions, signal?: AbortSignal): Promise<RexSpawnResult> {
			if (!isValidRexBlock(opts.sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			if (opts.anchorBlockId !== undefined && !isValidRexBlock(opts.anchorBlockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (opts.server !== undefined && !isValidRexHost(opts.server)) {
				return { ok: false, error: "invalid_rex_host" };
			}
			if (opts.command.length === 0 || opts.command.some((t) => t.includes("\0"))) {
				return { ok: false, error: "invalid_command" };
			}
			if (opts.cwd?.includes("\0") || opts.label.includes("\0")) {
				return { ok: false, error: "invalid_input" };
			}
			if (opts.cwd !== undefined && CONTROL_CHARS_RE.test(opts.cwd)) {
				return { ok: false, error: "invalid_cwd" };
			}
			const envEntries = Object.entries(opts.env ?? {});
			if (envEntries.some(([name, value]) => !ENV_NAME_RE.test(name) || value.includes("\0"))) {
				return { ok: false, error: "invalid_input" };
			}

			const isWindow = opts.placement === "window";
			const isFloat = opts.placement === "float";
			const serverPrefix = opts.server !== undefined ? ["-S", opts.server] : [];
			const args: string[] = [
				...serverPrefix,
				...(isWindow
					? ["run", "-s", opts.sessionId]
					: [
							"split",
							"-s",
							opts.sessionId,
							...(opts.anchorBlockId !== undefined ? ["-b", opts.anchorBlockId] : []),
							`--split=${isFloat ? "right" : splitDirectionForPlacement(opts.placement)}`,
						]),
			];

			if (!isWindow && !isFloat && opts.ratio !== undefined && Number.isFinite(opts.ratio)) {
				args.push(`--ratio=${clampInt(opts.ratio, 10, 90)}`);
			}

			if (opts.cwd !== undefined) args.push(`--cwd=${opts.cwd}`);
			args.push(`--label=${opts.label}`);

			const spawnFocus = isFloat ? false : opts.focus === true;
			args.push(`--focus=${spawnFocus ? "true" : "false"}`);

			if (opts.keepOpen !== false) {
				args.push("--keep-open");
			}
			if (opts.shell === "interactive") {
				args.push("--interactive");
			} else if (opts.shell === "none") {
				args.push("--shell=none");
			}
			for (const [name, value] of envEntries) {
				args.push(`--env=${name}=${value}`);
			}

			args.push("--json", "--", ...opts.command);

			const created = await runRex(args, SPAWN_REX_TIMEOUT_MS, signal);
			if (!created.ok) return created;

			const obj = parseJsonObject(created.stdout);
			const blockIds = obj?.block_ids;
			const blockId =
				Array.isArray(blockIds) && typeof blockIds[0] === "string" && isValidRexBlock(blockIds[0])
					? blockIds[0]
					: null;
			if (!blockId) {
				return { ok: false, error: "invalid_rex_json" };
			}

			if (!isFloat) {
				return { ok: true, blockId, placement: opts.placement };
			}

			const floatPayload = JSON.stringify({
				session_id: opts.sessionId,
				block_id: blockId,
				bounds: DEFAULT_FLOAT_BOUNDS,
			});
			const floated = await runRex(
				[...serverPrefix, "api", "call", "session.float_block", floatPayload],
				DEFAULT_REX_TIMEOUT_MS,
				signal,
			);
			if (opts.focus === true) {
				await runRex(
					[...serverPrefix, "block", "focus", blockId],
					DEFAULT_REX_TIMEOUT_MS,
					signal,
				);
			}

			if (!floated.ok) {
				return {
					ok: true,
					blockId,
					placement: "split-right",
					warning: `Could not float pane (${floated.error}); kept as split-right.`,
				};
			}

			return { ok: true, blockId, placement: "float" };
		},

		async captureBlock(
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexCaptureResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const scoped = withServerArgs(
				["capture", "-b", blockId, "--trim", "--unwrap"],
				scope?.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal, {
				maxTailBytes: CAPTURE_TAIL_BYTES,
			});
			if (!res.ok) return res;
			return res.truncated
				? { ok: true, text: res.stdout, truncated: true }
				: { ok: true, text: res.stdout };
		},

		async sendText(
			blockId: string,
			text: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (text.includes("\0")) {
				return { ok: false, error: "invalid_input" };
			}
			const scoped = withServerArgs(["send", "-b", blockId, "--", text], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : res;
		},

		async sendKeys(
			blockId: string,
			keys: readonly string[],
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (keys.length === 0) {
				return { ok: false, error: "empty_keys" };
			}
			if (keys.some((k) => k.includes("\0"))) {
				return { ok: false, error: "invalid_input" };
			}
			const scoped = withServerArgs(["send-key", "-b", blockId, "--", ...keys], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : res;
		},

		async closeBlocks(
			blockIds: readonly string[],
			signal?: AbortSignal,
			timeoutMs: number = DEFAULT_REX_TIMEOUT_MS,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (blockIds.length === 0) return { ok: true };
			for (const id of blockIds) {
				if (!isValidRexBlock(id)) {
					return { ok: false, error: "invalid_rex_block" };
				}
			}
			const scoped = withServerArgs(["block", "close", ...blockIds], scope?.server);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, timeoutMs, signal);
			return res.ok ? { ok: true } : res;
		},

		async queryBlockProcess(
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockProcessResult> {
			const res = await callBlockJson(blockId, "process", signal, scope?.server);
			if (!res.ok) return res;
			return {
				ok: true,
				foreground: parseForegroundProcess(res.data.foreground),
				lastExit: parseLastExit(res.data.last_exit),
			};
		},

		async queryBlockPorts(
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockPortsResult> {
			const res = await callBlockJson(blockId, "ports", signal, scope?.server);
			if (!res.ok) return res;
			return { ok: true, ports: parseListeningPorts(res.data.ports) };
		},

		async queryBlockProgramStatus(
			sessionId: string,
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockProgramStatusResult> {
			if (!isValidRexBlock(sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const payload = JSON.stringify({ session_id: sessionId, block_id: blockId, args: {} });
			const scoped = withServerArgs(
				["api", "call", `${REX_TERMINAL_CREATOR}.program_status`, payload],
				scope?.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || !Array.isArray(obj.records)) {
				return { ok: false, error: "invalid_program_status_response" };
			}
			let root: RexProgramStatus | null = null;
			const children: RexProgramStatus[] = [];
			for (const entry of obj.records) {
				const parsed = parseProgramStatus(entry);
				if (!parsed) continue;
				if (parsed.id) children.push(parsed);
				else root ??= parsed;
			}
			return { ok: true, root, children };
		},

		async queryBlockInputMode(
			sessionId: string,
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockInputModeResult> {
			const res = await callTerminalApi(sessionId, blockId, "input_mode", {}, signal, scope);
			if (!res.ok) return res;
			const { echo, canonical, signals } = res.data;
			if (
				typeof echo !== "boolean" ||
				typeof canonical !== "boolean" ||
				typeof signals !== "boolean"
			) {
				return { ok: false, error: "invalid_input_mode_response" };
			}
			return { ok: true, inputMode: { echo, canonical, signals } };
		},

		async queryBlockModes(
			sessionId: string,
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockModesResult> {
			const res = await callTerminalApi(sessionId, blockId, "modes", {}, signal, scope);
			if (!res.ok) return res;
			if (typeof res.data.screen !== "string") {
				return { ok: false, error: "invalid_modes_response" };
			}
			if (res.data.modes !== null && !Array.isArray(res.data.modes)) {
				return { ok: false, error: "invalid_modes_response" };
			}
			const screen: RexTerminalScreen =
				res.data.screen === "alternate" ? "alternate" : "primary";
			const modes: RexTerminalModeEntry[] = [];
			if (Array.isArray(res.data.modes)) {
				for (const raw of res.data.modes) {
					const rec = asRecord(raw);
					if (
						!rec ||
						typeof rec.name !== "string" ||
						typeof rec.number !== "number" ||
						!Number.isInteger(rec.number) ||
						typeof rec.set !== "boolean"
					) {
						continue;
					}
					modes.push({
						name: rec.name,
						number: rec.number,
						set: rec.set,
						...(typeof rec.ansi === "boolean" ? { ansi: rec.ansi } : {}),
						...(typeof rec.default === "boolean" ? { default: rec.default } : {}),
					});
				}
			}
			return { ok: true, modes: { screen, modes } };
		},

		async resetBlock(
			sessionId: string,
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			const res = await callTerminalApi(sessionId, blockId, "reset", {}, signal, scope);
			return res.ok ? { ok: true } : res;
		},

		async readBlockClipboard(
			sessionId: string,
			blockId: string,
			opts: RexClipboardReadOptions = {},
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexBlockClipboardResult> {
			const args: Record<string, unknown> = {};
			if (opts.id !== undefined) {
				if (!Number.isInteger(opts.id) || opts.id < 0) {
					return { ok: false, error: "invalid_clipboard_id" };
				}
				args.id = opts.id;
			}
			if (opts.offset !== undefined) {
				if (!Number.isInteger(opts.offset) || opts.offset < 0) {
					return { ok: false, error: "invalid_clipboard_offset" };
				}
				args.offset = opts.offset;
			}
			if (opts.maxBytes !== undefined) {
				if (!Number.isInteger(opts.maxBytes) || opts.maxBytes < 0) {
					return { ok: false, error: "invalid_clipboard_max_bytes" };
				}
				args.max_bytes = Math.min(opts.maxBytes, MAX_CLIPBOARD_READ_BYTES);
			}
			const res = await callTerminalApi(sessionId, blockId, "clipboard_read", args, signal, scope);
			if (!res.ok) return res;
			const { id, data, total, eof } = res.data;
			if (
				typeof id !== "number" ||
				!Number.isInteger(id) ||
				id < 0 ||
				typeof data !== "string" ||
				typeof total !== "number" ||
				!Number.isInteger(total) ||
				total < 0 ||
				typeof eof !== "boolean"
			) {
				return { ok: false, error: "invalid_clipboard_response" };
			}
			return { ok: true, clipboard: { id, data, total, eof } };
		},

		subscribeSessionEvents(sessionId: string, scope?: RexServerScope): RexEventStreamHandle {
			if (!isValidRexBlock(sessionId)) {
				return createFailedEventStream("invalid_rex_session");
			}
			const scoped = withServerArgs(["events", "-s", sessionId, "--json"], scope?.server);
			if (!scoped.ok) return createFailedEventStream(scoped.error);
			return spawnEventStream(scoped.args);
		},

		subscribeServerEvents(scope?: RexServerScope): RexEventStreamHandle {
			const scoped = withServerArgs(["events", "--all", "--json"], scope?.server);
			if (!scoped.ok) return createFailedEventStream(scoped.error);
			return spawnEventStream(scoped.args);
		},

		async listHosts(signal?: AbortSignal): Promise<RexHostListResult> {
			const res = await runRex(["hosts", "--json"], HOSTS_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || !Array.isArray(obj.hosts)) return { ok: false, error: "invalid_rex_json" };
			const homeRec = asRecord(obj.home);
			const home: RexHomeInfo | null = homeRec
				? {
						label: typeof homeRec.label === "string" ? homeRec.label : "",
						endpoint: typeof homeRec.endpoint === "string" ? homeRec.endpoint : "",
						thisMachine: homeRec.this_machine === true,
						reached: homeRec.reached === true,
					}
				: null;
			const hosts: RexHostInfo[] = [];
			for (const entry of obj.hosts) {
				const rec = asRecord(entry);
				if (!rec) continue;
				const hostRec = asRecord(rec.host) ?? rec;
				if (typeof hostRec.label !== "string" || hostRec.label.length === 0) continue;
				const endpoint =
					Array.isArray(hostRec.endpoints) && typeof hostRec.endpoints[0] === "string"
						? hostRec.endpoints[0]
						: (optionalString(hostRec.endpoint) ?? optionalString(rec.endpoint) ?? "");
				const source =
					optionalString(hostRec.source) ?? optionalString(rec.from) ?? optionalString(rec.source);
				hosts.push({
					label: hostRec.label,
					endpoint,
					...(source ? { source } : {}),
				});
			}
			const warnings: string[] = [];
			if (Array.isArray(obj.warnings)) {
				for (const w of obj.warnings) {
					if (typeof w === "string") {
						warnings.push(w);
						continue;
					}
					const wRec = asRecord(w);
					const message = wRec ? optionalString(wRec.message) : undefined;
					if (!wRec || !message) continue;
					const server = optionalString(wRec.server);
					warnings.push(server ? `${server}: ${message}` : message);
				}
			}
			return { ok: true, home, hosts, warnings };
		},

		async checkHosts(
			labels: readonly string[] = [],
			signal?: AbortSignal,
		): Promise<RexHostCheckResult> {
			for (const label of labels) {
				if (!isValidRexHost(label)) return { ok: false, error: "invalid_rex_host" };
			}
			const res = await runRex(
				["hosts", "check", "--json", ...(labels.length > 0 ? ["--", ...labels] : [])],
				HOSTS_REX_TIMEOUT_MS,
				signal,
			);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || !Array.isArray(obj.hosts)) return { ok: false, error: "invalid_rex_json" };
			const results: RexHostCheckEntry[] = [];
			for (const entry of obj.hosts) {
				const rec = asRecord(entry);
				if (!rec || typeof rec.label !== "string" || rec.label.length === 0) continue;
				const endpoint = optionalString(rec.endpoint);
				const detail = optionalString(rec.detail);
				results.push({
					label: rec.label,
					status: typeof rec.status === "string" ? rec.status : "",
					...(endpoint ? { endpoint } : {}),
					...(detail ? { detail } : {}),
				});
			}
			return { ok: true, results };
		},

		async createSession(
			label?: string,
			scope?: RexServerScope,
			signal?: AbortSignal,
		): Promise<RexSessionCreateResult> {
			let sanitized: string | null = null;
			if (label !== undefined) {
				sanitized = sanitizeRexLabel(label);
				if (!sanitized) return { ok: false, error: "invalid_label" };
			}
			const scoped = withServerArgs(
				["session", "new", "--json", ...(sanitized ? [sanitized] : [])],
				scope?.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, SPAWN_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			const sessionId = typeof obj?.session_id === "string" ? obj.session_id : null;
			if (!sessionId || !isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_json" };
			return {
				ok: true,
				sessionId,
				label: typeof obj?.label === "string" ? obj.label : (sanitized ?? ""),
			};
		},

		async zoomBlock(
			sessionId: string,
			blockId: string,
			zoom?: boolean,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexZoomResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (!isValidRexBlock(blockId)) return { ok: false, error: "invalid_rex_block" };
			const res = await callSessionApi(
				"session.zoom_block",
				{ session_id: sessionId, block_id: blockId, ...(zoom !== undefined ? { zoom } : {}) },
				signal,
				scope,
			);
			if (!res.ok) return res;
			const { block_id: zoomedBlock, zoomed } = res.data;
			if (typeof zoomedBlock !== "string" || !isValidRexBlock(zoomedBlock) || typeof zoomed !== "boolean") {
				return { ok: false, error: "invalid_rex_json" };
			}
			return { ok: true, blockId: zoomedBlock, zoomed };
		},

		async resizePane(
			sessionId: string,
			opts: {
				readonly direction: RexLayoutDirection;
				readonly beforeBlockId: string;
				readonly afterBlockId: string;
				readonly ratio: number;
			},
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (!isValidRexBlock(opts.beforeBlockId) || !isValidRexBlock(opts.afterBlockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (
				opts.beforeBlockId === opts.afterBlockId ||
				!isLayoutDirection(opts.direction) ||
				!isOpenUnitRatio(opts.ratio)
			) {
				return { ok: false, error: "invalid_layout_args" };
			}
			const res = await callSessionApi(
				"session.resize_pane",
				{
					session_id: sessionId,
					direction: opts.direction,
					before_block_id: opts.beforeBlockId,
					after_block_id: opts.afterBlockId,
					ratio: opts.ratio,
				},
				signal,
				scope,
			);
			return res.ok ? { ok: true } : res;
		},

		async floatBlock(
			sessionId: string,
			blockId: string,
			bounds?: readonly [number, number, number, number],
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexFloatResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (!isValidRexBlock(blockId)) return { ok: false, error: "invalid_rex_block" };
			if (bounds !== undefined && !isValidFloatBounds(bounds)) {
				return { ok: false, error: "invalid_layout_args" };
			}
			const res = await callSessionApi(
				"session.float_block",
				{ session_id: sessionId, block_id: blockId, bounds: bounds ?? DEFAULT_FLOAT_BOUNDS },
				signal,
				scope,
			);
			if (!res.ok) return res;
			const layerId = res.data.layer_id;
			if (typeof layerId !== "string" || layerId.length === 0) return { ok: false, error: "invalid_rex_json" };
			return { ok: true, layerId };
		},

		async moveBlock(
			sessionId: string,
			opts: {
				readonly blockId: string;
				readonly anchorBlockId: string;
				readonly direction?: RexLayoutDirection;
				readonly side?: RexLayoutSide;
				readonly ratio?: number;
			},
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (!isValidRexBlock(opts.blockId) || !isValidRexBlock(opts.anchorBlockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (
				opts.blockId === opts.anchorBlockId ||
				(opts.direction !== undefined && !isLayoutDirection(opts.direction)) ||
				(opts.side !== undefined && opts.side !== "before" && opts.side !== "after") ||
				(opts.ratio !== undefined && !isOpenUnitRatio(opts.ratio))
			) {
				return { ok: false, error: "invalid_layout_args" };
			}
			const res = await callSessionApi(
				"session.move_block",
				{
					session_id: sessionId,
					block_id: opts.blockId,
					anchor_block_id: opts.anchorBlockId,
					...(opts.direction !== undefined ? { direction: opts.direction } : {}),
					...(opts.side !== undefined ? { side: opts.side } : {}),
					...(opts.ratio !== undefined ? { ratio: opts.ratio } : {}),
				},
				signal,
				scope,
			);
			return res.ok ? { ok: true } : res;
		},

		async swapBlocks(
			sessionId: string,
			blockId: string,
			otherBlockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (!isValidRexBlock(blockId) || !isValidRexBlock(otherBlockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (blockId === otherBlockId) return { ok: false, error: "invalid_layout_args" };
			const res = await callSessionApi(
				"session.swap_blocks",
				{ session_id: sessionId, block_id: blockId, other_block_id: otherBlockId },
				signal,
				scope,
			);
			return res.ok ? { ok: true } : res;
		},

		async detachBlock(
			sessionId: string,
			blockId: string,
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexSimpleResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (!isValidRexBlock(blockId)) return { ok: false, error: "invalid_rex_block" };
			const res = await callSessionApi(
				"session.detach_block",
				{ session_id: sessionId, block_id: blockId },
				signal,
				scope,
			);
			return res.ok ? { ok: true } : res;
		},

		async createWindowLayout(
			sessionId: string,
			opts: {
				readonly windowLabel?: string;
				readonly focus?: boolean;
				readonly layout: RexLayoutNode;
			},
			signal?: AbortSignal,
			scope?: RexServerScope,
		): Promise<RexCreateWindowLayoutResult> {
			if (!isValidRexBlock(sessionId)) return { ok: false, error: "invalid_rex_session" };
			if (
				opts.windowLabel !== undefined &&
				(opts.windowLabel.length === 0 ||
					opts.windowLabel.length > MAX_REX_WINDOW_LABEL_CHARS ||
					CONTROL_CHARS_RE.test(opts.windowLabel))
			) {
				return { ok: false, error: "invalid_label" };
			}
			const res = await callSessionApi(
				"session.new_window",
				{
					session_id: sessionId,
					...(opts.windowLabel !== undefined ? { window_label: opts.windowLabel } : {}),
					...(opts.focus !== undefined ? { focus: opts.focus } : {}),
					layout: opts.layout,
				},
				signal,
				scope,
				SPAWN_REX_TIMEOUT_MS,
			);
			if (!res.ok) return res;
			const { window_id: windowId, block_ids: blockIds } = res.data;
			if (
				typeof windowId !== "string" ||
				!isValidRexBlock(windowId) ||
				!Array.isArray(blockIds) ||
				blockIds.length === 0 ||
				!blockIds.every((id): id is string => typeof id === "string" && isValidRexBlock(id))
			) {
				return { ok: false, error: "invalid_rex_json" };
			}
			return { ok: true, windowId, blockIds };
		},

		async copyFiles(opts: RexCopyOptions, signal?: AbortSignal): Promise<RexSimpleResult> {
			if (!isValidRexHost(opts.host)) {
				return { ok: false, error: "invalid_rex_host" };
			}
			if (opts.direction !== "to-host" && opts.direction !== "from-host") {
				return { ok: false, error: "invalid_direction" };
			}
			if (!isSafeOperand(opts.source) || !isSafeOperand(opts.destination)) {
				return { ok: false, error: "invalid_copy_path" };
			}
			if (opts.sessionId !== undefined && !isValidRexBlock(opts.sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const localPath = opts.direction === "to-host" ? opts.source : opts.destination;
			// A ':' before the first '/' or '\' makes rex cp read the path as `host:path`.
			if (/^[^/\\]*:/.test(localPath)) {
				return { ok: false, error: "invalid_local_path" };
			}
			const src = opts.direction === "from-host" ? `:${opts.source}` : opts.source;
			const dst = opts.direction === "to-host" ? `:${opts.destination}` : opts.destination;
			const scoped = withServerArgs(
				[
					"cp",
					...(opts.recursive === true ? ["-r"] : []),
					...(opts.sessionId !== undefined ? ["-s", opts.sessionId] : []),
					"--",
					src,
					dst,
				],
				opts.host,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, COPY_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : { ok: false, error: res.error };
		},

		async openTarget(targets: readonly string[], signal?: AbortSignal): Promise<RexOpenResult> {
			if (targets.length === 0 || !targets.every(isSafeOperand)) {
				return { ok: false, error: "invalid_open_target" };
			}
			const res = await runRex(["open", "--", ...targets], SPAWN_REX_TIMEOUT_MS, signal);
			if (res.ok) return { ok: true };
			if (res.error.includes('unknown command "open"')) {
				return { ok: false, error: "unsupported_rex_open", unsupported: true };
			}
			return { ok: false, error: res.error };
		},

		async listForwards(
			opts: {
				readonly server?: string;
				readonly sessionId?: string;
				readonly all?: boolean;
			} = {},
			signal?: AbortSignal,
		): Promise<RexForwardListResult> {
			if (opts.sessionId !== undefined && !isValidRexBlock(opts.sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const scoped = withServerArgs(
				[
					"forward",
					"ls",
					...(opts.sessionId !== undefined ? ["-s", opts.sessionId] : []),
					...(opts.all === true ? ["-A"] : []),
					"--json",
					"--short=false",
				],
				opts.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (!obj || !Array.isArray(obj.forwards)) return { ok: false, error: "invalid_rex_json" };
			const forwards: RexServerForwardInfo[] = [];
			for (const entry of obj.forwards) {
				const rec = asRecord(entry);
				const id = rec ? (optionalString(rec.block_id) ?? optionalString(rec.id)) : undefined;
				if (!rec || !id) continue;
				const sessionId = optionalString(rec.session_id);
				const direction = optionalString(rec.direction);
				const listen = optionalString(rec.listen);
				const target = optionalString(rec.connect) ?? optionalString(rec.target);
				forwards.push({
					id,
					state: typeof rec.state === "string" ? rec.state : "",
					...(sessionId ? { sessionId } : {}),
					...(direction ? { direction } : {}),
					...(listen ? { listen } : {}),
					...(target ? { target } : {}),
				});
			}
			return { ok: true, forwards };
		},

		async listClients(
			opts: { readonly sessionId?: string; readonly server?: string } = {},
			signal?: AbortSignal,
		): Promise<RexClientListResult> {
			if (opts.sessionId !== undefined && !isValidRexBlock(opts.sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const scoped = withServerArgs(
				["client", "ls", ...(opts.sessionId !== undefined ? ["-s", opts.sessionId] : []), "--json"],
				opts.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const clients = parseClientList(parseJsonObject(res.stdout));
			return clients ? { ok: true, clients } : { ok: false, error: "invalid_rex_json" };
		},

		async closeForwards(
			opts: {
				readonly server?: string;
				readonly sessionId?: string;
				readonly ids?: readonly string[];
				readonly all?: boolean;
				readonly orphaned?: boolean;
			},
			signal?: AbortSignal,
		): Promise<RexSimpleResult> {
			if (opts.sessionId !== undefined && !isValidRexBlock(opts.sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const ids = opts.ids ?? [];
			if (!ids.every(isValidRexBlock)) {
				return { ok: false, error: "invalid_forward_id" };
			}
			if (opts.all === true && opts.orphaned === true) {
				return { ok: false, error: "invalid_input" };
			}
			if (ids.length === 0 && opts.all !== true && opts.orphaned !== true) {
				return { ok: false, error: "invalid_input" };
			}
			const scoped = withServerArgs(
				[
					"forward",
					"close",
					...(opts.sessionId !== undefined ? ["-s", opts.sessionId] : []),
					...(opts.all === true ? ["--all"] : []),
					...(opts.orphaned === true ? ["--orphaned"] : []),
					...(ids.length > 0 ? ["--", ...ids] : []),
				],
				opts.server,
			);
			if (!scoped.ok) return scoped;
			const res = await runRex(scoped.args, DEFAULT_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : { ok: false, error: res.error };
		},

		spawnForward(args: readonly string[], scope?: RexServerScope): RexForwardSpawnResult {
			const scoped = withServerArgs(["forward", ...args], scope?.server);
			if (!scoped.ok) return scoped;
			return { ok: true, handle: spawnEventStream(scoped.args) };
		},

		async checkConfig(signal?: AbortSignal): Promise<RexConfigCheckResult> {
			const res = await runRex(["config", "check", "--json"], DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) {
				let error = res.error;
				if (res.stdout && res.stdout.trim().length > 0) {
					const obj = parseJsonObject(res.stdout);
					const diags = Array.isArray(obj?.diagnostics)
						? obj.diagnostics
								.map((entry) => {
									const rec = asRecord(entry);
									return typeof rec?.message === "string" ? rec.message.trim() : "";
								})
								.filter(Boolean)
						: [];
					if (diags.length > 0) {
						error = diags.slice(0, 3).join("; ");
					} else {
						const errLines = res.stdout
							.split("\n")
							.map((line) => line.trim())
							.filter((line) => /^error\b/i.test(line));
						if (errLines.length > 0) {
							error = errLines.slice(0, 3).join("; ");
						}
					}
				}
				return {
					ok: false,
					error,
					...(res.stdout && res.stdout.trim().length > 0 ? { output: res.stdout } : {}),
				};
			}
			return { ok: true, output: res.stdout };
		},

		async reloadConfig(signal?: AbortSignal): Promise<RexSimpleResult> {
			const res = await runRex(["config", "reload"], DEFAULT_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : { ok: false, error: res.error };
		},

		async checkTerminfo(signal?: AbortSignal): Promise<RexTerminfoStatusResult> {
			const res = await runRex(["terminfo", "status", "--json"], DEFAULT_REX_TIMEOUT_MS, signal);
			if (!res.ok) return { ok: false, error: res.error };
			const obj = parseJsonObject(res.stdout);
			if (obj) {
				const conclusion = typeof obj.conclusion === "string" ? obj.conclusion : "";
				const fix = typeof obj.fix === "string" ? obj.fix.trim() : "";
				const ready =
					fix.length === 0 && !/^\s*not ready\b|\bis not installed\b/im.test(conclusion);
				return { ok: true, ready, output: res.stdout };
			}
			const ready = !/^\s*not ready\b|\bis not installed\b/im.test(res.stdout);
			return { ok: true, ready, output: res.stdout };
		},

		async setupTerminfo(signal?: AbortSignal): Promise<RexSimpleResult> {
			const res = await runRex(["terminfo", "setup"], SPAWN_REX_TIMEOUT_MS, signal);
			return res.ok ? { ok: true } : { ok: false, error: res.error };
		},
	};
}
