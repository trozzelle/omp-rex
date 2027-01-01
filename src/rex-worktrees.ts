import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { mapBounded, REX_PROBE_CONCURRENCY } from "./concurrency.ts";
import type { PaneEntry } from "./pane-registry.ts";
import { sanitizeSingleLine } from "./text.ts";

export const WORKTREE_BRANCH_PREFIX = "omp-rex/";
export const MAX_WORKTREE_NAME_CHARS = 64;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const CREATE_GIT_TIMEOUT_MS = 60_000;
const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_CHARS = 240;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
const VALID_WORKTREE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const CREATE_LOCK_FILENAME = ".create.lock";
const CREATE_LOCK_RETRY_MS = 50;
const CREATE_LOCK_WAIT_MS = 10_000;
const STALE_EMPTY_LOCK_MS = CREATE_GIT_TIMEOUT_MS + 5_000;
const LEASES_DIR_NAME = ".leases";

/** Repository-local Git environment overrides stripped so subprocesses always respect explicit `cwd`. */
const STRIPPED_GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_PREFIX",
	"GIT_SUPER_PREFIX",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_CONFIG",
	"GIT_CONFIG_GLOBAL",
	"GIT_SHALLOW_FILE",
	"GIT_NAMESPACE",
] as const;

/** Safe `-c` flags disabling checkout-controlled hooks and fsmonitor daemons during internal Git ops. */
const SAFE_GIT_CONFIG_ARGS = [
	"-c",
	`core.hooksPath=${os.devNull}`,
	"-c",
	"core.fsmonitor=false",
] as const;

export type GitExecResult =
	| { readonly ok: true; readonly stdout: string; readonly stderr: string }
	| { readonly ok: false; readonly error: string; readonly stderr?: string; readonly code?: number };

/** Narrow boundary port for running `git` via argv arrays (never a shell). */
export interface GitProcessPort {
	exec(
		args: readonly string[],
		cwd: string,
		timeoutMs?: number,
		signal?: AbortSignal,
	): Promise<GitExecResult>;
	/** Optional streaming NUL-delimited stdout reader so large indexes never hit execFile maxBuffer. */
	streamNullRecords?(
		args: readonly string[],
		cwd: string,
		onRecord: (record: string) => void,
		timeoutMs?: number,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
}

/** Builds a clean environment for internal Git subprocesses without repo-local `GIT_*` overrides. */
export function buildSafeGitEnv(baseEnv: Readonly<NodeJS.ProcessEnv> = process.env): NodeJS.ProcessEnv {
	const cleaned: NodeJS.ProcessEnv = { ...baseEnv };
	for (const key of STRIPPED_GIT_ENV_KEYS) {
		delete cleaned[key];
	}
	return cleaned;
}

/** Default `GitProcessPort` invoking `git` directly via `child_process.execFile` with hooks disabled. */
export function createDefaultGitProcessPort(
	baseEnv: Readonly<NodeJS.ProcessEnv> = process.env,
): GitProcessPort {
	const env = buildSafeGitEnv(baseEnv);
	return {
		exec(
			args: readonly string[],
			cwd: string,
			timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
			signal?: AbortSignal,
		): Promise<GitExecResult> {
			if (signal?.aborted) {
				return Promise.resolve({ ok: false, error: "aborted" });
			}
			return new Promise((resolve) => {
				execFile(
					"git",
					[...SAFE_GIT_CONFIG_ARGS, ...args],
					{
						cwd,
						env,
						timeout: timeoutMs,
						maxBuffer: MAX_GIT_OUTPUT_BYTES,
						signal,
						encoding: "utf8",
						windowsHide: true,
					},
					(err, stdout, stderr) => {
						if (!err) {
							resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "" });
							return;
						}
						if (signal?.aborted || err.name === "AbortError") {
							resolve({ ok: false, error: "aborted" });
							return;
						}
						const errObj = err as NodeJS.ErrnoException & { code?: string | number };
						const code = typeof errObj.code === "number" ? errObj.code : undefined;
						const detail =
							sanitizeSingleLine((stderr ?? "").trim() || err.message, MAX_ERROR_CHARS) ||
							"git command failed";
						resolve({
							ok: false,
							error: detail,
							...(stderr ? { stderr } : {}),
							...(code !== undefined ? { code } : {}),
						});
					},
				);
			});
		},
		streamNullRecords(
			args: readonly string[],
			cwd: string,
			onRecord: (record: string) => void,
			timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
			signal?: AbortSignal,
		): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
			if (signal?.aborted) {
				return Promise.resolve({ ok: false, error: "aborted" });
			}
			return new Promise((resolve) => {
				let settled = false;
				let timedOut = false;
				let stderrBuf = "";
				let remainder = "";
				const decoder = new StringDecoder("utf8");

				const child = spawn("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
					cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});

				let timer: ReturnType<typeof setTimeout> | null = null;
				const cleanup = (): void => {
					if (timer !== null) {
						clearTimeout(timer);
						timer = null;
					}
					signal?.removeEventListener("abort", onAbort);
				};
				const finish = (res: { readonly ok: true } | { readonly ok: false; readonly error: string }): void => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(res);
				};
				const terminate = (): void => {
					try {
						child.kill("SIGTERM");
					} catch {
						// Ignore if already exited.
					}
				};
				const onAbort = (): void => {
					terminate();
					finish({ ok: false, error: "aborted" });
				};

				if (signal) {
					signal.addEventListener("abort", onAbort, { once: true });
				}
				if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
					timer = setTimeout(() => {
						timedOut = true;
						terminate();
						finish({ ok: false, error: "git command timed out" });
					}, timeoutMs);
					timer.unref?.();
				}

				const emitChunk = (text: string): void => {
					if (!text) return;
					const combined = remainder + text;
					let start = 0;
					let nul = combined.indexOf("\0", start);
					while (nul !== -1) {
						onRecord(combined.slice(start, nul));
						start = nul + 1;
						nul = combined.indexOf("\0", start);
					}
					remainder = combined.slice(start);
				};

				child.stdout?.on("error", () => {});
				child.stdout?.on("data", (chunk: Buffer | string) => {
					if (settled) return;
					const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
					emitChunk(text);
				});

				child.stderr?.setEncoding("utf8");
				child.stderr?.on("error", () => {});
				child.stderr?.on("data", (chunk: string) => {
					if (stderrBuf.length < 4096) {
						stderrBuf = (stderrBuf + chunk).slice(0, 4096);
					}
				});

				child.on("error", (err) => {
					finish({
						ok: false,
						error: sanitizeSingleLine(err.message, MAX_ERROR_CHARS) || "git command failed",
					});
				});

				child.on("close", (code, sig) => {
					if (settled) return;
					if (signal?.aborted) {
						finish({ ok: false, error: "aborted" });
						return;
					}
					if (timedOut) {
						finish({ ok: false, error: "git command timed out" });
						return;
					}
					const tail = decoder.end();
					if (tail) emitChunk(tail);
					if (remainder.length > 0) {
						onRecord(remainder);
						remainder = "";
					}
					if (code === 0) {
						finish({ ok: true });
						return;
					}
					const detail =
						sanitizeSingleLine(
							stderrBuf.trim() || `git exited with ${code !== null ? `code ${code}` : `signal ${sig ?? "unknown"}`}`,
							MAX_ERROR_CHARS,
						) || "git command failed";
					finish({ ok: false, error: detail });
				});
			});
		},
	};
}

export interface ManagedWorktreePaths {
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir?: string;
}

export interface CreatedWorkerWorktree {
	readonly path: string;
	readonly branch: string;
	readonly slug: string;
	readonly repoRoot: string;
	readonly baseCommit: string;
}

export type CreateWorkerWorktreeResult =
	| { readonly ok: true; readonly worktree: CreatedWorkerWorktree }
	| { readonly ok: false; readonly error: string };

export type RollbackWorkerWorktreeResult =
	| { readonly ok: true; readonly removed: boolean; readonly branchDeleted: boolean }
	| { readonly ok: false; readonly error: string };

export interface ManagedWorktreeStatus {
	readonly slug: string;
	readonly path: string;
	readonly branch: string | null;
	readonly headCommit: string | null;
	readonly repoRoot: string;
	readonly locked: boolean;
	readonly lockReason?: string;
	readonly modifiedCount: number;
	readonly untrackedCount: number;
	readonly ignoredCount: number;
	readonly hasSubmodules: boolean;
	/** Commits ahead of baseline HEAD, or null if merge status could not be determined (treated as protected). */
	readonly unmergedCommits: number | null;
	readonly activePanes: readonly { readonly blockId: string; readonly label: string }[];
	readonly statusError?: string;
	readonly protectedReasons: readonly string[];
	readonly safeToRemove: boolean;
}

