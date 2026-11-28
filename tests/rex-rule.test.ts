import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	detectRuleDrift,
	generateRexRuleLua,
	parseRexConfigCheckJson,
	resolveRexRuleFilePath,
	writeRexRuleFile,
} from "../src/rex-rule.ts";
import { parseResumeRecordsJson, parseResumeRecordsJsonDetailed } from "../src/rex-cli.ts";

describe("generateRexRuleLua", () => {
	test("generates full rule with alternation matcher, uuid, and keep/drop flags", () => {
		const lua = generateRexRuleLua("full");
		expect(lua).toContain('rex.set("resume.trust.omp", {');
		expect(lua).toContain('command = { "omp", { "--resume", "--restore" }, rex.match.uuid },');
		expect(lua).toContain('["--model"] = { "keep", values = 1 },');
		expect(lua).toContain('["--plan"] = { "keep", values = "optional" },');
		expect(lua).toContain('["--yolo"] = "keep",');
		expect(lua).toContain('["-c"] = "drop",');
		expect(lua).toContain('["--resume"] = { "drop", values = "optional" },');
		expect(lua).not.toContain('"--api-key"');
		expect(lua).not.toContain('"--print"');
		expect(lua).not.toContain('"--plan-yolo"');
	});

	test("generates minimal rule without flags table", () => {
		const lua = generateRexRuleLua("minimal");
		expect(lua).toContain('command = { "omp", { "--resume", "--restore" }, rex.match.uuid },');
		expect(lua).not.toContain("flags =");
	});

	test("writeRexRuleFile writes mode 0600 Lua file atomically and refuses symlinks", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-rule-"));
		try {
			const dest = path.join(dir, "omp-resume.lua");
			// Pre-existing file with looser permissions is atomically replaced with 0600.
			fs.writeFileSync(dest, "old", { mode: 0o644 });
			fs.chmodSync(dest, 0o644);
			const written = writeRexRuleFile("full", dest);
			expect(written).toBe(dest);
			expect(fs.readFileSync(dest, "utf8")).toContain('rex.set("resume.trust.omp"');
			expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
			// No leftover temp files.
			expect(fs.readdirSync(dir)).toEqual(["omp-resume.lua"]);

			// Symlink destination is refused without touching the symlink target.
			const target = path.join(dir, "victim.txt");
			fs.writeFileSync(target, "keep-me", { mode: 0o644 });
			const linkDest = path.join(dir, "link-resume.lua");
			fs.symlinkSync(target, linkDest);
			expect(() => writeRexRuleFile("full", linkDest)).toThrow(/symlink/i);
			expect(fs.readFileSync(target, "utf8")).toBe("keep-me");
			expect(fs.statSync(target).mode & 0o777).toBe(0o644);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resolveRexRuleFilePath respects absolute XDG_CONFIG_HOME and ignores relative values", () => {
		expect(resolveRexRuleFilePath({ XDG_CONFIG_HOME: "/custom/xdg" }, "/home/u")).toBe(
			"/custom/xdg/rex/omp-resume.lua",
		);
		expect(resolveRexRuleFilePath({ XDG_CONFIG_HOME: "relative/xdg" }, "/home/u")).toBe(
			"/home/u/.config/rex/omp-resume.lua",
		);
		expect(resolveRexRuleFilePath({}, "/home/u")).toBe("/home/u/.config/rex/omp-resume.lua");
	});
});

