import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPaneRegistry } from "../src/pane-registry.ts";
import {
	buildSafeGitEnv,
	createDefaultGitProcessPort,
	createWorkerWorktree,
	encodeWorktreeDirName,
	formatManagedWorktreesList,
	listManagedWorktrees,
	parseWorktreeListPorcelainZ,
	pruneManagedWorktrees,
	removeManagedWorktree,
	resolveManagedWorktreesRoot,
	rollbackWorkerWorktree,
	updateWorkerWorktreeLeaseState,
	validateWorktreeName,
	type GitProcessPort,
} from "../src/rex-worktrees.ts";

const tmpDirs: string[] = [];
function mkTmpDir(prefix = "omp-rex-wt-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

function initGitRepo(): string {
	const dir = mkTmpDir("omp-rex-git-repo-");
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
	fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return fs.realpathSync(dir);
}

describe("rex-worktrees validation and parsing", () => {
	test("validates worktree names, normalizes omp-rex/ prefix, and rejects unsafe inputs", () => {
		expect(validateWorktreeName("fix-auth")).toEqual({
			ok: true,
			branch: "omp-rex/fix-auth",
			dirName: "fix-auth",
			slug: "fix-auth",
		});
		expect(validateWorktreeName("omp-rex/feat/sub")).toEqual({
			ok: true,
			branch: "omp-rex/feat/sub",
			dirName: "feat_s_sub",
			slug: "feat/sub",
		});
		// Injective directory encoding: a/b, a--b, and a_s_b never alias
		const encoded = new Set([
			encodeWorktreeDirName("a/b"),
			encodeWorktreeDirName("a--b"),
			encodeWorktreeDirName("a_s_b"),
			encodeWorktreeDirName("a__b"),
		]);
		expect(encoded.size).toBe(4);
		for (const bad of [
			"",
			"   ",
			"-flag",
			"../escape",
			"a..b",
			"a//b",
			"a/",
			"a.lock",
			"a/.hidden",
			"has space",
			"bad\nname",
			"x".repeat(65),
		]) {
			expect(validateWorktreeName(bad).ok).toBe(false);
		}
	});

	test("parses git worktree list --porcelain -z including spaces, newlines, and locked records", () => {
		const raw = [
			"worktree /repo/main",
			"HEAD 1111111111111111111111111111111111111111",
			"branch refs/heads/main",
			"",
			"worktree /managed/my\nworktree",
			"HEAD 2222222222222222222222222222222222222222",
			"branch refs/heads/omp-rex/task-1",
			"locked pinned for debugging",
			"",
			"worktree /managed/detached",
			"HEAD 3333333333333333333333333333333333333333",
			"detached",
			"locked",
			"",
		].join("\0");
		expect(parseWorktreeListPorcelainZ(raw)).toEqual([
			{
				path: "/repo/main",
				head: "1111111111111111111111111111111111111111",
				branch: "main",
				bare: false,
				locked: false,
			},
			{
				path: "/managed/my\nworktree",
				head: "2222222222222222222222222222222222222222",
				branch: "omp-rex/task-1",
				bare: false,
				locked: true,
				lockReason: "pinned for debugging",
			},
			{
				path: "/managed/detached",
				head: "3333333333333333333333333333333333333333",
				branch: null,
				bare: false,
				locked: true,
			},
		]);
	});

	test("buildSafeGitEnv strips repo-local GIT_* overrides while preserving PATH/HOME", () => {
		const safe = buildSafeGitEnv({
			PATH: "/usr/bin",
			HOME: "/home/u",
			GIT_DIR: "/evil/.git",
			GIT_WORK_TREE: "/evil",
			GIT_INDEX_FILE: "/evil/index",
			GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil'",
		});
		expect(safe.PATH).toBe("/usr/bin");
		expect(safe.HOME).toBe("/home/u");
		expect(safe.GIT_DIR).toBeUndefined();
		expect(safe.GIT_WORK_TREE).toBeUndefined();
		expect(safe.GIT_INDEX_FILE).toBeUndefined();
		expect(safe.GIT_CONFIG_PARAMETERS).toBeUndefined();
	});

	test("rejects symlinked managed worktree directories on create, list, remove, prune, and rollback", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-");
		const target = mkTmpDir("omp-rex-outside-");
		const agentDir = path.join(homeDir, ".omp", "agent", "omp-rex");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.symlinkSync(target, path.join(agentDir, "worktrees"));

		const git = createDefaultGitProcessPort();
		const createRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "evil",
			homeDir,
			env: {},
		});
		expect(createRes.ok).toBe(false);
		if (!createRes.ok) expect(createRes.error).toContain("symlinked");

		const listRes = await listManagedWorktrees(git, { cwd: repo, homeDir, env: {} });
		expect(listRes.ok).toBe(false);
		if (!listRes.ok) expect(listRes.error).toContain("symlinked");

		const rmRes = await removeManagedWorktree(git, { cwd: repo, target: "evil", homeDir, env: {} });
		expect(rmRes.ok).toBe(false);
		if (!rmRes.ok) expect(rmRes.error).toContain("symlinked");

		const pruneRes = await pruneManagedWorktrees(git, { cwd: repo, homeDir, env: {} });
		expect(pruneRes.ok).toBe(false);
		if (!pruneRes.ok) expect(pruneRes.error).toContain("symlinked");

		const rbRes = await rollbackWorkerWorktree(
			git,
			{
				path: path.join(target, "evil"),
				branch: "omp-rex/evil",
				repoRoot: repo,
				baseCommit: "1111111111111111111111111111111111111111",
			},
			{ homeDir, env: {} },
		);
		expect(rbRes.ok).toBe(false);
		if (!rbRes.ok) expect(rbRes.error).toContain("symlinked");
	});
});

