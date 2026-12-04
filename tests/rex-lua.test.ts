import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { luaQuote } from "../src/rex.ts";
import {
	OMP_LUA_ACTION_NAMES,
	renderOmpLua,
	resolveOmpLuaFilePath,
	writeOmpLuaFile,
} from "../src/rex-lua.ts";

const tmpDirs: string[] = [];
function mkTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-lua-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

const OMP_BIN = "/opt/omp/bin/omp";

/** Section of the generated file from one action's name line onward. */
function actionSection(lua: string, name: string): string {
	const start = lua.indexOf(`name = "${name}"`);
	expect(start).toBeGreaterThan(-1);
	const rest = lua.slice(start);
	const next = rest.indexOf("\nrex.action{", 1);
	return next === -1 ? rest : rest.slice(0, next);
}

/** Top-level `local function name(...) ... end` from the generated file. */
function luaFunctionSource(lua: string, name: string): string {
	const match = new RegExp(`^local function ${name}\\(.*?\\n^end$`, "ms").exec(lua);
	expect(match).not.toBeNull();
	return match![0];
}

/** Top-level `local NAME = { ... }` table from the generated file. */
function luaTableSource(lua: string, name: string): string {
	const match = new RegExp(`^local ${name} = \\{[^\\n]*\\}$|^local ${name} = \\{\\n.*?^\\}$`, "ms").exec(lua);
	expect(match).not.toBeNull();
	return match![0];
}

/** Top-level `local NAME = <single-line value>` from the generated file. */
function luaLocalSource(lua: string, name: string): string {
	const match = new RegExp(`^local ${name} = [^\\n]+$`, "m").exec(lua);
	expect(match).not.toBeNull();
	return match![0];
}

