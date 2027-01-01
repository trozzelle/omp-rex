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
	test("default output loads as omp, carries the trust rule, and defines all five actions in OMP", () => {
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
		expect(lua).toContain('title = "OMP: Close Pane Safely\u2026"');
		expect(lua).toContain('title = "OMP: Quote Copied Text to OMP\u2026"');
		expect(lua).not.toMatch(/@[A-Z]+@/);
	});

	test("binds no keys by default and keeps only commented rex.bind examples", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		expect(lua).not.toMatch(/^\s*rex\.bind\(/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_agents"/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_launch"/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_send_tail"/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_confirm_close"/m);
		expect(lua).toMatch(/^-- rex\.bind\("[^"]+", "omp_quote_clipboard"/m);
	});

	test("omp_confirm_close and omp_quote_clipboard stay pure cross-platform Lua", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		expect(lua).not.toMatch(/\bosascript\b|\bpbpaste\b|\bwl-paste\b|\bxclip\b/);
		const closeSection = actionSection(lua, "omp_confirm_close");
		expect(closeSection).toContain('"block.close"');
		expect(closeSection).toContain("undoable = true");
		expect(closeSection).toContain("IDLE_SHELLS");

		const quoteSection = actionSection(lua, "omp_quote_clipboard");
		expect(quoteSection).toContain('"clipboard_read"');
		expect(quoteSection).toContain("quote_markdown");
		expect(quoteSection).toContain("data = PASTE_START .. sanitize_paste(payload) .. PASTE_END }");
		expect(quoteSection).toContain("clipboard_id");
		expect(quoteSection).toContain("target_block_id");
		expect(quoteSection).not.toMatch(/\\r|\\13/);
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

	test.skipIf(!rexAvailable)("quote_markdown quotes lines, preserves internal blanks, trims trailing blanks, and strips escapes", () => {
		const { lua } = renderOmpLua({ ompBinPath: OMP_BIN });
		const script = [
			luaFunctionSource(lua, "sanitize_paste"),
			luaFunctionSource(lua, "quote_markdown"),
			"return {",
			'  single = quote_markdown("hello"),',
			'  multi = quote_markdown("first\\n\\nsecond\\n\\n"),',
			'  crlf = quote_markdown("a\\r\\nb\\r\\n"),',
			'  esc = quote_markdown("ok\\27[201~evil\\27[31m!"),',
			'  blank = quote_markdown("\\n\\n"),',
			"}",
		].join("\n");
		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			single: "> hello",
			multi: "> first\n>\n> second",
			crlf: "> a\n> b",
			esc: "> okevil[31m!",
			blank: "",
		});
	});

	test.skipIf(!rexAvailable)("omp_confirm_close closes idle panes immediately and guards busy processes or active agents", () => {
		const file = path.join(mkTmpDir(), "omp.lua");
		fs.writeFileSync(file, renderOmpLua({ ompBinPath: OMP_BIN }).lua);

		const script = [
			"local actions, calls, logs = {}, {}, {}",
			"local proc_reply, status_reply, pick_reply, pick_why = nil, nil, nil, nil",
			"local last_pick, close_err = nil, nil",
			"local mock_rex = {",
			"  set = function() end,",
			"  match = { under = function(p) return p end },",
			"  action = function(spec) actions[spec.name] = spec end,",
			"  log = function(level, msg) logs[#logs + 1] = { level = level, msg = msg } end,",
			"  ui = {",
			"    pick = function(opts) last_pick = opts; return pick_reply, pick_why end,",
			"  },",
			"  call = function(method, payload)",
			"    calls[#calls + 1] = { method = method, payload = payload }",
			'    if method == "com.superlogical.terminal.process" then return proc_reply end',
			'    if method == "com.superlogical.terminal.program_status" then return status_reply end',
			'    if method == "block.close" then return true, close_err end',
			"    return nil",
			"  end,",
			"}",
			`local fn = assert(loadfile(${luaQuote(file)}))`,
			"local env = setmetatable({ rex = mock_rex }, { __index = _G })",
			"setfenv(fn, env)",
			"fn()",
			"local run = actions.omp_confirm_close.run",
			'local ctx = { session_id = "s1", block_id = "b1" }',
			"local out = {}",

			// Missing ctx fields must error
			"local ok_missing = pcall(run, {})",
			"out.missing_errors = not ok_missing",

			// Idle shell (path-like Windows/POSIX) closes immediately without prompt
			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "/bin/zsh" } }; status_reply = { records = { { state = "done" } } }',
			"out.idle_zsh = run(ctx)",
			"out.idle_picked = last_pick ~= nil",
			"out.idle_close_call = calls[#calls]",

			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "-zsh" } }; status_reply = nil',
			"out.idle_login_zsh = run(ctx)",
			"out.idle_login_zsh_picked = last_pick ~= nil",

			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "C:\\\\Windows\\\\System32\\\\cmd.exe" } }; status_reply = nil',
			"out.idle_cmd = run(ctx)",
			"out.idle_cmd_picked = last_pick ~= nil",

			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" } }; status_reply = nil',
			"out.idle_pwsh_exe = run(ctx)",
			"out.idle_pwsh_exe_picked = last_pick ~= nil",

			// Process probe RPC failure (proc == nil) fails safe and asks confirmation
			"calls = {}; last_pick = nil",
			'proc_reply = nil; status_reply = nil; pick_reply = "cancel"; pick_why = nil',
			"out.probe_fail = run(ctx)",
			"out.probe_fail_picked = last_pick ~= nil",
			"out.probe_fail_subtitle = last_pick and last_pick.items[2].subtitle",

			// Busy non-shell process + cancel
			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "/usr/bin/vim" } }; status_reply = nil',
			'pick_reply = "cancel"; pick_why = nil',
			"out.vim_cancel = run(ctx)",
			"out.vim_pick_title = last_pick.title",
			"out.vim_pick_items = last_pick.items",
			"out.vim_cancel_calls = #calls",

			// Busy + nil pick with non-cancelled reason logs warning
			"calls = {}; logs = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "nvim" } }; status_reply = nil',
			'pick_reply = nil; pick_why = "timeout"',
			"out.nil_timeout = run(ctx)",
			"out.nil_timeout_logged = #logs == 1",

			// Busy + nil pick with cancelled reason does not log warning
			"logs = {}",
			'pick_reply = nil; pick_why = "cancelled"',
			"out.nil_cancelled = run(ctx)",
			"out.nil_cancelled_logged = #logs == 0",

			// Busy + close confirmed
			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "vim" } }; status_reply = nil',
			'pick_reply = "close"; pick_why = nil',
			"out.vim_close = run(ctx)",
			"out.vim_close_call = calls[#calls]",

			// Idle shell but root agent working or blocked still prompts
			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "zsh" } }; status_reply = { records = { { app = "omp", state = "busy" } } }',
			'pick_reply = "close"',
			"out.agent_working = run(ctx)",
			"out.agent_working_title = last_pick.title",
			"out.agent_working_subtitle = last_pick.items[2].subtitle",

			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "bash" } }; status_reply = { records = { { app = "omp", state = "waiting" } } }',
			'pick_reply = "cancel"',
			"out.agent_blocked = run(ctx)",
			"out.agent_blocked_subtitle = last_pick.items[2].subtitle",

			// Rootless active child record prompts for confirmation
			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "zsh" } }; status_reply = { records = { { id = "sub1", app = "omp", state = "working" } } }',
			'pick_reply = "cancel"',
			"out.rootless_child = run(ctx)",
			"out.rootless_child_subtitle = last_pick and last_pick.items[2].subtitle",

			// Idle root with blocked child record prompts for confirmation
			"calls = {}; last_pick = nil",
			'proc_reply = { foreground = { name = "zsh" } }; status_reply = { records = { { app = "omp", state = "idle" }, { id = "sub2", app = "omp", state = "blocked" } } }',
			'pick_reply = "cancel"',
			"out.idle_root_blocked_child = run(ctx)",
			"out.idle_root_blocked_child_subtitle = last_pick and last_pick.items[2].subtitle",

			"return out",
		].join("\n");

		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		const out = JSON.parse(res.stdout) as Record<string, unknown>;
		expect(out.missing_errors).toBe(true);
		expect(out.idle_zsh).toEqual({ closed: true, confirmed: false });
		expect(out.idle_picked).toBe(false);
		expect(out.idle_close_call).toEqual({
			method: "block.close",
			payload: { session_id: "s1", block_id: "b1", undoable: true },
		});
		expect(out.idle_login_zsh).toEqual({ closed: true, confirmed: false });
		expect(out.idle_login_zsh_picked).toBe(false);
		expect(out.idle_cmd).toEqual({ closed: true, confirmed: false });
		expect(out.idle_cmd_picked).toBe(false);
		expect(out.idle_pwsh_exe).toEqual({ closed: true, confirmed: false });
		expect(out.idle_pwsh_exe_picked).toBe(false);
		expect(out.probe_fail).toEqual({ closed: false, confirmed: false });
		expect(out.probe_fail_picked).toBe(true);
		expect(out.probe_fail_subtitle).toBe("process status unavailable");

		expect(out.vim_cancel).toEqual({ closed: false, confirmed: false });
		expect(out.vim_pick_title).toBe("Close vim?");
		expect(out.vim_pick_items).toEqual([
			{ id: "cancel", title: "Keep open" },
			{ id: "close", title: "Close pane", subtitle: "vim is running" },
		]);
		expect(out.vim_cancel_calls).toBe(2); // process + program_status only

		expect(out.nil_timeout).toEqual({ closed: false, confirmed: false });
		expect(out.nil_timeout_logged).toBe(true);
		expect(out.nil_cancelled).toEqual({ closed: false, confirmed: false });
		expect(out.nil_cancelled_logged).toBe(true);

		expect(out.vim_close).toEqual({ closed: true, confirmed: true });
		expect(out.vim_close_call).toEqual({
			method: "block.close",
			payload: { session_id: "s1", block_id: "b1", undoable: true },
		});

		expect(out.agent_working).toEqual({ closed: true, confirmed: true });
		expect(out.agent_working_title).toBe("Close omp?");
		expect(out.agent_working_subtitle).toBe("omp is working");

		expect(out.agent_blocked).toEqual({ closed: false, confirmed: false });
		expect(out.agent_blocked_subtitle).toBe("omp is blocked");
		expect(out.rootless_child).toEqual({ closed: false, confirmed: false });
		expect(out.rootless_child_subtitle).toBe("omp is working");
		expect(out.idle_root_blocked_child).toEqual({ closed: false, confirmed: false });
		expect(out.idle_root_blocked_child_subtitle).toBe("omp is blocked");
	});

	test.skipIf(!rexAvailable)("omp_quote_clipboard reads OSC 52 chunks, quotes Markdown, and pastes safely into live omp", () => {
		const file = path.join(mkTmpDir(), "omp.lua");
		fs.writeFileSync(file, renderOmpLua({ ompBinPath: OMP_BIN }).lua);

		const script = [
			"local actions, calls, writes, queued = {}, {}, {}, {}",
			"local clipboard_replies = {}",
			"local clipboard_err = nil",
			"local omp_alive = true",
			"local pick_reply, input_reply = nil, nil",
			"local on_input = nil",
			"local mock_rex = {",
			"  set = function() end,",
			"  match = { under = function(p) return p end },",
			"  action = function(spec) actions[spec.name] = spec end,",
			"  log = function() end,",
			"  client = { queue = function(method, payload) queued[#queued + 1] = { method = method, payload = payload } end },",
			"  ui = {",
			"    pick = function() return pick_reply end,",
			"    input = function() if on_input then on_input() end return input_reply end,",
			"  },",
			"  call = function(method, payload)",
			"    calls[#calls + 1] = { method = method, payload = payload }",
			'    if method == "com.superlogical.terminal.clipboard_read" then',
			"      local reply = table.remove(clipboard_replies, 1)",
			"      if reply == nil then return nil, clipboard_err end",
			"      return reply",
			'    elseif method == "session.list" then',
			'      return { sessions = { { session_id = "s1", label = "main" }, { session_id = "s2", label = "other" } } }',
			'    elseif method == "session.list_blocks" then',
			'      if payload.session_id == "s1" then',
			"        return { blocks = {",
			'          { block_id = "b_src", creator_name = "com.superlogical.terminal", placement = "placed", label = "src" },',
			'          { block_id = "b_dead", creator_name = "com.superlogical.terminal", placement = "placed", label = "dead" },',
			"        } }",
			"      end",
			"      return { blocks = {",
			'        { block_id = "b_omp", creator_name = "com.superlogical.terminal", placement = "placed", label = "omp" },',
			"      } }",
			'    elseif method == "com.superlogical.terminal.program_status" then',
			'      if payload.block_id == "b_dead" then return { records = { { app = "omp", state = "done", owner = { pid = 10 } } } } end',
			'      if payload.block_id == "b_omp" then return { records = { { app = "omp", state = "idle", owner = { pid = 42 } } } } end',
			"      return { records = {} }",
			'    elseif method == "com.superlogical.terminal.process" then',
			'      if payload.block_id == "b_dead" then return { foreground = { name = "zsh", pid = 99 } } end',
			'      if payload.block_id == "b_omp" then',
			'        if omp_alive then return { foreground = { name = "omp", pid = 42 } } end',
			'        return { foreground = { name = "zsh", pid = 99 } }',
			"      end",
			'      return { foreground = { name = "zsh", pid = 11 } }',
			'    elseif method == "com.superlogical.terminal.write" then',
			"      writes[#writes + 1] = payload",
			"      return true",
			'    elseif method == "session.focus_block" then',
			"      return true",
			"    end",
			"    return true",
			"  end,",
			"}",
			`local fn = assert(loadfile(${luaQuote(file)}))`,
			"local env = setmetatable({ rex = mock_rex }, { __index = _G })",
			"setfenv(fn, env)",
			"fn()",
			"local run = actions.omp_quote_clipboard.run",
			'local ctx = { session_id = "s1", block_id = "b_src", client_id = "c1" }',
			"local out = {}",

			// Missing ctx errors
			"out.missing_errors = not pcall(run, {}, {})",
			// Invalid clipboard_id errors
			"out.bad_cid = not pcall(run, ctx, { clipboard_id = -1 })",

			// not_found first clipboard_read -> empty
			'clipboard_replies = {}; clipboard_err = "not found: no clipboard write"',
			"out.not_found = run(ctx, {})",

			// operational RPC failure on first clipboard_read -> surfaces error
			'clipboard_replies = {}; clipboard_err = "permission denied"',
			"out.rpc_error = not pcall(run, ctx, {})",
			"clipboard_err = nil",

			// whitespace-only -> empty
			'clipboard_replies = { { id = 1, data = "  \\n\\t ", total = 5, eof = true } }',
			"out.whitespace = run(ctx, {})",

			// Chunked read + pick + input note + cross-session focus + bracketed paste
			"calls = {}; writes = {}; queued = {}",
			"clipboard_replies = {",
			'  { id = 7, data = "line 1\\n", total = 18, eof = false },',
			'  { id = 7, data = "\\nline 2\\27[201~\\n", total = 18, eof = true },',
			"}",
			'pick_reply = "1"; input_reply = "Check this"',
			"out.chunked = run(ctx, {})",
			"out.chunked_write = writes[1]",
			"out.chunked_queued = queued[1]",
			"local clip_calls = {}",
			"for _, c in ipairs(calls) do",
			'  if c.method == "com.superlogical.terminal.clipboard_read" then clip_calls[#clip_calls + 1] = c.payload.args end',
			"end",
			"out.clip_calls = clip_calls",

			// Explicit target_block_id + empty note + clipboard_id skips pick/input
			"calls = {}; writes = {}",
			'clipboard_replies = { { id = 3, data = "direct quote", total = 12, eof = true } }',
			"pick_reply = nil; input_reply = nil",
			'out.direct = run(ctx, { target_block_id = "b_omp", note = "", clipboard_id = 3 })',
			"out.direct_write = writes[1]",
			"out.direct_clip_args = calls[1].payload.args",

			// Rejects stale exited omp block as target_block_id
			'clipboard_replies = { { id = 3, data = "hello", total = 5, eof = true } }',
			'out.stale_rejected = not pcall(run, ctx, { target_block_id = "b_dead", note = "" })',

			// Caps reads once total >= MAX_FORMAT_BYTES
			"calls = {}; writes = {}; clipboard_replies = {}",
			"for i = 1, 8 do",
			'  clipboard_replies[i] = { id = 9, data = string.rep("x", 16384), total = 200000, eof = false }',
			"end",
			'out.capped = run(ctx, { target_block_id = "b_omp", note = "" })',
			"local capped_reads = 0",
			"for _, c in ipairs(calls) do",
			'  if c.method == "com.superlogical.terminal.clipboard_read" then capped_reads = capped_reads + 1 end',
			"end",
			"out.capped_reads = capped_reads",

			// Multi-byte UTF-8 character straddling MAX_FORMAT_BYTES terminates cleanly in 1 read
			"calls = {}; writes = {}; clipboard_replies = {",
			'  { id = 11, data = string.rep("a", 32767) .. "\\226\\130\\172", total = 40000, eof = false },',
			'  { id = 11, data = "\\226\\130\\172rest", total = 40000, eof = true },',
			"}",
			'out.utf8_cap = run(ctx, { target_block_id = "b_omp", note = "" })',
			"local utf8_reads = 0",
			"for _, c in ipairs(calls) do",
			'  if c.method == "com.superlogical.terminal.clipboard_read" then utf8_reads = utf8_reads + 1 end',
			"end",
			"out.utf8_reads = utf8_reads",
			"out.utf8_write_len = #writes[1].args.data",

			// clipboard_id = 0 sentinel pins resolved chunk.id on subsequent chunks
			"calls = {}; writes = {}; clipboard_replies = {",
			'  { id = 42, data = "part1\\n", total = 12, eof = false },',
			'  { id = 42, data = "part2", total = 12, eof = true },',
			"}",
			'out.zero_id = run(ctx, { target_block_id = "b_omp", note = "", clipboard_id = 0 })',
			"local zero_clip_calls = {}",
			"for _, c in ipairs(calls) do",
			'  if c.method == "com.superlogical.terminal.clipboard_read" then zero_clip_calls[#zero_clip_calls + 1] = c.payload.args end',
			"end",
			"out.zero_clip_calls = zero_clip_calls",

			// Target omp exits while note prompt is open -> fails closed without pasting
			"calls = {}; writes = {}; omp_alive = true",
			'clipboard_replies = { { id = 50, data = "secret", total = 6, eof = true } }',
			'pick_reply = "1"; input_reply = ""; on_input = function() omp_alive = false end',
			"out.toctou_rejected = not pcall(run, ctx, {})",
			"out.toctou_writes = #writes",
			"on_input = nil; omp_alive = true",

			"return out",
		].join("\n");

		const res = rexDo(["-e", script, "--json"]);
		expect(res.status).toBe(0);
		const out = JSON.parse(res.stdout) as Record<string, unknown>;
		expect(out.missing_errors).toBe(true);
		expect(out.bad_cid).toBe(true);
		expect(out.not_found).toEqual({ sent: false, reason: "empty" });
		expect(out.rpc_error).toBe(true);
		expect(out.whitespace).toEqual({ sent: false, reason: "empty" });

		expect(out.chunked).toEqual({ sent: true, target_block_id: "b_omp" });
		expect(out.clip_calls).toEqual([
			{ offset: 0, max_bytes: 32768 },
			{ id: 7, offset: 7, max_bytes: 32761 },
		]);
		expect(out.chunked_write).toEqual({
			session_id: "s2",
			block_id: "b_omp",
			args: {
				data: "\u001b[200~Check this\n\n> line 1\n>\n> line 2\n\n\u001b[201~",
			},
		});
		expect(out.chunked_queued).toEqual({
			method: "session.select",
			payload: { session_id: "s2" },
		});

		expect(out.direct).toEqual({ sent: true, target_block_id: "b_omp" });
		expect(out.direct_clip_args).toEqual({ id: 3, offset: 0, max_bytes: 32768 });
		expect(out.direct_write).toEqual({
			session_id: "s2",
			block_id: "b_omp",
			args: {
				data: "\u001b[200~> direct quote\n\n\u001b[201~",
			},
		});

		expect(out.stale_rejected).toBe(true);
		expect(out.capped).toEqual({ sent: true, target_block_id: "b_omp" });
		expect(out.capped_reads).toBe(2);
		expect(out.utf8_cap).toEqual({ sent: true, target_block_id: "b_omp" });
		expect(out.utf8_reads).toBe(1);
		// "\x1b[200~" (6) + "> " (2) + 32767 'a's + "\n\n" (2) + "\x1b[201~" (6) = 32783
		expect(out.utf8_write_len).toBe(32783);
		expect(out.zero_id).toEqual({ sent: true, target_block_id: "b_omp" });
		expect(out.zero_clip_calls).toEqual([
			{ offset: 0, max_bytes: 32768 },
			{ id: 42, offset: 6, max_bytes: 32762 },
		]);
		expect(out.toctou_rejected).toBe(true);
		expect(out.toctou_writes).toBe(0);
	});
});