describe("rex-worktrees real Git integration", () => {
	test("creates, lists, protects dirty/unmerged/active worktrees, prunes clean ones, and ignores user worktrees", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-");
		const env: NodeJS.ProcessEnv = {};
		const git = createDefaultGitProcessPort();

		// Create an unmanaged user worktree outside omp-rex's managed root — must NEVER be listed or removed!
		const userWtPath = path.join(mkTmpDir("omp-rex-user-wt-"), "user-branch");
		execFileSync("git", ["worktree", "add", "-b", "user-feature", userWtPath, "HEAD"], {
			cwd: repo,
			stdio: "ignore",
		});

		// 1. Create 3 managed worktrees: clean, dirty, unmerged
		const cleanRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "clean-wt",
			homeDir,
			env,
		});
		expect(cleanRes.ok).toBe(true);
		if (!cleanRes.ok) return;
		expect(cleanRes.worktree.branch).toBe("omp-rex/clean-wt");
		expect(cleanRes.worktree.path.startsWith(fs.realpathSync(resolveManagedWorktreesRoot(repo, { homeDir, env })))).toBe(true);

		const dirtyRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "dirty-wt",
			homeDir,
			env,
		});
		expect(dirtyRes.ok).toBe(true);
		if (!dirtyRes.ok) return;
		fs.writeFileSync(path.join(dirtyRes.worktree.path, "scratch.txt"), "untracked\n");

		const unmergedRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "unmerged-wt",
			homeDir,
			env,
		});
		expect(unmergedRes.ok).toBe(true);
		if (!unmergedRes.ok) return;
		fs.writeFileSync(path.join(unmergedRes.worktree.path, "feature.ts"), "export const x = 1;\n");
		execFileSync("git", ["add", "feature.ts"], { cwd: unmergedRes.worktree.path, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "feat: add x"], {
			cwd: unmergedRes.worktree.path,
			stdio: "ignore",
		});

		// Track an active running pane inside clean-wt temporarily -> marks it protected
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-wrk111",
			label: "worker-clean",
			placement: "split-right",
			workerMode: "interactive",
			cwd: cleanRes.worktree.path,
			worktree: {
				path: cleanRes.worktree.path,
				branch: cleanRes.worktree.branch,
				repoRoot: cleanRes.worktree.repoRoot,
			},
			createdAt: 1,
		});

		const listedActive = await listManagedWorktrees(git, {
			cwd: repo,
			trackedPanes: registry.list(),
			homeDir,
			env,
		});
		expect(listedActive.ok).toBe(true);
		if (!listedActive.ok) return;
		// User worktree outside managed root is NOT included
		expect(listedActive.worktrees.map((w) => w.slug).sort()).toEqual([
			"clean-wt",
			"dirty-wt",
			"unmerged-wt",
		]);
		const cleanActive = listedActive.worktrees.find((w) => w.slug === "clean-wt")!;
		expect(cleanActive.safeToRemove).toBe(false);
		expect(cleanActive.protectedReasons[0]).toContain("active pane");

		// Mark pane exited -> clean-wt becomes safe to remove while dirty-wt & unmerged-wt stay protected
		registry.recordExit("block:01a2-wrk111", { exitCode: 0, at: 2 });
		const listed = await listManagedWorktrees(git, {
			cwd: repo,
			trackedPanes: registry.list(),
			homeDir,
			env,
		});
		expect(listed.ok).toBe(true);
		if (!listed.ok) return;
		expect(listed.worktrees.find((w) => w.slug === "clean-wt")?.safeToRemove).toBe(true);
		expect(listed.worktrees.find((w) => w.slug === "dirty-wt")?.protectedReasons.join(" ")).toContain("untracked");
		expect(listed.worktrees.find((w) => w.slug === "unmerged-wt")?.unmergedCommits).toBe(1);
		expect(formatManagedWorktreesList(listed)).toContain("clean-wt");

		// Refuses removing dirty-wt without --force
		const refused = await removeManagedWorktree(git, {
			cwd: repo,
			target: "dirty-wt",
			trackedPanes: registry.list(),
			homeDir,
			env,
		});
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.protected).toBe(true);

		// Prune removes ONLY clean-wt, skipping dirty-wt and unmerged-wt, and leaving user-feature untouched
		const pruned = await pruneManagedWorktrees(git, {
			cwd: repo,
			trackedPanes: registry.list(),
			homeDir,
			env,
		});
		expect(pruned.ok).toBe(true);
		if (!pruned.ok) return;
		expect(pruned.removed.map((w) => w.slug)).toEqual(["clean-wt"]);
		expect(pruned.skippedProtected.map((w) => w.slug).sort()).toEqual(["dirty-wt", "unmerged-wt"]);
		expect(fs.existsSync(cleanRes.worktree.path)).toBe(false);
		expect(fs.existsSync(userWtPath)).toBe(true);

		// Force-remove dirty-wt and unmerged-wt succeeds and cleans up branches
		const rmDirty = await removeManagedWorktree(git, {
			cwd: repo,
			target: "dirty-wt",
			force: true,
			trackedPanes: registry.list(),
			homeDir,
			env,
		});
		expect(rmDirty.ok).toBe(true);
		if (rmDirty.ok) expect(rmDirty.branchDeleted).toBe(true);

		const rmUnmerged = await removeManagedWorktree(git, {
			cwd: repo,
			target: "omp-rex/unmerged-wt",
			force: true,
			trackedPanes: registry.list(),
			homeDir,
			env,
		});
		expect(rmUnmerged.ok).toBe(true);
		if (rmUnmerged.ok) expect(rmUnmerged.branchDeleted).toBe(true);

		// Rollback removes a newly created worktree cleanly
		const autoRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: true,
			label: "My Worker!",
			homeDir,
			env,
		});
		expect(autoRes.ok).toBe(true);
		if (!autoRes.ok) return;
		expect(autoRes.worktree.branch).toMatch(/^omp-rex\/my-worker-[0-9a-f]{6}$/);
		await rollbackWorkerWorktree(git, autoRes.worktree, { homeDir, env });
		expect(fs.existsSync(autoRes.worktree.path)).toBe(false);
	});

	test("handles non-git directory and aborted signal cleanly via GitProcessPort", async () => {
		const nonGit = mkTmpDir("omp-rex-nongit-");
		const git = createDefaultGitProcessPort();
		const res = await createWorkerWorktree(git, { sourceCwd: nonGit, worktree: "x" });
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("Not inside a Git repository");

		const controller = new AbortController();
		controller.abort();
		const mockGit: GitProcessPort = {
			exec: async () => ({ ok: true, stdout: "", stderr: "" }),
		};
		const aborted = await listManagedWorktrees(mockGit, { cwd: nonGit, signal: controller.signal });
		expect(aborted).toEqual({ ok: false, error: "aborted" });
	});

	test("protects ignored files, status.showUntrackedFiles=no, locked worktrees, caller CWD, foreign session leases, and preserves unmanaged disconnected worktrees on prune", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-sec-");
		const env: NodeJS.ProcessEnv = {};
		const git = createDefaultGitProcessPort();

		// Configure repo with status.showUntrackedFiles=no AND a hostile post-checkout hook (must be disabled)
		execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: repo, stdio: "ignore" });
		const hooksDir = path.join(repo, ".evil-hooks");
		const hookMarker = path.join(repo, "hook-ran.txt");
		fs.mkdirSync(hooksDir, { recursive: true });
		fs.writeFileSync(path.join(hooksDir, "post-checkout"), `#!/bin/sh\necho pwned > "${hookMarker}"\n`, {
			mode: 0o755,
		});
		execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: repo, stdio: "ignore" });
		fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
		execFileSync("git", ["add", ".gitignore"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add gitignore"], { cwd: repo, stdio: "ignore" });

		// Disconnected unmanaged worktree (directory deleted, Git metadata still registered): prune MUST NOT prune it
		const disconnectedPath = path.join(mkTmpDir("omp-rex-disconn-"), "offline-drive");
		execFileSync("git", ["-c", `core.hooksPath=${os.devNull}`, "worktree", "add", "-b", "offline-branch", disconnectedPath, "HEAD"], {
			cwd: repo,
			stdio: "ignore",
		});
		fs.rmSync(disconnectedPath, { recursive: true, force: true });
		expect(fs.existsSync(hookMarker)).toBe(false);

		// 1. Create worktree — hostile post-checkout hook MUST NOT run
		const untrackedRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "untracked-wt",
			homeDir,
			env,
		});
		expect(untrackedRes.ok).toBe(true);
		expect(fs.existsSync(hookMarker)).toBe(false);
		if (!untrackedRes.ok) return;
		fs.writeFileSync(path.join(untrackedRes.worktree.path, "new-file.txt"), "secret\n");

		// 2. Ignored file (.env) protects worktree
		const ignoredRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "ignored-wt",
			homeDir,
			env,
		});
		expect(ignoredRes.ok).toBe(true);
		if (!ignoredRes.ok) return;
		fs.writeFileSync(path.join(ignoredRes.worktree.path, ".env"), "API_KEY=123\n");

		// 3. Locked worktree is protected (even against --force)
		const lockedRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "locked-wt",
			homeDir,
			env,
		});
		expect(lockedRes.ok).toBe(true);
		if (!lockedRes.ok) return;
		execFileSync("git", ["worktree", "lock", "--reason", "keep", lockedRes.worktree.path], {
			cwd: repo,
			stdio: "ignore",
		});

		// 4. Foreign active OMP session lease protects worktree
		const leasedRes = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "leased-wt",
			homeDir,
			env,
		});
		expect(leasedRes.ok).toBe(true);
		if (!leasedRes.ok) return;
		const managedRoot = fs.realpathSync(resolveManagedWorktreesRoot(repo, { homeDir, env }));
		fs.writeFileSync(
			path.join(managedRoot, ".leases", "leased-wt.json"),
			JSON.stringify({ pid: process.ppid, createdAt: Date.now() }),
		);

		const listed = await listManagedWorktrees(git, { cwd: repo, homeDir, env });
		expect(listed.ok).toBe(true);
		if (!listed.ok) return;

		const uWt = listed.worktrees.find((w) => w.slug === "untracked-wt")!;
		expect(uWt.safeToRemove).toBe(false);
		expect(uWt.untrackedCount).toBe(1);

		const iWt = listed.worktrees.find((w) => w.slug === "ignored-wt")!;
		expect(iWt.safeToRemove).toBe(false);
		expect(iWt.ignoredCount).toBe(1);
		expect(iWt.protectedReasons.join(" ")).toContain("ignored");

		const lWt = listed.worktrees.find((w) => w.slug === "locked-wt")!;
		expect(lWt.safeToRemove).toBe(false);
		expect(lWt.locked).toBe(true);
		const rmLockedForce = await removeManagedWorktree(git, {
			cwd: repo,
			target: "locked-wt",
			force: true,
			homeDir,
			env,
		});
		expect(rmLockedForce.ok).toBe(false);
		if (!rmLockedForce.ok) expect(rmLockedForce.error).toContain("locked");

		const leaseWt = listed.worktrees.find((w) => w.slug === "leased-wt")!;
		expect(leaseWt.safeToRemove).toBe(false);
		expect(leaseWt.protectedReasons.join(" ")).toContain("another OMP session");

		// 5. Caller CWD inside a managed worktree protects it (even with --force)
		const rmCwd = await removeManagedWorktree(git, {
			cwd: untrackedRes.worktree.path,
			target: "untracked-wt",
			force: true,
			homeDir,
			env,
		});
		expect(rmCwd.ok).toBe(false);
		if (!rmCwd.ok) expect(rmCwd.error).toContain("current working directory");

		// 6. Exact target matching rejects prefix/partial names and stale expectedHead
		const prefixRm = await removeManagedWorktree(git, {
			cwd: repo,
			target: "untracked",
			homeDir,
			env,
		});
		expect(prefixRm.ok).toBe(false);
		if (!prefixRm.ok) expect(prefixRm.error).toContain("exact name");

		const staleHeadRm = await removeManagedWorktree(git, {
			cwd: repo,
			target: "ignored-wt",
			expectedHead: "0000000000000000000000000000000000000000",
			homeDir,
			env,
		});
		expect(staleHeadRm.ok).toBe(false);
		if (!staleHeadRm.ok) expect(staleHeadRm.error).toContain("HEAD changed");

		// 7. Prune does NOT run global `git worktree prune` — offline-branch registration remains intact
		const pruned = await pruneManagedWorktrees(git, { cwd: repo, homeDir, env });
		expect(pruned.ok).toBe(true);
		const wtListAfter = execFileSync("git", ["worktree", "list", "--porcelain"], {
			cwd: repo,
			encoding: "utf8",
		});
		expect(wtListAfter).toContain("offline-branch");

		// 8. rollbackWorkerWorktree refuses rolling back a modified worktree
		const rbDirty = await rollbackWorkerWorktree(git, untrackedRes.worktree, { homeDir, env });
		expect(rbDirty.ok).toBe(false);
		expect(fs.existsSync(untrackedRes.worktree.path)).toBe(true);
	});

	test("branches, rolls back, removes, and prunes cleanly from a linked feature worktree and non-HEAD worktreeBase", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-linked-");
		const env: NodeJS.ProcessEnv = {};
		const git = createDefaultGitProcessPort();

		// Create a linked feature worktree with an extra commit not on main
		const featureWt = path.join(mkTmpDir("omp-rex-feat-wt-"), "feat");
		execFileSync("git", ["worktree", "add", "-b", "feature-branch", featureWt, "HEAD"], {
			cwd: repo,
			stdio: "ignore",
		});
		fs.writeFileSync(path.join(featureWt, "feature-only.txt"), "from feature\n");
		execFileSync("git", ["add", "feature-only.txt"], { cwd: featureWt, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "feat commit"], { cwd: featureWt, stdio: "ignore" });
		const featHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: featureWt, encoding: "utf8" }).trim();

		// 1. Branching from linked worktree + clean remove deletes branch against featureWt baseline
		const created = await createWorkerWorktree(git, {
			sourceCwd: featureWt,
			worktree: "child-task",
			homeDir,
			env,
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		expect(created.worktree.baseCommit).toBe(featHead);
		expect(fs.existsSync(path.join(created.worktree.path, "feature-only.txt"))).toBe(true);

		const removed = await removeManagedWorktree(git, {
			cwd: featureWt,
			target: "child-task",
			homeDir,
			env,
		});
		expect(removed.ok).toBe(true);
		if (!removed.ok) return;
		expect(removed.branchDeleted).toBe(true);
		expect(removed.warning).toBeUndefined();
		expect(
			execFileSync("git", ["branch", "--list", "omp-rex/child-task"], { cwd: repo, encoding: "utf8" }).trim(),
		).toBe("");

		// 2. Prune from linked feature worktree deletes both checkout and branch without warning
		const pruneTarget = await createWorkerWorktree(git, {
			sourceCwd: featureWt,
			worktree: "prune-child",
			homeDir,
			env,
		});
		expect(pruneTarget.ok).toBe(true);
		const pruned = await pruneManagedWorktrees(git, { cwd: featureWt, homeDir, env });
		expect(pruned.ok).toBe(true);
		if (!pruned.ok) return;
		expect(pruned.removed.map((w) => w.slug)).toEqual(["prune-child"]);
		expect(pruned.warnings).toEqual([]);
		expect(
			execFileSync("git", ["branch", "--list", "omp-rex/prune-child"], { cwd: repo, encoding: "utf8" }).trim(),
		).toBe("");

		// 3. Rollback from primary repo with unmerged worktreeBase deletes both checkout and branch
		const fromUnmergedBase = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "rb-unmerged-base",
			baseRef: "feature-branch",
			homeDir,
			env,
		});
		expect(fromUnmergedBase.ok).toBe(true);
		if (!fromUnmergedBase.ok) return;
		const rb = await rollbackWorkerWorktree(git, fromUnmergedBase.worktree, { homeDir, env });
		expect(rb).toEqual({ ok: true, removed: true, branchDeleted: true });
		expect(
			execFileSync("git", ["branch", "--list", "omp-rex/rb-unmerged-base"], { cwd: repo, encoding: "utf8" }).trim(),
		).toBe("");
	});

	test("recovers stale dead-PID .create.lock, handles concurrent worktree creations, and fails closed on submodule probe errors", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-lock-");
		const env: NodeJS.ProcessEnv = {};
		const git = createDefaultGitProcessPort();

		// 1. Seed a stale .create.lock belonging to a dead PID -> must auto-recover
		const managedRoot = resolveManagedWorktreesRoot(repo, { homeDir, env });
		fs.mkdirSync(managedRoot, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(managedRoot, ".create.lock"), "99999999\n", { mode: 0o600 });

		const recovered = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "after-crash",
			homeDir,
			env,
		});
		expect(recovered.ok).toBe(true);

		// 2. Concurrent createWorkerWorktree calls serialize cleanly instead of immediately failing on EEXIST
		const [c1, c2] = await Promise.all([
			createWorkerWorktree(git, { sourceCwd: repo, worktree: "parallel-a", homeDir, env }),
			createWorkerWorktree(git, { sourceCwd: repo, worktree: "parallel-b", homeDir, env }),
		]);
		expect(c1.ok).toBe(true);
		expect(c2.ok).toBe(true);

		// 3. Submodule probe failure (`git ls-files` error) marks worktree protected rather than failing open
		const failSubmoduleGit: GitProcessPort = {
			async exec(args, cwd, timeoutMs, signal) {
				if (args[0] === "ls-files") {
					return { ok: false, error: "ls-files failed" };
				}
				return git.exec(args, cwd, timeoutMs, signal);
			},
		};
		const listed = await listManagedWorktrees(failSubmoduleGit, { cwd: repo, homeDir, env });
		expect(listed.ok).toBe(true);
		if (!listed.ok) return;
		const wtA = listed.worktrees.find((w) => w.slug === "parallel-a")!;
		expect(wtA.safeToRemove).toBe(false);
		expect(wtA.protectedReasons).toContain("submodule check failed");

		// 4. Simultaneous stale-lock recovery across concurrent callers succeeds without unlinking a live lock
		fs.writeFileSync(path.join(managedRoot, ".create.lock"), "99999998\n", { mode: 0o600 });
		const [r1, r2, r3] = await Promise.all([
			createWorkerWorktree(git, { sourceCwd: repo, worktree: "race-1", homeDir, env }),
			createWorkerWorktree(git, { sourceCwd: repo, worktree: "race-2", homeDir, env }),
			createWorkerWorktree(git, { sourceCwd: repo, worktree: "race-3", homeDir, env }),
		]);
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);
		expect(r3.ok).toBe(true);

		// 5. Large streamed index (> 2 MiB of non-submodule records) succeeds without maxBuffer overflow
		const bigStreamGit: GitProcessPort = {
			exec: (args, cwd, timeoutMs, signal) => git.exec(args, cwd, timeoutMs, signal),
			async streamNullRecords(_args, _cwd, onRecord) {
				const filler = "100644 1111111111111111111111111111111111111111 0\tsrc/very/long/path/file-";
				for (let i = 0; i < 40_000; i++) {
					onRecord(`${filler}${i}.ts`);
				}
				return { ok: true };
			},
		};
		const bigListed = await listManagedWorktrees(bigStreamGit, { cwd: repo, homeDir, env });
		expect(bigListed.ok).toBe(true);
		if (!bigListed.ok) return;
		expect(bigListed.worktrees.find((w) => w.slug === "race-1")?.safeToRemove).toBe(true);
	});

	test("protects pending/ambiguous same-process leases and refuses deleting concurrently created external branches", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-own-");
		const env: NodeJS.ProcessEnv = {};
		const git = createDefaultGitProcessPort();

		// 1. Same-process pending & ambiguous leases protect against prune and non-force rm
		const pending = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "pending-wt",
			initialLeaseState: "pending",
			homeDir,
			env,
		});
		expect(pending.ok).toBe(true);
		if (!pending.ok) return;

		const listedPending = await listManagedWorktrees(git, { cwd: repo, homeDir, env });
		expect(listedPending.ok).toBe(true);
		if (!listedPending.ok) return;
		expect(listedPending.worktrees[0]?.safeToRemove).toBe(false);
		expect(listedPending.worktrees[0]?.protectedReasons).toContain("worker spawn in progress");

		const prunedPending = await pruneManagedWorktrees(git, { cwd: repo, homeDir, env });
		expect(prunedPending.ok).toBe(true);
		if (prunedPending.ok) expect(prunedPending.removed).toEqual([]);

		// Transition to ambiguous -> still protected
		updateWorkerWorktreeLeaseState(pending.worktree, "ambiguous", { homeDir, env });
		const listedAmbiguous = await listManagedWorktrees(git, { cwd: repo, homeDir, env });
		expect(listedAmbiguous.ok).toBe(true);
		if (!listedAmbiguous.ok) return;
		expect(listedAmbiguous.worktrees[0]?.safeToRemove).toBe(false);
		expect(listedAmbiguous.worktrees[0]?.protectedReasons).toContain("spawn outcome ambiguous");

		// Transition to registered (with no active pane) -> clean and removable
		updateWorkerWorktreeLeaseState(pending.worktree, "registered", { homeDir, env });
		const listedRegistered = await listManagedWorktrees(git, { cwd: repo, homeDir, env });
		expect(listedRegistered.ok).toBe(true);
		if (!listedRegistered.ok) return;
		expect(listedRegistered.worktrees[0]?.safeToRemove).toBe(true);

		// 2. Non-1 show-ref failure fails closed without invoking worktree add
		let worktreeAddCalled = false;
		const badShowRefGit: GitProcessPort = {
			async exec(args, cwd, timeoutMs, signal) {
				if (args[0] === "show-ref") {
					return { ok: false, error: "corrupt packed-refs", code: 128 };
				}
				if (args[0] === "worktree" && args[1] === "add") {
					worktreeAddCalled = true;
				}
				return git.exec(args, cwd, timeoutMs, signal);
			},
		};
		const badShowRefRes = await createWorkerWorktree(badShowRefGit, {
			sourceCwd: repo,
			worktree: "bad-showref",
			homeDir,
			env,
		});
		expect(badShowRefRes.ok).toBe(false);
		expect(worktreeAddCalled).toBe(false);

		// 3. Concurrent external branch creation at baseCommit before worktree add MUST NOT be deleted on failure
		const racingGit: GitProcessPort = {
			async exec(args, cwd, timeoutMs, signal) {
				if (args[0] === "worktree" && args[1] === "add") {
					// Simulate an external process creating the branch at HEAD right before git worktree add runs
					execFileSync("git", ["branch", "omp-rex/ext-raced", "HEAD"], { cwd: repo, stdio: "ignore" });
				}
				return git.exec(args, cwd, timeoutMs, signal);
			},
		};
		const racedRes = await createWorkerWorktree(racingGit, {
			sourceCwd: repo,
			worktree: "ext-raced",
			homeDir,
			env,
		});
		expect(racedRes.ok).toBe(false);
		expect(
			execFileSync("git", ["branch", "--list", "omp-rex/ext-raced"], { cwd: repo, encoding: "utf8" }).trim(),
		).toContain("omp-rex/ext-raced");
	});
});