describe("resolveOmpLuaFilePath", () => {
	test("uses XDG_CONFIG_HOME when absolute", () => {
		expect(resolveOmpLuaFilePath({ XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe("/xdg/rex/omp.lua");
	});

	test("falls back to ~/.config/rex/omp.lua", () => {
		expect(resolveOmpLuaFilePath({}, "/home/u")).toBe("/home/u/.config/rex/omp.lua");
		expect(resolveOmpLuaFilePath({ XDG_CONFIG_HOME: "relative" }, "/home/u")).toBe(
			"/home/u/.config/rex/omp.lua",
		);
	});
});

describe("renderOmpLua", () => {
	test("default output loads as omp, carries the trust rule, and defines all three actions in OMP", () => {
		const { lua, initLuaHint } = renderOmpLua({ ompBinPath: OMP_BIN });

		expect(lua).toContain('require("omp")');
		expect(lua).not.toContain("omp-resume");
		expect(lua).not.toContain("rule --write");
		expect(initLuaHint).toContain('require("omp")');

		expect(lua).toContain('rex.set("resume.trust.omp", {');
		expect(lua).toContain(`command = { ${luaQuote(OMP_BIN)}, "--restore"`);
		expect(lua).toContain("flags = {");
		expect(lua).toContain(`local OMP_BIN = ${luaQuote(OMP_BIN)}`);

		for (const name of OMP_LUA_ACTION_NAMES) {
			expect(lua).toContain(`name = "${name}"`);
			expect(actionSection(lua, name)).toContain('category = "OMP"');
		}
		expect(lua.match(/rex\.action\{/g)).toHaveLength(OMP_LUA_ACTION_NAMES.length);
		expect(lua).toContain('title = "OMP: Jump to Agent\u2026"');
		expect(lua).toContain('title = "OMP: Launch Here\u2026"');
		expect(lua).toContain('title = "OMP: Send Pane Tail to OMP\u2026"');
		expect(lua).not.toMatch(/@[A-Z]+@/);
	});

	test("binds no keys by default and keeps only commented rex.bind examples", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		expect(lua).not.toMatch(/^\s*rex\.bind\(/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_agents"/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_launch"/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_send_tail"/m);
	});

	test("omp_send_tail pastes bracketed without submitting and strips escapes from pane text", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		expect(lua).toContain('local PASTE_START = "\\27[200~"');
		expect(lua).toContain('local PASTE_END = "\\27[201~"');

		const section = actionSection(lua, "omp_send_tail");
		expect(section).toContain("data = PASTE_START .. sanitize_paste(payload) .. PASTE_END }");
		expect(section).toContain('"write"');
		expect(section).not.toMatch(/\\r|\\13/);
		expect(lua).toContain("local MAX_FORMAT_BYTES = 32768");
		expect(section).toContain("max_bytes = MAX_FORMAT_BYTES");
		expect(section).toContain("target_block_id");
	});

	test("escapes a hostile omp binary path as a Lua string", () => {
		const hostile = '/opt/we"ird\\dir\nx]]; os.exit(1) --/omp';
		const { lua } = renderOmpLua({ ompBinPath: hostile });
		expect(lua).toContain(`local OMP_BIN = ${luaQuote(hostile)}`);
		expect(lua).toContain(`command = { ${luaQuote(hostile)}, "--restore"`);
		expect(lua).not.toContain("\nx]]; os.exit(1)");
	});

	test("minimal variant drops the flag table and keeps the actions", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN, variant: "minimal" });
		expect(lua).toContain('rex.set("resume.trust.omp", {');
		expect(lua).not.toContain("flags = {");
		expect(lua).toContain('name = "omp_agents"');
	});

	test("includeEnvRules adds env keep rules", () => {
		const withEnv = renderOmpLua({ ompBinPath: OMP_BIN, includeEnvRules: true }).lua;
		expect(withEnv).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');
		expect(withEnv).toContain('rex.set("resume.trust.omp.env.OMP_PROFILE", "keep")');
		expect(renderOmpLua({ ompBinPath: OMP_BIN }).lua).not.toMatch(/^rex\.set\("resume\.trust\.omp\.env\./m);
		expect(withEnv).toMatch(/^rex\.set\("resume\.trust\.omp\.env\.PI_CODING_AGENT_DIR", "keep"\)$/m);
	});

	test("includeActions: false emits only the trust rule", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN, includeActions: false });
		expect(lua).toContain('require("omp")');
		expect(lua).toContain('rex.set("resume.trust.omp", {');
		expect(lua).not.toContain("rex.action");
		expect(lua).not.toContain("OMP_BIN");
		for (const name of OMP_LUA_ACTION_NAMES) expect(lua).not.toContain(name);
	});
});

describe("renderOmpLua profile environment", () => {
	test("matches the trust rule to the OMP_PROFILE and PI_CODING_AGENT_DIR sessions directory", () => {
		const profile = renderOmpLua({ ompBinPath: OMP_BIN, env: { OMP_PROFILE: "work" } }).lua;
		expect(profile).toContain('rex.match.under("~/.omp/profiles/work/agent/sessions")');

		const agentDir = renderOmpLua({
			ompBinPath: OMP_BIN,
			env: { PI_CODING_AGENT_DIR: "/srv/agent", OMP_PROFILE: "work" },
		}).lua;
		expect(agentDir).toContain('rex.match.under("/srv/agent/sessions")');
		expect(agentDir).not.toContain("profiles/work");

		const explicit = renderOmpLua({
			ompBinPath: OMP_BIN,
			env: { OMP_PROFILE: "work" },
			sessionsDir: "/explicit/sessions",
		}).lua;
		expect(explicit).toContain('rex.match.under("/explicit/sessions")');
	});

	test("points the init.lua hint at an absolute XDG_CONFIG_HOME only", () => {
		const xdg = renderOmpLua({ ompBinPath: OMP_BIN, env: { XDG_CONFIG_HOME: "/xdg" } }).initLuaHint;
		expect(xdg).toContain(path.join("/xdg", "rex", "init.lua"));
		expect(xdg).toContain('require("omp")');
		expect(xdg).toContain("rex config reload");
		const relative = renderOmpLua({ ompBinPath: OMP_BIN, env: { XDG_CONFIG_HOME: "rel" } }).initLuaHint;
		expect(relative).toContain("~/.config/rex/init.lua");
	});
});

