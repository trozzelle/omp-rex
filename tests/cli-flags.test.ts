import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	OMP_FLAG_SPECS,
	buildResumeCommand,
	inspectLaunchArgs,
	type BuildResumeCommandParams,
} from "../src/cli-flags.ts";
import type { SessionEnvVar } from "../src/process-ledger.ts";
import type { RexTrustRule } from "../src/rex.ts";

const SESSION_ID = "01a165a8-7467-71cb-b28d-0704b3a35a64";

const EMPTY_ENV: Record<SessionEnvVar, boolean> = {
	OMP_PROFILE: false,
	PI_PROFILE: false,
	PI_CODING_AGENT_DIR: false,
	PI_CONFIG_DIR: false,
	PI_CONFIG_FILES: false,
};

function baseParams(
	userArgs: string[],
	overrides: {
		sessionId?: string;
		resumeMode?: "resume" | "restore";
		launchExecBasename?: string;
		rawArgv?: string[];
		launchCwd?: string;
		sessionCwd?: string;
		launchEnvFlags?: Record<SessionEnvVar, boolean>;
		allowEnvVars?: string[];
		trustRule?: RexTrustRule | null;
	} = {},
): BuildResumeCommandParams {
	return {
		sessionId: overrides.sessionId ?? SESSION_ID,
		resumeMode: overrides.resumeMode,
		launch: {
			argv: overrides.rawArgv ?? ["bun", "/$bunfs/root/omp-darwin-arm64", ...userArgs],
			execBasename: overrides.launchExecBasename ?? "omp",
			cwd: overrides.launchCwd ?? "/work/repo",
			envFlags: overrides.launchEnvFlags ?? { ...EMPTY_ENV },
		},
		sessionCwd: overrides.sessionCwd,
		allowEnvVars: overrides.allowEnvVars,
		trustRule: overrides.trustRule,
	};
}

describe("inspectLaunchArgs", () => {
	test("detects --no-tools and inline prompt flags using the arity-aware parser", () => {
		expect(inspectLaunchArgs(["bun", "/$bunfs/root/omp", "--no-tools"])).toEqual({
			hasNoTools: true,
			inlinePromptWarning: false,
		});
		// Value of a value-taking flag must NOT be mistaken for --no-tools.
		expect(inspectLaunchArgs(["bun", "/$bunfs/root/omp", "--model", "--no-tools"])).toEqual({
			hasNoTools: false,
			inlinePromptWarning: false,
		});
		expect(
			inspectLaunchArgs(["bun", "/$bunfs/root/omp", "--prompt-cache-key", "--no-tools"]),
		).toEqual({
			hasNoTools: false,
			inlinePromptWarning: false,
		});
		expect(inspectLaunchArgs(["bun", "/$bunfs/root/omp", "--no-tools=false"])).toEqual({
			hasNoTools: false,
			inlinePromptWarning: false,
		});
		expect(inspectLaunchArgs(["bun", "/$bunfs/root/omp", "--", "--no-tools"])).toEqual({
			hasNoTools: false,
			inlinePromptWarning: false,
		});
		expect(
			inspectLaunchArgs(["bun", "/$bunfs/root/omp", "--system-prompt", "You are helpful."]),
		).toEqual({
			hasNoTools: false,
			inlinePromptWarning: true,
		});
	});
});

