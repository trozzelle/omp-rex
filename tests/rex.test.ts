import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	MAC_APP_REX_BIN,
	createRexClient,
	detectRuleDrift,
	generateRexRuleLua,
	isValidRexBlock,
	parseResumeRecords,
	parseRexConfigCheck,
	resolveOmpBinPath,
	OMP_TRUST_ENV_VARS,
	resolveOmpSessionsDir,
	supportsResumeEnvRules,
	supportsSpawnEnv,
	writeRexLuaFileAtomic,
	writeRexRuleFile,
} from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

const tmpDirs: string[] = [];
function mkTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-rule-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

describe("rex trust rules for omp >= 19.3.0", () => {
	test("resolves absolute omp bin path without tilde", () => {
		expect(resolveOmpBinPath("/Users/u/.local/bin/omp")).toBe("/Users/u/.local/bin/omp");
		expect(resolveOmpBinPath("~/bin/omp")).toBe("omp");
		expect(resolveOmpBinPath("omp")).toBe("omp");
		// omp running from source: the runtime binary must never stand in for omp
		expect(resolveOmpBinPath("/opt/homebrew/bin/bun")).toBe("omp");
		expect(resolveOmpBinPath("/usr/local/bin/node")).toBe("omp");
	});

	test("resolves default, profile, and PI_CODING_AGENT_DIR sessions dir", () => {
		expect(resolveOmpSessionsDir({})).toBe("~/.omp/agent/sessions");
		expect(resolveOmpSessionsDir({ OMP_PROFILE: "work" })).toBe(
			"~/.omp/profiles/work/agent/sessions",
		);
		expect(resolveOmpSessionsDir({ PI_CODING_AGENT_DIR: "/data/omp" })).toBe("/data/omp/sessions");
	});

	test("trims PI_CODING_AGENT_DIR and rejects path traversal in OMP_PROFILE/PI_PROFILE", () => {
		expect(resolveOmpSessionsDir({ PI_CODING_AGENT_DIR: "  /data/omp  " })).toBe(
			"/data/omp/sessions",
		);
		expect(resolveOmpSessionsDir({ OMP_PROFILE: "../../etc" })).toBe("~/.omp/agent/sessions");
		expect(resolveOmpSessionsDir({ PI_PROFILE: "a/b" })).toBe("~/.omp/agent/sessions");
		expect(resolveOmpSessionsDir({ OMP_PROFILE: ".." })).toBe("~/.omp/agent/sessions");
	});

	test("generates full and minimal Lua rules matching omp 19.3+ native reports", () => {
		const full = generateRexRuleLua("full", {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
		});
		expect(full).toContain(
			'command = { "/Users/u/.local/bin/omp", "--restore", rex.match.under("~/.omp/agent/sessions") },',
		);
		expect(full).toContain('["--preset"] = { "keep", values = 1 },');
		expect(full).toContain('["--prepaint"] = { "keep", values = 1 },');
		expect(full).not.toContain('["--api-key"]');
		expect(full).not.toContain("\n  env = ");

		const minimal = generateRexRuleLua("minimal", {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
		});
		expect(minimal).not.toContain("flags = {");
	});

	test("escapes control characters using valid Lua decimal escapes", () => {
		const lua = generateRexRuleLua("minimal", {
			ompBinPath: "/opt/bin\x1b/omp",
			sessionsDir: "~/.omp/agent/sessions",
		});
		expect(lua).not.toContain("\\u001b");
		expect(lua).toContain("\\027");
	});

	test("parses rex.match.under and flags from rex config check --json", () => {
		const json = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					rule: {
						command: [
							"/Users/u/.local/bin/omp",
							"--restore",
							{ match: "under", dir: "~/.omp/agent/sessions" },
						],
						flags: {
							"--model": "drop",
							"--yolo": "drop",
						},
					},
					changes: [{ key: "resume.trust.omp.flags.--model", value: "drop" }],
				},
			],
		});
		const parsed = parseRexConfigCheck(json);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) throw new Error("expected rule");
		expect(parsed.rule.program).toBe("/Users/u/.local/bin/omp");
		expect(parsed.rule.allowedVerbs).toEqual(["--restore"]);
		expect(parsed.rule.sessionMatcher).toEqual({ kind: "under", dir: "~/.omp/agent/sessions" });
		expect(parsed.rule.flags["--model"]).toEqual({ action: "drop" });
		expect(parsed.rule.flags["--yolo"]).toEqual({ action: "drop", values: 0 });
	});

	test("flags legacy v1 rules (bare omp + uuid matcher) as drift", () => {
		const v1Json = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					rule: {
						command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
					},
				},
			],
		});
		const parsed = parseRexConfigCheck(v1Json);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) throw new Error("expected rule");
		const diffs = detectRuleDrift(parsed.rule, {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
		});
		expect(diffs.some((d) => d.includes("/Users/u/.local/bin/omp"))).toBe(true);
		expect(diffs.some((d) => d.includes("rex.match.under"))).toBe(true);
	});

	test("flags truncated command arrays and flag-level catalog mismatches as drift", () => {
		const truncated = parseRexConfigCheck(
			JSON.stringify({
				resume_rules: [{ name: "omp", rule: { command: ["/Users/u/.local/bin/omp"] } }],
			}),
		);
		expect(truncated.ok).toBe(true);
		if (!truncated.ok || !truncated.rule) throw new Error("expected rule");
		const truncDiffs = detectRuleDrift(truncated.rule, {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
		});
		expect(truncDiffs.some((d) => d.includes("--restore"))).toBe(true);
		expect(truncDiffs.some((d) => d.includes("rex.match.under"))).toBe(true);

		const badFlags = parseRexConfigCheck(
			JSON.stringify({
				resume_rules: [
					{
						name: "omp",
						rule: {
							command: [
								"/Users/u/.local/bin/omp",
								"--restore",
								{ match: "under", dir: "~/.omp/agent/sessions" },
							],
							flags: {
								"--model": "keep",
								"--continue": "keep",
								"--api-key": { "1": "keep", values: 1 },
								"--mystery-flag": "keep",
							},
						},
					},
				],
			}),
		);
		expect(badFlags.ok).toBe(true);
		if (!badFlags.ok || !badFlags.rule) throw new Error("expected rule");
		const flagDiffs = detectRuleDrift(badFlags.rule, {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
		});
		expect(flagDiffs.some((d) => d.includes("--model") && d.includes("arity"))).toBe(true);
		expect(flagDiffs.some((d) => d.includes("--continue") && d.includes("action"))).toBe(true);
		expect(flagDiffs.some((d) => d.includes("--api-key"))).toBe(true);
		expect(flagDiffs.some((d) => d.includes("--mystery-flag"))).toBe(true);
		expect(flagDiffs.some((d) => d.includes("missing --preset"))).toBe(true);
	});

	test("reports zero drift when rule matches omp 19.3+ format and catalog", () => {
		const parsed = parseRexConfigCheck(
			JSON.stringify({
				resume_rules: [
					{
						name: "omp",
						rule: {
							command: [
								"/Users/u/.local/bin/omp",
								"--restore",
								{ match: "under", dir: "~/.omp/agent/sessions" },
							],
						},
					},
				],
			}),
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) throw new Error("expected rule");
		expect(
			detectRuleDrift(parsed.rule, {
				ompBinPath: "/Users/u/.local/bin/omp",
				sessionsDir: "~/.omp/agent/sessions",
			}),
		).toEqual([]);
	});

	test("writes rule atomically with 0600 permissions and refuses symlinks", () => {
		const dir = mkTmpDir();
		const dest = path.join(dir, "omp-resume.lua");
		writeRexRuleFile("minimal", dest, { ompBinPath: "/Users/u/.local/bin/omp" });
		expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
		expect(fs.readFileSync(dest, "utf8")).toContain("/Users/u/.local/bin/omp");

		const link = path.join(dir, "link.lua");
		fs.symlinkSync(dest, link);
		expect(() => writeRexRuleFile("minimal", link)).toThrow(/symlink/i);
	});

	test("validates REX_BLOCK and parses resume records for owner PID", () => {
		expect(isValidRexBlock("block:01a23398-93af-7eb1-ab9c-538faaaecde3")).toBe(true);
		expect(isValidRexBlock("../bad")).toBe(false);
		const res = parseResumeRecords(
			JSON.stringify({
				records: [
					{ owner: { pid: 100 }, trusted: true, chosen: true, rule: "omp" },
					{ owner: { pid: 200 }, trusted: false, untrusted_reason: "no_rule" },
				],
			}),
			100,
		);
		expect(res).toEqual({
			ok: true,
			records: [
				{
					ownerPid: 100,
					trusted: true,
					chosen: true,
					source: undefined,
					rule: "omp",
					untrustedReason: undefined,
					command: undefined,
					reportedCommand: undefined,
				},
			],
		});
	});

	test("queries trust rule and resume records via RexProcessPort", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "config") return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				return { ok: true, stdout: JSON.stringify({ records: [] }) };
			},
		});
		const client = createRexClient({ processPort: proc, execPath: "/Users/u/.local/bin/omp" });
		expect(await client.queryTrustRule()).toEqual({ ok: true, rule: null });
		expect(await client.queryResumeRecords("block:abc123", 42)).toEqual({ ok: true, records: [] });
	});

	test("falls back to MAC_APP_REX_BIN on macOS ENOENT", async () => {
		const proc = createMemoryRexProcessAdapter({
			platform: "darwin",
			binaries: [MAC_APP_REX_BIN],
			exec: (bin) => {
				if (bin === "rex") return { ok: false, error: "rex_not_found", enoent: true };
				return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
			},
		});
		const client = createRexClient({ processPort: proc });
		expect(await client.queryTrustRule()).toEqual({ ok: true, rule: null });
		expect(proc.calls.map((c) => c.bin)).toEqual(["rex", MAC_APP_REX_BIN]);
	});

	test("detects Rex server env-rule support across versions and API revisions", () => {
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-preview.25", apiRevision: 24 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-preview.26", apiRevision: 25 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-preview.26+sha", apiRevision: 25 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-e6592f7", apiRevision: 25 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-alpha.1", apiRevision: 25 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-rc.1", apiRevision: 25 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-preview.abc", apiRevision: 25 })).toBe(false);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-preview.27", apiRevision: 30 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0-preview.27", apiRevision: 24 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "v0.1.0-preview.27+abc", apiRevision: 24 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0", apiRevision: 24 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "0.1.0+build123", apiRevision: 24 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "0.2.0-preview.1", apiRevision: 24 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "unknown", apiRevision: 30 })).toBe(true);
		expect(supportsResumeEnvRules({ rexVersion: "unknown", apiRevision: 24 })).toBe(false);
	});

	test("detects `rex split --env` support from 0.1.0-preview.26", () => {
		expect(supportsSpawnEnv({ rexVersion: "0.1.0-preview.25", apiRevision: 24 })).toBe(false);
		expect(supportsSpawnEnv({ rexVersion: "0.1.0-e6592f7", apiRevision: 25 })).toBe(false);
		expect(supportsSpawnEnv({ rexVersion: "0.1.0-preview.26", apiRevision: 25 })).toBe(true);
		expect(supportsSpawnEnv({ rexVersion: "0.1.0-preview.26+sha", apiRevision: 25 })).toBe(true);
		expect(supportsSpawnEnv({ rexVersion: "1.0.0-preview.1", apiRevision: 31 })).toBe(true);
		expect(supportsSpawnEnv({ rexVersion: "unknown", apiRevision: 30 })).toBe(true);
	});

	test("generates, parses, and drift-checks Rex preview.27+ env trust rules", () => {
		const withEnv = generateRexRuleLua("full", {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
			includeEnvRules: true,
		});
		for (const envVar of OMP_TRUST_ENV_VARS) {
			expect(withEnv).toContain(`rex.set("resume.trust.omp.env.${envVar}", "keep")`);
		}

		const withoutEnv = generateRexRuleLua("full", {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
			includeEnvRules: false,
		});
		expect(withoutEnv).not.toContain(`\nrex.set("resume.trust.omp.env.`);

		const parsed = parseRexConfigCheck(
			JSON.stringify({
				resume_rules: [
					{
						name: "omp",
						kept_env: ["PI_CODING_AGENT_DIR"],
						rule: {
							command: [
								"/Users/u/.local/bin/omp",
								"--restore",
								{ match: "under", dir: "~/.omp/agent/sessions" },
							],
						},
					},
				],
			}),
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) throw new Error("expected rule");
		expect(parsed.rule.keptEnv).toEqual(["PI_CODING_AGENT_DIR"]);

		expect(
			detectRuleDrift(parsed.rule, {
				ompBinPath: "/Users/u/.local/bin/omp",
				sessionsDir: "~/.omp/agent/sessions",
				includeEnvRules: false,
			}),
		).toEqual([]);

		const envDrift = detectRuleDrift(parsed.rule, {
			ompBinPath: "/Users/u/.local/bin/omp",
			sessionsDir: "~/.omp/agent/sessions",
			includeEnvRules: true,
		});
		expect(envDrift.some((d) => d.includes("OMP_PROFILE"))).toBe(true);
		expect(envDrift.some((d) => d.includes("PI_CODING_AGENT_DIR"))).toBe(false);

		// Fallback nested rule.env object format (when kept_env array is omitted)
		const parsedEnvObj = parseRexConfigCheck(
			JSON.stringify({
				resume_rules: [
					{
						name: "omp",
						rule: {
							command: ["/Users/u/.local/bin/omp", "--restore", { match: "any" }],
							env: {
								PI_CODING_AGENT_DIR: "keep",
								OMP_PROFILE: "keep",
								IGNORED_VAR: "drop",
							},
						},
					},
				],
			}),
		);
		expect(parsedEnvObj.ok).toBe(true);
		if (!parsedEnvObj.ok || !parsedEnvObj.rule) throw new Error("expected rule");
		expect(parsedEnvObj.rule.keptEnv).toEqual(["PI_CODING_AGENT_DIR", "OMP_PROFILE"]);
	});
});

