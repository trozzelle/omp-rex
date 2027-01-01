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
	isValidRexHost,
	normalizeRexHost,
	MAX_TERMINAL_PWD_CHARS,
	normalizeTerminalPwd,
	parseListeningPorts,
	parseResumeRecords,
	parseRexConfigCheck,
	parseSessionEventLine,
	parseServerEventLine,
	resolveOmpBinPath,
	OMP_TRUST_ENV_VARS,
	resolveOmpSessionsDir,
	resolveRexConfigDir,
	sameRexHost,
	supportsResumeEnvRules,
	supportsSpawnEnv,
	writeRexLuaFileAtomic,
	withServerArgs,
	writeRexRuleFile,
	type RexLayoutNode,
} from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";
import { blockEventLine, sessionEventLine } from "./helpers.ts";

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

describe("isValidRexHost", () => {
	test("accepts labels and server addresses", () => {
		for (const ok of ["studio", "gpu-box", "build.example.com:7777", "10.0.0.5", "a".repeat(128)]) {
			expect(isValidRexHost(ok)).toBe(true);
		}
	});

	test("rejects empty, flag-like, whitespace, control and oversized values", () => {
		for (const bad of [
			"",
			"-S",
			"--server",
			"a b",
			"a\tb",
			"a\nb",
			"a\0b",
			"a\x7fb",
			"a\x85b",
			"a".repeat(129),
			undefined,
			null,
			42,
		]) {
			expect(isValidRexHost(bad)).toBe(false);
		}
	});
});

describe("withServerArgs", () => {
	test("returns args untouched without a server and prepends -S with one", () => {
		expect(withServerArgs(["ls"])).toEqual({ ok: true, args: ["ls"] });
		expect(withServerArgs(["ls"], "studio")).toEqual({ ok: true, args: ["-S", "studio", "ls"] });
	});

	test("refuses invalid servers", () => {
		expect(withServerArgs(["ls"], "-x")).toEqual({ ok: false, error: "invalid_rex_host" });
		expect(withServerArgs(["ls"], "")).toEqual({ ok: false, error: "invalid_rex_host" });
	});
});

describe("normalizeRexHost and sameRexHost", () => {
	test("normalizing lowercases a host and maps an absent host to the local (empty) one", () => {
		expect(normalizeRexHost("GPU-Box")).toBe("gpu-box");
		expect(normalizeRexHost("Build.Example.com:7777")).toBe("build.example.com:7777");
		expect(normalizeRexHost(undefined)).toBe("");
		expect(normalizeRexHost()).toBe("");
	});

	test("hosts compare case-insensitively, and an absent host equals only another absent host", () => {
		expect(sameRexHost("GPU-Box", "gpu-box")).toBe(true);
		expect(sameRexHost("gpu-box", "gpu-box")).toBe(true);
		expect(sameRexHost("gpu-box", "other-box")).toBe(false);
		expect(sameRexHost(undefined, undefined)).toBe(true);
		expect(sameRexHost()).toBe(true);
		expect(sameRexHost(undefined, "gpu-box")).toBe(false);
		expect(sameRexHost("gpu-box", undefined)).toBe(false);
	});
});

describe("parseListeningPorts", () => {
	const entry = (port: unknown) => ({ address: "127.0.0.1", port, protocol: "tcp" });

	test("keeps ports 1 through 65535 and drops anything that is not a TCP port number", () => {
		const parsed = parseListeningPorts(
			[1, 80, 65535, 0, -1, 65536, 70000, 1.5, 3000.25, Number.NaN, Number.POSITIVE_INFINITY, "8080", null].map(entry),
		);
		expect(parsed.map((p) => p.port)).toEqual([1, 80, 65535]);
	});

	test("still requires an address, a protocol and a numeric pid when one is given", () => {
		expect(
			parseListeningPorts([
				{ address: "0.0.0.0", port: 8080, protocol: "tcp", pid: 41 },
				{ port: 8081, protocol: "tcp" },
				{ address: "0.0.0.0", port: 8082 },
				{ address: "0.0.0.0", port: 8083, protocol: "tcp", pid: "41" },
			]),
		).toEqual([
			{ address: "0.0.0.0", port: 8080, protocol: "tcp", pid: 41 },
			{ address: "0.0.0.0", port: 8083, protocol: "tcp" },
		]);
		expect(parseListeningPorts("not a list")).toEqual([]);
	});

	test("a Rex ports reply drops out-of-range ports, so a forward never targets one", async () => {
		const proc = okProc(JSON.stringify({ ports: [entry(0), entry(8888), entry(99999)] }));
		const res = await createRexClient({ processPort: proc }).queryBlockPorts("block:b1");
		expect(res).toEqual({ ok: true, ports: [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }] });
	});
});

function okProc(stdout = "{}") {
	return createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout }) });
}

describe("host-scoped RexClient calls", () => {
	const scope = { server: "studio" };

	test("every scoped call prepends -S <server> and stays unscoped otherwise", async () => {
		const blocks = JSON.stringify({ blocks: [] });
		const session = JSON.stringify({ session_id: "s1", label: "x", windows: [] });
		const sessions = JSON.stringify({ sessions: [] });
		const status = JSON.stringify({ rex_version: "0.1.0-preview.30", api_revision: 31 });
		const cases: Array<{
			name: string;
			stdout: string;
			run: (c: ReturnType<typeof createRexClient>, s?: { server?: string }) => Promise<unknown>;
			args: string[];
		}> = [
			{
				name: "listSessions",
				stdout: sessions,
				run: (c, s) => c.listSessions(undefined, s),
				args: ["ls", "--json"],
			},
			{
				name: "inspectSession",
				stdout: session,
				run: (c, s) => c.inspectSession("s1", undefined, s),
				args: ["session", "inspect", "s1", "--json"],
			},
			{
				name: "listBlocks",
				stdout: blocks,
				run: (c, s) => c.listBlocks("s1", undefined, s),
				args: ["block", "ls", "-s", "s1", "--json", "--short=false"],
			},
			{
				name: "focusBlock",
				stdout: "",
				run: (c, s) => c.focusBlock("b1", undefined, s),
				args: ["block", "focus", "b1"],
			},
			{
				name: "captureBlock",
				stdout: "text",
				run: (c, s) => c.captureBlock("b1", undefined, s),
				args: ["capture", "-b", "b1", "--trim", "--unwrap"],
			},
			{
				name: "sendText",
				stdout: "",
				run: (c, s) => c.sendText("b1", "-hi", undefined, s),
				args: ["send", "-b", "b1", "--", "-hi"],
			},
			{
				name: "sendKeys",
				stdout: "",
				run: (c, s) => c.sendKeys("b1", ["Enter"], undefined, s),
				args: ["send-key", "-b", "b1", "--", "Enter"],
			},
			{
				name: "closeBlocks",
				stdout: "",
				run: (c, s) => c.closeBlocks(["b1", "b2"], undefined, undefined, s),
				args: ["block", "close", "b1", "b2"],
			},
			{
				name: "queryBlockProcess",
				stdout: "{}",
				run: (c, s) => c.queryBlockProcess("b1", undefined, s),
				args: ["block", "call", "-b", "b1", "process"],
			},
			{
				name: "queryBlockPorts",
				stdout: "{}",
				run: (c, s) => c.queryBlockPorts("b1", undefined, s),
				args: ["block", "call", "-b", "b1", "ports"],
			},
			{
				name: "queryServerStatus",
				stdout: status,
				run: (c, s) => c.queryServerStatus(undefined, s),
				args: ["server", "status", "--json"],
			},
			{
				name: "waitBlock",
				stdout: JSON.stringify({ exit_code: 0 }),
				run: (c, s) => c.waitBlock("s1", "b1", { timeoutSeconds: 3, ...(s ?? {}) }),
				args: ["wait", "-s", "s1", "b1", "--for", "3s", "--json"],
			},
		];
		for (const tc of cases) {
			const scopedProc = okProc(tc.stdout);
			await tc.run(createRexClient({ processPort: scopedProc }), scope);
			expect([tc.name, scopedProc.calls[0]?.args]).toEqual([tc.name, ["-S", "studio", ...tc.args]]);

			const localProc = okProc(tc.stdout);
			await tc.run(createRexClient({ processPort: localProc }));
			expect([tc.name, localProc.calls[0]?.args]).toEqual([tc.name, tc.args]);
		}
	});

	test("queryBlockProgramStatus scopes the api call", async () => {
		const proc = okProc(JSON.stringify({ records: [] }));
		await createRexClient({ processPort: proc }).queryBlockProgramStatus("s1", "b1", undefined, scope);
		expect(proc.calls[0]?.args.slice(0, 4)).toEqual([
			"-S",
			"studio",
			"api",
			"call",
		]);
	});

	test("invalid hosts are refused without running rex", async () => {
		const proc = okProc();
		const client = createRexClient({ processPort: proc });
		const bad = { server: "-evil" };
		const results = await Promise.all([
			client.listSessions(undefined, bad),
			client.inspectSession("s1", undefined, bad),
			client.listBlocks("s1", undefined, bad),
			client.focusBlock("b1", undefined, bad),
			client.captureBlock("b1", undefined, bad),
			client.sendText("b1", "x", undefined, bad),
			client.sendKeys("b1", ["Enter"], undefined, bad),
			client.closeBlocks(["b1"], undefined, undefined, bad),
			client.queryBlockProcess("b1", undefined, bad),
			client.queryBlockPorts("b1", undefined, bad),
			client.queryBlockProgramStatus("s1", "b1", undefined, bad),
			client.queryServerStatus(undefined, bad),
			client.waitBlock("s1", "b1", bad),
			client.createSession("x", bad),
			client.spawnBlock({
				sessionId: "s1",
				command: ["sh"],
				cwd: "/tmp",
				label: "x",
				placement: "window",
				server: "-evil",
			}),
		]);
		for (const r of results) expect(r).toEqual({ ok: false, error: "invalid_rex_host" });
		expect(proc.calls).toHaveLength(0);
	});

	test("subscribeSessionEvents scopes the event stream and fails closed on invalid hosts", () => {
		const proc = okProc();
		const client = createRexClient({ processPort: proc });
		client.subscribeSessionEvents("s1", scope);
		client.subscribeSessionEvents("s1");
		expect(proc.eventStreams[0]?.args).toEqual(["-S", "studio", "events", "-s", "s1", "--json"]);
		expect(proc.eventStreams[1]?.args).toEqual(["events", "-s", "s1", "--json"]);

		let closeError: string | undefined;
		client.subscribeSessionEvents("s1", { server: "--bad" }).onClose((_c, e) => {
			closeError = e;
		});
		expect(closeError).toBe("invalid_rex_host");
		expect(proc.eventStreams).toHaveLength(2);
	});
});