export type ListManagedWorktreesResult =
	| {
			readonly ok: true;
			readonly repoRoot: string;
			readonly managedRoot: string;
			readonly worktrees: readonly ManagedWorktreeStatus[];
			readonly warnings: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

export type RemoveManagedWorktreeResult =
	| {
			readonly ok: true;
			readonly removed: ManagedWorktreeStatus;
			readonly branchDeleted: boolean;
			readonly warning?: string;
	  }
	| { readonly ok: false; readonly error: string; readonly protected?: boolean };

export type PruneManagedWorktreesResult =
	| {
			readonly ok: true;
			readonly repoRoot: string;
			readonly removed: readonly ManagedWorktreeStatus[];
			readonly skippedProtected: readonly ManagedWorktreeStatus[];
			readonly warnings: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

export function resolveWorktreesBaseDir(opts?: ManagedWorktreePaths): string {
	const env = opts?.env ?? process.env;
	const homeDir = opts?.homeDir ?? os.homedir();
	const rawAgentDir = env.PI_CODING_AGENT_DIR?.trim();
	const agentDir =
		rawAgentDir && rawAgentDir.length > 0 ? rawAgentDir : path.join(homeDir, ".omp", "agent");
	return path.join(agentDir, "omp-rex", "worktrees");
}

function stripTrailingLineBreak(s: string): string {
	return s.replace(/\r?\n$/, "");
}

function tryRealpath(p: string): string | null {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

export function resolveManagedWorktreesRoot(repoRoot: string, opts?: ManagedWorktreePaths): string {
	const canonicalRoot = tryRealpath(repoRoot) ?? path.resolve(repoRoot);
	const rawBase = path.basename(canonicalRoot);
	const cleanBase =
		rawBase
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "repo";
	const hash = crypto.createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 12);
	return path.join(resolveWorktreesBaseDir(opts), `${cleanBase}-${hash}`);
}

/**
 * Injective directory-name encoding for a validated worktree slug:
 * escapes `_` -> `__` and `/` -> `_s_` so distinct slugs like `a/b`, `a--b`, and `a_s_b`
 * never alias onto the same directory name.
 */
export function encodeWorktreeDirName(slug: string): string {
	return slug.replace(/_/g, "__").replace(/\//g, "_s_");
}

/** Validates a user- or model-supplied worktree name/suffix and normalizes its branch and injective dirName. */
export function validateWorktreeName(
	raw: string,
):
	| { readonly ok: true; readonly branch: string; readonly dirName: string; readonly slug: string }
	| { readonly ok: false; readonly error: string } {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return { ok: false, error: "worktree name must be a non-empty string." };
	}
	if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) {
		return { ok: false, error: "worktree name must not contain whitespace or control characters." };
	}
	const slug = trimmed.startsWith(WORKTREE_BRANCH_PREFIX)
		? trimmed.slice(WORKTREE_BRANCH_PREFIX.length)
		: trimmed;
	if (slug.length === 0 || slug.length > MAX_WORKTREE_NAME_CHARS) {
		return {
			ok: false,
			error: `worktree name must be 1-${MAX_WORKTREE_NAME_CHARS} characters (after optional "${WORKTREE_BRANCH_PREFIX}" prefix).`,
		};
	}
	if (
		!VALID_WORKTREE_SLUG_RE.test(slug) ||
		slug.includes("..") ||
		slug.includes("//") ||
		slug.endsWith("/") ||
		slug.endsWith(".") ||
		slug.endsWith(".lock") ||
		slug.split("/").some((part) => part.length === 0 || part.startsWith(".") || part.endsWith(".lock"))
	) {
		return {
			ok: false,
			error: `Invalid worktree name "${sanitizeSingleLine(trimmed, 48)}": use letters, digits, ".", "_", "-", or "/" without ".." or leading "-".`,
		};
	}
	const branch = `${WORKTREE_BRANCH_PREFIX}${slug}`;
	const dirName = encodeWorktreeDirName(slug);
	return { ok: true, branch, dirName, slug };
}

export function buildAutoWorktreeSlug(label: string | undefined): string {
	const clean = (label ?? "worker")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	const suffix = crypto.randomBytes(3).toString("hex");
	return `${clean || "worker"}-${suffix}`;
}

function validateGitRefArg(ref: string): string | null {
	const trimmed = ref.trim();
	if (trimmed.length === 0) return "worktreeBase must be a non-empty Git ref.";
	if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) {
		return "worktreeBase must not contain whitespace or control characters.";
	}
	if (trimmed.startsWith("-")) {
		return 'worktreeBase must not start with "-".';
	}
	if (trimmed.includes("..")) {
		return 'worktreeBase must be a single commit/branch ref, not a range ("..").';
	}
	return null;
}

interface DirIdentity {
	readonly dev: number;
	readonly ino: number;
	readonly realPath: string;
}

