import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	MAC_APP_REX_BIN,
	createRexClient,
	detectRuleDrift,
	generateRexRuleLua,
	nodeRexProcessAdapter,
	parseResumeRecords,
	parseRexConfigCheck,
	resolveRexRuleFilePath,
	writeRexRuleFile,
} from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

describe("generateRexRuleLua & writeRexRuleFile", () => {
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

	test("writeRexRuleFile writes mode 0600 Lua file atomically and refuses symlinks and directories", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-rule-"));
		try {
			const dest = path.join(dir, "omp-resume.lua");
			fs.writeFileSync(dest, "old", { mode: 0o644 });
			fs.chmodSync(dest, 0o644);
			const written = writeRexRuleFile("full", dest);
			expect(written).toBe(dest);
			expect(fs.readFileSync(dest, "utf8")).toContain('rex.set("resume.trust.omp"');
			expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
			expect(fs.readdirSync(dir)).toEqual(["omp-resume.lua"]);

			// Symlink destination is refused without touching target.
			const target = path.join(dir, "victim.txt");
			fs.writeFileSync(target, "keep-me", { mode: 0o644 });
			const linkDest = path.join(dir, "link-resume.lua");
			fs.symlinkSync(target, linkDest);
			expect(() => writeRexRuleFile("full", linkDest)).toThrow(/symlink/i);
			expect(fs.readFileSync(target, "utf8")).toBe("keep-me");
			expect(fs.statSync(target).mode & 0o777).toBe(0o644);

			// Non-regular file (directory) is refused.
			const dirDest = path.join(dir, "as-dir");
			fs.mkdirSync(dirDest);
			expect(() => writeRexRuleFile("full", dirDest)).toThrow(/non-regular file/i);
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

describe("parseRexConfigCheck & detectRuleDrift", () => {
	test("parses real Rex config check --json schema (nested rule.flags with Lua key '1') in single pass", () => {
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
		const parsed = parseRexConfigCheck(sample);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const rule = parsed.rule!;
		expect(rule.hasFlagsTable).toBe(true);
		expect(rule.flags["--model"]).toEqual({ action: "keep", values: 1 });
		expect(rule.flags["-e"]).toEqual({ action: "keep", values: 1 });
		expect(rule.flags["--yolo"]).toEqual({ action: "drop", values: 0 });
		expect(rule.flags["--plan"]).toEqual({ action: "keep", values: "optional" });
		expect(rule.flags["--resume"]).toEqual({ action: "drop", values: "optional" });

		const drift = detectRuleDrift(rule);
		expect(drift.length).toBeGreaterThan(0);
	});

	test("returns invalid_rex_json on malformed or non-object JSON", () => {
		expect(parseRexConfigCheck("{broken")).toEqual({ ok: false, error: "invalid_rex_json" });
		expect(parseRexConfigCheck("[]")).toEqual({ ok: false, error: "invalid_rex_json" });
		expect(parseRexConfigCheck("null")).toEqual({ ok: false, error: "invalid_rex_json" });
	});

	test("supports Rex spec values='none', values='many', 'refuse'/false overrides, and object-map resumeRules", () => {
		const sample = JSON.stringify({
			resumeRules: {
				omp: {
					command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
					flags: {
						"--yolo": false,
						"--advisor": "refuse",
						"--offline": { "1": "keep", values: "none" },
						"--add-dir": { action: "keep", values: "many" },
						"--api-key": "refuse",
					},
				},
			},
		});
		const parsed = parseRexConfigCheck(sample);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) return;

		expect(parsed.rule.flags["--yolo"]).toEqual({ action: "refuse", values: 0 });
		expect(parsed.rule.flags["--advisor"]).toEqual({ action: "refuse", values: 0 });
		expect(parsed.rule.flags["--offline"]).toEqual({ action: "keep", values: 0 });
		expect(parsed.rule.flags["--add-dir"]).toEqual({ action: "keep", values: "many" });

		const drift = detectRuleDrift(parsed.rule, "resume");
		// User refusing --yolo or --advisor or --api-key should NOT produce spurious drift.
		expect(drift.some((d) => d.includes("--yolo"))).toBe(false);
		expect(drift.some((d) => d.includes("--advisor"))).toBe(false);
		expect(drift.some((d) => d.includes("--api-key"))).toBe(false);
		// Arity mismatch on --add-dir (many vs 1) IS caught as drift.
		expect(drift).toContain("--add-dir arity differs (rule=many, catalog=1)");
	});

	test("parses minimal rule without flags and checks resumeMode verb drift", () => {
		const sample = JSON.stringify({
			resume_rules: [{ name: "omp", rule: { command: ["omp", "--resume", { match: "uuid" }] } }],
		});
		const parsed = parseRexConfigCheck(sample);
		expect(parsed).toEqual({
			ok: true,
			rule: { hasFlagsTable: false, flags: {}, allowedVerbs: ["--resume"] },
		});
		if (!parsed.ok || !parsed.rule) return;
		expect(detectRuleDrift(parsed.rule, "resume")).toEqual([]);
		expect(detectRuleDrift(parsed.rule, "restore")).toEqual(["command does not permit --restore"]);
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
		expect(parseRexConfigCheck(disabled)).toEqual({ ok: true, rule: null });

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
		const parsed = parseRexConfigCheck(withRefusedAndUnknown);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) return;
		const drift = detectRuleDrift(parsed.rule, "resume");
		expect(drift).toContain("refused flag --api-key should not be in Rex rule");
		expect(drift).toContain("extra unknown flag --not-a-real-flag in Rex rule");
	});

	test("treats empty flags table as strict (hasFlagsTable=true) rather than minimal", () => {
		const sample = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					rule: {
						command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
						flags: {},
					},
				},
			],
		});
		const parsed = parseRexConfigCheck(sample);
		expect(parsed).toEqual({
			ok: true,
			rule: { hasFlagsTable: true, flags: {}, allowedVerbs: ["--resume", "--restore"] },
		});
		if (!parsed.ok || !parsed.rule) return;
		expect(detectRuleDrift(parsed.rule, "resume").length).toBeGreaterThan(0);
	});

	test("preserves inherited arity on bare scalar flag overrides recorded in Rex changes", () => {
		const sample = JSON.stringify({
			resume_rules: [
				{
					name: "omp",
					rule: {
						command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
						flags: {
							"--model": "drop",
							"--plan": "drop",
							"--provider": "drop",
							"--add-dir": { "1": "drop", values: "many" },
						},
					},
					changes: [
						{ key: "resume.trust.omp.flags.--model", source: "init.lua:4" },
						{ key: "resume.trust.omp.flags.--plan", source: "init.lua:5" },
						{ key: "resume.trust.omp.flags.--add-dir", source: "init.lua:6" },
					],
				},
			],
		});
		const parsed = parseRexConfigCheck(sample);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) return;

		// Bare overrides in `changes` inherit arity (values omitted).
		expect(parsed.rule.flags["--model"]).toEqual({ action: "drop" });
		expect(parsed.rule.flags["--plan"]).toEqual({ action: "drop" });
		// Standalone bare scalar not in `changes` still parses as values: 0.
		expect(parsed.rule.flags["--provider"]).toEqual({ action: "drop", values: 0 });
		// Explicit table override in `changes` still preserves explicit values.
		expect(parsed.rule.flags["--add-dir"]).toEqual({ action: "drop", values: "many" });

		const drift = detectRuleDrift(parsed.rule, "resume");
		expect(drift.some((d) => /\B--model\b/.test(d))).toBe(false);
		expect(drift.some((d) => /\B--plan\b/.test(d))).toBe(false);
		expect(drift).toContain("--provider arity differs (rule=0, catalog=1)");
		expect(drift).toContain("--add-dir arity differs (rule=many, catalog=1)");
	});

	test("reads index 0 on JS array flag entries and rejects unsupported arities", () => {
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
		const parsed = parseRexConfigCheck(sample);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || !parsed.rule) return;
		expect(parsed.rule.flags["--yolo"]).toEqual({ action: "keep", values: 0 });
		expect(parsed.rule.flags["--offline"]).toEqual({ action: "keep", values: 0 });
		expect(parsed.rule.flags["--model"]).toBeUndefined();
		expect(parsed.rule.flags["--plan"]).toBeUndefined();

		const drift = detectRuleDrift(parsed.rule);
		expect(drift).toContain("missing --model in Rex rule");
		expect(drift).toContain("--fork action differs (rule=keep, catalog=drop)");
	});
});