describe("spawnBlock host scoping", () => {
	const spawnJson = JSON.stringify({ block_ids: ["b9"] });
	const base = {
		sessionId: "s1",
		command: ["omp"],
		cwd: "/work",
		label: "w",
	} as const;

	test("remote window spawn omits -b and scopes with -S", async () => {
		const proc = okProc(spawnJson);
		const res = await createRexClient({ processPort: proc }).spawnBlock({
			...base,
			placement: "window",
			server: "gpu-box",
		});
		expect(res).toEqual({ ok: true, blockId: "b9", placement: "window" });
		const args = proc.calls[0]!.args;
		expect(args.slice(0, 5)).toEqual(["-S", "gpu-box", "run", "-s", "s1"]);
		expect(args).not.toContain("-b");
	});

	test("split without an anchor omits -b; with an anchor passes it", async () => {
		const noAnchor = okProc(spawnJson);
		await createRexClient({ processPort: noAnchor }).spawnBlock({
			...base,
			placement: "split-right",
			server: "gpu-box",
		});
		expect(noAnchor.calls[0]!.args.slice(0, 6)).toEqual([
			"-S",
			"gpu-box",
			"split",
			"-s",
			"s1",
			"--split=right",
		]);

		const anchored = okProc(spawnJson);
		await createRexClient({ processPort: anchored }).spawnBlock({
			...base,
			placement: "split-below",
			anchorBlockId: "b1",
		});
		expect(anchored.calls[0]!.args.slice(0, 6)).toEqual([
			"split",
			"-s",
			"s1",
			"-b",
			"b1",
			"--split=below",
		]);
	});

	test("omits --cwd when no working directory is given and passes it when set", async () => {
		const noCwd = okProc(spawnJson);
		const res = await createRexClient({ processPort: noCwd }).spawnBlock({
			sessionId: "s1",
			command: ["omp"],
			label: "w",
			placement: "window",
			server: "gpu-box",
		});
		expect(res).toEqual({ ok: true, blockId: "b9", placement: "window" });
		expect(noCwd.calls[0]!.args.some((arg) => arg === "-c" || arg.startsWith("--cwd"))).toBe(false);
		expect(noCwd.calls[0]!.args).toContain("--label=w");

		const withCwd = okProc(spawnJson);
		await createRexClient({ processPort: withCwd }).spawnBlock({
			...base,
			placement: "window",
			server: "gpu-box",
		});
		expect(withCwd.calls[0]!.args).toContain("--cwd=/work");
	});

	test("rejects control characters in the working directory without running rex", async () => {
		const badDirs = ["/work\nrm -rf /", "/work\rx", "/work\ty", "/work\x1b[2J", "/work\x7f", "/work\x85", "\x01/work"];
		for (const cwd of badDirs) {
			const proc = okProc(spawnJson);
			const res = await createRexClient({ processPort: proc }).spawnBlock({
				...base,
				cwd,
				placement: "window",
				server: "gpu-box",
			});
			expect({ cwd, res }).toEqual({ cwd, res: { ok: false, error: "invalid_cwd" } });
			expect(proc.calls).toHaveLength(0);
		}
	});

	test("accepts working directories with spaces and non-ASCII characters", async () => {
		const proc = okProc(spawnJson);
		const res = await createRexClient({ processPort: proc }).spawnBlock({
			...base,
			cwd: "/Users/me/my проект",
			placement: "window",
		});
		expect(res).toEqual({ ok: true, blockId: "b9", placement: "window" });
		expect(proc.calls[0]!.args).toContain("--cwd=/Users/me/my проект");
	});

	test("float follow-up float_block and focus calls stay scoped to the host", async () => {
		const proc = okProc(spawnJson);
		const res = await createRexClient({ processPort: proc }).spawnBlock({
			...base,
			placement: "float",
			focus: true,
			server: "gpu-box",
		});
		expect(res).toEqual({ ok: true, blockId: "b9", placement: "float" });
		expect(proc.calls).toHaveLength(3);
		expect(proc.calls[1]!.args.slice(0, 5)).toEqual([
			"-S",
			"gpu-box",
			"api",
			"call",
			"session.float_block",
		]);
		expect(proc.calls[2]!.args).toEqual(["-S", "gpu-box", "block", "focus", "b9"]);
	});

	test("rejects an invalid anchor block id but not an absent one", async () => {
		const proc = okProc(spawnJson);
		const client = createRexClient({ processPort: proc });
		expect(
			await client.spawnBlock({ ...base, placement: "split-right", anchorBlockId: "bad id" }),
		).toEqual({ ok: false, error: "invalid_rex_block" });
		expect(proc.calls).toHaveLength(0);
	});
});

describe("listHosts and checkHosts", () => {
	test("listHosts unwraps the nested wire shape and formats warnings", async () => {
		const proc = okProc(
			JSON.stringify({
				home: { label: "home", endpoint: "tcp://h:1", this_machine: false, reached: true },
				hosts: [
					{
						host: { id: "h1", label: "studio", endpoints: ["tcp://s:2", "tcp://s:3"], source: "cfg" },
						from: "home",
						held: false,
					},
					{ host: { id: "h2", label: "box", endpoints: ["tcp://b:1"] }, from: "this_machine", held: true },
					{ host: { id: "h3", label: "noep", endpoints: [] }, from: "home", held: false },
					{ label: "flat", endpoint: "tcp://f:1", source: "home" },
					{ host: { id: "h4", label: "" } },
					"junk",
				],
				warnings: [{ server: "studio", message: "stale" }, { message: "bare" }, "plain", { server: "x" }, 3],
			}),
		);
		const res = await createRexClient({ processPort: proc }).listHosts();
		expect(res).toEqual({
			ok: true,
			home: { label: "home", endpoint: "tcp://h:1", thisMachine: false, reached: true },
			hosts: [
				{ label: "studio", endpoint: "tcp://s:2", source: "cfg" },
				{ label: "box", endpoint: "tcp://b:1", source: "this_machine" },
				{ label: "noep", endpoint: "", source: "home" },
				{ label: "flat", endpoint: "tcp://f:1", source: "home" },
			],
			warnings: ["studio: stale", "bare", "plain"],
		});
		expect(proc.calls[0]?.args).toEqual(["hosts", "--json"]);
	});

	test("listHosts tolerates a missing home and reports bad JSON and CLI errors", async () => {
		expect(
			await createRexClient({ processPort: okProc(JSON.stringify({ hosts: [] })) }).listHosts(),
		).toEqual({ ok: true, home: null, hosts: [], warnings: [] });
		expect(await createRexClient({ processPort: okProc("nope") }).listHosts()).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
		const failing = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: "rex_exit_1" }),
		});
		expect(await createRexClient({ processPort: failing }).listHosts()).toEqual({
			ok: false,
			error: "rex_exit_1",
		});
	});

	test("checkHosts passes validated labels and parses results", async () => {
		const proc = okProc(
			JSON.stringify({
				hosts: [
					{ label: "studio", endpoint: "tcp://s:2", status: "reachable" },
					{ label: "box", status: "down", detail: "not rex" },
					{ status: "reachable" },
				],
			}),
		);
		const res = await createRexClient({ processPort: proc }).checkHosts(["studio", "box"]);
		expect(res).toEqual({
			ok: true,
			results: [
				{ label: "studio", endpoint: "tcp://s:2", status: "reachable" },
				{ label: "box", status: "down", detail: "not rex" },
			],
		});
		expect(proc.calls[0]?.args).toEqual(["hosts", "check", "--json", "--", "studio", "box"]);

		const all = okProc(JSON.stringify({ hosts: [] }));
		await createRexClient({ processPort: all }).checkHosts();
		expect(all.calls[0]?.args).toEqual(["hosts", "check", "--json"]);
	});

	test("checkHosts rejects invalid labels without running rex", async () => {
		const proc = okProc();
		expect(await createRexClient({ processPort: proc }).checkHosts(["ok", "--all"])).toEqual({
			ok: false,
			error: "invalid_rex_host",
		});
		expect(proc.calls).toHaveLength(0);
	});
});