function sameDirIdentity(a: { readonly dev: number; readonly ino: number }, b: DirIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Non-creating fail-closed validation of `<agentDir>/omp-rex/worktrees/<repoKey>`.
 * Rejects any symlink or non-directory component; returns `{ ok: true, exists: false }` when
 * the directory does not yet exist.
 */
function validateManagedRootReadOnly(
	managedRoot: string,
	opts?: ManagedWorktreePaths,
):
	| { readonly ok: true; readonly exists: true; readonly identity: DirIdentity }
	| { readonly ok: true; readonly exists: false }
	| { readonly ok: false; readonly error: string } {
	const baseDir = resolveWorktreesBaseDir(opts);
	const ompRexDir = path.dirname(baseDir);
	const segments = [ompRexDir, baseDir, managedRoot];

	let rootStat: fs.Stats | null = null;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		try {
			const stat = fs.lstatSync(seg);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				return {
					ok: false,
					error: `Refusing to use symlinked or non-directory worktrees path: ${sanitizeSingleLine(seg, 120)}`,
				};
			}
			if (i === segments.length - 1) rootStat = stat;
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code === "ENOENT") return { ok: true, exists: false };
			return {
				ok: false,
				error: `Failed to inspect worktrees directory: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
			};
		}
	}

	if (!rootStat) return { ok: true, exists: false };
	const realPath = tryRealpath(managedRoot);
	if (!realPath) {
		return { ok: false, error: "Could not canonicalize managed worktrees directory." };
	}
	const expectedBase = tryRealpath(baseDir);
	if (!expectedBase || path.dirname(realPath) !== expectedBase || path.basename(realPath) !== path.basename(managedRoot)) {
		return {
			ok: false,
			error: `Refusing to use redirected worktrees path: ${sanitizeSingleLine(managedRoot, 120)}`,
		};
	}
	return {
		ok: true,
		exists: true,
		identity: { dev: rootStat.dev, ino: rootStat.ino, realPath },
	};
}

function verifyManagedRootIdentity(managedRoot: string, expected: DirIdentity, opts?: ManagedWorktreePaths): string | undefined {
	const check = validateManagedRootReadOnly(managedRoot, opts);
	if (!check.ok) return check.error;
	if (!check.exists) return "Managed worktrees directory disappeared during operation.";
	if (!sameDirIdentity(check.identity, expected) || check.identity.realPath !== expected.realPath) {
		return "Managed worktrees directory changed during operation; refusing to proceed.";
	}
	return undefined;
}

/** Ensures `<managedRoot>` exists and none of the managed directory segments below `<agentDir>` are symlinks. */
function ensureSafeManagedRoot(
	managedRoot: string,
	opts?: ManagedWorktreePaths,
): { readonly ok: true; readonly identity: DirIdentity } | { readonly ok: false; readonly error: string } {
	const baseDir = resolveWorktreesBaseDir(opts);
	const ompRexDir = path.dirname(baseDir);
	const agentDir = path.dirname(ompRexDir);
	try {
		fs.mkdirSync(agentDir, { recursive: true, mode: 0o755 });
	} catch (err) {
		return {
			ok: false,
			error: `Failed to prepare OMP agent directory: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
		};
	}
	for (const segment of [ompRexDir, baseDir, managedRoot]) {
		try {
			const stat = fs.lstatSync(segment);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				return {
					ok: false,
					error: `Refusing to use symlinked or non-directory worktrees path: ${sanitizeSingleLine(segment, 120)}`,
				};
			}
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "ENOENT") {
				return {
					ok: false,
					error: `Failed to inspect worktrees directory: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
				};
			}
			try {
				fs.mkdirSync(segment, { mode: 0o755 });
			} catch (mkErr) {
				const mkCode = mkErr instanceof Error && "code" in mkErr ? mkErr.code : undefined;
				if (mkCode !== "EEXIST") {
					return {
						ok: false,
						error: `Failed to create worktrees directory: ${sanitizeSingleLine(mkErr instanceof Error ? mkErr.message : String(mkErr), MAX_ERROR_CHARS)}`,
					};
				}
			}
		}
	}
	const verified = validateManagedRootReadOnly(managedRoot, opts);
	if (!verified.ok) return verified;
	if (!verified.exists) {
		return { ok: false, error: "Managed worktrees directory could not be verified." };
	}
	return { ok: true, identity: verified.identity };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function tryReclaimStaleCreateLock(
	managedRoot: string,
	expectedRoot: DirIdentity,
	lockPath: string,
	opts?: ManagedWorktreePaths,
): { readonly action: "retry" | "wait" } | { readonly action: "error"; readonly error: string } {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(lockPath);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ENOENT") return { action: "retry" };
		return {
			action: "error",
			error: `Failed to inspect worktree creation lock: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
		};
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return {
			action: "error",
			error: "Refusing to use symlinked or non-file worktree creation lock.",
		};
	}

	let stale = false;
	if (st.size > 0 && st.size <= 64) {
		try {
			const content = fs.readFileSync(lockPath, "utf8").trim();
			const pid = /^\d+$/.test(content) ? Number.parseInt(content, 10) : NaN;
			if (Number.isInteger(pid) && pid > 0) {
				if (!isProcessAlive(pid)) stale = true;
			} else if (Date.now() - st.mtimeMs > STALE_EMPTY_LOCK_MS) {
				stale = true;
			}
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code === "ENOENT") return { action: "retry" };
		}
	} else if (Date.now() - st.mtimeMs > STALE_EMPTY_LOCK_MS) {
		stale = true;
	}

	if (!stale) return { action: "wait" };

	// Serialize stale-lock reclamation per (dev, ino) with an exclusive sentinel so two reclaimers
	// can never both pass the inode check and have the second unlink the first's newly acquired lock.
	const reclaimPath = path.join(expectedRoot.realPath, `${CREATE_LOCK_FILENAME}.reclaim.${st.dev}-${st.ino}`);
	const reclaimFlags =
		fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
	let reclaimFd: number;
	try {
		reclaimFd = fs.openSync(reclaimPath, reclaimFlags, 0o600);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "EEXIST") {
			// Another reclaimer owns this (dev, ino) sentinel; if it crashed, atomically rename it away.
			try {
				const rst = fs.lstatSync(reclaimPath);
				if (!rst.isSymbolicLink() && rst.isFile()) {
					let sentinelDead = false;
					if (rst.size > 0 && rst.size <= 64) {
						const rawPid = fs.readFileSync(reclaimPath, "utf8").trim();
						const rpid = /^\d+$/.test(rawPid) ? Number.parseInt(rawPid, 10) : NaN;
						if (Number.isInteger(rpid) && rpid > 0 && !isProcessAlive(rpid)) {
							sentinelDead = true;
						}
					}
					if (sentinelDead || Date.now() - rst.mtimeMs > STALE_EMPTY_LOCK_MS) {
						const deadTmp = `${reclaimPath}.dead.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
						try {
							fs.renameSync(reclaimPath, deadTmp);
							try {
								fs.unlinkSync(deadTmp);
							} catch {
								// Best-effort cleanup.
							}
						} catch {
							// Lost race to another process cleaning up the dead sentinel.
						}
					}
				}
			} catch {
				// Ignore transient ENOENT.
			}
			return { action: "wait" };
		}
		return { action: "wait" };
	}

	try {
		try {
			fs.writeSync(reclaimFd, `${process.pid}\n`);
		} finally {
			try {
				fs.closeSync(reclaimFd);
			} catch {
				// Ignore close error.
			}
		}

		if (verifyManagedRootIdentity(managedRoot, expectedRoot, opts) !== undefined) {
			return { action: "error", error: "Managed worktrees directory changed while inspecting creation lock." };
		}
		try {
			const recheck = fs.lstatSync(lockPath);
			if (
				!recheck.isSymbolicLink() &&
				recheck.isFile() &&
				recheck.dev === st.dev &&
				recheck.ino === st.ino
			) {
				fs.unlinkSync(lockPath);
			}
		} catch {
			// Already removed concurrently.
		}
	} finally {
		try {
			fs.unlinkSync(reclaimPath);
		} catch {
			// Best-effort sentinel cleanup.
		}
	}
	return { action: "retry" };
}

async function acquireCreateLock(
	managedRoot: string,
	expectedRoot: DirIdentity,
	opts?: ManagedWorktreePaths,
	signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly error: string }> {
	const lockPath = path.join(expectedRoot.realPath, CREATE_LOCK_FILENAME);
	const flags =
		fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
	const deadline = Date.now() + CREATE_LOCK_WAIT_MS;
	let reclaimedAttempts = 0;

	let fd: number | undefined;
	while (fd === undefined) {
		if (signal?.aborted) return { ok: false, error: "aborted" };
		const rootErr = verifyManagedRootIdentity(managedRoot, expectedRoot, opts);
		if (rootErr) return { ok: false, error: rootErr };

		try {
			fd = fs.openSync(lockPath, flags, 0o600);
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "EEXIST") {
				return {
					ok: false,
					error: `Failed to acquire worktree creation lock: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
				};
			}
			const check = tryReclaimStaleCreateLock(managedRoot, expectedRoot, lockPath, opts);
			if (check.action === "error") {
				return { ok: false, error: check.error };
			}
			if (check.action === "retry" && reclaimedAttempts < 4) {
				reclaimedAttempts++;
				continue;
			}
			if (Date.now() >= deadline) {
				return {
					ok: false,
					error: "Another worker worktree creation is already in progress for this repository; retry shortly.",
				};
			}
			const slept = await sleepAbortable(CREATE_LOCK_RETRY_MS, signal);
			if (!slept) return { ok: false, error: "aborted" };
		}
	}

	let lockIdentity: { readonly dev: number; readonly ino: number } | null = null;
	const release = (allowUnidentified = false): void => {
		if (!lockIdentity && !allowUnidentified) return;
		if (verifyManagedRootIdentity(managedRoot, expectedRoot, opts) !== undefined) return;
		try {
			const st = fs.lstatSync(lockPath);
			if (st.isSymbolicLink() || !st.isFile()) return;
			if (lockIdentity && (st.dev !== lockIdentity.dev || st.ino !== lockIdentity.ino)) return;
			fs.unlinkSync(lockPath);
		} catch {
			// Best-effort cleanup of our own lock file.
		}
	};

	let initErr: unknown;
	let closed = false;
	try {
		const st = fs.fstatSync(fd);
		lockIdentity = { dev: st.dev, ino: st.ino };
		fs.writeSync(fd, `${process.pid}\n`);
		fs.closeSync(fd);
		closed = true;
	} catch (err) {
		initErr = err;
	} finally {
		if (!closed) {
			try {
				fs.closeSync(fd);
			} catch {
				// Preserve primary error.
			}
		}
	}

	if (initErr !== undefined) {
		release(true);
		return {
			ok: false,
			error: `Failed to initialize worktree creation lock: ${sanitizeSingleLine(initErr instanceof Error ? initErr.message : String(initErr), MAX_ERROR_CHARS)}`,
		};
	}

	return { ok: true, release: () => release(false) };
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		return code === "EPERM";
	}
}

export type WorktreeLeaseState = "pending" | "registered" | "ambiguous";

function writeWorktreeLease(
	managedRoot: string,
	expectedRoot: DirIdentity,
	dirName: string,
	state: WorktreeLeaseState,
	opts?: ManagedWorktreePaths,
): void {
	if (verifyManagedRootIdentity(managedRoot, expectedRoot, opts) !== undefined) return;
	const leasesDir = path.join(expectedRoot.realPath, LEASES_DIR_NAME);
	try {
		try {
			const st = fs.lstatSync(leasesDir);
			if (st.isSymbolicLink() || !st.isDirectory()) return;
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "ENOENT") return;
			fs.mkdirSync(leasesDir, { mode: 0o700 });
		}
		const leasePath = path.join(leasesDir, `${dirName}.json`);
		const flags =
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
		const fd = fs.openSync(leasePath, flags, 0o600);
		try {
			fs.writeSync(fd, JSON.stringify({ pid: process.pid, state, createdAt: Date.now() }));
		} finally {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error.
			}
		}
	} catch {
		// Lease is defense-in-depth for cross-session and in-flight/ambiguous spawn protection.
	}
}

