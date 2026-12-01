import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createRexClient,
	detectRuleDrift,
	generateRexRuleLua,
	isValidRexBlock,
	parseResumeRecords,
	parseRexConfigCheck,
	resolveOmpBinPath,
	resolveOmpSessionsDir,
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
	});

	test("resolves default, profile, and PI_CODING_AGENT_DIR sessions dir", () => {
		expect(resolveOmpSessionsDir({})).toBe("~/.omp/agent/sessions");
		expect(resolveOmpSessionsDir({ OMP_PROFILE: "work" })).toBe(
			"~/.omp/profiles/work/agent/sessions",
		);
		expect(resolveOmpSessionsDir({ PI_CODING_AGENT_DIR: "/data/omp" })).toBe("/data/omp/sessions");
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
});