describe("createSession", () => {
	const created = JSON.stringify({ session_id: "s7", label: "omp-remote" });

	test("creates a session on a host with a sanitized label", async () => {
		const proc = okProc(created);
		const res = await createRexClient({ processPort: proc }).createSession("--omp-remote\n", {
			server: "studio",
		});
		expect(res).toEqual({ ok: true, sessionId: "s7", label: "omp-remote" });
		expect(proc.calls[0]?.args).toEqual(["-S", "studio", "session", "new", "--json", "omp-remote"]);
	});

	test("omits the label when none is given", async () => {
		const proc = okProc(created);
		await createRexClient({ processPort: proc }).createSession();
		expect(proc.calls[0]?.args).toEqual(["session", "new", "--json"]);
	});

	test("rejects unusable labels and malformed responses", async () => {
		const proc = okProc(created);
		expect(await createRexClient({ processPort: proc }).createSession("  --  ")).toEqual({
			ok: false,
			error: "invalid_label",
		});
		expect(proc.calls).toHaveLength(0);
		expect(await createRexClient({ processPort: okProc("{}") }).createSession("x")).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
	});
});

describe("copyFiles", () => {
	test("to-host scopes with -S and sends a `:dest` operand with -r, -s and --", async () => {
		const proc = okProc("");
		const res = await createRexClient({ processPort: proc }).copyFiles({
			host: "web",
			direction: "to-host",
			source: "./site",
			destination: "/var/www/",
			recursive: true,
			sessionId: "s1",
		});
		expect(res).toEqual({ ok: true });
		expect(proc.calls[0]?.args).toEqual([
			"-S",
			"web",
			"cp",
			"-r",
			"-s",
			"s1",
			"--",
			"./site",
			":/var/www/",
		]);
	});

	test("from-host uses a `:source` operand and keeps option-like paths after --", async () => {
		const proc = okProc("");
		await createRexClient({ processPort: proc }).copyFiles({
			host: "web",
			direction: "from-host",
			source: "-weird.txt",
			destination: "-out",
		});
		expect(proc.calls[0]?.args).toEqual(["-S", "web", "cp", "--", ":-weird.txt", "-out"]);
	});

	test("accepts host:port server addresses and one-character host labels", async () => {
		for (const host of ["10.0.0.5:7777", "w"]) {
			const proc = okProc("");
			const res = await createRexClient({ processPort: proc }).copyFiles({
				host,
				direction: "to-host",
				source: "a",
				destination: "b",
			});
			expect(res).toEqual({ ok: true });
			expect(proc.calls[0]?.args).toEqual(["-S", host, "cp", "--", "a", ":b"]);
		}
	});

	test("rejects invalid inputs without running rex", async () => {
		const proc = okProc("");
		const client = createRexClient({ processPort: proc });
		const ok = {
			host: "web",
			direction: "to-host" as const,
			source: "a",
			destination: "b",
		};
		const cases: Array<[Parameters<typeof client.copyFiles>[0], string]> = [
			[{ ...ok, host: "-x" }, "invalid_rex_host"],
			[{ ...ok, source: "C:\\dir\\f" }, "invalid_local_path"],
			[{ ...ok, direction: "sideways" as never }, "invalid_direction"],
			[{ ...ok, source: "" }, "invalid_copy_path"],
			[{ ...ok, destination: "" }, "invalid_copy_path"],
			[{ ...ok, source: "a\0b" }, "invalid_copy_path"],
			[{ ...ok, destination: "a\nb" }, "invalid_copy_path"],
			[{ ...ok, sessionId: "bad id" }, "invalid_rex_session"],
			// local side would be read as a remote spec by rex cp
			[{ ...ok, source: ":secret" }, "invalid_local_path"],
			[{ ...ok, source: "other:file" }, "invalid_local_path"],
			[{ ...ok, direction: "from-host", destination: "other:dir" }, "invalid_local_path"],
		];
		for (const [opts, error] of cases) {
			expect(await client.copyFiles(opts)).toEqual({ ok: false, error });
		}
		expect(proc.calls).toHaveLength(0);
	});

	test("colons after a slash in the local path are fine", async () => {
		const proc = okProc("");
		const res = await createRexClient({ processPort: proc }).copyFiles({
			host: "web",
			direction: "to-host",
			source: "./a:b",
			destination: "x:y",
		});
		expect(res).toEqual({ ok: true });
		expect(proc.calls[0]?.args).toEqual(["-S", "web", "cp", "--", "./a:b", ":x:y"]);
	});

	test("propagates CLI failures", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: "rex_exit_1" }),
		});
		expect(
			await createRexClient({ processPort: proc }).copyFiles({
				host: "web",
				direction: "to-host",
				source: "a",
				destination: "b",
			}),
		).toEqual({ ok: false, error: "rex_exit_1" });
	});
});

describe("openTarget", () => {
	test("opens targets after a -- separator", async () => {
		const proc = okProc("");
		expect(
			await createRexClient({ processPort: proc }).openTarget(["http://127.0.0.1:3000", "-x"]),
		).toEqual({ ok: true });
		expect(proc.calls[0]?.args).toEqual(["open", "--", "http://127.0.0.1:3000", "-x"]);
	});

	test("reports an old CLI without `rex open` as unsupported", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: false,
				error: 'Command failed: rex open -- x\nError: unknown command "open" for "rex"',
			}),
		});
		expect(await createRexClient({ processPort: proc }).openTarget(["x"])).toEqual({
			ok: false,
			error: "unsupported_rex_open",
			unsupported: true,
		});
	});

	test("passes other failures through and rejects empty or control-char targets", async () => {
		const failing = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: "rex_exit_1" }),
		});
		expect(await createRexClient({ processPort: failing }).openTarget(["x"])).toEqual({
			ok: false,
			error: "rex_exit_1",
		});
		const proc = okProc("");
		const client = createRexClient({ processPort: proc });
		for (const targets of [[], [""], ["a\0b"], ["ok", "a\nb"]]) {
			expect(await client.openTarget(targets)).toEqual({
				ok: false,
				error: "invalid_open_target",
			});
		}
		expect(proc.calls).toHaveLength(0);
	});
});

describe("forwards", () => {
	test("listForwards builds scoped args and parses entries", async () => {
		const proc = okProc(
			JSON.stringify({
				forwards: [
					{
						block_id: "f1",
						session_id: "s1",
						state: "active",
						direction: "client -> server",
						listen: "127.0.0.1:8080",
						connect: "localhost:80",
					},
					{ block_id: "f2", state: "orphaned" },
					{ id: "f3", state: "active", target: "t:1" },
					{ state: "active" },
				],
			}),
		);
		const res = await createRexClient({ processPort: proc }).listForwards({
			server: "studio",
			sessionId: "s1",
			all: true,
		});
		expect(res).toEqual({
			ok: true,
			forwards: [
				{
					id: "f1",
					sessionId: "s1",
					state: "active",
					direction: "client -> server",
					listen: "127.0.0.1:8080",
					target: "localhost:80",
				},
				{ id: "f2", state: "orphaned" },
				{ id: "f3", state: "active", target: "t:1" },
			],
		});
		expect(proc.calls[0]?.args).toEqual([
			"-S",
			"studio",
			"forward",
			"ls",
			"-s",
			"s1",
			"-A",
			"--json",
			"--short=false",
		]);
	});

	test("listForwards defaults to unscoped args and validates inputs", async () => {
		const proc = okProc(JSON.stringify({ forwards: [] }));
		const client = createRexClient({ processPort: proc });
		expect(await client.listForwards()).toEqual({ ok: true, forwards: [] });
		expect(proc.calls[0]?.args).toEqual(["forward", "ls", "--json", "--short=false"]);
		expect(await client.listForwards({ server: "-x" })).toEqual({
			ok: false,
			error: "invalid_rex_host",
		});
		expect(await client.listForwards({ sessionId: "bad id" })).toEqual({
			ok: false,
			error: "invalid_rex_session",
		});
		expect(proc.calls).toHaveLength(1);
		expect(await createRexClient({ processPort: okProc("[]") }).listForwards()).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
	});

	test("closeForwards builds close args for ids, --all and --orphaned", async () => {
		const proc = okProc("");
		const client = createRexClient({ processPort: proc });
		expect(
			await client.closeForwards({ server: "studio", sessionId: "s1", ids: ["f1", "f2"] }),
		).toEqual({ ok: true });
		expect(await client.closeForwards({ all: true })).toEqual({ ok: true });
		expect(await client.closeForwards({ sessionId: "s1", orphaned: true })).toEqual({ ok: true });
		expect(proc.calls.map((c) => c.args)).toEqual([
			["-S", "studio", "forward", "close", "-s", "s1", "--", "f1", "f2"],
			["forward", "close", "--all"],
			["forward", "close", "-s", "s1", "--orphaned"],
		]);
	});

	test("closeForwards rejects invalid or ambiguous requests without running rex", async () => {
		const proc = okProc("");
		const client = createRexClient({ processPort: proc });
		expect(await client.closeForwards({ server: "-x", all: true })).toEqual({
			ok: false,
			error: "invalid_rex_host",
		});
		expect(await client.closeForwards({ ids: ["--all"] })).toEqual({
			ok: false,
			error: "invalid_forward_id",
		});
		expect(await client.closeForwards({ all: true, orphaned: true })).toEqual({
			ok: false,
			error: "invalid_input",
		});
		expect(await client.closeForwards({})).toEqual({ ok: false, error: "invalid_input" });
		expect(await client.closeForwards({ sessionId: "bad id", all: true })).toEqual({
			ok: false,
			error: "invalid_rex_session",
		});
		expect(proc.calls).toHaveLength(0);
	});

	test("spawnForward streams `rex [-S host] forward ...` and refuses invalid hosts", () => {
		const proc = okProc();
		const client = createRexClient({ processPort: proc });
		const local = client.spawnForward(["new", "-L", "8080:localhost:80"]);
		const remote = client.spawnForward(["open", "3000"], { server: "studio" });
		expect(local.ok).toBe(true);
		expect(remote.ok).toBe(true);
		expect(proc.eventStreams[0]?.args).toEqual(["forward", "new", "-L", "8080:localhost:80"]);
		expect(proc.eventStreams[1]?.args).toEqual(["-S", "studio", "forward", "open", "3000"]);
		expect(proc.eventStreams[1]?.bin).toBe("rex");
		expect(client.spawnForward(["new"], { server: "-x" })).toEqual({
			ok: false,
			error: "invalid_rex_host",
		});
		expect(proc.eventStreams).toHaveLength(2);
	});
});