/** Updates a managed worktree's lease state after spawn succeeds (`registered`) or ends ambiguously (`ambiguous`). */
export function updateWorkerWorktreeLeaseState(
	worktree: Pick<CreatedWorkerWorktree, "path" | "repoRoot">,
	state: WorktreeLeaseState,
	opts?: ManagedWorktreePaths,
): void {
	const managedRoot = resolveManagedWorktreesRoot(worktree.repoRoot, opts);
	const rootCheck = validateManagedRootReadOnly(managedRoot, opts);
	if (!rootCheck.ok || !rootCheck.exists) return;
	const wtReal = tryRealpath(worktree.path);
	if (!wtReal || !isDirectManagedChild(rootCheck.identity.realPath, wtReal)) return;
	writeWorktreeLease(managedRoot, rootCheck.identity, path.basename(wtReal), state, opts);
}

function readActiveLeaseProtection(
	managedRootReal: string,
	dirName: string,
): string | null {
	const leasesDir = path.join(managedRootReal, LEASES_DIR_NAME);
	const leasePath = path.join(leasesDir, `${dirName}.json`);
	try {
		const dirStat = fs.lstatSync(leasesDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
		const st = fs.lstatSync(leasePath);
		if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) return null;
		const raw = JSON.parse(fs.readFileSync(leasePath, "utf8")) as unknown;
		if (typeof raw !== "object" || raw === null) return null;
		const rec = raw as { pid?: unknown; state?: unknown };
		const pid = rec.pid;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
		if (pid !== process.pid) {
			return isProcessAlive(pid) ? `active in another OMP session (pid ${pid})` : null;
		}
		if (rec.state === "pending") return "worker spawn in progress";
		if (rec.state === "ambiguous") return "spawn outcome ambiguous";
		return null;
	} catch {
		return null;
	}
}

