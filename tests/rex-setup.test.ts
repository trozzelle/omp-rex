import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { OMP_LUA_ACTION_NAMES } from "../src/rex-lua.ts";
import {
	inspectInitLua,
	planInitLuaEdit,
	runRexDoctor,
	runRexSetup,
	type RexDoctorDeps,
	type RexSetupDeps,
} from "../src/rex-setup.ts";
import type { RexTrustRule } from "../src/rex.ts";

const tmpDirs: string[] = [];
function mkTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-setup-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

const VALID_RULE: RexTrustRule = {
	hasFlagsTable: true,
	flags: { "--model": { action: "keep", values: 1 } },
	program: "omp",
	allowedVerbs: ["--restore"],
	sessionMatcher: { kind: "under", dir: "~/.omp/agent/sessions" },
	keptEnv: ["PI_CODING_AGENT_DIR", "OMP_PROFILE"],
};

function makeDeps(homeDir: string, overrides: Partial<RexSetupDeps> = {}): RexSetupDeps {
	const baseRex: RexDoctorDeps["rex"] = {
		queryServerStatus: async () => ({
			ok: true,
			status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
		}),
		queryTrustRule: async () => ({ ok: true, rule: VALID_RULE }),
		queryResumeRecords: async () => ({
			ok: true,
			records: [{ ownerPid: 42, trusted: true, chosen: true, rule: "omp" }],
		}),
		detectRuleDrift: () => [],
		queryServerActions: async () => ({
			ok: true,
			actions: OMP_LUA_ACTION_NAMES.map((name) => ({ name })),
		}),
		listClients: async () => ({
			ok: true,
			clients: [
				{
					clientId: "c1",
					connectionState: "connected",
					sessionIds: ["session:s1"],
					info: { kind: "app", platform: "macos", label: "Mac" },
				},
			],
		}),
		checkConfig: async () => ({ ok: true, output: "ok" }),
		reloadConfig: async () => ({ ok: true }),
		checkTerminfo: async () => ({ ok: true, ready: true, output: "Ready." }),
		setupTerminfo: async () => ({ ok: true }),
	};

	return {
		rex: { ...baseRex, ...(overrides.rex ?? {}) },
		config: overrides.config ?? DEFAULT_CONFIG,
		...(overrides.configWarning !== undefined ? { configWarning: overrides.configWarning } : {}),
		rexBlock: "rexBlock" in overrides ? overrides.rexBlock! : "block:b1",
		ownerPid: overrides.ownerPid ?? 42,
		resolveSessionId: overrides.resolveSessionId ?? (async () => "session:s1"),
		...(overrides.getSessionClients ? { getSessionClients: overrides.getSessionClients } : {}),
		...(overrides.cwd !== undefined ? { cwd: overrides.cwd } : {}),
		env: overrides.env ?? {},
		homeDir,
		...(overrides.select ? { select: overrides.select } : {}),
		...(overrides.writeOmpLua ? { writeOmpLua: overrides.writeOmpLua } : {}),
		...(overrides.writeInitLua ? { writeInitLua: overrides.writeInitLua } : {}),
	};
}

describe("planInitLuaEdit", () => {
	test("creates init.lua when missing", () => {
		expect(planInitLuaEdit(null)).toEqual({
			action: "create",
			nextContent: 'require("omp")\n',
		});
	});

	test("appends to empty, non-newline-terminated, and newline-terminated files", () => {
		expect(planInitLuaEdit("")).toEqual({ action: "append", nextContent: 'require("omp")\n' });
		expect(planInitLuaEdit('rex.set("a", 1)')).toEqual({
			action: "append",
			nextContent: 'rex.set("a", 1)\nrequire("omp")\n',
		});
		expect(planInitLuaEdit('rex.set("a", 1)\n')).toEqual({
			action: "append",
			nextContent: 'rex.set("a", 1)\nrequire("omp")\n',
		});
	});

	test("detects active require('omp') in all Lua call forms", () => {
		for (const sample of [
			'require("omp")\n',
			"require('omp')\n",
			'require "omp"\n',
			"require 'omp'\n",
			'  require( "omp" ) -- loaded\n',
		]) {
			expect(planInitLuaEdit(sample)).toEqual({ action: "none" });
		}
	});

	test("ignores commented-out require('omp') in line and block comments", () => {
		expect(planInitLuaEdit('-- require("omp")\n').action).toBe("append");
		expect(planInitLuaEdit('--[[\nrequire("omp")\n]]\n').action).toBe("append");
		expect(planInitLuaEdit('--[=[ require("omp") ]=]\n').action).toBe("append");
	});

	test("upgrades active require('omp-resume') while preserving quotes and trailing comments", () => {
		expect(planInitLuaEdit('require("omp-resume") -- legacy\n')).toEqual({
			action: "upgrade",
			nextContent: 'require("omp") -- legacy\n',
		});
		expect(planInitLuaEdit("  require 'omp-resume'\n")).toEqual({
			action: "upgrade",
			nextContent: "  require 'omp'\n",
		});
		// If require("omp") is already active elsewhere, do not mutate
		expect(planInitLuaEdit('require("omp-resume")\nrequire("omp")\n')).toEqual({
			action: "none",
		});
	});

	test("ignores require() inside quoted and long-bracket Lua string literals and upgrades only active calls", () => {
		expect(planInitLuaEdit('print(\'use require("omp")\')\n').action).toBe("append");
		expect(planInitLuaEdit('local s = [[ require("omp") ]]\n').action).toBe("append");
		expect(planInitLuaEdit('local s = [=[ require("omp-resume") ]=]\n').action).toBe("append");
		expect(
			planInitLuaEdit('local s = \'require("omp-resume")\'; require("omp-resume") -- active\n'),
		).toEqual({
			action: "upgrade",
			nextContent: 'local s = \'require("omp-resume")\'; require("omp") -- active\n',
		});
	});
});