describe("parseSessionEventLine terminal events", () => {
	test("pwd_changed carries the raw pwd and the optional owner", () => {
		expect(parseSessionEventLine(blockEventLine("b1", "pwd_changed", { pwd: "file:///tmp/x" }))).toEqual({
			kind: "pwd_changed",
			blockId: "b1",
			pwd: "file:///tmp/x",
		});
		expect(
			parseSessionEventLine(
				blockEventLine("b1", "pwd_changed", { pwd: "/srv", owner: { pid: 7, name: "zsh" } }),
			),
		).toEqual({ kind: "pwd_changed", blockId: "b1", pwd: "/srv", owner: { pid: 7, name: "zsh" } });
	});

	test("pwd_changed and title_changed without a string value are ignored", () => {
		expect(parseSessionEventLine(blockEventLine("b1", "pwd_changed", { pwd: 3 }))).toEqual({ kind: "other" });
		expect(parseSessionEventLine(blockEventLine("b1", "pwd_changed", {}))).toEqual({ kind: "other" });
		expect(parseSessionEventLine(blockEventLine("b1", "title_changed", { title: null }))).toEqual({
			kind: "other",
		});
	});

	test("title_changed carries the title and owner, and keeps an empty title (it clears)", () => {
		expect(
			parseSessionEventLine(
				blockEventLine("b1", "title_changed", { title: "vim", owner: { pid: 9, name: "vim" } }),
			),
		).toEqual({ kind: "title_changed", blockId: "b1", title: "vim", owner: { pid: 9, name: "vim" } });
		expect(parseSessionEventLine(blockEventLine("b1", "title_changed", { title: "" }))).toEqual({
			kind: "title_changed",
			blockId: "b1",
			title: "",
		});
	});

	test("a malformed owner is dropped rather than failing the event", () => {
		expect(
			parseSessionEventLine(
				blockEventLine("b1", "title_changed", { title: "t", owner: { pid: "x", name: 1 } }),
			),
		).toEqual({ kind: "title_changed", blockId: "b1", title: "t" });
	});

	test("progress_report accepts every known state and only in-range finite percentages", () => {
		for (const state of ["set", "indeterminate", "pause", "error", "remove"] as const) {
			expect(parseSessionEventLine(blockEventLine("b1", "progress_report", { state }))).toEqual({
				kind: "progress_report",
				blockId: "b1",
				progress: { state },
			});
		}
		const withPct = (progress: unknown) =>
			parseSessionEventLine(blockEventLine("b1", "progress_report", { state: "set", progress }));
		expect(withPct(42)).toEqual({
			kind: "progress_report",
			blockId: "b1",
			progress: { state: "set", progress: 42 },
		});
		expect(withPct(0)).toMatchObject({ progress: { progress: 0 } });
		expect(withPct(100)).toMatchObject({ progress: { progress: 100 } });
		for (const bad of [-1, 101, "50", null, Number.NaN]) {
			expect(withPct(bad)).toEqual({ kind: "progress_report", blockId: "b1", progress: { state: "set" } });
		}
	});

	test("progress_report with an unknown or missing state is ignored", () => {
		expect(parseSessionEventLine(blockEventLine("b1", "progress_report", { state: "weird" }))).toEqual({
			kind: "other",
		});
		expect(parseSessionEventLine(blockEventLine("b1", "progress_report", { progress: 5 }))).toEqual({
			kind: "other",
		});
	});

	test("bell needs no payload", () => {
		expect(parseSessionEventLine(blockEventLine("b1", "bell", {}))).toEqual({ kind: "bell", blockId: "b1" });
	});

	test("desktop_notification defaults the missing side and rejects when neither is a string", () => {
		expect(
			parseSessionEventLine(blockEventLine("b1", "desktop_notification", { title: "T", body: "B" })),
		).toEqual({ kind: "desktop_notification", blockId: "b1", title: "T", body: "B" });
		expect(parseSessionEventLine(blockEventLine("b1", "desktop_notification", { title: "T" }))).toEqual({
			kind: "desktop_notification",
			blockId: "b1",
			title: "T",
			body: "",
		});
		expect(parseSessionEventLine(blockEventLine("b1", "desktop_notification", { body: "B" }))).toEqual({
			kind: "desktop_notification",
			blockId: "b1",
			title: "",
			body: "B",
		});
		expect(parseSessionEventLine(blockEventLine("b1", "desktop_notification", { title: 1, body: 2 }))).toEqual({
			kind: "other",
		});
		expect(parseSessionEventLine(blockEventLine("b1", "desktop_notification", {}))).toEqual({ kind: "other" });
	});

	test("events from other creators never become terminal events", () => {
		const line = sessionEventLine({
			type: "block_event",
			payload: { creator_name: "com.example.other", block_id: "b1", name: "bell", payload: {} },
		});
		expect(parseSessionEventLine(line)).toEqual({ kind: "other" });
	});
});

describe("parseSessionEventLine client lifecycle events", () => {
	const names = [
		"client_attached",
		"client_detached",
		"client_connected",
		"client_disconnected",
		"client_connection_changed",
	];

	test("each lifecycle event inside a session_event means the client list changed", () => {
		for (const type of names) {
			expect(parseSessionEventLine(sessionEventLine({ type, payload: { client_id: "c1" } }))).toEqual({
				kind: "clients_changed",
			});
		}
	});

	test("each lifecycle event delivered at the top level means the client list changed", () => {
		for (const type of names) {
			expect(parseSessionEventLine(JSON.stringify({ type, payload: { client_id: "c1" } }))).toEqual({
				kind: "clients_changed",
			});
		}
	});

	test("unrelated top-level types and lookalike names stay ignored", () => {
		expect(parseSessionEventLine(JSON.stringify({ type: "client_unknown", payload: {} }))).toBeNull();
		expect(parseSessionEventLine(sessionEventLine({ type: "client_attached_x", payload: {} }))).toEqual({
			kind: "other",
		});
	});
});

describe("normalizeTerminalPwd", () => {
	test("plain absolute paths pass through unchanged", () => {
		expect(normalizeTerminalPwd("/Users/ada/src")).toBe("/Users/ada/src");
		expect(normalizeTerminalPwd("C:\\Users\\ada")).toBe("C:\\Users\\ada");
		expect(normalizeTerminalPwd("relative dir/with space")).toBe("relative dir/with space");
	});

	test("file URLs are decoded to filesystem paths", () => {
		expect(normalizeTerminalPwd("file:///Users/ada/src")).toBe("/Users/ada/src");
		expect(normalizeTerminalPwd("file://studio.local/Users/ada/My%20Project")).toBe(
			"/Users/ada/My Project",
		);
		expect(normalizeTerminalPwd("file:///tmp/caf%C3%A9")).toBe("/tmp/café");
		expect(normalizeTerminalPwd("file:///tmp/100%25")).toBe("/tmp/100%");
	});

	test("Windows drive file URLs lose the leading slash", () => {
		expect(normalizeTerminalPwd("file:///C:/Users/ada")).toBe("C:/Users/ada");
		expect(normalizeTerminalPwd("file:///c:/Users/My%20Dir")).toBe("c:/Users/My Dir");
	});

	test("empty, control-character, and bad-escape values are rejected", () => {
		expect(normalizeTerminalPwd("")).toBeNull();
		expect(normalizeTerminalPwd("/tmp/a\nb")).toBeNull();
		expect(normalizeTerminalPwd("/tmp/a\u001b[31m")).toBeNull();
		expect(normalizeTerminalPwd("/tmp/a\u0085b")).toBeNull();
		expect(normalizeTerminalPwd("/tmp/a\u007fb")).toBeNull();
		expect(normalizeTerminalPwd("file:///tmp/a%0Ab")).toBeNull();
		expect(normalizeTerminalPwd("file:///tmp/a%1bb")).toBeNull();
		expect(normalizeTerminalPwd("file:///tmp/%E0%A4%A")).toBeNull();
		expect(normalizeTerminalPwd("file://host/")).toBe("/");
	});

	test("a report longer than the bound is rejected, one at the bound is kept", () => {
		expect(normalizeTerminalPwd(`/${"x".repeat(MAX_TERMINAL_PWD_CHARS)}`)).toBeNull();
		expect(normalizeTerminalPwd(`file:///${"x".repeat(MAX_TERMINAL_PWD_CHARS)}`)).toBeNull();
		const atBound = `/${"x".repeat(MAX_TERMINAL_PWD_CHARS - 1)}`;
		expect(normalizeTerminalPwd(atBound)).toBe(atBound);
	});

	test("a malformed file URL is rejected", () => {
		expect(normalizeTerminalPwd("file://[bad")).toBeNull();
		expect(normalizeTerminalPwd("file:///tmp/a?x=1")).toBeNull();
		expect(normalizeTerminalPwd("file:///tmp/a#frag")).toBeNull();
		expect(normalizeTerminalPwd("file:///tmp/a%3Fb%23c")).toBe("/tmp/a?b#c");
	});
});