function removeWorktreeLease(managedRootReal: string, dirName: string): void {
	const leasesDir = path.join(managedRootReal, LEASES_DIR_NAME);
	const leasePath = path.join(leasesDir, `${dirName}.json`);
	try {
		const dirStat = fs.lstatSync(leasesDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
		const st = fs.lstatSync(leasePath);
		if (!st.isSymbolicLink() && st.isFile()) {
			fs.unlinkSync(leasePath);
		}
	} catch {
		// Best-effort lease cleanup.
	}
}

async function resolveGitRepoRoot(
	git: GitProcessPort,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly repoRoot: string } | { readonly ok: false; readonly error: string }> {
	const top = await git.exec(["rev-parse", "--show-toplevel"], cwd, DEFAULT_GIT_TIMEOUT_MS, signal);
	if (!top.ok) {
		return {
			ok: false,
			error: top.error === "aborted" ? "aborted" : `Not inside a Git repository (${top.error}).`,
		};
	}
	const rawRoot = stripTrailingLineBreak(top.stdout);
	if (!rawRoot || CONTROL_CHARS_RE.test(rawRoot)) {
		return { ok: false, error: "Could not resolve Git repository root." };
	}
	const common = await git.exec(["rev-parse", "--git-common-dir"], rawRoot, DEFAULT_GIT_TIMEOUT_MS, signal);
	if (!common.ok) {
		return {
			ok: false,
			error: common.error === "aborted" ? "aborted" : `Failed to inspect Git common dir (${common.error}).`,
		};
	}
	const rawCommon = stripTrailingLineBreak(common.stdout);
	if (!rawCommon || CONTROL_CHARS_RE.test(rawCommon)) {
		return { ok: false, error: "Could not resolve Git common directory." };
	}
	const resolvedCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(rawRoot, rawCommon);
	const canonicalCommon = tryRealpath(resolvedCommon) ?? resolvedCommon;
	const repoRoot =
		path.basename(canonicalCommon) === ".git"
			? path.dirname(canonicalCommon)
			: (tryRealpath(rawRoot) ?? rawRoot);
	return { ok: true, repoRoot };
}

export interface CreateWorkerWorktreeOptions extends ManagedWorktreePaths {
	readonly sourceCwd: string;
	readonly worktree: true | string;
	readonly label?: string;
	readonly baseRef?: string;
	/** Initial lease state; pass `"pending"` before spawning a worker and transition to `"registered"` or `"ambiguous"`. */
	readonly initialLeaseState?: "pending" | "registered";
	readonly signal?: AbortSignal;
}

/**
 * Creates a new isolated Git worktree and `omp-rex/<slug>` branch under the managed worktree root
 * for the repository containing `sourceCwd`. Resolves `baseRef` (default `HEAD`) in `sourceCwd`
 * so linked feature checkouts branch from their own HEAD.
 */
export async function createWorkerWorktree(
	git: GitProcessPort,
	options: CreateWorkerWorktreeOptions,
): Promise<CreateWorkerWorktreeResult> {
	if (options.signal?.aborted) return { ok: false, error: "aborted" };
	const repo = await resolveGitRepoRoot(git, options.sourceCwd, options.signal);
	if (!repo.ok) return repo;

	const rawName =
		options.worktree === true ? buildAutoWorktreeSlug(options.label) : options.worktree;
	const validated = validateWorktreeName(rawName);
	if (!validated.ok) return validated;

	const baseRef = options.baseRef ?? "HEAD";
	const refErr = validateGitRefArg(baseRef);
	if (refErr) return { ok: false, error: refErr };

	// Confirm branch name is valid per Git's own ref-format rules.
	const refCheck = await git.exec(
		["check-ref-format", "--branch", validated.branch],
		repo.repoRoot,
		DEFAULT_GIT_TIMEOUT_MS,
		options.signal,
	);
	if (!refCheck.ok) {
		return {
			ok: false,
			error:
				refCheck.error === "aborted"
					? "aborted"
					: `Invalid Git branch name "${validated.branch}": ${refCheck.error}`,
		};
	}

	// Resolve baseRef against `sourceCwd` (not primary `repoRoot`) so linked worktrees branch from their own HEAD.
	const resolvedBase = await git.exec(
		["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
		options.sourceCwd,
		DEFAULT_GIT_TIMEOUT_MS,
		options.signal,
	);
	if (!resolvedBase.ok) {
		return {
			ok: false,
			error:
				resolvedBase.error === "aborted"
					? "aborted"
					: `Invalid worktreeBase "${sanitizeSingleLine(baseRef, 80)}": ${resolvedBase.error}`,
		};
	}
	const baseCommit = stripTrailingLineBreak(resolvedBase.stdout).trim();
	if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
		return { ok: false, error: "Could not resolve base commit SHA for worktree." };
	}

	const managedRoot = resolveManagedWorktreesRoot(repo.repoRoot, options);
	const ensured = ensureSafeManagedRoot(managedRoot, options);
	if (!ensured.ok) return ensured;
	const rootIdentity = ensured.identity;

	const lock = await acquireCreateLock(managedRoot, rootIdentity, options, options.signal);
	if (!lock.ok) return lock;

	try {
		const branchExists = await git.exec(
			["show-ref", "--verify", "--quiet", `refs/heads/${validated.branch}`],
			repo.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			options.signal,
		);
		if (options.signal?.aborted) return { ok: false, error: "aborted" };
		if (branchExists.ok) {
			return {
				ok: false,
				error: `Branch "${validated.branch}" already exists. Choose another worktree name or remove the existing worktree with /rex worktrees rm ${validated.slug}.`,
			};
		}
		if (branchExists.code !== 1) {
			return {
				ok: false,
				error:
					branchExists.error === "aborted"
						? "aborted"
						: `Failed to verify branch "${validated.branch}" availability: ${branchExists.error}`,
			};
		}

		const worktreePath = path.join(rootIdentity.realPath, validated.dirName);
		try {
			fs.lstatSync(worktreePath);
			return {
				ok: false,
				error: `Managed worktree "${validated.slug}" already exists at ${worktreePath}. Choose another name or remove it with /rex worktrees rm ${validated.slug}.`,
			};
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "ENOENT") {
				return {
					ok: false,
					error: `Could not inspect worktree destination: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
				};
			}
		}

		const added = await git.exec(
			["worktree", "add", "-b", validated.branch, "--", worktreePath, baseCommit],
			repo.repoRoot,
			CREATE_GIT_TIMEOUT_MS,
			options.signal,
		);
		if (!added.ok) {
			// Only roll back if we positively created the checkout directory (never delete a concurrently created
			// external branch when `git worktree add -b` failed with "already exists").
			const wtDirExists = fs.existsSync(worktreePath);
			const errText = `${added.error}\n${added.stderr ?? ""}`;
			const branchCollision = /branch named .* already exists|already exists/i.test(errText);
			if (wtDirExists && !branchCollision) {
				const candidateWt: CreatedWorkerWorktree = {
					path: worktreePath,
					branch: validated.branch,
					slug: validated.slug,
					repoRoot: repo.repoRoot,
					baseCommit,
				};
				await rollbackWorkerWorktree(git, candidateWt, options);
			}
			return {
				ok: false,
				error:
					added.error === "aborted"
						? "aborted"
						: `Failed to create Git worktree "${validated.slug}": ${added.error}`,
			};
		}

		const finalRealPath = tryRealpath(worktreePath);
		if (!finalRealPath || !isDirectManagedChild(rootIdentity.realPath, finalRealPath)) {
			return { ok: false, error: "Created worktree path failed managed-root verification." };
		}

		writeWorktreeLease(
			managedRoot,
			rootIdentity,
			validated.dirName,
			options.initialLeaseState ?? "registered",
			options,
		);

		return {
			ok: true,
			worktree: {
				path: finalRealPath,
				branch: validated.branch,
				slug: validated.slug,
				repoRoot: repo.repoRoot,
				baseCommit,
			},
		};
	} finally {
		lock.release();
	}
}

/**
 * Safely rolls back a freshly created worker worktree + branch ONLY if the checkout is still clean,
 * unchanged (HEAD === baseCommit), non-symlinked, and directly inside the verified managed root.
 * Never force-deletes modified or newly-committed checkouts; never deletes the branch unless worktree
 * removal succeeds (or the checkout directory was never created) and the branch still points to baseCommit.
 */
export async function rollbackWorkerWorktree(
	git: GitProcessPort,
	worktree: Pick<CreatedWorkerWorktree, "path" | "branch" | "repoRoot" | "baseCommit">,
	opts?: ManagedWorktreePaths,
): Promise<RollbackWorkerWorktreeResult> {
	const managedRoot = resolveManagedWorktreesRoot(worktree.repoRoot, opts);
	const rootCheck = validateManagedRootReadOnly(managedRoot, opts);
	if (!rootCheck.ok) return rootCheck;
	if (!rootCheck.exists) return { ok: true, removed: false, branchDeleted: false };

	const dirName = path.basename(worktree.path);
	let wtRemoved = false;
	let wtExisted = false;

	try {
		const st = fs.lstatSync(worktree.path);
		wtExisted = true;
		if (st.isSymbolicLink() || !st.isDirectory()) {
			return { ok: false, error: "Refusing to roll back symlinked or non-directory worktree." };
		}
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code !== "ENOENT") {
			return {
				ok: false,
				error: `Failed to inspect worktree for rollback: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
			};
		}
	}

	if (wtExisted) {
		const wtReal = tryRealpath(worktree.path);
		if (!wtReal || !isDirectManagedChild(rootCheck.identity.realPath, wtReal)) {
			return { ok: false, error: "Refusing to roll back worktree outside managed root." };
		}

		// Verify worktree is completely clean and still on `baseCommit`.
		const headRes = await git.exec(["rev-parse", "--verify", "HEAD"], wtReal, DEFAULT_GIT_TIMEOUT_MS);
		if (!headRes.ok || stripTrailingLineBreak(headRes.stdout).trim() !== worktree.baseCommit) {
			return { ok: false, error: "Worktree HEAD changed; retaining worktree instead of rolling back." };
		}
		const statusRes = await git.exec(
			["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none", "--ignored=matching"],
			wtReal,
			DEFAULT_GIT_TIMEOUT_MS,
		);
		if (!statusRes.ok) {
			return { ok: false, error: "Could not verify worktree cleanliness; retaining worktree." };
		}
		const counts = parsePorcelainStatusZ(statusRes.stdout);
		if (counts.modifiedCount > 0 || counts.untrackedCount > 0 || counts.ignoredCount > 0) {
			return { ok: false, error: "Worktree contains uncommitted or ignored files; retaining worktree." };
		}

		const rmRes = await git.exec(
			["worktree", "remove", "--", wtReal],
			worktree.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
		);
		if (!rmRes.ok) {
			return { ok: false, error: `Failed to roll back worktree: ${rmRes.error}` };
		}
		wtRemoved = true;
		removeWorktreeLease(rootCheck.identity.realPath, dirName);
	}

	let branchDeleted = false;
	if (worktree.branch.startsWith(WORKTREE_BRANCH_PREFIX) && wtRemoved) {
		// Verify no remaining worktree has this branch checked out, then atomically delete the ref
		// ONLY if it still points to exact `baseCommit` (via `git update-ref -d <ref> <oldoid>`).
		const wtList = await git.exec(
			["worktree", "list", "--porcelain", "-z"],
			worktree.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
		);
		const stillCheckedOut =
			!wtList.ok ||
			parseWorktreeListPorcelainZ(wtList.stdout).some((e) => e.branch === worktree.branch);
		if (!stillCheckedOut) {
			const delRes = await git.exec(
				["update-ref", "-d", `refs/heads/${worktree.branch}`, worktree.baseCommit],
				worktree.repoRoot,
				DEFAULT_GIT_TIMEOUT_MS,
			);
			branchDeleted = delRes.ok;
		}
	}

	return { ok: true, removed: wtRemoved, branchDeleted };
}

interface PorcelainWorktreeEntry {
	readonly path: string;
	readonly head: string | null;
	readonly branch: string | null;
	readonly bare: boolean;
	readonly locked: boolean;
	readonly lockReason?: string;
}

/** Parses `git worktree list --porcelain -z` (NUL-delimited) safely, handling spaces and newlines in paths. */
export function parseWorktreeListPorcelainZ(stdout: string): PorcelainWorktreeEntry[] {
	const entries: PorcelainWorktreeEntry[] = [];
	let currentPath: string | null = null;
	let head: string | null = null;
	let branch: string | null = null;
	let bare = false;
	let locked = false;
	let lockReason: string | undefined;

	const flush = (): void => {
		if (currentPath !== null) {
			entries.push({
				path: currentPath,
				head,
				branch,
				bare,
				locked,
				...(lockReason !== undefined ? { lockReason } : {}),
			});
		}
		currentPath = null;
		head = null;
		branch = null;
		bare = false;
		locked = false;
		lockReason = undefined;
	};

	const tokens = stdout.split("\0");
	for (const token of tokens) {
		if (token.length === 0) {
			flush();
			continue;
		}
		if (token.startsWith("worktree ")) {
			flush();
			currentPath = token.slice("worktree ".length);
		} else if (token.startsWith("HEAD ")) {
			head = token.slice("HEAD ".length).trim() || null;
		} else if (token.startsWith("branch ")) {
			const ref = token.slice("branch ".length).trim();
			branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null;
		} else if (token === "bare") {
			bare = true;
		} else if (token === "locked") {
			locked = true;
		} else if (token.startsWith("locked ")) {
			locked = true;
			const reason = sanitizeSingleLine(token.slice("locked ".length), 80);
			if (reason) lockReason = reason;
		}
	}
	flush();
	return entries;
}

function isDirectManagedChild(canonicalManagedRoot: string, candidatePath: string): boolean {
	const rel = path.relative(canonicalManagedRoot, candidatePath);
	if (rel.length === 0 || rel === "." || rel === ".." || path.isAbsolute(rel)) return false;
	if (rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) return false;
	return !rel.includes(path.sep) && !rel.includes("/");
}

function isPathInsideOrEqual(parentDir: string, candidatePath: string): boolean {
	const rel = path.relative(parentDir, candidatePath);
	return (
		rel === "" ||
		(rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel))
	);
}

