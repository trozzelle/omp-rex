import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildResumeCommand } from "../src/cli-flags.ts";
import { computeOsc7577Mac } from "../src/osc7577.ts";
import {
	MAC_APP_REX_BIN,
	detectRuleDrift,
	generateRexRuleLua,
	parseRexConfigCheck,
} from "../src/rex.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const HAS_OMP = spawnSync("which", ["omp"]).status === 0;
const REX_BIN =
	spawnSync("which", ["rex"]).status === 0
		? "rex"
		: fs.existsSync(MAC_APP_REX_BIN)
			? MAC_APP_REX_BIN
			: null;
const HAS_PYTHON3 = spawnSync("which", ["python3"]).status === 0;

function runOmpInPty(args: {
	token: string;
	extraOmpArgs: string[];
	homeDir: string;
	cwd: string;
	signalAfterMs?: number;
	signalName?: "SIGTERM" | "SIGHUP";
	timeoutSec?: number;
}): { output: string; childPid: number; exitCode: number } {
	const py = `
import os, pty, select, signal, subprocess, sys, time, json

home = sys.argv[1]
cwd = sys.argv[2]
token = sys.argv[3]
sig_ms = int(sys.argv[4])
sig_name = sys.argv[5]
timeout_s = float(sys.argv[6])
omp_args = json.loads(sys.argv[7])

env = os.environ.copy()
for k in ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "PI_CONFIG_FILES", "OMP_PROFILE", "PI_PROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TMUX", "STY", "SCRIPT"]:
    env.pop(k, None)
env["HOME"] = home
env["OSC7577_TOKEN"] = token
env["TERM"] = "xterm-256color"

master, slave = pty.openpty()
proc = subprocess.Popen(
    ["omp", *omp_args],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=cwd,
    env=env,
    close_fds=True,
    start_new_session=True,
)
os.close(slave)

buf = bytearray()
start = time.monotonic()
sent_sig = False
osc_seen_at = None
while True:
    elapsed = time.monotonic() - start
    if osc_seen_at is None and b"\\x1b]7577;" in buf:
        osc_seen_at = elapsed
    should_signal = (
        (osc_seen_at is not None and elapsed - osc_seen_at >= 0.15)
        or (sig_ms > 0 and elapsed * 1000 >= sig_ms)
    )
    if not sent_sig and should_signal:
        sent_sig = True
        sig = signal.SIGTERM if sig_name == "SIGTERM" else signal.SIGHUP
        try:
            os.kill(proc.pid, sig)
        except ProcessLookupError:
            pass
    if elapsed >= timeout_s:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        break
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 65536)
            if not chunk:
                break
            buf.extend(chunk)
        except OSError:
            break
    if proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2:
                break
            try:
                chunk = os.read(master, 65536)
                if not chunk:
                    break
                buf.extend(chunk)
            except OSError:
                break
        break

os.close(master)
rc = proc.wait()
sys.stdout.write(json.dumps({"pid": proc.pid, "rc": rc, "output": buf.decode("utf-8", errors="replace")}))
`;
	const res = spawnSync(
		"python3",
		[
			"-c",
			py,
			args.homeDir,
			args.cwd,
			args.token,
			String(args.signalAfterMs ?? 2500),
			args.signalName ?? "SIGTERM",
			String(args.timeoutSec ?? 12),
			JSON.stringify(args.extraOmpArgs),
		],
		{ encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
	);
	if (res.status !== 0) {
		throw new Error(`PTY harness failed (${res.status}): ${res.stderr}`);
	}
	const parsed = JSON.parse(res.stdout);
	return { output: parsed.output, childPid: parsed.pid, exitCode: parsed.rc };
}

function extractOsc7577(output: string): string[] {
	const matches = output.matchAll(/\x1b\]7577;([^\x1b\x07]+)(?:\x1b\\|\x07)/g);
	return Array.from(matches, (m) => m[1]);
}