describe("queryBlockProgramStatus records", () => {
	const query = (records: unknown) =>
		createRexClient({ processPort: okProc(JSON.stringify({ records })) }).queryBlockProgramStatus("s1", "b1");

	test("returns the root and every child record in server order", async () => {
		const res = await query([
			{ id: "", state: "working", title: "root" },
			{ id: "lint", state: "done", app: "eslint" },
			{ id: "test", state: "blocked", title: "needs input" },
		]);
		expect(res).toEqual({
			ok: true,
			root: { state: "working", title: "root" },
			children: [
				{ state: "done", id: "lint", app: "eslint" },
				{ state: "blocked", id: "test", title: "needs input" },
			],
		});
	});

	test("a pane with only child records has no root", async () => {
		const res = await query([{ id: "c1", state: "working" }]);
		expect(res).toEqual({ ok: true, root: null, children: [{ state: "working", id: "c1" }] });
	});

	test("a pane with only a root has no children", async () => {
		expect(await query([{ state: "idle" }])).toEqual({ ok: true, root: { state: "idle" }, children: [] });
		expect(await query([])).toEqual({ ok: true, root: null, children: [] });
	});

	test("unparseable records are skipped and the first root wins", async () => {
		const res = await query([
			"junk",
			{ id: "c1" },
			{ state: "working", title: "first" },
			{ state: "error", title: "second" },
			{ id: "c2", state: "done" },
		]);
		expect(res).toEqual({
			ok: true,
			root: { state: "working", title: "first" },
			children: [{ state: "done", id: "c2" }],
		});
	});
});

describe("listClients", () => {
	const payload = JSON.stringify({
		clients: [
			{
				client_id: "c1",
				session_ids: ["s1"],
				info: { kind: "app", platform: "macos", label: "Ada" },
			},
		],
	});

	test("lists clients for one session, optionally scoped to a server", async () => {
		const proc = okProc(payload);
		const client = createRexClient({ processPort: proc });
		const local = await client.listClients({ sessionId: "s1" });
		expect(local).toEqual({
			ok: true,
			clients: [
				{
					clientId: "c1",
					connectionState: "connected",
					sessionIds: ["s1"],
					info: { kind: "app", platform: "macos", label: "Ada" },
				},
			],
		});
		await client.listClients({ sessionId: "s1", server: "studio" });
		await client.listClients();
		await client.listClients({ server: "studio" });
		expect(proc.calls.map((c) => c.args)).toEqual([
			["client", "ls", "-s", "s1", "--json"],
			["-S", "studio", "client", "ls", "-s", "s1", "--json"],
			["client", "ls", "--json"],
			["-S", "studio", "client", "ls", "--json"],
		]);
	});

	test("refuses invalid sessions and hosts without running rex", async () => {
		const proc = okProc(payload);
		const client = createRexClient({ processPort: proc });
		expect(await client.listClients({ sessionId: "--bad" })).toEqual({
			ok: false,
			error: "invalid_rex_session",
		});
		expect(await client.listClients({ sessionId: "s1", server: "-evil" })).toEqual({
			ok: false,
			error: "invalid_rex_host",
		});
		expect(proc.calls).toHaveLength(0);
	});

	test("reports rex failures and malformed output as errors", async () => {
		const failing = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: 'unknown command "client"' }),
		});
		expect(await createRexClient({ processPort: failing }).listClients()).toEqual({
			ok: false,
			error: 'unknown command "client"',
		});
		expect(await createRexClient({ processPort: okProc("not json") }).listClients()).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
		expect(await createRexClient({ processPort: okProc("{}") }).listClients()).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
	});

	test("an empty client list (clients: null) is a successful empty result", async () => {
		expect(
			await createRexClient({ processPort: okProc(JSON.stringify({ clients: null })) }).listClients(),
		).toEqual({ ok: true, clients: [] });
	});
});