describe("parseResumeRecords", () => {
	test("filters records strictly by owner.pid and preserves chosen and source", () => {
		const sample = JSON.stringify({
			records: [
				{ owner: { pid: 111 }, trusted: false, untrusted_reason: "no_rule" },
				{
					owner: { pid: 222 },
					trusted: true,
					chosen: true,
					source: "detected",
					rule: "omp",
					command: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
				},
			],
		});
		const res = parseResumeRecords(sample, 222);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.records).toHaveLength(1);
		expect(res.records[0]).toMatchObject({
			ownerPid: 222,
			trusted: true,
			chosen: true,
			source: "detected",
			rule: "omp",
		});

		expect(parseResumeRecords("{not-json", 222)).toEqual({ ok: false, error: "invalid_rex_json" });
		expect(parseResumeRecords("{}", 222)).toEqual({ ok: false, error: "invalid_rex_json" });
	});
});

describe("createRexClient over RexProcessPort", () => {
	test("falls back to MAC_APP_REX_BIN on darwin ENOENT and surfaces fallback failures", async () => {
		const proc = createMemoryRexProcessAdapter({
			platform: "darwin",
			binaries: [MAC_APP_REX_BIN],
			exec: (bin) =>
				bin === "rex"
					? { ok: false, error: "rex_not_found", enoent: true }
					: { ok: true, stdout: JSON.stringify({ resume_rules: [] }) },
		});
		const rex = createRexClient({ processPort: proc });
		const res = await rex.queryTrustRule();
		expect(res).toEqual({ ok: true, rule: null });
		expect(proc.calls.map((c) => c.bin)).toEqual(["rex", MAC_APP_REX_BIN]);

		const failingFallback = createMemoryRexProcessAdapter({
			platform: "darwin",
			binaries: [MAC_APP_REX_BIN],
			exec: (bin) =>
				bin === "rex"
					? { ok: false, error: "rex_not_found", enoent: true }
					: { ok: false, error: "rex_timeout" },
		});
		expect(await createRexClient({ processPort: failingFallback }).queryTrustRule()).toEqual({
			ok: false,
			error: "rex_timeout",
		});
		expect(failingFallback.calls.map((c) => c.bin)).toEqual(["rex", MAC_APP_REX_BIN]);
	});

	test("returns rex_not_found on linux ENOENT and propagates rex_timeout", async () => {
		const linuxMissing = createMemoryRexProcessAdapter({
			platform: "linux",
			binaries: [MAC_APP_REX_BIN],
			exec: () => ({ ok: false, error: "rex_not_found", enoent: true }),
		});
		expect(await createRexClient({ processPort: linuxMissing }).queryTrustRule()).toEqual({
			ok: false,
			error: "rex_not_found",
		});
		expect(linuxMissing.calls).toHaveLength(1);

		const timedOut = createMemoryRexProcessAdapter({
			platform: "darwin",
			exec: () => ({ ok: false, error: "rex_timeout" }),
		});
		expect(
			await createRexClient({ processPort: timedOut }).queryResumeRecords("blk_1", 4242),
		).toEqual({
			ok: false,
			error: "rex_timeout",
		});
	});

	test("rejects invalid REX_BLOCK before executing rex subprocess", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: '{"records":[]}' }),
		});
		const rex = createRexClient({ processPort: proc });
		expect(await rex.queryResumeRecords("-h", 4242)).toEqual({
			ok: false,
			error: "invalid_rex_block",
		});
		expect(proc.calls).toHaveLength(0);
	});

	test("renderRule and writeRuleFile respect XDG_CONFIG_HOME", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-client-"));
		try {
			const rex = createRexClient({ env: { XDG_CONFIG_HOME: tmp }, homeDir: "/home/u" });
			const rendered = rex.renderRule("minimal");
			expect(rendered.initLuaHint).toBe(path.join(tmp, "rex", "init.lua"));

			const written = rex.writeRuleFile("full");
			expect(written.path).toBe(path.join(tmp, "rex", "omp-resume.lua"));
			expect(written.initLuaPath).toBe(path.join(tmp, "rex", "init.lua"));
			expect(fs.statSync(written.path).mode & 0o777).toBe(0o600);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("nodeRexProcessAdapter", () => {
	test("maps real ENOENT, timeout (killed), non-zero exit, success, and hasBinary", async () => {
		const missing = await nodeRexProcessAdapter.exec(
			"/nonexistent/omp-rex-missing-binary",
			[],
			500,
		);
		expect(missing).toEqual({ ok: false, error: "rex_not_found", enoent: true });

		const timedOut = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", "setTimeout(() => {}, 5000)"],
			50,
		);
		expect(timedOut).toEqual({ ok: false, error: "rex_timeout" });

		const failed = await nodeRexProcessAdapter.exec(process.execPath, ["-e", "process.exit(2)"], 2000);
		expect(failed.ok).toBe(false);
		if (!failed.ok) {
			expect(failed.error).not.toBe("rex_timeout");
			expect(failed.error).not.toBe("rex_not_found");
			expect(failed.enoent).toBeUndefined();
		}

		const ok = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", "console.log('ok-stdout')"],
			2000,
		);
		expect(ok).toEqual({ ok: true, stdout: "ok-stdout\n" });

		expect(nodeRexProcessAdapter.hasBinary(process.execPath)).toBe(true);
		expect(nodeRexProcessAdapter.hasBinary("/nonexistent/omp-rex-missing-binary")).toBe(false);
	});
});