describe("queryServerActions", () => {
	test("parses name, kind and title and skips malformed entries", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({
					actions: [
						{ name: "omp_agents", kind: "lua", title: "OMP: Jump to Agent…" },
						{ name: "bare" },
						{ name: "" },
						{ kind: "lua" },
						"nope",
					],
				}),
			}),
		});
		const res = await createRexClient({ processPort: proc }).queryServerActions();
		expect(res).toEqual({
			ok: true,
			actions: [
				{ name: "omp_agents", kind: "lua", title: "OMP: Jump to Agent…" },
				{ name: "bare" },
			],
		});
		expect(proc.calls[0]?.args).toEqual(["actions", "--json"]);
	});

	test("returns an empty list when the server has no actions", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: JSON.stringify({ actions: [] }) }),
		});
		expect(await createRexClient({ processPort: proc }).queryServerActions()).toEqual({
			ok: true,
			actions: [],
		});
	});

	test("reports invalid JSON and missing actions array", async () => {
		for (const stdout of ["not json", JSON.stringify({ other: 1 })]) {
			const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout }) });
			expect(await createRexClient({ processPort: proc }).queryServerActions()).toEqual({
				ok: false,
				error: "invalid_rex_actions",
			});
		}
	});

	test("propagates CLI errors", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: "rex_exit_1" }),
		});
		expect(await createRexClient({ processPort: proc }).queryServerActions()).toEqual({
			ok: false,
			error: "rex_exit_1",
		});
	});
});