describe("Rex layout API", () => {
	const scope = { server: "studio" };

	test("zoomBlock sends the zoom payload and parses the result", async () => {
		const proc = okProc(JSON.stringify({ block_id: "b1", zoomed: true, revision: 4 }));
		const res = await createRexClient({ processPort: proc }).zoomBlock("s1", "b1");
		expect(res).toEqual({ ok: true, blockId: "b1", zoomed: true });
		expect(proc.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.zoom_block"]);
		expect(JSON.parse(proc.calls[0]!.args[3]!)).toEqual({ session_id: "s1", block_id: "b1" });
	});

	test("zoomBlock forwards an explicit zoom value, including false", async () => {
		for (const zoom of [true, false]) {
			const proc = okProc(JSON.stringify({ block_id: "b1", zoomed: zoom }));
			const res = await createRexClient({ processPort: proc }).zoomBlock("s1", "b1", zoom);
			expect(res).toEqual({ ok: true, blockId: "b1", zoomed: zoom });
			expect(JSON.parse(proc.calls[0]!.args[3]!)).toEqual({
				session_id: "s1",
				block_id: "b1",
				zoom,
			});
		}
	});

	test("zoomBlock rejects malformed replies", async () => {
		for (const stdout of [
			"not json",
			"{}",
			JSON.stringify({ block_id: "b1" }),
			JSON.stringify({ zoomed: true }),
			JSON.stringify({ block_id: 1, zoomed: true }),
			JSON.stringify({ block_id: "b1", zoomed: "yes" }),
			JSON.stringify({ block_id: "", zoomed: true }),
			JSON.stringify({ block_id: "-b1", zoomed: true }),
			JSON.stringify({ block_id: "b 1", zoomed: true }),
			JSON.stringify({ block_id: "b\n1", zoomed: true }),
			JSON.stringify({ block_id: "b".repeat(129), zoomed: true }),
		]) {
			const res = await createRexClient({ processPort: okProc(stdout) }).zoomBlock("s1", "b1");
			expect([stdout, res]).toEqual([stdout, { ok: false, error: "invalid_rex_json" }]);
		}
	});

	test("resizePane sends snake_case payload", async () => {
		const proc = okProc();
		const res = await createRexClient({ processPort: proc }).resizePane("s1", {
			direction: "vertical",
			beforeBlockId: "b1",
			afterBlockId: "b2",
			ratio: 0.3,
		});
		expect(res).toEqual({ ok: true });
		expect(proc.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.resize_pane"]);
		expect(JSON.parse(proc.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			direction: "vertical",
			before_block_id: "b1",
			after_block_id: "b2",
			ratio: 0.3,
		});
	});

	test("resizePane validates arguments without running rex", async () => {
		const proc = okProc();
		const client = createRexClient({ processPort: proc });
		const ok = { direction: "horizontal", beforeBlockId: "b1", afterBlockId: "b2", ratio: 0.5 } as const;
		expect(await client.resizePane("bad id", ok)).toEqual({ ok: false, error: "invalid_rex_session" });
		expect(await client.resizePane("s1", { ...ok, beforeBlockId: "-x" })).toEqual({
			ok: false,
			error: "invalid_rex_block",
		});
		expect(await client.resizePane("s1", { ...ok, afterBlockId: "" })).toEqual({
			ok: false,
			error: "invalid_rex_block",
		});
		expect(await client.resizePane("s1", { ...ok, afterBlockId: "b1" })).toEqual({
			ok: false,
			error: "invalid_layout_args",
		});
		expect(await client.resizePane("s1", { ...ok, direction: "diagonal" as never })).toEqual({
			ok: false,
			error: "invalid_layout_args",
		});
		for (const ratio of [0, 1, -0.2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(await client.resizePane("s1", { ...ok, ratio })).toEqual({
				ok: false,
				error: "invalid_layout_args",
			});
		}
		expect(proc.calls).toHaveLength(0);
	});

	test("floatBlock defaults bounds and parses layer_id", async () => {
		const proc = okProc(JSON.stringify({ layer_id: "layer:1" }));
		const res = await createRexClient({ processPort: proc }).floatBlock("s1", "b1");
		expect(res).toEqual({ ok: true, layerId: "layer:1" });
		expect(proc.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.float_block"]);
		expect(JSON.parse(proc.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			block_id: "b1",
			bounds: [0.15, 0.12, 0.7, 0.7],
		});
	});

	test("floatBlock forwards explicit bounds and validates them", async () => {
		const proc = okProc(JSON.stringify({ layer_id: "layer:2" }));
		const client = createRexClient({ processPort: proc });
		expect(await client.floatBlock("s1", "b1", [0.1, 0.2, 0.5, 0.6])).toEqual({
			ok: true,
			layerId: "layer:2",
		});
		expect(JSON.parse(proc.calls[0]!.args[3]!).bounds).toEqual([0.1, 0.2, 0.5, 0.6]);

		const bad: unknown[] = [
			[0.1, 0.2, 0, 0.5],
			[0.1, 0.2, 0.5, -1],
			[0.1, 0.2, Number.NaN, 0.5],
			[Number.POSITIVE_INFINITY, 0.2, 0.5, 0.5],
			[0.1, 0.2, 0.5],
			[0.1, 0.2, 0.5, 0.5, 0.5],
			"0.1,0.2,0.5,0.5",
		];
		for (const bounds of bad) {
			expect(await client.floatBlock("s1", "b1", bounds as never)).toEqual({
				ok: false,
				error: "invalid_layout_args",
			});
		}
		expect(await client.floatBlock("", "b1")).toEqual({ ok: false, error: "invalid_rex_session" });
		expect(await client.floatBlock("s1", "-b")).toEqual({ ok: false, error: "invalid_rex_block" });
		expect(proc.calls).toHaveLength(1);
	});

	test("floatBlock rejects replies without a layer_id", async () => {
		for (const stdout of ["not json", "{}", JSON.stringify({ layer_id: 3 }), JSON.stringify({ layer_id: "" })]) {
			expect(
				await createRexClient({ processPort: okProc(stdout) }).floatBlock("s1", "b1"),
			).toEqual({ ok: false, error: "invalid_rex_json" });
		}
	});

	test("moveBlock sends only the options it was given", async () => {
		const minimal = okProc();
		expect(
			await createRexClient({ processPort: minimal }).moveBlock("s1", {
				blockId: "b1",
				anchorBlockId: "b2",
			}),
		).toEqual({ ok: true });
		expect(minimal.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.move_block"]);
		expect(JSON.parse(minimal.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			block_id: "b1",
			anchor_block_id: "b2",
		});

		const full = okProc();
		await createRexClient({ processPort: full }).moveBlock("s1", {
			blockId: "b1",
			anchorBlockId: "b2",
			direction: "vertical",
			side: "before",
			ratio: 0.25,
		});
		expect(JSON.parse(full.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			block_id: "b1",
			anchor_block_id: "b2",
			direction: "vertical",
			side: "before",
			ratio: 0.25,
		});
	});

	test("moveBlock validates arguments without running rex", async () => {
		const proc = okProc();
		const client = createRexClient({ processPort: proc });
		const base = { blockId: "b1", anchorBlockId: "b2" };
		expect(await client.moveBlock("-s", base)).toEqual({ ok: false, error: "invalid_rex_session" });
		expect(await client.moveBlock("s1", { ...base, blockId: "" })).toEqual({
			ok: false,
			error: "invalid_rex_block",
		});
		expect(await client.moveBlock("s1", { ...base, anchorBlockId: "a b" })).toEqual({
			ok: false,
			error: "invalid_rex_block",
		});
		expect(await client.moveBlock("s1", { ...base, anchorBlockId: "b1" })).toEqual({
			ok: false,
			error: "invalid_layout_args",
		});
		expect(await client.moveBlock("s1", { ...base, direction: "up" as never })).toEqual({
			ok: false,
			error: "invalid_layout_args",
		});
		expect(await client.moveBlock("s1", { ...base, side: "left" as never })).toEqual({
			ok: false,
			error: "invalid_layout_args",
		});
		for (const ratio of [0, 1, 2, Number.NaN]) {
			expect(await client.moveBlock("s1", { ...base, ratio })).toEqual({
				ok: false,
				error: "invalid_layout_args",
			});
		}
		expect(proc.calls).toHaveLength(0);
	});

	test("swapBlocks and detachBlock send snake_case payloads and validate IDs", async () => {
		const swap = okProc();
		const client = createRexClient({ processPort: swap });
		expect(await client.swapBlocks("s1", "b1", "b2")).toEqual({ ok: true });
		expect(swap.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.swap_blocks"]);
		expect(JSON.parse(swap.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			block_id: "b1",
			other_block_id: "b2",
		});
		expect(await client.swapBlocks("s1", "b1", "b1")).toEqual({
			ok: false,
			error: "invalid_layout_args",
		});
		expect(await client.swapBlocks("s1", "b1", "-x")).toEqual({ ok: false, error: "invalid_rex_block" });
		expect(await client.swapBlocks("", "b1", "b2")).toEqual({ ok: false, error: "invalid_rex_session" });
		expect(swap.calls).toHaveLength(1);

		const detach = okProc();
		const dclient = createRexClient({ processPort: detach });
		expect(await dclient.detachBlock("s1", "b1")).toEqual({ ok: true });
		expect(detach.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.detach_block"]);
		expect(JSON.parse(detach.calls[0]!.args[3]!)).toEqual({ session_id: "s1", block_id: "b1" });
		expect(await dclient.detachBlock("s1", "")).toEqual({ ok: false, error: "invalid_rex_block" });
		expect(await dclient.detachBlock("bad id", "b1")).toEqual({
			ok: false,
			error: "invalid_rex_session",
		});
		expect(detach.calls).toHaveLength(1);
	});

	const layout: RexLayoutNode = {
		split: {
			direction: "horizontal",
			ratio: 0.6,
			before: { block: { flavor: "com.superlogical.terminal.shell", label: "api" } },
			after: {
				block: { flavor: "com.superlogical.terminal.shell", options: { cwd: "/repo" } },
			},
		},
	};

	test("createWindowLayout sends the layout with the spawn timeout and parses block ids", async () => {
		const proc = okProc(JSON.stringify({ window_id: "w1", block_ids: ["b1", "b2"], revision: 9 }));
		const res = await createRexClient({ processPort: proc }).createWindowLayout("s1", {
			windowLabel: "dev",
			focus: false,
			layout,
		});
		expect(res).toEqual({ ok: true, windowId: "w1", blockIds: ["b1", "b2"] });
		expect(proc.calls[0]?.args.slice(0, 3)).toEqual(["api", "call", "session.new_window"]);
		expect(proc.calls[0]?.timeoutMs).toBe(5000);
		expect(JSON.parse(proc.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			window_label: "dev",
			focus: false,
			layout,
		});
	});

	test("createWindowLayout omits optional fields that were not given", async () => {
		const proc = okProc(JSON.stringify({ window_id: "w1", block_ids: ["b1"] }));
		await createRexClient({ processPort: proc }).createWindowLayout("s1", {
			layout: { block: { flavor: "com.superlogical.terminal.shell" } },
		});
		expect(JSON.parse(proc.calls[0]!.args[3]!)).toEqual({
			session_id: "s1",
			layout: { block: { flavor: "com.superlogical.terminal.shell" } },
		});
	});

	test("createWindowLayout validates the session and window label", async () => {
		const proc = okProc();
		const client = createRexClient({ processPort: proc });
		expect(await client.createWindowLayout("-s", { layout })).toEqual({
			ok: false,
			error: "invalid_rex_session",
		});
		for (const windowLabel of ["", "a\nb", "a\u0000b", "x".repeat(129)]) {
			expect(await client.createWindowLayout("s1", { windowLabel, layout })).toEqual({
				ok: false,
				error: "invalid_label",
			});
		}
		expect(proc.calls).toHaveLength(0);

		const edge = okProc(JSON.stringify({ window_id: "w1", block_ids: ["b1"] }));
		const res = await createRexClient({ processPort: edge }).createWindowLayout("s1", {
			windowLabel: "x".repeat(128),
			layout,
		});
		expect(res.ok).toBe(true);
	});

	test("createWindowLayout rejects malformed replies", async () => {
		for (const reply of [
			"not json",
			"{}",
			{ window_id: "w1" },
			{ window_id: "w1", block_ids: [] },
			{ window_id: "w1", block_ids: null },
			{ window_id: "w1", block_ids: ["b1", null] },
			{ window_id: "w1", block_ids: ["b1", ""] },
			{ window_id: "w1", block_ids: ["b1", 2] },
			{ window_id: 7, block_ids: ["b1"] },
			{ window_id: "", block_ids: ["b1"] },
			{ window_id: "-w1", block_ids: ["b1"] },
			{ window_id: "w 1", block_ids: ["b1"] },
			{ window_id: "w1\nx", block_ids: ["b1"] },
			{ window_id: "w1", block_ids: ["b1", "-b2"] },
			{ window_id: "w1", block_ids: ["b 2"] },
			{ window_id: "w1", block_ids: ["b1\u0000"] },
			{ window_id: "w1", block_ids: ["b".repeat(129)] },
			{ block_ids: ["b1"] },
		]) {
			const stdout = typeof reply === "string" ? reply : JSON.stringify(reply);
			const res = await createRexClient({ processPort: okProc(stdout) }).createWindowLayout("s1", {
				layout,
			});
			expect([stdout, res]).toEqual([stdout, { ok: false, error: "invalid_rex_json" }]);
		}
	});

	test("createWindowLayout accepts the ID shapes Rex really hands out", async () => {
		const stdout = JSON.stringify({
			window_id: "window:01a2-win001",
			block_ids: ["block:01a23398-93af-7eb1-ab9c-538faaaecde3", "block:01a2-b00002"],
		});
		expect(await createRexClient({ processPort: okProc(stdout) }).createWindowLayout("s1", { layout })).toEqual({
			ok: true,
			windowId: "window:01a2-win001",
			blockIds: ["block:01a23398-93af-7eb1-ab9c-538faaaecde3", "block:01a2-b00002"],
		});
	});

	test("every layout method prepends -S <server> when scoped and refuses invalid hosts", async () => {
		const cases: Array<{
			name: string;
			stdout: string;
			run: (c: ReturnType<typeof createRexClient>, s?: { server: string }) => Promise<unknown>;
		}> = [
			{
				name: "zoomBlock",
				stdout: JSON.stringify({ block_id: "b1", zoomed: true }),
				run: (c, s) => c.zoomBlock("s1", "b1", undefined, undefined, s),
			},
			{
				name: "resizePane",
				stdout: "{}",
				run: (c, s) =>
					c.resizePane(
						"s1",
						{ direction: "horizontal", beforeBlockId: "b1", afterBlockId: "b2", ratio: 0.5 },
						undefined,
						s,
					),
			},
			{
				name: "floatBlock",
				stdout: JSON.stringify({ layer_id: "l1" }),
				run: (c, s) => c.floatBlock("s1", "b1", undefined, undefined, s),
			},
			{
				name: "moveBlock",
				stdout: "{}",
				run: (c, s) => c.moveBlock("s1", { blockId: "b1", anchorBlockId: "b2" }, undefined, s),
			},
			{ name: "swapBlocks", stdout: "{}", run: (c, s) => c.swapBlocks("s1", "b1", "b2", undefined, s) },
			{ name: "detachBlock", stdout: "{}", run: (c, s) => c.detachBlock("s1", "b1", undefined, s) },
			{
				name: "createWindowLayout",
				stdout: JSON.stringify({ window_id: "w1", block_ids: ["b1"] }),
				run: (c, s) => c.createWindowLayout("s1", { layout }, undefined, s),
			},
		];
		for (const tc of cases) {
			const scoped = okProc(tc.stdout);
			await tc.run(createRexClient({ processPort: scoped }), scope);
			expect([tc.name, scoped.calls[0]?.args.slice(0, 4)]).toEqual([
				tc.name,
				["-S", "studio", "api", "call"],
			]);

			const local = okProc(tc.stdout);
			await tc.run(createRexClient({ processPort: local }));
			expect([tc.name, local.calls[0]?.args.slice(0, 2)]).toEqual([tc.name, ["api", "call"]]);

			const refused = okProc(tc.stdout);
			expect([tc.name, await tc.run(createRexClient({ processPort: refused }), { server: "-evil" })]).toEqual(
				[tc.name, { ok: false, error: "invalid_rex_host" }],
			);
			expect(refused.calls).toHaveLength(0);
		}
	});

	test("rex failures surface as errors for every layout method", async () => {
		const failing = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: "block_not_found" }),
		});
		const client = createRexClient({ processPort: failing });
		const expected = { ok: false, error: "block_not_found" } as const;
		expect(await client.zoomBlock("s1", "b1")).toEqual(expected);
		expect(
			await client.resizePane("s1", {
				direction: "horizontal",
				beforeBlockId: "b1",
				afterBlockId: "b2",
				ratio: 0.5,
			}),
		).toEqual(expected);
		expect(await client.floatBlock("s1", "b1")).toEqual(expected);
		expect(await client.moveBlock("s1", { blockId: "b1", anchorBlockId: "b2" })).toEqual(expected);
		expect(await client.swapBlocks("s1", "b1", "b2")).toEqual(expected);
		expect(await client.detachBlock("s1", "b1")).toEqual(expected);
		expect(await client.createWindowLayout("s1", { layout })).toEqual(expected);
	});

	test("simple layout methods report non-JSON rex output as invalid_rex_json", async () => {
		const client = createRexClient({ processPort: okProc("not json") });
		expect(await client.swapBlocks("s1", "b1", "b2")).toEqual({ ok: false, error: "invalid_rex_json" });
		expect(await client.detachBlock("s1", "b1")).toEqual({ ok: false, error: "invalid_rex_json" });
	});
});

describe("Rex config and terminfo CLI wrappers", () => {
	test("resolveRexConfigDir honors absolute REX_CONFIG and writeRexLuaFileAtomic rejects symlinked parent dir", () => {
		expect(resolveRexConfigDir({ REX_CONFIG: "/custom/rex/my-init.lua" }, "/home/u")).toBe(
			"/custom/rex",
		);
		expect(resolveRexConfigDir({ REX_CONFIG: "relative.lua" }, "/home/u")).toBe(
			"/home/u/.config/rex",
		);

		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-dirsym-"));
		tmpDirs.push(tmp);
		const realDir = path.join(tmp, "real");
		fs.mkdirSync(realDir);
		const symDir = path.join(tmp, "sym-rex");
		fs.symlinkSync(realDir, symDir);
		expect(() => writeRexLuaFileAtomic(path.join(symDir, "omp.lua"), "-- test\n")).toThrow(
			/symlink/i,
		);
	});

	test("checkConfig runs rex config check --json and surfaces structured diagnostics on failure", async () => {
		const okProc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: JSON.stringify({ exists: true, diagnostics: [] }) }),
		});
		const okRes = await createRexClient({ processPort: okProc }).checkConfig();
		expect(okRes.ok).toBe(true);
		expect(okProc.calls[0]?.args).toEqual(["config", "check", "--json"]);

		const jsonDiagProc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: false,
				error: "Error: the configuration has errors",
				stdout: JSON.stringify({
					diagnostics: [{ severity: "error", message: "init.lua:4: syntax error near 'end'" }],
				}),
			}),
		});
		const diagRes = await createRexClient({ processPort: jsonDiagProc }).checkConfig();
		expect(diagRes).toEqual({
			ok: false,
			error: "init.lua:4: syntax error near 'end'",
			output: JSON.stringify({
				diagnostics: [{ severity: "error", message: "init.lua:4: syntax error near 'end'" }],
			}),
		});

		const plainErrProc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: false,
				error: "Error: the configuration has errors",
				stdout: "error init.lua:9: unexpected symbol\n",
			}),
		});
		const plainRes = await createRexClient({ processPort: plainErrProc }).checkConfig();
		expect(plainRes.ok).toBe(false);
		if (!plainRes.ok) expect(plainRes.error).toBe("error init.lua:9: unexpected symbol");
	});

	test("reloadConfig runs rex config reload", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: "reloaded\n" }),
		});
		expect(await createRexClient({ processPort: proc }).reloadConfig()).toEqual({ ok: true });
		expect(proc.calls[0]?.args).toEqual(["config", "reload"]);

		const errProc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: false, error: "no_server" }),
		});
		expect(await createRexClient({ processPort: errProc }).reloadConfig()).toEqual({
			ok: false,
			error: "no_server",
		});
	});

	test("checkTerminfo parses JSON and plain-text ready vs not-ready output", async () => {
		const notReadyJsonProc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({
					conclusion: "Not ready: the xterm-rex entry is not installed for this account.",
					fix: "rex terminfo setup",
				}),
			}),
		});
		const notReadyJson = await createRexClient({ processPort: notReadyJsonProc }).checkTerminfo();
		expect(notReadyJson.ok).toBe(true);
		if (notReadyJson.ok) expect(notReadyJson.ready).toBe(false);
		expect(notReadyJsonProc.calls[0]?.args).toEqual(["terminfo", "status", "--json"]);

		const readyJsonProc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({
					term: "xterm-rex",
					conclusion: "Ready.",
					fix: "",
				}),
			}),
		});
		const readyJson = await createRexClient({ processPort: readyJsonProc }).checkTerminfo();
		expect(readyJson.ok).toBe(true);
		if (readyJson.ok) expect(readyJson.ready).toBe(true);

		// Plain-text fallback
		const plainNotReadyProc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: "Not ready: the xterm-rex entry is not installed for this account.\n",
			}),
		});
		const plainNotReady = await createRexClient({ processPort: plainNotReadyProc }).checkTerminfo();
		expect(plainNotReady.ok).toBe(true);
		if (plainNotReady.ok) expect(plainNotReady.ready).toBe(false);
	});

	test("setupTerminfo runs rex terminfo setup", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: "installed xterm-rex\n" }),
		});
		expect(await createRexClient({ processPort: proc }).setupTerminfo()).toEqual({ ok: true });
		expect(proc.calls[0]?.args).toEqual(["terminfo", "setup"]);
	});
});