describe("inspectInitLua", () => {
	test("handles missing file, reads regular file, and rejects symlinks", () => {
		const dir = mkTmpDir();
		const configDir = path.join(dir, ".config", "rex");
		const initPath = path.join(configDir, "init.lua");

		expect(inspectInitLua(initPath)).toEqual({
			ok: true,
			exists: false,
			content: null,
			path: initPath,
		});

		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(initPath, 'require("omp")\n');
		expect(inspectInitLua(initPath)).toEqual({
			ok: true,
			exists: true,
			content: 'require("omp")\n',
			path: initPath,
		});

		// Symlinked init.lua
		const outside = path.join(dir, "outside.lua");
		fs.writeFileSync(outside, 'require("omp")\n');
		fs.unlinkSync(initPath);
		fs.symlinkSync(outside, initPath);
		const symFileRes = inspectInitLua(initPath);
		expect(symFileRes.ok).toBe(false);
		if (!symFileRes.ok) expect(symFileRes.error).toContain("symlink");

		// Symlinked config directory
		const dir2 = mkTmpDir();
		const realDir = path.join(dir2, "real");
		fs.mkdirSync(realDir);
		const linkedDir = path.join(dir2, "linked");
		fs.symlinkSync(realDir, linkedDir);
		const symDirRes = inspectInitLua(path.join(linkedDir, "init.lua"));
		expect(symDirRes.ok).toBe(false);
	});
});

describe("runRexDoctor", () => {
	test("reports all checks passing in a healthy environment with valid project presets", async () => {
		const home = mkTmpDir();
		const rexDir = path.join(home, ".config", "rex");
		fs.mkdirSync(rexDir, { recursive: true });
		fs.writeFileSync(path.join(rexDir, "omp.lua"), "-- omp\n");
		fs.writeFileSync(path.join(rexDir, "init.lua"), 'require("omp")\n');

		const project = mkTmpDir();
		fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
		fs.writeFileSync(
			path.join(project, ".omp", "omp-rex.json"),
			JSON.stringify({
				version: 1,
				presets: { dev: { layout: { pane: { label: "app" } } } },
			}),
		);

		const report = await runRexDoctor(makeDeps(home, { cwd: project }));
		expect(report.failCount).toBe(0);
		expect(report.warnCount).toBe(0);
		expect(report.passCount).toBe(10);
		expect(report.summary).toContain("omp-rex doctor (10 pass, 0 warn, 0 fail)");
		expect(report.summary).toContain("[PASS] Project presets: 1 valid preset");
	});

	test("surfaces warnings and failures with exact fixes across checks", async () => {
		const home = mkTmpDir();
		const rexDir = path.join(home, ".config", "rex");
		fs.mkdirSync(rexDir, { recursive: true });
		fs.writeFileSync(path.join(rexDir, "init.lua"), 'require("omp-resume")\n');

		const project = mkTmpDir();
		fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
		fs.writeFileSync(path.join(project, ".omp", "omp-rex.json"), "{bad json");

		const report = await runRexDoctor(
			makeDeps(home, {
				cwd: project,
				rexBlock: "block:b1",
				configWarning: "invalid ambientRadar",
				rex: {
					queryServerStatus: async () => ({
						ok: true,
						status: { rexVersion: "0.1.0-preview.25", apiRevision: 28, pid: 1 },
					}),
					queryTrustRule: async () => ({ ok: true, rule: VALID_RULE }),
					detectRuleDrift: () => ["missing --foo"],
					queryServerActions: async () => ({
						ok: true,
						actions: [{ name: "omp_agents" }],
					}),
					queryResumeRecords: async () => ({
						ok: true,
						records: [{ ownerPid: 42, trusted: false, untrustedReason: "no matching rule" }],
					}),
					listClients: async () => ({ ok: true, clients: [] }),
					checkConfig: async () => ({ ok: false, error: "init.lua:3 syntax error" }),
					checkTerminfo: async () => ({ ok: true, ready: false, output: "Not ready" }),
				},
			}),
		);

		expect(report.failCount).toBe(2); // config_check + project_presets
		expect(report.warnCount).toBeGreaterThanOrEqual(6);
		expect(report.summary).toContain("[FAIL] Rex config syntax");
		expect(report.summary).toContain("[FAIL] Project presets");
		expect(report.summary).toContain("[WARN] Rex terminfo");
		expect(report.summary).toContain(
			"[WARN] Command Palette actions: missing omp_launch, omp_send_tail, omp_confirm_close, omp_quote_clipboard",
		);
		expect(report.summary).toContain("[WARN] Attached clients: none (detached)");
	});
});