/** Parses `git status --porcelain=v1 -z -uall --ignore-submodules=none --ignored=matching` output. */
export function parsePorcelainStatusZ(stdout: string): {
	readonly modifiedCount: number;
	readonly untrackedCount: number;
	readonly ignoredCount: number;
} {
	let modifiedCount = 0;
	let untrackedCount = 0;
	let ignoredCount = 0;
	const tokens = stdout.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const rec = tokens[i]!;
		if (rec.length < 3) continue;
		const xy = rec.slice(0, 2);
		if (xy === "??") {
			untrackedCount++;
		} else if (xy === "!!") {
			ignoredCount++;
		} else {
			modifiedCount++;
			// Rename/copy records in -z porcelain format are followed by an extra NUL-delimited source path.
			if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
				i++;
			}
		}
	}
	return { modifiedCount, untrackedCount, ignoredCount };
}

function findActivePanesForWorktree(
	wtCanonicalPath: string,
	trackedPanes: readonly PaneEntry[],
): Array<{ readonly blockId: string; readonly label: string }> {
	const active: Array<{ readonly blockId: string; readonly label: string }> = [];
	for (const pane of trackedPanes) {
		if (pane.host !== undefined || pane.state !== "running") continue;
		const paneWtPath = pane.worktree?.path ? tryRealpath(pane.worktree.path) : null;
		const paneCwd = pane.cwd ? tryRealpath(pane.cwd) : null;
		const matches =
			(paneWtPath !== null && paneWtPath === wtCanonicalPath) ||
			(paneCwd !== null && isPathInsideOrEqual(wtCanonicalPath, paneCwd));
		if (matches) {
			active.push({ blockId: pane.blockId, label: pane.label });
		}
	}
	return active;
}

async function detectPopulatedSubmodules(
	git: GitProcessPort,
	wtPath: string,
	signal?: AbortSignal,
): Promise<"populated" | "none" | "unknown"> {
	// Stream `git ls-files --stage -z` records and retain only gitlink (160000) paths so large repos
	// never hit execFile maxBuffer, while still failing closed on Git or non-ENOENT fs errors.
	const submodulePaths: string[] = [];
	const collectRecord = (rec: string): void => {
		if (!rec.startsWith("160000 ")) return;
		const tabIdx = rec.indexOf("\t");
		if (tabIdx < 0) return;
		const subRel = rec.slice(tabIdx + 1);
		if (subRel) submodulePaths.push(subRel);
	};

	if (git.streamNullRecords) {
		const streamed = await git.streamNullRecords(
			["ls-files", "--stage", "-z"],
			wtPath,
			collectRecord,
			DEFAULT_GIT_TIMEOUT_MS,
			signal,
		);
		if (!streamed.ok) return signal?.aborted ? "none" : "unknown";
	} else {
		const staged = await git.exec(["ls-files", "--stage", "-z"], wtPath, DEFAULT_GIT_TIMEOUT_MS, signal);
		if (!staged.ok) return signal?.aborted ? "none" : "unknown";
		for (const rec of staged.stdout.split("\0")) {
			collectRecord(rec);
		}
	}

	for (const subRel of submodulePaths) {
		const subPath = path.join(wtPath, subRel);
		try {
			const entries = fs.readdirSync(subPath);
			if (entries.length > 0) return "populated";
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "ENOENT") return "unknown";
		}
	}
	return "none";
}

interface BaselineHead {
	readonly sha: string;
	readonly cwd: string;
}

async function resolveBaselineHeadCommit(
	git: GitProcessPort,
	cwd: string,
	repoRoot: string,
	signal?: AbortSignal,
): Promise<BaselineHead | null> {
	const fromCwd = await git.exec(["rev-parse", "--verify", "HEAD^{commit}"], cwd, DEFAULT_GIT_TIMEOUT_MS, signal);
	if (fromCwd.ok) {
		const sha = stripTrailingLineBreak(fromCwd.stdout).trim();
		if (/^[0-9a-f]{40,64}$/i.test(sha)) return { sha, cwd };
	}
	if (cwd !== repoRoot) {
		const fromRoot = await git.exec(
			["rev-parse", "--verify", "HEAD^{commit}"],
			repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			signal,
		);
		if (fromRoot.ok) {
			const sha = stripTrailingLineBreak(fromRoot.stdout).trim();
			if (/^[0-9a-f]{40,64}$/i.test(sha)) return { sha, cwd: repoRoot };
		}
	}
	return null;
}

async function probeSingleManagedWorktree(
	git: GitProcessPort,
	entry: PorcelainWorktreeEntry,
	repoRoot: string,
	managedRootReal: string,
	baselineHead: string | null,
	callerCwdReal: string | null,
	trackedPanes: readonly PaneEntry[],
	signal?: AbortSignal,
): Promise<ManagedWorktreeStatus | null> {
	// Reject symlinked worktree paths and require strict direct-child canonical containment.
	try {
		const st = fs.lstatSync(entry.path);
		if (st.isSymbolicLink() || !st.isDirectory()) return null;
	} catch {
		return null;
	}
	const wtPath = tryRealpath(entry.path);
	if (!wtPath || !isDirectManagedChild(managedRootReal, wtPath)) return null;

	const dirName = path.basename(wtPath);
	const slug =
		entry.branch && entry.branch.startsWith(WORKTREE_BRANCH_PREFIX)
			? entry.branch.slice(WORKTREE_BRANCH_PREFIX.length)
			: dirName;
	const activePanes = findActivePanesForWorktree(wtPath, trackedPanes);
	const protectedReasons: string[] = [];

	if (callerCwdReal !== null && isPathInsideOrEqual(wtPath, callerCwdReal)) {
		protectedReasons.push("current working directory");
	}
	if (activePanes.length > 0) {
		const labels = activePanes
			.map((p) => sanitizeSingleLine(p.label, 32) || "pane")
			.join(", ");
		protectedReasons.push(`active ${activePanes.length === 1 ? "pane" : "panes"} (${labels})`);
	}
	const leaseReason = readActiveLeaseProtection(managedRootReal, dirName);
	if (leaseReason !== null) {
		protectedReasons.push(leaseReason);
	}
	if (entry.locked) {
		protectedReasons.push(entry.lockReason ? `locked (${entry.lockReason})` : "locked");
	}
	if (!entry.branch || !entry.branch.startsWith(WORKTREE_BRANCH_PREFIX)) {
		protectedReasons.push(entry.branch ? `non-managed branch (${sanitizeSingleLine(entry.branch, 48)})` : "detached HEAD");
	}

	let modifiedCount = 0;
	let untrackedCount = 0;
	let ignoredCount = 0;
	let statusError: string | undefined;

	const statusRes = await git.exec(
		["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none", "--ignored=matching"],
		wtPath,
		DEFAULT_GIT_TIMEOUT_MS,
		signal,
	);
	if (!statusRes.ok) {
		statusError = statusRes.error;
		protectedReasons.push("status check failed");
	} else {
		const counts = parsePorcelainStatusZ(statusRes.stdout);
		modifiedCount = counts.modifiedCount;
		untrackedCount = counts.untrackedCount;
		ignoredCount = counts.ignoredCount;
		const dirtyParts: string[] = [];
		if (modifiedCount > 0) dirtyParts.push(`${modifiedCount} modified`);
		if (untrackedCount > 0) dirtyParts.push(`${untrackedCount} untracked`);
		if (dirtyParts.length > 0) {
			protectedReasons.push(`uncommitted changes (${dirtyParts.join(", ")})`);
		}
		if (ignoredCount > 0) {
			protectedReasons.push(`${ignoredCount} ignored ${ignoredCount === 1 ? "file" : "files"}`);
		}
	}

	const submoduleState = await detectPopulatedSubmodules(git, wtPath, signal);
	const hasSubmodules = submoduleState === "populated";
	if (submoduleState === "populated") {
		protectedReasons.push("contains populated submodule(s)");
	} else if (submoduleState === "unknown") {
		protectedReasons.push("submodule check failed");
	}

	let unmergedCommits: number | null = null;
	if (baselineHead && entry.head && /^[0-9a-f]{40,64}$/i.test(entry.head)) {
		const aheadRes = await git.exec(
			["rev-list", "--count", `${baselineHead}..${entry.head}`],
			repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			signal,
		);
		if (aheadRes.ok) {
			const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
			if (Number.isSafeInteger(parsed) && parsed >= 0) {
				unmergedCommits = parsed;
				if (parsed > 0) {
					protectedReasons.push(`${parsed} unmerged ${parsed === 1 ? "commit" : "commits"}`);
				}
			} else {
				protectedReasons.push("unverified merge status");
			}
		} else {
			protectedReasons.push("unverified merge status");
		}
	} else {
		protectedReasons.push("unverified merge status");
	}

	return {
		slug,
		path: wtPath,
		branch: entry.branch,
		headCommit: entry.head,
		repoRoot,
		locked: entry.locked,
		...(entry.lockReason !== undefined ? { lockReason: entry.lockReason } : {}),
		modifiedCount,
		untrackedCount,
		ignoredCount,
		hasSubmodules,
		unmergedCommits,
		activePanes,
		...(statusError ? { statusError } : {}),
		protectedReasons,
		safeToRemove: protectedReasons.length === 0,
	};
}