describe("Rex terminal introspection and control APIs", () => {
	test("queryBlockInputMode calls com.superlogical.terminal.input_mode with host scoping and validates fields", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({ echo: false, canonical: true, signals: true }),
			}),
		});
		const res = await createRexClient({ processPort: proc }).queryBlockInputMode(
			"session:s1",
			"block:b1",
			undefined,
			{ server: "studio" },
		);
		expect(res).toEqual({
			ok: true,
			inputMode: { echo: false, canonical: true, signals: true },
		});
		expect(proc.calls[0]?.args).toEqual([
			"-S",
			"studio",
			"api",
			"call",
			"com.superlogical.terminal.input_mode",
			JSON.stringify({ session_id: "session:s1", block_id: "block:b1", args: {} }),
		]);

		const badProc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: JSON.stringify({ echo: "yes" }) }),
		});
		expect(
			await createRexClient({ processPort: badProc }).queryBlockInputMode("session:s1", "block:b1"),
		).toEqual({ ok: false, error: "invalid_input_mode_response" });

		expect(
			await createRexClient({ processPort: proc }).queryBlockInputMode("-bad", "block:b1"),
		).toEqual({ ok: false, error: "invalid_rex_session" });
	});

	test("queryBlockModes parses screen and modes, normalizing unknown screen values to primary", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({
					screen: "alternate",
					modes: [
						{ name: "bracketed_paste", number: 2004, set: true },
						{ name: "auto_wrap", number: 7, set: true, default: true },
						{ name: "insert", number: 4, set: false, ansi: true },
						{ broken: true },
					],
				}),
			}),
		});
		const res = await createRexClient({ processPort: proc }).queryBlockModes("session:s1", "block:b1");
		expect(res).toEqual({
			ok: true,
			modes: {
				screen: "alternate",
				modes: [
					{ name: "bracketed_paste", number: 2004, set: true },
					{ name: "auto_wrap", number: 7, set: true, default: true },
					{ name: "insert", number: 4, set: false, ansi: true },
				],
			},
		});

		const nullModesProc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: JSON.stringify({ screen: "future_screen", modes: null }) }),
		});
		expect(
			await createRexClient({ processPort: nullModesProc }).queryBlockModes("session:s1", "block:b1"),
		).toEqual({ ok: true, modes: { screen: "primary", modes: [] } });
	});

	test("resetBlock calls com.superlogical.terminal.reset with host scope", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: "{}" }),
		});
		expect(
			await createRexClient({ processPort: proc }).resetBlock("session:s1", "block:b1", undefined, {
				server: "gpu",
			}),
		).toEqual({ ok: true });
		expect(proc.calls[0]?.args.slice(0, 5)).toEqual([
			"-S",
			"gpu",
			"api",
			"call",
			"com.superlogical.terminal.reset",
		]);
	});

	test("readBlockClipboard validates options, clamps maxBytes, and parses response", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({ id: 7, data: "hello world", total: 11, eof: true }),
			}),
		});
		const client = createRexClient({ processPort: proc });
		const res = await client.readBlockClipboard("session:s1", "block:b1", {
			id: 7,
			offset: 0,
			maxBytes: 2_000_000,
		});
		expect(res).toEqual({
			ok: true,
			clipboard: { id: 7, data: "hello world", total: 11, eof: true },
		});
		const sentPayload = JSON.parse(proc.calls[0]?.args[3] ?? "{}") as {
			args?: { id?: number; offset?: number; max_bytes?: number };
		};
		expect(sentPayload.args).toEqual({ id: 7, offset: 0, max_bytes: 983_040 });

		expect(await client.readBlockClipboard("session:s1", "block:b1", { id: -1 })).toEqual({
			ok: false,
			error: "invalid_clipboard_id",
		});
		expect(await client.readBlockClipboard("session:s1", "block:b1", { offset: 1.5 })).toEqual({
			ok: false,
			error: "invalid_clipboard_offset",
		});
		expect(await client.readBlockClipboard("session:s1", "block:b1", { maxBytes: -5 })).toEqual({
			ok: false,
			error: "invalid_clipboard_max_bytes",
		});
	});
});