describe("writeRexLuaFileAtomic", () => {
	test("writes content with 0600 permissions and replaces an existing file", () => {
		const dest = path.join(mkTmpDir(), "nested", "omp.lua");
		expect(writeRexLuaFileAtomic(dest, "-- one\n")).toBe(dest);
		expect(fs.readFileSync(dest, "utf8")).toBe("-- one\n");
		expect(fs.statSync(dest).mode & 0o777).toBe(0o600);

		writeRexLuaFileAtomic(dest, "-- two\n");
		expect(fs.readFileSync(dest, "utf8")).toBe("-- two\n");
		expect(fs.readdirSync(path.dirname(dest))).toEqual(["omp.lua"]);
	});

	test("refuses to overwrite a symlink and leaves its target untouched", () => {
		const dir = mkTmpDir();
		const target = path.join(dir, "target.lua");
		fs.writeFileSync(target, "-- original\n");
		const link = path.join(dir, "omp.lua");
		fs.symlinkSync(target, link);
		expect(() => writeRexLuaFileAtomic(link, "-- new\n")).toThrow(/symlink/);
		expect(fs.readFileSync(target, "utf8")).toBe("-- original\n");
		expect(fs.readdirSync(dir).sort()).toEqual(["omp.lua", "target.lua"]);
	});
});