describe.skipIf(!HAS_OMP || !HAS_PYTHON3)("real OMP PTY end-to-end", () => {
	test(
		"emits MAC-valid OSC 7577 report on existing session resume and does NOT emit clear on SIGTERM",
		() => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-pty-"));
			const workDir = path.join(tmp, "proj");
			fs.mkdirSync(workDir, { recursive: true });
			const sessionUuid = "01a165a8-7467-71cb-b28d-0704b3a35a64";
			const sessDir = path.join(tmp, "home", ".omp", "agent", "sessions", "-proj");
			fs.mkdirSync(sessDir, { recursive: true });
			const sessFile = path.join(sessDir, `2026-11-27T00-00-00-000Z_${sessionUuid}.jsonl`);
			fs.writeFileSync(
				sessFile,
				`${JSON.stringify({ type: "session", version: 3, id: sessionUuid, timestamp: "2026-11-27T00:00:00.000Z", cwd: workDir })}\n`,
			);

			const token = "pty-e2e-test-token-1234567890";
			try {
				const res = runOmpInPty({
					token,
					homeDir: path.join(tmp, "home"),
					cwd: workDir,
					extraOmpArgs: ["--no-extensions", "-e", REPO_ROOT, "--resume", sessFile],
					signalAfterMs: 3500,
					signalName: "SIGTERM",
					timeoutSec: 12,
				});

				const bodies = extractOsc7577(res.output);
				expect(bodies.length).toBeGreaterThanOrEqual(1);
				for (const body of bodies) {
					expect(body).not.toContain("clear=1");
					const macIdx = body.lastIndexOf(":mac=");
					expect(macIdx).toBeGreaterThan(0);
					const prefix = body.slice(0, macIdx);
					const mac = body.slice(macIdx + 5);
					expect(mac).toBe(computeOsc7577Mac(prefix, token));
				}
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		20_000,
	);

	test(
		"does NOT emit clear=1 on SIGHUP",
		() => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-sighup-"));
			const workDir = path.join(tmp, "proj");
			fs.mkdirSync(workDir, { recursive: true });
			const sessionUuid = "01a165a8-7467-71cb-b28d-0704b3a35a65";
			const sessDir = path.join(tmp, "home", ".omp", "agent", "sessions", "-proj");
			fs.mkdirSync(sessDir, { recursive: true });
			const sessFile = path.join(sessDir, `2026-11-27T00-00-00-000Z_${sessionUuid}.jsonl`);
			fs.writeFileSync(
				sessFile,
				`${JSON.stringify({ type: "session", version: 3, id: sessionUuid, timestamp: "2026-11-27T00:00:00.000Z", cwd: workDir })}\n`,
			);

			const token = "pty-sighup-test-token-123456789";
			try {
				const res = runOmpInPty({
					token,
					homeDir: path.join(tmp, "home"),
					cwd: workDir,
					extraOmpArgs: ["--no-extensions", "-e", REPO_ROOT, "--resume", sessFile],
					signalAfterMs: 3500,
					signalName: "SIGHUP",
					timeoutSec: 12,
				});
				const bodies = extractOsc7577(res.output);
				expect(bodies.length).toBeGreaterThanOrEqual(1);
				expect(bodies.every((b) => !b.includes("clear=1"))).toBe(true);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		20_000,
	);

	test(
		"scrubs OSC7577_TOKEN from process.env, C environ, and node:child_process for subsequent extensions",
		() => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-scrub-"));
			const probeDir = path.join(tmp, "probe");
			fs.mkdirSync(probeDir, { recursive: true });
			const probeExt = path.join(probeDir, "index.ts");
			fs.writeFileSync(
				probeExt,
				`import { spawnSync } from "node:child_process";
import { dlopen, FFIType, suffix } from "bun:ffi";
export default function () {
  const jsVal = process.env.OSC7577_TOKEN ?? "";
  const nodeChild = spawnSync("printenv", ["OSC7577_TOKEN"], { encoding: "utf8" }).stdout.trim();
  const libName = process.platform === "darwin" ? \`libSystem.\${suffix}\` : \`libc.\${suffix}.6\`;
  const libc = dlopen(libName, { getenv: { args: [FFIType.cstring], returns: FFIType.cstring } });
  const cVal = libc.symbols.getenv(Buffer.from("OSC7577_TOKEN\\0"));
  libc.close();
  process.stderr.write("SCRUB_CHECK=" + JSON.stringify({ jsVal, nodeChild, cVal }) + "\\n");
}
`,
			);
			try {
				const res = spawnSync(
					"omp",
					[
						"models",
						"find",
						"__none__",
						"--json",
						"--no-extensions",
						"-e",
						REPO_ROOT,
						"-e",
						probeExt,
					],
					{
						encoding: "utf8",
						env: {
							...process.env,
							HOME: path.join(tmp, "home"),
							OSC7577_TOKEN: "scrub-check-token-1234567890",
						},
					},
				);
				const match = res.stderr.match(/SCRUB_CHECK=(\{[^\n]+\})/);
				expect(match).not.toBeNull();
				const parsed = JSON.parse(match![1]);
				expect(parsed.jsVal).toBe("");
				expect(parsed.nodeChild).toBe("");
				expect(parsed.cVal).toBeNull();
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		20_000,
	);
});

describe.skipIf(!REX_BIN)("opt-in Rex CLI rule validation", () => {
	test("rex config check --json accepts generated full and minimal rules with zero warnings and zero drift", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-lua-"));
		try {
			for (const variant of ["full", "minimal"] as const) {
				const luaPath = path.join(tmp, `${variant}.lua`);
				fs.writeFileSync(luaPath, generateRexRuleLua(variant));
				const res = spawnSync(REX_BIN!, ["config", "check", "--json", luaPath], {
					encoding: "utf8",
				});
				expect(res.status).toBe(0);
				const parsedJson = JSON.parse(res.stdout);
				expect(parsedJson.diagnostics).toEqual([]);
				const parsed = parseRexConfigCheck(res.stdout);
				expect(parsed.ok).toBe(true);
				if (!parsed.ok) continue;
				const active = parsed.rule;
				expect(active).not.toBeNull();
				expect(active!.hasFlagsTable).toBe(variant === "full");
				if (variant === "full") {
					expect(detectRuleDrift(active!)).toEqual([]);
				}
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("supports real Rex bare flag override (flags.--model = 'drop') and strict empty flags = {}", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-lua-override-"));
		try {
			fs.writeFileSync(path.join(tmp, "omp-resume.lua"), generateRexRuleLua("full"));

			const overrideLua = path.join(tmp, "override.lua");
			fs.writeFileSync(
				overrideLua,
				'require("omp-resume")\nrex.set("resume.trust.omp.flags.--model", "drop")\n',
			);
			const overrideRes = spawnSync(REX_BIN!, ["config", "check", "--json", overrideLua], {
				encoding: "utf8",
			});
			expect(overrideRes.status).toBe(0);
			const parsedOverride = parseRexConfigCheck(overrideRes.stdout);
			expect(parsedOverride.ok).toBe(true);
			if (parsedOverride.ok && parsedOverride.rule) {
				expect(detectRuleDrift(parsedOverride.rule)).toEqual([]);
				expect(
					buildResumeCommand({
						sessionId: "01a165a8-7467-71cb-b28d-0704b3a35a64",
						launch: {
							argv: ["bun", "/$bunfs/root/omp", "--model", "opus"],
							execBasename: "omp",
							cwd: "/work/repo",
							envFlags: {
								OMP_PROFILE: false,
								PI_PROFILE: false,
								PI_CODING_AGENT_DIR: false,
								PI_CONFIG_DIR: false,
								PI_CONFIG_FILES: false,
							},
						},
						trustRule: parsedOverride.rule,
					}),
				).toEqual({
					ok: true,
					argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
				});
			}

			const emptyFlagsLua = path.join(tmp, "empty-flags.lua");
			fs.writeFileSync(
				emptyFlagsLua,
				'rex.set("resume.trust.omp", {\n  command = { "omp", { "--resume", "--restore" }, rex.match.uuid },\n  flags = {},\n})\n',
			);
			const emptyRes = spawnSync(REX_BIN!, ["config", "check", "--json", emptyFlagsLua], {
				encoding: "utf8",
			});
			expect(emptyRes.status).toBe(0);
			const parsedEmpty = parseRexConfigCheck(emptyRes.stdout);
			expect(parsedEmpty.ok).toBe(true);
			if (parsedEmpty.ok && parsedEmpty.rule) {
				expect(parsedEmpty.rule.hasFlagsTable).toBe(true);
				expect(parsedEmpty.rule.flags).toEqual({});
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