describe("parseRexConfigCheckJson & drift detection", () => {
	test("parses real Rex config check --json schema (nested rule.flags with Lua key '1')", () => {
		const sample = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					source: "omp-resume.lua:2",
					rule: {
						command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
						flags: {
							"--model": { "1": "keep", values: 1 },
							"-e": { "1": "keep", values: 1 },
							"--yolo": "drop",
							"--plan": { "1": "keep", values: "optional" },
							"--resume": { "1": "drop", values: "optional" },
						},
					},
				},
			],
		});
		const rule = parseRexConfigCheckJson(sample);
		expect(rule).not.toBeNull();
		expect(rule!.hasFlagsTable).toBe(true);
		expect(rule!.flags["--model"]).toEqual({ action: "keep", values: 1 });
		expect(rule!.flags["-e"]).toEqual({ action: "keep", values: 1 });
		expect(rule!.flags["--yolo"]).toEqual({ action: "drop", values: 0 });
		expect(rule!.flags["--plan"]).toEqual({ action: "keep", values: "optional" });
		expect(rule!.flags["--resume"]).toEqual({ action: "drop", values: "optional" });

		const drift = detectRuleDrift(rule!);
		expect(drift.length).toBeGreaterThan(0);
	});

	test("parses minimal rule without flags", () => {
		const sample = JSON.stringify({
			resume_rules: [{ name: "omp", rule: { command: ["omp", "--resume", { match: "uuid" }] } }],
		});
		const rule = parseRexConfigCheckJson(sample);
		expect(rule).toEqual({ hasFlagsTable: false, flags: {}, allowedVerbs: ["--resume"] });
		expect(detectRuleDrift(rule!, "resume")).toEqual([]);
		expect(detectRuleDrift(rule!, "restore")).toEqual(["command does not permit --restore"]);
	});

	test("ignores disabled rules and flags refused/unknown extra flags in detectRuleDrift", () => {
		const disabled = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					enabled: false,
					rule: { command: ["omp", ["--resume", "--restore"], { match: "uuid" }] },
				},
			],
		});
		expect(parseRexConfigCheckJson(disabled)).toBeNull();

		const withRefusedAndUnknown = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					rule: {
						command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
						flags: {
							"--api-key": { "1": "keep", values: 1 },
							"--not-a-real-flag": "keep",
						},
					},
				},
			],
		});
		const parsed = parseRexConfigCheckJson(withRefusedAndUnknown)!;
		const drift = detectRuleDrift(parsed, "resume");
		expect(drift).toContain("refused flag --api-key should not be in Rex rule");
		expect(drift).toContain("extra unknown flag --not-a-real-flag in Rex rule");
	});

	test("reads index 0 on JS array flag entries and rejects unsupported arities instead of coercing to 0", () => {
		const sample = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					rule: {
						flags: {
							"--yolo": ["keep", "drop"],
							"--model": { "1": "keep", values: 2 },
							"--plan": { "1": "keep", values: "any" },
							"--offline": { "1": "keep", values: 0 },
							"--fork": { "1": "keep", values: 1 },
						},
					},
				},
			],
		});
		const rule = parseRexConfigCheckJson(sample);
		expect(rule).not.toBeNull();
		expect(rule!.hasFlagsTable).toBe(true);
		expect(rule!.flags["--yolo"]).toEqual({ action: "keep", values: 0 });
		expect(rule!.flags["--offline"]).toEqual({ action: "keep", values: 0 });
		expect(rule!.flags["--model"]).toBeUndefined();
		expect(rule!.flags["--plan"]).toBeUndefined();

		const drift = detectRuleDrift(rule!);
		expect(drift).toContain("missing --model in Rex rule");
		expect(drift).toContain("--fork action differs (rule=keep, catalog=drop)");
	});
});

describe("parseResumeRecordsJson", () => {
	test("filters records strictly by owner.pid", () => {
		const sample = JSON.stringify({
			records: [
				{ owner: { pid: 111 }, trusted: false, untrusted_reason: "no_rule" },
				{
					owner: { pid: 222 },
					trusted: true,
					rule: "omp",
					command: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
				},
			],
		});
		const mine = parseResumeRecordsJson(sample, 222);
		expect(mine).toHaveLength(1);
		expect(mine[0].trusted).toBe(true);
		expect(mine[0].rule).toBe("omp");

		expect(parseResumeRecordsJsonDetailed("{not-json", 222)).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
		expect(parseResumeRecordsJsonDetailed("{}", 222)).toEqual({
			ok: false,
			error: "invalid_rex_json",
		});
	});
});
