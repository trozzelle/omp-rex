import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
}

/** Default `GitProcessPort` invoking `git` directly via `child_process.execFile`. */
export function createDefaultGitProcessPort(): GitProcessPort {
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
					[...args],
					{
						cwd,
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
						const errObj = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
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

export interface ManagedWorktreeStatus {
	readonly slug: string;
	readonly path: string;
	readonly branch: string | null;
	readonly headCommit: string | null;
	readonly repoRoot: string;
	readonly modifiedCount: number;
	readonly untrackedCount: number;
	/** Commits ahead of repo HEAD, or null if merge status could not be determined (treated as protected). */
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

function canonicalPath(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

export function resolveManagedWorktreesRoot(repoRoot: string, opts?: ManagedWorktreePaths): string {
	const canonicalRoot = canonicalPath(repoRoot);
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

/** Validates a user- or model-supplied worktree name/suffix and normalizes its branch and directory slug. */
export function validateWorktreeName(
	raw: string,
): { readonly ok: true; readonly branch: string; readonly dirName: string; readonly slug: string } | { readonly ok: false; readonly error: string } {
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
	// Flat directory name inside `<managedRoot>` so direct-child containment is unambiguous.
	const dirName = slug.replace(/\//g, "--");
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

/** Ensures `<managedRoot>` exists and none of the managed directory segments below `<agentDir>` are symlinks. */
function ensureSafeManagedRoot(managedRoot: string, opts?: ManagedWorktreePaths): string | undefined {
	const baseDir = resolveWorktreesBaseDir(opts);
	const ompRexDir = path.dirname(baseDir);
	const agentDir = path.dirname(ompRexDir);
	try {
		fs.mkdirSync(agentDir, { recursive: true, mode: 0o755 });
	} catch (err) {
		return `Failed to prepare OMP agent directory: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`;
	}
	for (const segment of [ompRexDir, baseDir, managedRoot]) {
		try {
			const stat = fs.lstatSync(segment);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				return `Refusing to use symlinked or non-directory worktrees path: ${sanitizeSingleLine(segment, 120)}`;
			}
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "ENOENT") {
				return `Failed to inspect worktrees directory: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`;
			}
			try {
				fs.mkdirSync(segment, { mode: 0o755 });
			} catch (mkErr) {
				const mkCode = mkErr instanceof Error && "code" in mkErr ? mkErr.code : undefined;
				if (mkCode !== "EEXIST") {
					return `Failed to create worktrees directory: ${sanitizeSingleLine(mkErr instanceof Error ? mkErr.message : String(mkErr), MAX_ERROR_CHARS)}`;
				}
			}
			try {
				const after = fs.lstatSync(segment);
				if (after.isSymbolicLink() || !after.isDirectory()) {
					return `Refusing to use symlinked or non-directory worktrees path: ${sanitizeSingleLine(segment, 120)}`;
				}
			} catch (afterErr) {
				return `Failed to verify worktrees directory: ${sanitizeSingleLine(afterErr instanceof Error ? afterErr.message : String(afterErr), MAX_ERROR_CHARS)}`;
			}
		}
	}
	return undefined;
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
	const rawRoot = top.stdout.trim();
	if (!rawRoot) {
		return { ok: false, error: "Could not resolve Git repository root." };
	}
	const common = await git.exec(["rev-parse", "--git-common-dir"], rawRoot, DEFAULT_GIT_TIMEOUT_MS, signal);
	if (!common.ok) {
		return {
			ok: false,
			error: common.error === "aborted" ? "aborted" : `Failed to inspect Git common dir (${common.error}).`,
		};
	}
	const rawCommon = common.stdout.trim();
	// If invoked from inside a linked worktree, resolve the primary repo root via the parent of `.git`.
	const resolvedCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(rawRoot, rawCommon);
	const canonicalCommon = canonicalPath(resolvedCommon);
	const repoRoot =
		path.basename(canonicalCommon) === ".git" ? path.dirname(canonicalCommon) : canonicalPath(rawRoot);
	return { ok: true, repoRoot };
}

export interface CreateWorkerWorktreeOptions extends ManagedWorktreePaths {
	readonly sourceCwd: string;
	readonly worktree: true | string;
	readonly label?: string;
	readonly baseRef?: string;
	readonly signal?: AbortSignal;
}

/**
 * Creates a new isolated Git worktree and `omp-rex/<slug>` branch under the managed worktree root
 * for the repository containing `sourceCwd`.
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

	const resolvedBase = await git.exec(
		["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
		repo.repoRoot,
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
	const baseCommit = resolvedBase.stdout.trim();
	if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
		return { ok: false, error: "Could not resolve base commit SHA for worktree." };
	}

	const managedRoot = resolveManagedWorktreesRoot(repo.repoRoot, options);
	const rootErr = ensureSafeManagedRoot(managedRoot, options);
	if (rootErr) return { ok: false, error: rootErr };

	const worktreePath = path.join(canonicalPath(managedRoot), validated.dirName);
	if (fs.existsSync(worktreePath)) {
		return {
			ok: false,
			error: `Managed worktree "${validated.slug}" already exists at ${worktreePath}. Choose another name or remove it with /rex worktrees rm ${validated.slug}.`,
		};
	}

	const added = await git.exec(
		["worktree", "add", "-b", validated.branch, "--", worktreePath, baseCommit],
		repo.repoRoot,
		CREATE_GIT_TIMEOUT_MS,
		options.signal,
	);
	if (!added.ok) {
		return {
			ok: false,
			error:
				added.error === "aborted"
					? "aborted"
					: `Failed to create Git worktree "${validated.slug}": ${added.error}`,
		};
	}

	return {
		ok: true,
		worktree: {
			path: canonicalPath(worktreePath),
			branch: validated.branch,
			slug: validated.slug,
			repoRoot: repo.repoRoot,
			baseCommit,
		},
	};
}

/** Best-effort rollback of a freshly created worker worktree + branch when spawning the pane fails. */
export async function rollbackWorkerWorktree(
	git: GitProcessPort,
	worktree: Pick<CreatedWorkerWorktree, "path" | "branch" | "repoRoot">,
	opts?: ManagedWorktreePaths,
): Promise<void> {
	const managedRoot = canonicalPath(resolveManagedWorktreesRoot(worktree.repoRoot, opts));
	const wtPath = canonicalPath(worktree.path);
	if (!isDirectManagedChild(managedRoot, wtPath)) return;
	await git.exec(["worktree", "remove", "--force", "--", wtPath], worktree.repoRoot, DEFAULT_GIT_TIMEOUT_MS);
	if (worktree.branch.startsWith(WORKTREE_BRANCH_PREFIX)) {
		await git.exec(["branch", "-D", "--", worktree.branch], worktree.repoRoot, DEFAULT_GIT_TIMEOUT_MS);
	}
}

interface PorcelainWorktreeEntry {
	readonly path: string;
	readonly head: string | null;
	readonly branch: string | null;
	readonly bare: boolean;
}

export function parseWorktreeListPorcelain(stdout: string): PorcelainWorktreeEntry[] {
	const entries: PorcelainWorktreeEntry[] = [];
	let currentPath: string | null = null;
	let head: string | null = null;
	let branch: string | null = null;
	let bare = false;

	const flush = (): void => {
		if (currentPath !== null) {
			entries.push({ path: currentPath, head, branch, bare });
		}
		currentPath = null;
		head = null;
		branch = null;
		bare = false;
	};

	const lines = stdout.replace(/\r\n/g, "\n").split("\n");
	for (const line of lines) {
		if (line.length === 0) {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) {
			flush();
			currentPath = line.slice("worktree ".length);
		} else if (line.startsWith("HEAD ")) {
			head = line.slice("HEAD ".length).trim() || null;
		} else if (line.startsWith("branch ")) {
			const ref = line.slice("branch ".length).trim();
			branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null;
		} else if (line === "bare") {
			bare = true;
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

function parsePorcelainStatusCounts(stdout: string): { readonly modifiedCount: number; readonly untrackedCount: number } {
	let modifiedCount = 0;
	let untrackedCount = 0;
	for (const line of stdout.replace(/\r\n/g, "\n").split("\n")) {
		if (line.length < 2) continue;
		if (line.startsWith("??")) untrackedCount++;
		else modifiedCount++;
	}
	return { modifiedCount, untrackedCount };
}

function findActivePanesForWorktree(
	wtCanonicalPath: string,
	trackedPanes: readonly PaneEntry[],
): Array<{ readonly blockId: string; readonly label: string }> {
	const active: Array<{ readonly blockId: string; readonly label: string }> = [];
	for (const pane of trackedPanes) {
		if (pane.host !== undefined || pane.state !== "running") continue;
		const paneWtPath = pane.worktree?.path ? canonicalPath(pane.worktree.path) : undefined;
		const paneCwd = pane.cwd ? canonicalPath(pane.cwd) : undefined;
		const matches =
			(paneWtPath !== undefined && paneWtPath === wtCanonicalPath) ||
			(paneCwd !== undefined && isPathInsideOrEqual(wtCanonicalPath, paneCwd));
		if (matches) {
			active.push({ blockId: pane.blockId, label: pane.label });
		}
	}
	return active;
}

export interface ListManagedWorktreesOptions extends ManagedWorktreePaths {
	readonly cwd: string;
	readonly trackedPanes?: readonly PaneEntry[];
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

	const managedRoot = canonicalPath(resolveManagedWorktreesRoot(repo.repoRoot, options));
	const listed = await git.exec(
		["worktree", "list", "--porcelain"],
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

	const rawEntries = parseWorktreeListPorcelain(listed.stdout);
	const managedEntries = rawEntries.filter((entry) => {
		if (entry.bare) return false;
		const wtCanon = canonicalPath(entry.path);
		return isDirectManagedChild(managedRoot, wtCanon);
	});

	const trackedPanes = options.trackedPanes ?? [];
	const warnings: string[] = [];

	const probed = await mapBounded(
		managedEntries,
		REX_PROBE_CONCURRENCY,
		async (entry): Promise<ManagedWorktreeStatus> => {
			const wtPath = canonicalPath(entry.path);
			const dirName = path.basename(wtPath);
			const slug =
				entry.branch && entry.branch.startsWith(WORKTREE_BRANCH_PREFIX)
					? entry.branch.slice(WORKTREE_BRANCH_PREFIX.length)
					: dirName;
			const activePanes = findActivePanesForWorktree(wtPath, trackedPanes);
			const protectedReasons: string[] = [];

			if (activePanes.length > 0) {
				const labels = activePanes
					.map((p) => sanitizeSingleLine(p.label, 32) || "pane")
					.join(", ");
				protectedReasons.push(
					`active ${activePanes.length === 1 ? "pane" : "panes"} (${labels})`,
				);
			}

			let modifiedCount = 0;
			let untrackedCount = 0;
			let statusError: string | undefined;

			const statusRes = await git.exec(
				["status", "--porcelain"],
				wtPath,
				DEFAULT_GIT_TIMEOUT_MS,
				options.signal,
			);
			if (!statusRes.ok) {
				statusError = statusRes.error;
				protectedReasons.push("status check failed");
			} else {
				const counts = parsePorcelainStatusCounts(statusRes.stdout);
				modifiedCount = counts.modifiedCount;
				untrackedCount = counts.untrackedCount;
				const dirtyTotal = modifiedCount + untrackedCount;
				if (dirtyTotal > 0) {
					const parts: string[] = [];
					if (modifiedCount > 0) parts.push(`${modifiedCount} modified`);
					if (untrackedCount > 0) parts.push(`${untrackedCount} untracked`);
					protectedReasons.push(`uncommitted changes (${parts.join(", ")})`);
				}
			}

			let unmergedCommits: number | null = null;
			if (entry.head && /^[0-9a-f]{40,64}$/i.test(entry.head)) {
				const aheadRes = await git.exec(
					["rev-list", "--count", `HEAD..${entry.head}`],
					repo.repoRoot,
					DEFAULT_GIT_TIMEOUT_MS,
					options.signal,
				);
				if (aheadRes.ok) {
					const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
					if (Number.isSafeInteger(parsed) && parsed >= 0) {
						unmergedCommits = parsed;
						if (parsed > 0) {
							protectedReasons.push(
								`${parsed} unmerged ${parsed === 1 ? "commit" : "commits"}`,
							);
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
				repoRoot: repo.repoRoot,
				modifiedCount,
				untrackedCount,
				unmergedCommits,
				activePanes,
				...(statusError ? { statusError } : {}),
				protectedReasons,
				safeToRemove: protectedReasons.length === 0,
			};
		},
		() => Boolean(options.signal?.aborted),
	);

	if (options.signal?.aborted) return { ok: false, error: "aborted" };

	const worktrees = probed.filter((w): w is ManagedWorktreeStatus => w !== undefined);
	for (const wt of worktrees) {
		if (wt.statusError) {
			warnings.push(`Could not inspect status of ${wt.slug}: ${wt.statusError}`);
		}
	}

	return {
		ok: true,
		repoRoot: repo.repoRoot,
		managedRoot,
		worktrees,
		warnings,
	};
}

function resolveManagedWorktreeTarget(
	worktrees: readonly ManagedWorktreeStatus[],
	rawTarget: string,
):
	| { readonly ok: true; readonly worktree: ManagedWorktreeStatus }
	| { readonly ok: false; readonly error: string } {
	const trimmed = rawTarget.trim();
	if (!trimmed) return { ok: false, error: "Specify a worktree name or branch." };
	const lower = trimmed.toLowerCase();
	const exact = worktrees.filter(
		(wt) =>
			wt.slug.toLowerCase() === lower ||
			(wt.branch !== null && wt.branch.toLowerCase() === lower) ||
			path.basename(wt.path).toLowerCase() === lower,
	);
	if (exact.length === 1) return { ok: true, worktree: exact[0]! };
	if (exact.length > 1) {
		return {
			ok: false,
			error: `Worktree target "${sanitizeSingleLine(trimmed, 48)}" is ambiguous.`,
		};
	}
	const prefix = worktrees.filter(
		(wt) =>
			wt.slug.toLowerCase().startsWith(lower) ||
			(wt.branch !== null && wt.branch.toLowerCase().startsWith(lower)),
	);
	if (prefix.length === 1) return { ok: true, worktree: prefix[0]! };
	if (prefix.length > 1) {
		const names = prefix.map((w) => w.slug).join(", ");
		return {
			ok: false,
			error: `Worktree target "${sanitizeSingleLine(trimmed, 48)}" is ambiguous (${names}).`,
		};
	}
	return {
		ok: false,
		error: `No managed worktree matching "${sanitizeSingleLine(trimmed, 48)}". Run /rex worktrees to list managed worktrees.`,
	};
}

export interface RemoveManagedWorktreeOptions extends ListManagedWorktreesOptions {
	readonly target: string;
	readonly force?: boolean;
}

/**
 * Safely removes a single `omp-rex`-managed worktree and deletes its `omp-rex/*` branch.
 * Refuses protected worktrees (active pane, uncommitted changes, unmerged commits) unless `force: true`.
 */
export async function removeManagedWorktree(
	git: GitProcessPort,
	options: RemoveManagedWorktreeOptions,
): Promise<RemoveManagedWorktreeResult> {
	const listed = await listManagedWorktrees(git, options);
	if (!listed.ok) return listed;
	const matched = resolveManagedWorktreeTarget(listed.worktrees, options.target);
	if (!matched.ok) return matched;
	const wt = matched.worktree;

	if (!wt.safeToRemove && options.force !== true) {
		return {
			ok: false,
			protected: true,
			error: `Refusing to remove protected worktree "${wt.slug}" (${wt.protectedReasons.join("; ")}). Re-run with --force to discard uncommitted/unmerged changes.`,
		};
	}

	// Re-verify strict direct-child ownership under managedRoot right before deletion.
	const managedRoot = canonicalPath(listed.managedRoot);
	const wtPath = canonicalPath(wt.path);
	if (!isDirectManagedChild(managedRoot, wtPath)) {
		return {
			ok: false,
			error: `Refusing to remove worktree outside omp-rex managed root: ${sanitizeSingleLine(wt.path, 120)}`,
		};
	}

	const removeArgs = options.force
		? ["worktree", "remove", "--force", "--", wtPath]
		: ["worktree", "remove", "--", wtPath];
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

	let branchDeleted = false;
	let warning: string | undefined;
	if (wt.branch && wt.branch.startsWith(WORKTREE_BRANCH_PREFIX)) {
		const branchFlag = options.force ? "-D" : "-d";
		const deleted = await git.exec(
			["branch", branchFlag, "--", wt.branch],
			listed.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			options.signal,
		);
		if (deleted.ok) {
			branchDeleted = true;
		} else {
			warning = `Worktree removed, but branch "${wt.branch}" was kept: ${deleted.error}`;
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
 * Removes ONLY clean, merged, inactive `omp-rex`-managed worktrees and runs `git worktree prune`.
 * Never deletes dirty, unmerged, or active-pane worktrees.
 */
export async function pruneManagedWorktrees(
	git: GitProcessPort,
	options: ListManagedWorktreesOptions,
): Promise<PruneManagedWorktreesResult> {
	const listed = await listManagedWorktrees(git, options);
	if (!listed.ok) return listed;

	const removed: ManagedWorktreeStatus[] = [];
	const skippedProtected: ManagedWorktreeStatus[] = [];
	const warnings: string[] = [...listed.warnings];
	const managedRoot = canonicalPath(listed.managedRoot);

	for (const wt of listed.worktrees) {
		if (options.signal?.aborted) return { ok: false, error: "aborted" };
		if (!wt.safeToRemove) {
			skippedProtected.push(wt);
			continue;
		}
		const wtPath = canonicalPath(wt.path);
		if (!isDirectManagedChild(managedRoot, wtPath)) {
			warnings.push(`Skipped worktree outside managed root: ${wt.slug}`);
			continue;
		}
		const rmRes = await git.exec(
			["worktree", "remove", "--", wtPath],
			listed.repoRoot,
			DEFAULT_GIT_TIMEOUT_MS,
			options.signal,
		);
		if (!rmRes.ok) {
			if (rmRes.error === "aborted") return { ok: false, error: "aborted" };
			warnings.push(`Failed to remove ${wt.slug}: ${rmRes.error}`);
			continue;
		}
		removed.push(wt);
		if (wt.branch && wt.branch.startsWith(WORKTREE_BRANCH_PREFIX)) {
			const brRes = await git.exec(
				["branch", "-d", "--", wt.branch],
				listed.repoRoot,
				DEFAULT_GIT_TIMEOUT_MS,
				options.signal,
			);
			if (!brRes.ok && brRes.error !== "aborted") {
				warnings.push(`Removed worktree ${wt.slug}, but kept branch "${wt.branch}": ${brRes.error}`);
			}
		}
	}

	const pruned = await git.exec(["worktree", "prune"], listed.repoRoot, DEFAULT_GIT_TIMEOUT_MS, options.signal);
	if (!pruned.ok && pruned.error !== "aborted") {
		warnings.push(`git worktree prune warning: ${pruned.error}`);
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