describe("parseServerEventLine and subscribeServerEvents", () => {
	test("parses server-wide session_destroyed, block_closed, block_created, session_view_changed, and root/child program status events", () => {
		expect(parseServerEventLine("not json")).toBeNull();
		expect(parseServerEventLine(JSON.stringify({ payload: {} }))).toBeNull();
		expect(parseServerEventLine(JSON.stringify({ type: "session_created", payload: { session_id: "session:s1" } }))).toEqual({
			kind: "other",
		});
		expect(
			parseServerEventLine(
				JSON.stringify({ type: "session_destroyed", payload: { session_id: "session:s1" } }),
			),
		).toEqual({ kind: "session_destroyed", sessionId: "session:s1" });

		expect(
			parseServerEventLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: "session:s2",
						event: { type: "block_closed", payload: { block_id: "block:b2" } },
					},
				}),
			),
		).toEqual({ kind: "block_closed", sessionId: "session:s2", blockId: "block:b2" });

		expect(
			parseServerEventLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: "session:s2",
						event: { type: "block_created", payload: { block_id: "block:b3" } },
					},
				}),
			),
		).toEqual({ kind: "block_created", sessionId: "session:s2", blockId: "block:b3" });

		expect(
			parseServerEventLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: "session:s2",
						event: { type: "session_view_changed", payload: { revision: 42 } },
					},
				}),
			),
		).toEqual({ kind: "session_view_changed", sessionId: "session:s2", revision: 42 });
		expect(
			parseServerEventLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: "session:s2",
						event: {
							type: "block_event",
							payload: {
								block_id: "block:b2",
								creator_name: "com.superlogical.terminal",
								name: "program_status_changed",
								payload: {
									id: "child-1",
									record: {
										id: "child-1",
										state: "blocked",
										title: "Approve migration",
									},
								},
							},
						},
					},
				}),
			),
		).toEqual({
			kind: "program_status_changed",
			sessionId: "session:s2",
			blockId: "block:b2",
			recordId: "child-1",
			root: false,
			status: { id: "child-1", state: "blocked", title: "Approve migration" },
		});

		expect(
			parseServerEventLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: "session:s2",
						event: {
							type: "block_event",
							payload: {
								block_id: "block:b2",
								creator_name: "com.superlogical.terminal",
								name: "program_status_removed",
								payload: { ids: ["", "child-1", 42] },
							},
						},
					},
				}),
			),
		).toEqual({
			kind: "program_status_removed",
			sessionId: "session:s2",
			blockId: "block:b2",
			ids: ["", "child-1"],
			root: true,
		});
	});

	test("subscribeServerEvents spawns rex events --all --json with optional host scope", () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "{}" }) });
		const client = createRexClient({ processPort: proc });

		const local = client.subscribeServerEvents();
		expect(proc.eventStreams[0]?.args).toEqual(["events", "--all", "--json"]);
		local.kill();

		const remote = client.subscribeServerEvents({ server: "studio" });
		expect(proc.eventStreams[1]?.args).toEqual(["-S", "studio", "events", "--all", "--json"]);
		remote.kill();

		let badErr: string | undefined;
		const bad = client.subscribeServerEvents({ server: "-bad" });
		bad.onClose((_code, err) => {
			badErr = err;
		});
		expect(badErr).toBe("invalid_rex_host");
	});

	test("inspectSession parses tiled window layout trees and block metadata safely", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({
				ok: true,
				stdout: JSON.stringify({
					session_id: "session:s1",
					label: "dev",
					active_window_id: "window:w1",
					windows: [
						{
							window_id: "window:w1",
							label: "Main",
							focused_block_id: "block:b1",
							layers: [
								{
									layer_id: "layer:t1",
									kind: "tiled",
									layout: {
										rect: [0, 0, 1, 1],
										split: {
											direction: "horizontal",
											ratio: 0.4,
											before: { rect: [0, 0, 0.4, 1], block_id: "block:b1" },
											after: {
												rect: [0.4, 0, 0.6, 1],
												split: {
													direction: "vertical",
													ratio: 0.65,
													before: { block_id: "block:b2" },
													after: { block_id: "block:b3" },
												},
											},
										},
									},
									blocks: [
										{
											block_id: "block:b1",
											label: "omp",
											creator_name: "com.superlogical.terminal",
											flavor: "com.superlogical.terminal.shell",
										},
										{
											block_id: "block:b2",
											label: "api",
											creator_name: "com.superlogical.terminal",
											flavor: "com.superlogical.terminal.shell",
										},
										{
											block_id: "block:b3",
											label: "tests",
											creator_name: "com.superlogical.terminal",
											flavor: "com.superlogical.terminal.shell",
										},
									],
								},
								{
									layer_id: "layer:f1",
									kind: "float",
									blocks: [
										{
											block_id: "block:b4",
											label: "docs",
											creator_name: "com.superlogical.browser",
											flavor: "browser",
										},
									],
								},
							],
						},
						{
							window_id: "window:w2",
							label: "Malformed",
							layers: [
								{
									layer_id: "layer:bad",
									kind: "tiled",
									layout: { split: { direction: "diagonal", ratio: 0.5, before: {}, after: {} } },
									blocks: [],
								},
							],
						},
					],
				}),
			}),
		});
		const client = createRexClient({ processPort: proc });
		const res = await client.inspectSession("session:s1");
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.windowCount).toBe(2);
		expect(res.activeWindowId).toBe("window:w1");
		expect(res.windows).toHaveLength(2);
		const w1 = res.windows![0]!;
		expect(w1.windowId).toBe("window:w1");
		expect(w1.focusedBlockId).toBe("block:b1");
		expect(w1.tiledLayout).toEqual({
			kind: "split",
			direction: "horizontal",
			ratio: 0.4,
			before: { kind: "block", blockId: "block:b1" },
			after: {
				kind: "split",
				direction: "vertical",
				ratio: 0.65,
				before: { kind: "block", blockId: "block:b2" },
				after: { kind: "block", blockId: "block:b3" },
			},
		});
		expect(w1.blocks.map((b) => b.blockId)).toEqual(["block:b1", "block:b2", "block:b3", "block:b4"]);
		expect(w1.blocks[0]?.windowId).toBe("window:w1");
		// Malformed layout is omitted safely rather than failing inspectSession
		expect(res.windows![1]?.tiledLayout).toBeUndefined();
	});
});