export interface ListManagedWorktreesOptions extends ManagedWorktreePaths {
	readonly cwd: string;
	readonly trackedPanes?: readonly PaneEntry[];
	/** Live callback preferred over a static `trackedPanes` snapshot so pre-removal rechecks stay fresh. */
	readonly getTrackedPanes?: () => readonly PaneEntry[];
	readonly signal?: AbortSignal;
}

/** Lists all `omp-rex`-managed worktrees for the Git repository containing `cwd`, with protection status. */
export async function listManagedWorktrees(
	git: GitProcessPort,
	options: ListManagedWorktreesOptions,
): Promise<ListManagedWorktreesResult> {
	if (options.signal?.aborted) return { ok: false, error: "aborted" };
	const repo = await resolveGitRepoRoot(git, options.cwd, options.signal);
	if (!repo.ok) return repo;

	const managedRoot = resolveManagedWorktreesRoot(repo.repoRoot, options);
	const rootCheck = validateManagedRootReadOnly(managedRoot, options);
	if (!rootCheck.ok) return rootCheck;
	if (!rootCheck.exists) {
		return { ok: true, repoRoot: repo.repoRoot, managedRoot, worktrees: [], warnings: [] };
	}
	const rootIdentity = rootCheck.identity;

	const listed = await git.exec(
		["worktree", "list", "--porcelain", "-z"],
		repo.repoRoot,
		DEFAULT_GIT_TIMEOUT_MS,
		options.signal,
	);
	if (!listed.ok) {
		return {
			ok: false,
			error:
				listed.error === "aborted" ? "aborted" : `Failed to list Git worktrees: ${listed.error}`,
		};
	}

	const baseline = await resolveBaselineHeadCommit(git, options.cwd, repo.repoRoot, options.signal);
	if (options.signal?.aborted) return { ok: false, error: "aborted" };

	const callerCwdReal = tryRealpath(options.cwd);
	const rawEntries = parseWorktreeListPorcelainZ(listed.stdout).filter((e) => !e.bare);
	const trackedPanes = options.getTrackedPanes?.() ?? options.trackedPanes ?? [];

	const probed = await mapBounded(
		rawEntries,
		REX_PROBE_CONCURRENCY,
		async (entry) =>
			probeSingleManagedWorktree(
				git,
				entry,
				repo.repoRoot,
				rootIdentity.realPath,
				baseline?.sha ?? null,
				callerCwdReal,
				trackedPanes,
				options.signal,
			),
		() => Boolean(options.signal?.aborted),
	);

	if (options.signal?.aborted) return { ok: false, error: "aborted" };

	const rootAfterErr = verifyManagedRootIdentity(managedRoot, rootIdentity, options);
	if (rootAfterErr) return { ok: false, error: rootAfterErr };

	const worktrees = probed.filter((w): w is ManagedWorktreeStatus => w !== null && w !== undefined);
	const warnings: string[] = [];
	for (const wt of worktrees) {
		if (wt.statusError) {
			warnings.push(`Could not inspect status of ${wt.slug}: ${wt.statusError}`);
		}
	}

	return {
		ok: true,
		repoRoot: repo.repoRoot,
		managedRoot: rootIdentity.realPath,
		worktrees,
		warnings,
	};
}

/** Exact canonical match only (slug or full `omp-rex/<slug>` branch); never fuzzy prefix or basename fallback. */
function resolveExactManagedWorktreeTarget(
	worktrees: readonly ManagedWorktreeStatus[],
	rawTarget: string,
):
	| { readonly ok: true; readonly worktree: ManagedWorktreeStatus }
	| { readonly ok: false; readonly error: string } {
	const trimmed = rawTarget.trim();
	if (!trimmed) return { ok: false, error: "Specify a worktree name or branch." };
	const matches = worktrees.filter(
		(wt) => wt.slug === trimmed || (wt.branch !== null && wt.branch === trimmed),
	);
	if (matches.length === 1) return { ok: true, worktree: matches[0]! };
	if (matches.length > 1) {
		return {
			ok: false,
			error: `Worktree target "${sanitizeSingleLine(trimmed, 48)}" matched multiple managed worktrees.`,
		};
	}
	return {
		ok: false,
		error: `No managed worktree with exact name "${sanitizeSingleLine(trimmed, 48)}". Run /rex worktrees to list exact names.`,
	};
}

async function revalidateManagedWorktreeNow(
	git: GitProcessPort,
	repoRoot: string,
	managedRoot: string,
	rootIdentity: DirIdentity,
	wtPath: string,
	options: ListManagedWorktreesOptions,
): Promise<
	| { readonly ok: true; readonly worktree: ManagedWorktreeStatus; readonly baselineCwd: string }
	| { readonly ok: false; readonly error: string }
> {
	const rootErr = verifyManagedRootIdentity(managedRoot, rootIdentity, options);
	if (rootErr) return { ok: false, error: rootErr };

	const listed = await git.exec(
		["worktree", "list", "--porcelain", "-z"],
		repoRoot,
		DEFAULT_GIT_TIMEOUT_MS,
		options.signal,
	);
	if (!listed.ok) {
		return { ok: false, error: listed.error === "aborted" ? "aborted" : `Failed to revalidate worktree: ${listed.error}` };
	}
	const rawEntry = parseWorktreeListPorcelainZ(listed.stdout).find((e) => {
		if (e.bare) return false;
		const rp = tryRealpath(e.path);
		return rp !== null && rp === wtPath;
	});
	if (!rawEntry) {
		return { ok: false, error: "Worktree no longer exists or changed path before removal." };
	}
	const baseline = await resolveBaselineHeadCommit(git, options.cwd, repoRoot, options.signal);
	if (options.signal?.aborted) return { ok: false, error: "aborted" };
	const callerCwdReal = tryRealpath(options.cwd);
	const livePanes = options.getTrackedPanes?.() ?? options.trackedPanes ?? [];
	const fresh = await probeSingleManagedWorktree(
		git,
		rawEntry,
		repoRoot,
		rootIdentity.realPath,
		baseline?.sha ?? null,
		callerCwdReal,
		livePanes,
		options.signal,
	);
	if (!fresh) {
		return { ok: false, error: "Worktree failed managed-root ownership revalidation." };
	}
	return { ok: true, worktree: fresh, baselineCwd: baseline?.cwd ?? repoRoot };
}

export interface RemoveManagedWorktreeOptions extends ListManagedWorktreesOptions {
	readonly target: string;
	readonly force?: boolean;
	/** Optional expected identity (e.g. from interactive overlay) to prevent acting on a changed/recreated target. */
	readonly expectedPath?: string;
	readonly expectedBranch?: string | null;
	readonly expectedHead?: string | null;
}

/**
 * Safely removes a single `omp-rex`-managed worktree and deletes its `omp-rex/*` branch.
 * Requires exact canonical target name, revalidates ownership/HEAD/branch/status right before removal,
 * and refuses protected worktrees unless `force: true`.
 */