describe("runRexSetup", () => {
	test("reports already up to date when nothing needs changing", async () => {
		const home = mkTmpDir();
		const rexDir = path.join(home, ".config", "rex");
		fs.mkdirSync(rexDir, { recursive: true });
		fs.writeFileSync(path.join(rexDir, "omp.lua"), "-- omp\n");
		fs.writeFileSync(path.join(rexDir, "init.lua"), 'require("omp")\n');

		const res = await runRexSetup(makeDeps(home), { apply: true });
		expect(res.level).toBe("info");
		expect(res.message).toContain("already up to date");
		expect(res.appliedSteps).toEqual([]);
	});

	test("supports --dry-run and headless guidance without mutating disk or reloading", async () => {
		const home = mkTmpDir();
		let reloadCalled = false;
		let terminfoCalled = false;

		const deps = makeDeps(home, {
			rex: {
				queryServerStatus: async () => ({
					ok: true,
					status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
				}),
				queryTrustRule: async () => ({ ok: true, rule: null }),
				queryResumeRecords: async () => ({ ok: true, records: [] }),
				detectRuleDrift: () => [],
				queryServerActions: async () => ({ ok: true, actions: [] }),
				checkConfig: async () => ({ ok: true, output: "ok" }),
				reloadConfig: async () => {
					reloadCalled = true;
					return { ok: true };
				},
				checkTerminfo: async () => ({ ok: true, ready: false, output: "Not ready" }),
				setupTerminfo: async () => {
					terminfoCalled = true;
					return { ok: true };
				},
			},
		});

		const dry = await runRexSetup(deps, { dryRun: true });
		expect(dry.level).toBe("info");
		expect(dry.message).toContain("dry-run");
		expect(dry.appliedSteps).toEqual([]);
		expect(dry.skippedSteps).toEqual([
			"write_omp_lua",
			"wire_init_lua",
			"reload_config",
			"setup_terminfo",
		]);
		expect(reloadCalled).toBe(false);
		expect(terminfoCalled).toBe(false);
		expect(fs.existsSync(path.join(home, ".config", "rex", "omp.lua"))).toBe(false);

		const headless = await runRexSetup(deps);
		expect(headless.level).toBe("info");
		expect(headless.message).toContain("/rex setup --apply");
		expect(reloadCalled).toBe(false);
	});

	test("--apply writes omp.lua, upgrades init.lua, checks then reloads config, and sets up terminfo", async () => {
		const home = mkTmpDir();
		const rexDir = path.join(home, ".config", "rex");
		fs.mkdirSync(rexDir, { recursive: true });
		fs.writeFileSync(path.join(rexDir, "init.lua"), 'require("omp-resume") -- keep me\n');

		const calls: string[] = [];
		const deps = makeDeps(home, {
			rex: {
				queryServerStatus: async () => ({
					ok: true,
					status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
				}),
				queryTrustRule: async () => ({ ok: true, rule: null }),
				queryResumeRecords: async () => ({ ok: true, records: [] }),
				detectRuleDrift: () => [],
				queryServerActions: async () => ({ ok: true, actions: [] }),
				checkConfig: async () => {
					calls.push("checkConfig");
					return { ok: true, output: "ok" };
				},
				reloadConfig: async () => {
					calls.push("reloadConfig");
					return { ok: true };
				},
				checkTerminfo: async () => ({ ok: true, ready: false, output: "Not ready" }),
				setupTerminfo: async () => {
					calls.push("setupTerminfo");
					return { ok: true };
				},
			},
		});

		const res = await runRexSetup(deps, { apply: true });
		expect(res.level).toBe("info");
		expect(res.appliedSteps).toEqual([
			"write_omp_lua",
			"wire_init_lua",
			"reload_config",
			"setup_terminfo",
		]);
		expect(calls).toEqual(["checkConfig", "checkConfig", "reloadConfig", "setupTerminfo"]);
		expect(fs.existsSync(path.join(rexDir, "omp.lua"))).toBe(true);
		expect(fs.readFileSync(path.join(rexDir, "init.lua"), "utf8")).toBe(
			'require("omp") -- keep me\n',
		);
	});

	test("never calls reloadConfig when rex config check fails", async () => {
		const home = mkTmpDir();
		let reloadCalled = false;
		const deps = makeDeps(home, {
			rex: {
				queryServerStatus: async () => ({
					ok: true,
					status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
				}),
				queryTrustRule: async () => ({ ok: true, rule: null }),
				queryResumeRecords: async () => ({ ok: true, records: [] }),
				detectRuleDrift: () => [],
				queryServerActions: async () => ({ ok: true, actions: [] }),
				checkConfig: async () => ({ ok: false, error: "lua syntax error" }),
				reloadConfig: async () => {
					reloadCalled = true;
					return { ok: true };
				},
				checkTerminfo: async () => ({ ok: true, ready: true, output: "Ready." }),
			},
		});

		const res = await runRexSetup(deps, { apply: true });
		expect(res.level).toBe("error");
		expect(res.failedSteps).toEqual(["reload_config"]);
		expect(res.message).toContain("did not reload");
		expect(reloadCalled).toBe(false);
	});

	test("supports interactive step-by-step confirmation and skips reload when config writes are skipped", async () => {
		const home = mkTmpDir();
		let reloadCalled = false;
		let terminfoCalled = false;

		const answers = [
			"Confirm each step individually",
			"Skip", // write_omp_lua
			"Skip", // wire_init_lua
			// reload_config is auto-skipped because no config files changed!
			"Apply", // setup_terminfo
		];

		const deps = makeDeps(home, {
			select: async () => answers.shift(),
			rex: {
				queryServerStatus: async () => ({
					ok: true,
					status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
				}),
				queryTrustRule: async () => ({ ok: true, rule: null }),
				queryResumeRecords: async () => ({ ok: true, records: [] }),
				detectRuleDrift: () => [],
				queryServerActions: async () => ({ ok: true, actions: [] }),
				checkConfig: async () => ({ ok: true, output: "ok" }),
				reloadConfig: async () => {
					reloadCalled = true;
					return { ok: true };
				},
				checkTerminfo: async () => ({ ok: true, ready: false, output: "Not ready" }),
				setupTerminfo: async () => {
					terminfoCalled = true;
					return { ok: true };
				},
			},
		});

		const res = await runRexSetup(deps);
		expect(res.level).toBe("info");
		expect(res.appliedSteps).toEqual(["setup_terminfo"]);
		expect(res.skippedSteps).toEqual(["write_omp_lua", "wire_init_lua", "reload_config"]);
		expect(reloadCalled).toBe(false);
		expect(terminfoCalled).toBe(true);
	});

	test("interactive Cancel aborts with no changes", async () => {
		const home = mkTmpDir();
		const deps = makeDeps(home, {
			select: async () => "Cancel",
			rex: {
				queryServerStatus: async () => ({
					ok: true,
					status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
				}),
				queryTrustRule: async () => ({ ok: true, rule: null }),
				queryResumeRecords: async () => ({ ok: true, records: [] }),
				detectRuleDrift: () => [],
				queryServerActions: async () => ({ ok: true, actions: [] }),
				checkConfig: async () => ({ ok: true, output: "ok" }),
				reloadConfig: async () => ({ ok: true }),
				checkTerminfo: async () => ({ ok: true, ready: true, output: "Ready." }),
			},
		});

		const res = await runRexSetup(deps);
		expect(res.level).toBe("info");
		expect(res.message).toContain("cancelled");
		expect(res.appliedSteps).toEqual([]);
	});

	test("refuses setup when init.lua is a symlink", async () => {
		const home = mkTmpDir();
		const rexDir = path.join(home, ".config", "rex");
		fs.mkdirSync(rexDir, { recursive: true });
		const outside = path.join(home, "outside.lua");
		fs.writeFileSync(outside, "");
		fs.symlinkSync(outside, path.join(rexDir, "init.lua"));

		const res = await runRexSetup(makeDeps(home), { apply: true });
		expect(res.level).toBe("error");
		expect(res.message).toContain("symlink");
		expect(res.appliedSteps).toEqual([]);
	});

	test("respects REX_CONFIG override for custom init.lua and sibling omp.lua paths", async () => {
		const dir = mkTmpDir();
		const customDir = path.join(dir, "custom-rex");
		const customInit = path.join(customDir, "my-rex.lua");
		fs.mkdirSync(customDir, { recursive: true });
		fs.writeFileSync(customInit, "-- custom config\n");

		const deps = makeDeps(dir, {
			env: { REX_CONFIG: customInit },
			rex: {
				queryServerStatus: async () => ({
					ok: true,
					status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
				}),
				queryTrustRule: async () => ({ ok: true, rule: null }),
				queryResumeRecords: async () => ({ ok: true, records: [] }),
				detectRuleDrift: () => [],
				queryServerActions: async () => ({ ok: true, actions: [] }),
				checkConfig: async () => ({ ok: true, output: "ok" }),
				reloadConfig: async () => ({ ok: true }),
				checkTerminfo: async () => ({ ok: true, ready: true, output: "Ready." }),
			},
		});

		const res = await runRexSetup(deps, { apply: true });
		expect(res.level).toBe("info");
		expect(fs.existsSync(path.join(customDir, "omp.lua"))).toBe(true);
		expect(fs.readFileSync(customInit, "utf8")).toBe('-- custom config\nrequire("omp")\n');
	});

	test("catches deps.select rejections gracefully at top-level and mid-walkthrough", async () => {
		const home = mkTmpDir();
		const baseRex = {
			queryServerStatus: async () => ({
				ok: true as const,
				status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
			}),
			queryTrustRule: async () => ({ ok: true as const, rule: null }),
			queryResumeRecords: async () => ({ ok: true as const, records: [] }),
			detectRuleDrift: () => [],
			queryServerActions: async () => ({ ok: true as const, actions: [] }),
			checkConfig: async () => ({ ok: true as const, output: "ok" }),
			reloadConfig: async () => ({ ok: true as const }),
			checkTerminfo: async () => ({ ok: true as const, ready: true, output: "Ready." }),
		};

		const topFail = await runRexSetup(
			makeDeps(home, {
				select: async () => {
					throw new Error("picker closed");
				},
				rex: baseRex,
			}),
		);
		expect(topFail.level).toBe("error");
		expect(topFail.message).toContain("picker closed");
		expect(topFail.appliedSteps).toEqual([]);

		let call = 0;
		const midFail = await runRexSetup(
			makeDeps(home, {
				select: async () => {
					call++;
					if (call === 1) return "Confirm each step individually";
					if (call === 2) return "Apply"; // write_omp_lua
					throw new Error("ui disconnected");
				},
				rex: baseRex,
			}),
		);
		expect(midFail.level).toBe("error");
		expect(midFail.appliedSteps).toEqual(["write_omp_lua"]);
		expect(midFail.failedSteps).toEqual(["wire_init_lua"]);
		expect(midFail.skippedSteps).toEqual(["reload_config"]);
		expect(midFail.message).toContain("ui disconnected");
	});

	test("step-by-step Cancel remaining preserves earlier applied steps and skips the rest", async () => {
		const home = mkTmpDir();
		const answers = ["Confirm each step individually", "Apply", "Cancel remaining"];
		const res = await runRexSetup(
			makeDeps(home, {
				select: async () => answers.shift(),
				rex: {
					queryServerStatus: async () => ({
						ok: true,
						status: { rexVersion: "0.1.0-preview.31", apiRevision: 30, pid: 1 },
					}),
					queryTrustRule: async () => ({ ok: true, rule: null }),
					queryResumeRecords: async () => ({ ok: true, records: [] }),
					detectRuleDrift: () => [],
					queryServerActions: async () => ({ ok: true, actions: [] }),
					checkConfig: async () => ({ ok: true, output: "ok" }),
					reloadConfig: async () => ({ ok: true }),
					checkTerminfo: async () => ({ ok: true, ready: true, output: "Ready." }),
				},
			}),
		);
		expect(res.level).toBe("info");
		expect(res.appliedSteps).toEqual(["write_omp_lua"]);
		expect(res.skippedSteps).toEqual(["wire_init_lua", "reload_config"]);
		expect(res.failedSteps).toEqual([]);
	});
});