describe("writeOmpLuaFile", () => {
	test("writes omp.lua atomically with 0600 under the Rex config dir", () => {
		const home = mkTmpDir();
		const result = writeOmpLuaFile({ ompBinPath: OMP_BIN, env: {}, homeDir: home });
		const expected = path.join(home, ".config", "rex", "omp.lua");

		expect(result.path).toBe(expected);
		expect(result.initLuaPath).toBe(path.join(home, ".config", "rex", "init.lua"));
		expect(fs.readFileSync(expected, "utf8")).toBe(renderOmpLua({ ompBinPath: OMP_BIN }).lua);
		expect(fs.statSync(expected).mode & 0o777).toBe(0o600);
		expect(fs.readdirSync(path.dirname(expected))).toEqual(["omp.lua"]);
	});

	test("derives initLuaPath from a custom targetPath and renders with the supplied env", () => {
		const target = path.join(mkTmpDir(), "custom", "omp.lua");
		const result = writeOmpLuaFile({
			ompBinPath: OMP_BIN,
			targetPath: target,
			env: { OMP_PROFILE: "work" },
		});
		expect(result.initLuaPath).toBe(path.join(path.dirname(target), "init.lua"));
		expect(fs.readFileSync(target, "utf8")).toContain("~/.omp/profiles/work/agent/sessions");
	});

	test("honours targetPath and passes generation options through", () => {
		const target = path.join(mkTmpDir(), "custom", "omp.lua");
		const result = writeOmpLuaFile({ ompBinPath: OMP_BIN, includeActions: false, targetPath: target });
		expect(result.path).toBe(target);
		expect(fs.readFileSync(target, "utf8")).not.toContain("rex.action");
	});

	test("refuses to overwrite a symlink and leaves its target untouched", () => {
		const dir = mkTmpDir();
		const real = path.join(dir, "real.lua");
		fs.writeFileSync(real, "-- original\n");
		const link = path.join(dir, "omp.lua");
		fs.symlinkSync(real, link);

		expect(() => writeOmpLuaFile({ ompBinPath: OMP_BIN, targetPath: link })).toThrow(/symlink/);
		expect(fs.readFileSync(real, "utf8")).toBe("-- original\n");
	});
});

function detectRex(): boolean {
	try {
		const probe = spawnSync("rex", ["do", "-e", "return 1", "--autostart=false", "--timeout", "3s"], {
			encoding: "utf8",
			timeout: 8000,
		});
		return probe.status === 0;
	} catch {
		return false;
	}
}
const rexAvailable = detectRex();