describe("buildResumeCommand", () => {
	test("preserves --flag=val verbatim, drops session-selector flags including -c, and builds full argv", () => {
		const res = buildResumeCommand(
			baseParams(["-c", "--model=opus", "-e", "/abs/ext.ts", "--resume", "abc", "hello prompt"]),
		);
		expect(res).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID, "--model=opus", "-e", "/abs/ext.ts"],
		});

		const restored = buildResumeCommand(baseParams(["--model", "opus"], { resumeMode: "restore" }));
		expect(restored).toEqual({
			ok: true,
			argv: ["omp", "--restore", SESSION_ID, "--model", "opus"],
		});
	});

	test("keeps --plan with optional model arg and without arg", () => {
		const withVal = buildResumeCommand(baseParams(["--plan", "opus", "--yolo"]));
		expect(withVal).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID, "--plan", "opus", "--yolo"],
		});

		const bare = buildResumeCommand(baseParams(["--plan", "--yolo"]));
		expect(bare).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID, "--plan", "--yolo"],
		});
	});

	test("refuses --print, --api-key, --alias, --plan-yolo, --prewalk, unknown flags, and subcommands", () => {
		for (const args of [
			["-p", "hi"],
			["--api-key", "sk-secret"],
			["--profile", "work", "--alias", "ompw"],
			["--plan-yolo"],
			["--prewalk"],
			["models", "find", "opus"],
		]) {
			const res = buildResumeCommand(baseParams(args));
			expect(res.ok).toBe(false);
		}

		expect(buildResumeCommand(baseParams(["--totally-unknown"]))).toEqual({
			ok: false,
			reason: "unknown_flag:--totally-unknown",
		});
	});

	test("skips dev launches where exec is bun cli.ts, but accepts bun global omp installs", () => {
		const devRun = buildResumeCommand(
			baseParams([], {
				launchExecBasename: "bun",
				rawArgv: ["bun", "/work/cli.ts"],
			}),
		);
		expect(devRun).toEqual({ ok: false, reason: "program_not_omp" });

		const globalBunInstall = buildResumeCommand(
			baseParams(["--model", "opus"], {
				launchExecBasename: "bun",
				rawArgv: ["bun", "/home/u/.bun/bin/omp", "--model", "opus"],
			}),
		);
		expect(globalBunInstall.ok).toBe(true);

		const symlinkedCompiledBinary = buildResumeCommand(
			baseParams(["--model", "opus"], {
				launchExecBasename: "omp-darwin-arm64",
				rawArgv: ["bun", "/$bunfs/root/omp-darwin-arm64", "--model", "opus"],
			}),
		);
		expect(symlinkedCompiledBinary.ok).toBe(true);
	});

	test("skips when sessionCwd differs from launchCwd and a kept path flag is relative", () => {
		const res = buildResumeCommand(
			baseParams(["-e", "./local-ext.ts"], { sessionCwd: "/work/other" }),
		);
		expect(res).toEqual({ ok: false, reason: "relative_flag_cwd_mismatch" });
	});

	test("canonicalizes real symlinks so symlinked launchCwd and sessionCwd are treated as equal", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cwd-"));
		try {
			const realDir = path.join(tmp, "real-proj");
			const otherDir = path.join(tmp, "other-proj");
			const linkDir = path.join(tmp, "link-proj");
			fs.mkdirSync(realDir);
			fs.mkdirSync(otherDir);
			fs.symlinkSync(realDir, linkDir);

			// Same canonical directory through a symlink -> relative path flag is safe.
			const sameViaLink = buildResumeCommand(
				baseParams(["-e", "./local-ext.ts"], {
					launchCwd: linkDir,
					sessionCwd: realDir,
				}),
			);
			expect(sameViaLink.ok).toBe(true);

			// Different real directory -> relative path flag fails closed.
			const diffDir = buildResumeCommand(
				baseParams(["-e", "./local-ext.ts"], {
					launchCwd: linkDir,
					sessionCwd: otherDir,
				}),
			);
			expect(diffDir).toEqual({ ok: false, reason: "relative_flag_cwd_mismatch" });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("allows sessionCwd divergence when kept path flags are absolute", () => {
		const res = buildResumeCommand(baseParams(["-e", "/abs/ext.ts"], { sessionCwd: "/work/other" }));
		expect(res.ok).toBe(true);
	});

	test("fails closed on relative --cwd, relative path flags combined with --cwd, and relative --skills", () => {
		expect(buildResumeCommand(baseParams(["--cwd", "./sub"]))).toEqual({
			ok: false,
			reason: "relative_flag_cwd_mismatch",
		});

		expect(buildResumeCommand(baseParams(["--cwd", "/work/other", "-e", "./ext.ts"]))).toEqual({
			ok: false,
			reason: "relative_flag_cwd_mismatch",
		});

		expect(
			buildResumeCommand(baseParams(["--skills", "./skills"], { sessionCwd: "/work/other" })),
		).toEqual({
			ok: false,
			reason: "relative_flag_cwd_mismatch",
		});

		const absCwdAndExt = buildResumeCommand(
			baseParams(["--cwd", "/work/other", "-e", "/abs/ext.ts", "--skills", "/abs/skills"]),
		);
		expect(absCwdAndExt).toEqual({
			ok: true,
			argv: [
				"omp",
				"--resume",
				SESSION_ID,
				"--cwd",
				"/work/other",
				"-e",
				"/abs/ext.ts",
				"--skills",
				"/abs/skills",
			],
		});
	});

	test("enforces env guards with allowEnvVars override and --profile exemption", () => {
		const blocked = buildResumeCommand(
			baseParams([], { launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true } }),
		);
		expect(blocked).toEqual({ ok: false, reason: "env_override_set:OMP_PROFILE" });

		const withFlag = buildResumeCommand(
			baseParams(["--profile", "work"], { launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true } }),
		);
		expect(withFlag.ok).toBe(true);

		const withAllow = buildResumeCommand(
			baseParams([], {
				launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true },
				allowEnvVars: ["OMP_PROFILE"],
			}),
		);
		expect(withAllow.ok).toBe(true);
	});

	test("enforces allowedVerbs, minimal rule fail-closed, missing flag, refuse override, and drop override", () => {
		const resumeOnlyRule: RexTrustRule = {
			hasFlagsTable: false,
			flags: {},
			allowedVerbs: ["--resume"],
		};
		expect(
			buildResumeCommand(baseParams([], { resumeMode: "restore", trustRule: resumeOnlyRule })),
		).toEqual({
			ok: false,
			reason: "resume_verb_not_in_rex_rule:--restore",
		});

		const minimalRule: RexTrustRule = { hasFlagsTable: false, flags: {} };
		expect(buildResumeCommand(baseParams(["--no-tools"], { trustRule: minimalRule }))).toEqual({
			ok: false,
			reason: "minimal_rule_refuses_flag:--no-tools",
		});
		expect(
			buildResumeCommand(baseParams(["-c", "--hide-thinking"], { trustRule: minimalRule })),
		).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID],
		});

		const emptyFlagsRule: RexTrustRule = { hasFlagsTable: true, flags: {} };
		expect(buildResumeCommand(baseParams([], { trustRule: emptyFlagsRule }))).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID],
		});
		expect(
			buildResumeCommand(baseParams(["-c"], { trustRule: emptyFlagsRule })),
		).toEqual({
			ok: false,
			reason: "flag_not_in_rex_rule:-c",
		});

		const bareDropOverrideRule: RexTrustRule = {
			hasFlagsTable: true,
			flags: {
				"--model": { action: "drop" },
				"--plan": { action: "drop" },
			},
		};
		expect(
			buildResumeCommand(
				baseParams(["--model", "opus", "--plan", "sonnet"], { trustRule: bareDropOverrideRule }),
			),
		).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID],
		});

		const customRule: RexTrustRule = {
			hasFlagsTable: true,
			flags: {
				"--yolo": { action: "drop", values: 0 },
				"--model": { action: "keep", values: 1 },
				"--advisor": { action: "refuse", values: 0 },
			},
		};
		expect(
			buildResumeCommand(baseParams(["--yolo", "--model", "opus"], { trustRule: customRule })),
		).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID, "--model", "opus"],
		});
		expect(buildResumeCommand(baseParams(["--offline"], { trustRule: customRule }))).toEqual({
			ok: false,
			reason: "flag_not_in_rex_rule:--offline",
		});
		expect(buildResumeCommand(baseParams(["--advisor"], { trustRule: customRule }))).toEqual({
			ok: false,
			reason: "rex_rule_refuses_flag:--advisor",
		});
	});

	test("catalog has no duplicate flag names", () => {
		const names = OMP_FLAG_SPECS.map((s) => s.name);
		expect(new Set(names).size).toBe(names.length);
	});

	test("cannot bypass refused flags or mismatch arity (including values=many) via misconfigured active Rex rule", () => {
		const badRule: RexTrustRule = {
			hasFlagsTable: true,
			flags: {
				"--yolo": { action: "keep", values: 1 },
				"--add-dir": { action: "keep", values: "many" },
			},
		};

		expect(
			buildResumeCommand(baseParams(["--yolo", "--api-key", "sk-secret"], { trustRule: badRule })),
		).toEqual({
			ok: false,
			reason: "refused_flag:--api-key",
		});

		expect(buildResumeCommand(baseParams(["--yolo"], { trustRule: badRule }))).toEqual({
			ok: false,
			reason: "flag_arity_mismatch_in_rex_rule:--yolo",
		});

		expect(
			buildResumeCommand(baseParams(["--add-dir", "/tmp/a"], { trustRule: badRule })),
		).toEqual({
			ok: false,
			reason: "flag_arity_mismatch_in_rex_rule:--add-dir",
		});
	});

	test("never allows active Rex rule to promote catalog drop flags to keep", () => {
		const promoteRule: RexTrustRule = {
			hasFlagsTable: true,
			flags: {
				"--fork": { action: "keep", values: 1 },
				"--continue": { action: "keep", values: 0 },
				"--resume": { action: "keep", values: "optional" },
				"--model": { action: "keep", values: 1 },
			},
		};
		const res = buildResumeCommand(
			baseParams(["--fork", "old-id", "--continue", "--resume", "other-id", "--model", "opus"], {
				trustRule: promoteRule,
			}),
		);
		expect(res).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID, "--model", "opus"],
		});
	});

	test("rejects --flag=val on boolean flags and dangling values: 1 flags", () => {
		expect(buildResumeCommand(baseParams(["--yolo=false"]))).toEqual({
			ok: false,
			reason: "unexpected_flag_value:--yolo",
		});
		expect(buildResumeCommand(baseParams(["--no-tools=false"]))).toEqual({
			ok: false,
			reason: "unexpected_flag_value:--no-tools",
		});

		for (const [args, expected] of [
			[["--model"], "missing_flag_value:--model"],
			[["-e"], "missing_flag_value:-e"],
			[["--profile"], "missing_flag_value:--profile"],
		] as const) {
			expect(buildResumeCommand(baseParams([...args]))).toEqual({ ok: false, reason: expected });
		}
	});

	test("does not exempt OMP_PROFILE/PI_PROFILE when --profile is empty, missing value, or dropped by activeRule", () => {
		expect(
			buildResumeCommand(
				baseParams(["--profile="], { launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true } }),
			),
		).toEqual({ ok: false, reason: "env_override_set:OMP_PROFILE" });

		expect(
			buildResumeCommand(
				baseParams(["--profile", ""], { launchEnvFlags: { ...EMPTY_ENV, PI_PROFILE: true } }),
			),
		).toEqual({ ok: false, reason: "env_override_set:PI_PROFILE" });

		expect(
			buildResumeCommand(
				baseParams(["--profile"], { launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true } }),
			),
		).toEqual({ ok: false, reason: "missing_flag_value:--profile" });

		const droppedByRule: RexTrustRule = {
			hasFlagsTable: true,
			flags: { "--profile": { action: "drop", values: 1 } },
		};
		expect(
			buildResumeCommand(
				baseParams(["--profile", "work"], {
					launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true },
					trustRule: droppedByRule,
				}),
			),
		).toEqual({ ok: false, reason: "env_override_set:OMP_PROFILE" });
	});

	test("stops flag and subcommand parsing at the -- separator", () => {
		expect(
			buildResumeCommand(
				baseParams(["--model", "opus", "--", "--api-key", "sk-secret", "--no-tools"]),
			),
		).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID, "--model", "opus"],
		});

		expect(buildResumeCommand(baseParams(["--", "models", "find"]))).toEqual({
			ok: true,
			argv: ["omp", "--resume", SESSION_ID],
		});
	});
});
