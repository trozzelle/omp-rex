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
});