function rexDo(args: string[]): { status: number | null; stdout: string; stderr: string } {
	const res = spawnSync("rex", ["do", ...args, "--autostart=false", "--timeout", "10s"], {
		encoding: "utf8",
		timeout: 20000,
	});
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("live Rex Lua 5.1", () => {
	test.skipIf(!rexAvailable)("generated omp.lua compiles under Rex Lua", () => {
		for (const options of [
			{ ompBinPath: OMP_BIN },
			{ ompBinPath: '/opt/we"ird\\dir\n/omp', variant: "minimal" as const, includeEnvRules: true },
			{ ompBinPath: OMP_BIN, includeActions: false },
		]) {
			const file = path.join(mkTmpDir(), "omp.lua");
			fs.writeFileSync(file, renderOmpLua(options).lua);
			const res = rexDo([
				"-e",
				`local fn, err = loadfile(${luaQuote(file)}); return { ok = fn ~= nil, err = err }`,
				"--json",
			]);
			expect(res.status).toBe(0);
			expect(JSON.parse(res.stdout)).toEqual({ ok: true });
		}
	});

	test.skipIf(!rexAvailable)("Rex accepts every action definition", () => {
		const file = path.join(mkTmpDir(), "omp.lua");
		fs.writeFileSync(file, renderOmpLua({ ompBinPath: OMP_BIN }).lua);
		const res = rexDo([file, "--action", "no_such_action"]);
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain(`It defines: ${OMP_LUA_ACTION_NAMES.join(", ")}.`);
	});

	test.skipIf(!rexAvailable)("sanitize_paste removes every escape so pane text cannot end the paste", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			luaFunctionSource(lua, "sanitize_paste"),
			'local plain = sanitize_paste("a\\27[201~b\\27[200~c")',
			// Removing the inner marker must not re-assemble another one.
			'local nested = sanitize_paste("x\\27[20\\27[201~1~y")',
			'local mixed = sanitize_paste("l1\\r\\nl2\\0\\1\\8\\tTab\\127\\194\\155")',
			"return { plain = plain, nested = nested, mixed = mixed }",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		const out = JSON.parse(res.stdout) as Record<string, string>;
		expect(out.plain).toBe("abc");
		expect(out.nested).not.toContain("\u001b");
		expect(out.mixed).toBe("l1\nl2\tTab");
	});

	test.skipIf(!rexAvailable)("sanitize_line flattens control characters for picker text", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			luaFunctionSource(lua, "sanitize_line"),
			'return { one = sanitize_line("a\\27[31m\\nb\\r\\n  c\\t"), cut = sanitize_line("abcdefghij", 4) }',
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		const out = JSON.parse(res.stdout) as Record<string, string>;
		expect(out.one).toBe("a [31m b c");
		expect(out.cut).toBe("abcd…");
	});

	test.skipIf(!rexAvailable)("pane text helpers behave under Rex Lua", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			...["last_lines", "safe_fence", "decode_file_url", "short_id"].map((name) =>
				luaFunctionSource(lua, name),
			),
			'local fence = string.char(96)',
			"return {",
			'  last = last_lines("a\\nb\\nc\\n\\n", 2),',
			'  all = last_lines("x\\ny", 50),',
			'  empty = last_lines("  \\n", 5),',
			'  fence3 = safe_fence("plain"),',
			'  fence5 = safe_fence("a " .. string.rep(fence, 4) .. " b"),',
			'  url = decode_file_url("file://host/Users/me/My%20Dir"),',
			'  badurl = decode_file_url("file://host/a%0Ab"),',
			'  short = short_id("block:01a23398-93af-7eb1-ab9c-538faaaecde3"),',
			"}",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			last: "b\nc",
			all: "x\ny",
			empty: "",
			fence3: "```",
			fence5: "`````",
			url: "/Users/me/My Dir",
			short: "aecde3",
		});
	});

	test.skipIf(!rexAvailable)("agents sort blocked first, then errors, then by recency", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			...["STATE_ALIASES", "STATE_RANKS"].map((name) => luaTableSource(lua, name)),
			...["normalize_state", "state_rank", "sort_by_urgency"].map((name) => luaFunctionSource(lua, name)),
			"local entries = {",
			'  { idx = 1, state = normalize_state("done"), updated_at = "2026-12-04T10:00:00Z", name = "old-done" },',
			'  { idx = 2, state = normalize_state("busy"), updated_at = "2026-12-04T09:00:00Z", name = "working" },',
			'  { idx = 3, state = normalize_state("failed"), updated_at = "2026-12-04T08:00:00Z", name = "error" },',
			'  { idx = 4, state = normalize_state("waiting"), updated_at = "2026-12-04T07:00:00Z", name = "old-blocked" },',
			'  { idx = 5, state = normalize_state("waiting"), updated_at = "2026-12-04T11:00:00Z", name = "new-blocked" },',
			'  { idx = 6, state = normalize_state("???"), updated_at = "", name = "unknown" },',
			"}",
			"sort_by_urgency(entries)",
			"local names = {}",
			"for i, e in ipairs(entries) do names[i] = e.name end",
			"return names",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual([
			"new-blocked",
			"old-blocked",
			"error",
			"working",
			"old-done",
			"unknown",
		]);
	});

	test.skipIf(!rexAvailable)("sanitize_line keeps a complete trailing multi-byte character", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			luaFunctionSource(lua, "sanitize_line"),
			"return {",
			'  whole = sanitize_line("abc\\195\\169def", 5),',
			'  split = sanitize_line("abc\\195\\169def", 4),',
			'  wide = sanitize_line("ab\\226\\128\\166cd", 4),',
			"}",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			whole: "abc\u00e9\u2026",
			split: "abc\u2026",
			wide: "ab\u2026",
		});
	});

	test.skipIf(!rexAvailable)("describe_entry shows the wire-schema msg without a title", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			...["short_id", "sanitize_line", "describe_entry"].map((name) => luaFunctionSource(lua, name)),
			"return {",
			'  msg = describe_entry({ state = "blocked", block_id = "block:abc123", session_label = "s", root = { msg = "Approve edit\\nnow", kind = "permission" } }),',
			'  legacy = describe_entry({ state = "done", block_id = "block:abc123", root = { title = "T" } }),',
			"}",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			msg: "blocked(permission) \u00b7 s \u00b7 abc123 \u00b7 Approve edit now",
			legacy: "done \u00b7 abc123 \u00b7 T",
		});
	});

	test.skipIf(!rexAvailable)("resolve_cwd accepts plain paths and file URLs from pwd", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			luaFunctionSource(lua, "decode_file_url"),
			"local pwd_value",
			"local function terminal_call(method)",
			'  if method == "process" then return { foreground = {} } end',
			"  return { pwd = pwd_value }",
			"end",
			luaFunctionSource(lua, "resolve_cwd"),
			'local ctx = { session_id = "s", block_id = "b" }',
			"local out = {}",
			'pwd_value = "/Users/me/My Dir"; out.plain = resolve_cwd(ctx)',
			'pwd_value = "file://host/Users/me/My%20Dir"; out.url = resolve_cwd(ctx)',
			'pwd_value = "/bad\\npath"; out.control = resolve_cwd(ctx) or "none"',
			'pwd_value = "relative"; out.relative = resolve_cwd(ctx) or "none"',
			"return out",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			plain: "/Users/me/My Dir",
			url: "/Users/me/My Dir",
			control: "none",
			relative: "none",
		});
	});

	test.skipIf(!rexAvailable)("omp liveness follows the foreground process, not a leftover status record", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			luaFunctionSource(lua, "is_live_omp"),
			"return {",
			'  exited = is_live_omp({ app = "omp", state = "done", fg_name = "zsh", fg_pid = 200, root = { owner = { pid = 100 } } }),',
			'  stale_working = is_live_omp({ app = "omp", state = "working", fg_name = "zsh", fg_pid = 200, root = { owner = { pid = 100 } } }),',
			'  working = is_live_omp({ app = "omp", state = "working", fg_name = "omp", fg_pid = 100, root = { owner = { pid = 100 } } }),',
			'  status_only = is_live_omp({ app = "omp", state = "blocked", fg_name = "bun", fg_pid = 100, root = { owner = { pid = 100 } } }),',
			'  no_owner = is_live_omp({ app = "omp", state = "idle", root = {} }),',
			'  shell_omp = is_live_omp({ state = "idle", fg_name = "omp", fg_pid = 5 }),',
			'  other = is_live_omp({ app = "claude", state = "working", fg_name = "claude", fg_pid = 5 }),',
			'  runtime_done = is_live_omp({ app = "omp", state = "done", fg_name = "bun", fg_pid = 42, root = { owner = { pid = 42 } } }),',
			'  shell_no_owner = is_live_omp({ app = "omp", state = "working", fg_name = "zsh", fg_pid = 200, root = {} }),',
			'  no_pid_working = is_live_omp({ app = "omp", state = "working", root = {} }),',
			'  no_pid_done = is_live_omp({ app = "omp", state = "done", root = {} }),',
			"}",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			exited: false,
			stale_working: false,
			working: true,
			status_only: true,
			no_owner: true,
			shell_omp: true,
			other: false,
			runtime_done: true,
			shell_no_owner: false,
			no_pid_working: true,
			no_pid_done: false,
		});
	});

	test.skipIf(!rexAvailable)("a truncated format reply is completed from the end of the blob", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			...["MAX_FORMAT_BYTES", "MAX_BLOB_READS"].map((name) => luaLocalSource(lua, name)),
			"local blob = string.rep(\"H\", 40000) .. string.rep(\"T\", 32768)",
			"local calls = {}",
			"local function terminal_call(method, _, _, args)",
			'  calls[#calls + 1] = { method = method, offset = args.offset, max_bytes = args.max_bytes }',
			"  -- Serve at most 10000 bytes a call, like a server that returns short reads.",
			"  local data = blob:sub(args.offset + 1, args.offset + math.min(args.max_bytes, 10000))",
			"  return { data = data, total = #blob, eof = args.offset + #data >= #blob }",
			"end",
			luaFunctionSource(lua, "read_format_tail"),
			'local tail = read_format_tail("s", "b", { content = string.rep("H", 32768), id = 7, total = #blob })',
			'local whole = read_format_tail("s", "b", { content = "small", total = 5 })',
			'local no_id = read_format_tail("s", "b", { content = "x", total = 99999 })',
			"return {",
			"  tail_len = #tail,",
			'  only_t = tail:find("H") == nil,',
			"  reads = #calls,",
			"  first_offset = calls[1].offset,",
			"  whole = whole,",
			"  no_id = no_id,",
			"}",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			tail_len: 32768,
			only_t: true,
			reads: 4,
			first_offset: 40000,
			whole: "small",
			no_id: "x",
		});
	});

	test.skipIf(!rexAvailable)("blob tail drops orphaned leading bytes and advances by raw bytes", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			...["MAX_FORMAT_BYTES", "MAX_BLOB_READS"].map((name) => luaLocalSource(lua, name)),
			"local replies, offsets, limits = {}, {}, {}",
			"local function terminal_call(_, _, _, args)",
			"  offsets[#offsets + 1] = args.offset",
			"  limits[#limits + 1] = args.max_bytes",
			"  return table.remove(replies, 1)",
			"end",
			luaFunctionSource(lua, "read_format_tail"),
			"local out = {}",
			// Two orphaned continuation bytes arrive as two U+FFFD replacement characters (3 bytes each).
			'replies = { { data = "\\239\\191\\189\\239\\191\\189abc", eof = false }, { data = "def", eof = true } }',
			"offsets = {}",
			'out.replaced = read_format_tail("s", "b", { id = 1, total = 32868, content = "head" })',
			"out.replaced_offsets = offsets",
			"out.limit = limits[1]",
			// Raw orphaned bytes (what a mock caller sends) count one byte each.
			'replies = { { data = "\\128\\128xyz", eof = false }, { data = "!", eof = true } }',
			"offsets = {}",
			'out.raw = read_format_tail("s", "b", { id = 1, total = 32868, content = "head" })',
			"out.raw_offsets = offsets",
			"return out",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		const out = JSON.parse(res.stdout) as Record<string, unknown>;
		expect(out.replaced).toBe("abcdef");
		expect(out.replaced_offsets).toEqual([100, 105]);
		expect(out.limit).toBe(65536);
		expect(out.raw).toBe("xyz!");
		expect(out.raw_offsets).toEqual([100, 105]);
	});
});
