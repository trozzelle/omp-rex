import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPaneRegistry } from "../src/pane-registry.ts";
import {
	createDefaultGitProcessPort,
	createWorkerWorktree,
	formatManagedWorktreesList,
	listManagedWorktrees,
	parseWorktreeListPorcelain,
	pruneManagedWorktrees,
	removeManagedWorktree,
	resolveManagedWorktreesRoot,
	rollbackWorkerWorktree,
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
			dirName: "feat--sub",
			slug: "feat/sub",
		});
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

	test("parses git worktree list --porcelain accurately", () => {
		const raw = [
			"worktree /repo/main",
			"HEAD 1111111111111111111111111111111111111111",
			"branch refs/heads/main",
			"",
			"worktree /managed/my worktree",
			"HEAD 2222222222222222222222222222222222222222",
			"branch refs/heads/omp-rex/task-1",
			"",
			"worktree /managed/detached",
			"HEAD 3333333333333333333333333333333333333333",
			"detached",
			"",
		].join("\n");
		expect(parseWorktreeListPorcelain(raw)).toEqual([
			{
				path: "/repo/main",
				head: "1111111111111111111111111111111111111111",
				branch: "main",
				bare: false,
			},
			{
				path: "/managed/my worktree",
				head: "2222222222222222222222222222222222222222",
				branch: "omp-rex/task-1",
				bare: false,
			},
			{
				path: "/managed/detached",
				head: "3333333333333333333333333333333333333333",
				branch: null,
				bare: false,
			},
		]);
	});

	test("rejects symlinked managed worktree directories", async () => {
		const repo = initGitRepo();
		const homeDir = mkTmpDir("omp-rex-home-");
		const target = mkTmpDir("omp-rex-outside-");
		const agentDir = path.join(homeDir, ".omp", "agent", "omp-rex");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.symlinkSync(target, path.join(agentDir, "worktrees"));

		const git = createDefaultGitProcessPort();
		const res = await createWorkerWorktree(git, {
			sourceCwd: repo,
			worktree: "evil",
			homeDir,
			env: {},
		});
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("symlinked");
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
});
