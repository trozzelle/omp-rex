import { describe, expect, test } from "bun:test";
import {
	OMP_FLAG_SPECS,
	extractUserArgv,
	filterLaunchArgsForResume,
	type ActiveRexRule,
} from "../src/cli-flags.ts";
import type { SessionEnvVar } from "../src/state.ts";

const EMPTY_ENV: Record<SessionEnvVar, boolean> = {
	OMP_PROFILE: false,
	PI_PROFILE: false,
	PI_CODING_AGENT_DIR: false,
	PI_CONFIG_DIR: false,
	PI_CONFIG_FILES: false,
};

function baseParams(
	userArgs: string[],
	overrides: Partial<Parameters<typeof filterLaunchArgsForResume>[0]> = {},
) {
	return {
		rawArgv: ["bun", "/$bunfs/root/omp-darwin-arm64", ...userArgs],
		launchExecBasename: "omp",
		launchCwd: "/work/repo",
		sessionCwd: "/work/repo",
		launchEnvFlags: { ...EMPTY_ENV },
		allowEnvVars: [],
		activeRule: null,
		...overrides,
	};
}

describe("extractUserArgv", () => {
	test("slices compiled Bun argv[2..]", () => {
		expect(extractUserArgv(["bun", "/$bunfs/root/omp-darwin-arm64", "--model", "opus"])).toEqual([
			"--model",
			"opus",
		]);
	});
});