export async function removeManagedWorktree(
	git: GitProcessPort,
	options: RemoveManagedWorktreeOptions,
): Promise<RemoveManagedWorktreeResult> {
	const listed = await listManagedWorktrees(git, options);
	if (!listed.ok) return listed;
	const matched = resolveExactManagedWorktreeTarget(listed.worktrees, options.target);
	if (!matched.ok) return matched;
	const initial = matched.worktree;

	if (options.expectedPath !== undefined && initial.path !== options.expectedPath) {
		return { ok: false, error: `Worktree "${initial.slug}" path changed since selection; refresh and retry.` };
	}
	if (options.expectedBranch !== undefined && initial.branch !== options.expectedBranch) {
		return { ok: false, error: `Worktree "${initial.slug}" branch changed since selection; refresh and retry.` };
	}
	if (options.expectedHead !== undefined && initial.headCommit !== options.expectedHead) {
		return { ok: false, error: `Worktree "${initial.slug}" HEAD changed since selection; refresh and retry.` };
	}

	const managedRoot = resolveManagedWorktreesRoot(listed.repoRoot, options);
	const rootCheck = validateManagedRootReadOnly(managedRoot, options);
	if (!rootCheck.ok) return rootCheck;
	if (!rootCheck.exists) {
		return { ok: false, error: "Managed worktrees directory no longer exists." };
	}

	// Revalidate exact path, branch, HEAD, lock, status, activity, and merge status immediately before mutation.
	const freshRes = await revalidateManagedWorktreeNow(
		git,
		listed.repoRoot,
		managedRoot,
		rootCheck.identity,
		initial.path,
		options,
	);
	if (!freshRes.ok) return freshRes;
	const wt = freshRes.worktree;

	if (wt.branch !== initial.branch || wt.headCommit !== initial.headCommit) {
		return {
			ok: false,
			error: `Worktree "${wt.slug}" changed branch or HEAD during inspection; aborting removal.`,
		};
	}

	if (!wt.safeToRemove && options.force !== true) {
		return {
			ok: false,
			protected: true,
			error: `Refusing to remove protected worktree "${wt.slug}" (${wt.protectedReasons.join("; ")}). Re-run with --force to discard uncommitted/unmerged changes.`,
		};
	}
	// Even with --force, refuse removing the caller's own current working directory or a locked worktree
	// (Git itself refuses single --force on locked worktrees without double --force).
	const callerCwdReal = tryRealpath(options.cwd);
	if (callerCwdReal !== null && isPathInsideOrEqual(wt.path, callerCwdReal)) {
		return {
			ok: false,
			protected: true,
			error: `Refusing to remove worktree "${wt.slug}" because it contains the current working directory.`,
		};
	}
	if (wt.locked) {
		return {
			ok: false,
			protected: true,
			error: `Worktree "${wt.slug}" is locked${wt.lockReason ? ` (${wt.lockReason})` : ""}; unlock it with \`git worktree unlock\` before removing.`,
		};
	}

	const removeArgs = options.force
		? ["worktree", "remove", "--force", "--", wt.path]
		: ["worktree", "remove", "--", wt.path];
	const removed = await git.exec(removeArgs, listed.repoRoot, DEFAULT_GIT_TIMEOUT_MS, options.signal);
	if (!removed.ok) {
		return {
			ok: false,
			error:
				removed.error === "aborted"
					? "aborted"
					: `Failed to remove worktree "${wt.slug}": ${removed.error}`,
		};
	}

	removeWorktreeLease(rootCheck.identity.realPath, path.basename(wt.path));

	let branchDeleted = false;
	let warning: string | undefined;
	if (wt.branch && wt.branch.startsWith(WORKTREE_BRANCH_PREFIX) && wt.headCommit) {
		// Verify the branch ref still points to the exact commit we just removed before deleting it.
		const refNow = await git.exec(
			["rev-parse", "--verify", "--end-of-options", `refs/heads/${wt.branch}`],
			listed.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			options.signal,
		);
		if (refNow.ok && stripTrailingLineBreak(refNow.stdout).trim() === wt.headCommit) {
			const branchFlag = options.force ? "-D" : "-d";
			const deleted = await git.exec(
				["branch", branchFlag, "--", wt.branch],
				freshRes.baselineCwd,
				DEFAULT_GIT_TIMEOUT_MS,
				options.signal,
			);
			if (deleted.ok) {
				branchDeleted = true;
			} else {
				warning = `Worktree removed, but branch "${wt.branch}" was kept: ${deleted.error}`;
			}
		} else {
			warning = `Worktree removed, but branch "${wt.branch}" moved concurrently and was kept.`;
		}
	}

	return {
		ok: true,
		removed: wt,
		branchDeleted,
		...(warning ? { warning } : {}),
	};
}

/**
 * Removes ONLY individually revalidated clean, merged, unlocked, inactive `omp-rex`-managed worktrees.
 * Never runs repository-wide `git worktree prune` and never deletes dirty, ignored-file, submodule,
 * unmerged, locked, or active-pane worktrees.
 */
export async function pruneManagedWorktrees(
	git: GitProcessPort,
	options: ListManagedWorktreesOptions,
): Promise<PruneManagedWorktreesResult> {
	const listed = await listManagedWorktrees(git, options);
	if (!listed.ok) return listed;

	const managedRoot = resolveManagedWorktreesRoot(listed.repoRoot, options);
	const rootCheck = validateManagedRootReadOnly(managedRoot, options);
	if (!rootCheck.ok) return rootCheck;
	if (!rootCheck.exists) {
		return {
			ok: true,
			repoRoot: listed.repoRoot,
			removed: [],
			skippedProtected: [],
			warnings: [...listed.warnings],
		};
	}

	const removed: ManagedWorktreeStatus[] = [];
	const skippedProtected: ManagedWorktreeStatus[] = [];
	const warnings: string[] = [...listed.warnings];

	for (const candidate of listed.worktrees) {
		if (options.signal?.aborted) return { ok: false, error: "aborted" };
		if (!candidate.safeToRemove) {
			skippedProtected.push(candidate);
			continue;
		}
		// Revalidate every candidate right before mutation so concurrent edits/commits/panes are never lost.
		const freshRes = await revalidateManagedWorktreeNow(
			git,
			listed.repoRoot,
			managedRoot,
			rootCheck.identity,
			candidate.path,
			options,
		);
		if (!freshRes.ok) {
			if (freshRes.error === "aborted") return { ok: false, error: "aborted" };
			warnings.push(`Skipped ${candidate.slug}: ${freshRes.error}`);
			continue;
		}
		const wt = freshRes.worktree;
		if (!wt.safeToRemove || wt.branch !== candidate.branch || wt.headCommit !== candidate.headCommit) {
			skippedProtected.push(wt);
			continue;
		}

		const rmRes = await git.exec(
			["worktree", "remove", "--", wt.path],
			listed.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			options.signal,
		);
		if (!rmRes.ok) {
			if (rmRes.error === "aborted") return { ok: false, error: "aborted" };
			warnings.push(`Failed to remove ${wt.slug}: ${rmRes.error}`);
			continue;
		}
		removeWorktreeLease(rootCheck.identity.realPath, path.basename(wt.path));
		removed.push(wt);

		if (wt.branch && wt.branch.startsWith(WORKTREE_BRANCH_PREFIX) && wt.headCommit) {
			const refNow = await git.exec(
				["rev-parse", "--verify", "--end-of-options", `refs/heads/${wt.branch}`],
				listed.repoRoot,
				DEFAULT_GIT_TIMEOUT_MS,
				options.signal,
			);
			if (refNow.ok && stripTrailingLineBreak(refNow.stdout).trim() === wt.headCommit) {
				const brRes = await git.exec(
					["branch", "-d", "--", wt.branch],
					freshRes.baselineCwd,
					DEFAULT_GIT_TIMEOUT_MS,
					options.signal,
				);
				if (!brRes.ok && brRes.error !== "aborted") {
					warnings.push(`Removed worktree ${wt.slug}, but kept branch "${wt.branch}": ${brRes.error}`);
				}
			}
		}
	}

	return {
		ok: true,
		repoRoot: listed.repoRoot,
		removed,
		skippedProtected,
		warnings,
	};
}

export function formatManagedWorktreesList(
	result: Extract<ListManagedWorktreesResult, { readonly ok: true }>,
): string {
	if (result.worktrees.length === 0) {
		return `No omp-rex managed worktrees for ${sanitizeSingleLine(result.repoRoot, 160)}.`;
	}
	const lines = [
		`Managed worktrees (${result.worktrees.length}) for ${sanitizeSingleLine(result.repoRoot, 120)}:`,
	];
	for (const wt of result.worktrees) {
		const branchText = wt.branch ? sanitizeSingleLine(wt.branch, 80) : "(detached)";
		const statusText = wt.safeToRemove
			? "clean, merged (safe to remove)"
			: `protected: ${wt.protectedReasons.join("; ")}`;
		lines.push(`  - ${sanitizeSingleLine(wt.slug, 64)} [${branchText}] (${statusText})`);
		lines.push(`    path: ${sanitizeSingleLine(wt.path, 160)}`);
	}
	const safeCount = result.worktrees.filter((w) => w.safeToRemove).length;
	if (safeCount > 0) {
		lines.push(`Run /rex worktrees prune to remove ${safeCount} clean worktree${safeCount === 1 ? "" : "s"}.`);
	}
	for (const warning of result.warnings) {
		lines.push(`Warning: ${sanitizeSingleLine(warning, MAX_ERROR_CHARS)}`);
	}
	return lines.join("\n");
}