describe("filterLaunchArgsForResume (full catalog)", () => {
	test("preserves --flag=val verbatim and drops session-selector flags including -c", () => {
		const res = filterLaunchArgsForResume(
			baseParams(["-c", "--model=opus", "-e", "/abs/ext.ts", "--resume", "abc", "hello prompt"]),
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.flags).toEqual(["--model=opus", "-e", "/abs/ext.ts"]);
		}
	});

	test("keeps --plan with optional model arg and without arg", () => {
		const withVal = filterLaunchArgsForResume(baseParams(["--plan", "opus", "--yolo"]));
		expect(withVal.ok).toBe(true);
		if (withVal.ok) expect(withVal.flags).toEqual(["--plan", "opus", "--yolo"]);

		const bare = filterLaunchArgsForResume(baseParams(["--plan", "--yolo"]));
		expect(bare.ok).toBe(true);
		if (bare.ok) expect(bare.flags).toEqual(["--plan", "--yolo"]);
	});

	test("refuses --print, --api-key, --alias, --plan-yolo, --prewalk, and subcommands", () => {
		for (const args of [
			["-p", "hi"],
			["--api-key", "sk-secret"],
			["--profile", "work", "--alias", "ompw"],
			["--plan-yolo"],
			["--prewalk"],
			["models", "find", "opus"],
		]) {
			const res = filterLaunchArgsForResume(baseParams(args));
			expect(res.ok).toBe(false);
		}
	});

	test("skips dev launches where exec is bun cli.ts, but accepts bun global omp installs", () => {
		const devRun = filterLaunchArgsForResume(
			baseParams([], {
				launchExecBasename: "bun",
				rawArgv: ["bun", "/work/cli.ts"],
			}),
		);
		expect(devRun.ok).toBe(false);
		if (!devRun.ok) expect(devRun.reason).toBe("program_not_omp");

		const globalBunInstall = filterLaunchArgsForResume(
			baseParams(["--model", "opus"], {
				launchExecBasename: "bun",
				rawArgv: ["bun", "/home/u/.bun/bin/omp", "--model", "opus"],
			}),
		);
		expect(globalBunInstall.ok).toBe(true);

		const symlinkedCompiledBinary = filterLaunchArgsForResume(
			baseParams(["--model", "opus"], {
				launchExecBasename: "omp-darwin-arm64",
				rawArgv: ["bun", "/$bunfs/root/omp-darwin-arm64", "--model", "opus"],
			}),
		);
		expect(symlinkedCompiledBinary.ok).toBe(true);
	});

	test("skips when sessionCwd differs from launchCwd and a kept path flag is relative", () => {
		const res = filterLaunchArgsForResume(
			baseParams(["-e", "./local-ext.ts"], { sessionCwd: "/work/other" }),
		);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.reason).toBe("relative_flag_cwd_mismatch");
	});

	test("allows sessionCwd divergence when kept path flags are absolute", () => {
		const res = filterLaunchArgsForResume(
			baseParams(["-e", "/abs/ext.ts"], { sessionCwd: "/work/other" }),
		);
		expect(res.ok).toBe(true);
	});

	test("fails closed on relative --cwd, relative path flags combined with --cwd, and relative --skills", () => {
		const relCwdSame = filterLaunchArgsForResume(baseParams(["--cwd", "./sub"]));
		expect(relCwdSame.ok).toBe(false);
		if (!relCwdSame.ok) expect(relCwdSame.reason).toBe("relative_flag_cwd_mismatch");

		const absCwdRelExt = filterLaunchArgsForResume(
			baseParams(["--cwd", "/work/other", "-e", "./ext.ts"]),
		);
		expect(absCwdRelExt.ok).toBe(false);
		if (!absCwdRelExt.ok) expect(absCwdRelExt.reason).toBe("relative_flag_cwd_mismatch");

		const relSkillsOnCwdChange = filterLaunchArgsForResume(
			baseParams(["--skills", "./skills"], { sessionCwd: "/work/other" }),
		);
		expect(relSkillsOnCwdChange.ok).toBe(false);
		if (!relSkillsOnCwdChange.ok) {
			expect(relSkillsOnCwdChange.reason).toBe("relative_flag_cwd_mismatch");
		}

		const absCwdAndExt = filterLaunchArgsForResume(
			baseParams(["--cwd", "/work/other", "-e", "/abs/ext.ts", "--skills", "/abs/skills"]),
		);
		expect(absCwdAndExt.ok).toBe(true);
		if (absCwdAndExt.ok) {
			expect(absCwdAndExt.flags).toEqual([
				"--cwd",
				"/work/other",
				"-e",
				"/abs/ext.ts",
				"--skills",
				"/abs/skills",
			]);
		}
	});

	test("enforces env guards with allowEnvVars override and --profile exemption", () => {
		const blocked = filterLaunchArgsForResume(
			baseParams([], { launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true } }),
		);
		expect(blocked.ok).toBe(false);

		const withFlag = filterLaunchArgsForResume(
			baseParams(["--profile", "work"], { launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true } }),
		);
		expect(withFlag.ok).toBe(true);

		const withAllow = filterLaunchArgsForResume(
			baseParams([], {
				launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true },
				allowEnvVars: ["OMP_PROFILE"],
			}),
		);
		expect(withAllow.ok).toBe(true);
	});

	test("minimal active Rex rule fails closed on restriction/target flags and allows cosmetic ones", () => {
		const minimalRule: ActiveRexRule = { hasFlagsTable: false, flags: {} };

		const denied = filterLaunchArgsForResume(baseParams(["--no-tools"], { activeRule: minimalRule }));
		expect(denied.ok).toBe(false);
		if (!denied.ok) expect(denied.reason).toBe("minimal_rule_refuses_flag:--no-tools");

		const allowed = filterLaunchArgsForResume(
			baseParams(["-c", "--hide-thinking"], { activeRule: minimalRule }),
		);
		expect(allowed.ok).toBe(true);
		if (allowed.ok) expect(allowed.flags).toEqual([]);
	});

	test("honors user-customized drop override from active Rex rule", () => {
		const customRule: ActiveRexRule = {
			hasFlagsTable: true,
			flags: {
				"--yolo": { action: "drop", values: 0 },
				"--model": { action: "keep", values: 1 },
			},
		};
		const res = filterLaunchArgsForResume(
			baseParams(["--yolo", "--model", "opus"], { activeRule: customRule }),
		);
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.flags).toEqual(["--model", "opus"]);
	});

	test("flags inline system-prompt warning", () => {
		const res = filterLaunchArgsForResume(baseParams(["--system-prompt", "You are helpful."]));
		expect(res.ok).toBe(true);
		expect(res.inlinePromptWarning).toBe(true);
	});

	test("catalog has no duplicate flag names", () => {
		const names = OMP_FLAG_SPECS.map((s) => s.name);
		expect(new Set(names).size).toBe(names.length);
	});

	test("cannot bypass refused flags or mismatch arity via misconfigured active Rex rule", () => {
		const badRule: ActiveRexRule = {
			hasFlagsTable: true,
			flags: {
				"--yolo": { action: "keep", values: 1 },
			},
		};

		const bypassAttempt = filterLaunchArgsForResume(
			baseParams(["--yolo", "--api-key", "sk-secret"], { activeRule: badRule }),
		);
		expect(bypassAttempt.ok).toBe(false);
		if (!bypassAttempt.ok) expect(bypassAttempt.reason).toBe("refused_flag:--api-key");

		const arityMismatch = filterLaunchArgsForResume(
			baseParams(["--yolo"], { activeRule: badRule }),
		);
		expect(arityMismatch.ok).toBe(false);
		if (!arityMismatch.ok) {
			expect(arityMismatch.reason).toBe("flag_arity_mismatch_in_rex_rule:--yolo");
		}
	});

	test("never allows active Rex rule to promote catalog drop flags to keep", () => {
		const promoteRule: ActiveRexRule = {
			hasFlagsTable: true,
			flags: {
				"--fork": { action: "keep", values: 1 },
				"--continue": { action: "keep", values: 0 },
				"--resume": { action: "keep", values: "optional" },
				"--model": { action: "keep", values: 1 },
			},
		};
		const res = filterLaunchArgsForResume(
			baseParams(["--fork", "old-id", "--continue", "--resume", "other-id", "--model", "opus"], {
				activeRule: promoteRule,
			}),
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.flags).toEqual(["--model", "opus"]);
		}
	});

	test("rejects --flag=val on boolean (values: 0) flags and does not set hasNoTools for --no-tools=false", () => {
		const yoloEq = filterLaunchArgsForResume(baseParams(["--yolo=false"]));
		expect(yoloEq.ok).toBe(false);
		if (!yoloEq.ok) expect(yoloEq.reason).toBe("unexpected_flag_value:--yolo");

		const noToolsEq = filterLaunchArgsForResume(baseParams(["--no-tools=false"]));
		expect(noToolsEq.ok).toBe(false);
		expect(noToolsEq.hasNoTools).toBe(false);
		if (!noToolsEq.ok) expect(noToolsEq.reason).toBe("unexpected_flag_value:--no-tools");
	});

	test("rejects dangling values: 1 flags at end of argv", () => {
		for (const [args, expected] of [
			[["--model"], "missing_flag_value:--model"],
			[["-e"], "missing_flag_value:-e"],
			[["--profile"], "missing_flag_value:--profile"],
		] as const) {
			const res = filterLaunchArgsForResume(baseParams([...args]));
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.reason).toBe(expected);
		}
	});

	test("does not exempt OMP_PROFILE/PI_PROFILE when --profile is empty, missing value, or dropped by activeRule", () => {
		const emptyEq = filterLaunchArgsForResume(
			baseParams(["--profile="], {
				launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true },
			}),
		);
		expect(emptyEq.ok).toBe(false);
		if (!emptyEq.ok) expect(emptyEq.reason).toBe("env_override_set:OMP_PROFILE");

		const emptyArg = filterLaunchArgsForResume(
			baseParams(["--profile", ""], {
				launchEnvFlags: { ...EMPTY_ENV, PI_PROFILE: true },
			}),
		);
		expect(emptyArg.ok).toBe(false);
		if (!emptyArg.ok) expect(emptyArg.reason).toBe("env_override_set:PI_PROFILE");

		const dangling = filterLaunchArgsForResume(
			baseParams(["--profile"], {
				launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true },
			}),
		);
		expect(dangling.ok).toBe(false);
		if (!dangling.ok) expect(dangling.reason).toBe("missing_flag_value:--profile");

		const droppedByRule: ActiveRexRule = {
			hasFlagsTable: true,
			flags: {
				"--profile": { action: "drop", values: 1 },
			},
		};
		const dropped = filterLaunchArgsForResume(
			baseParams(["--profile", "work"], {
				launchEnvFlags: { ...EMPTY_ENV, OMP_PROFILE: true },
				activeRule: droppedByRule,
			}),
		);
		expect(dropped.ok).toBe(false);
		if (!dropped.ok) expect(dropped.reason).toBe("env_override_set:OMP_PROFILE");
	});

	test("stops flag and subcommand parsing at the -- separator", () => {
		const afterSep = filterLaunchArgsForResume(
			baseParams(["--model", "opus", "--", "--api-key", "sk-secret", "--no-tools"]),
		);
		expect(afterSep.ok).toBe(true);
		expect(afterSep.hasNoTools).toBe(false);
		if (afterSep.ok) expect(afterSep.flags).toEqual(["--model", "opus"]);

		const subcmdAfterSep = filterLaunchArgsForResume(baseParams(["--", "models", "find"]));
		expect(subcmdAfterSep.ok).toBe(true);
		if (subcmdAfterSep.ok) expect(subcmdAfterSep.flags).toEqual([]);
	});
});
