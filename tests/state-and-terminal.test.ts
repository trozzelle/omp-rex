import { describe, expect, test } from "bun:test";
import {
	STATE_SYMBOL,
	captureAndScrubState,
	getOrInitState,
	nextMonotonicTime,
} from "../src/state.ts";
import { writeOscAtomic } from "../src/terminal.ts";

describe("state capture and scrubbing", () => {
	test("captures valid OSC7577_TOKEN and deletes it from env", () => {
		const env: NodeJS.ProcessEnv = {
			OSC7577_TOKEN: "dummy-token-replace-me-1234",
			OMP_PROFILE: "work",
			TMUX: "/tmp/tmux-1000/default,123,0",
		};
		const state = captureAndScrubState(
			env,
			"/tmp/project",
			"/usr/local/bin/omp",
			["bun", "/$bunfs/root/omp", "--model", "opus"],
		);
		expect(state.token).toBe("dummy-token-replace-me-1234");
		expect(state.tokenCaptured).toBe(true);
		expect(state.tokenInvalid).toBe(false);
		expect(env.OSC7577_TOKEN).toBeUndefined();
		expect(state.launchCwd).toBe("/tmp/project");
		expect(state.launchExecBasename).toBe("omp");
		expect(state.launchEnvFlags.OMP_PROFILE).toBe(true);
		expect(state.launchEnvFlags.PI_PROFILE).toBe(false);
		expect(state.nestedTerminal).toBe("tmux");
	});

	test("marks malformed OSC7577_TOKEN as invalid and still deletes it", () => {
		const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: "too-short" };
		const state = captureAndScrubState(env, "/tmp", "/usr/local/bin/omp", ["bun", "omp"]);
		expect(state.token).toBeNull();
		expect(state.tokenCaptured).toBe(false);
		expect(state.tokenInvalid).toBe(true);
		expect(env.OSC7577_TOKEN).toBeUndefined();
	});

	test("getOrInitState stores non-enumerable singleton on globalThis", () => {
		const a = getOrInitState();
		const b = getOrInitState();
		expect(a).toBe(b);
		const desc = Object.getOwnPropertyDescriptor(globalThis, STATE_SYMBOL);
		expect(desc?.enumerable).toBe(false);
	});

	test("nextMonotonicTime never goes backwards", () => {
		const state = captureAndScrubState({}, "/tmp", "/usr/local/bin/omp", ["bun", "omp"]);
		const t1 = nextMonotonicTime(state, 1_795_543_200_500);
		const t2 = nextMonotonicTime(state, 1_795_543_100_000);
		const t3 = nextMonotonicTime(state, 1_795_543_205_900);
		expect(t1).toBe(1_795_543_200);
		expect(t2).toBe(1_795_543_200);
		expect(t3).toBe(1_795_543_205);
	});
});

describe("terminal writer", () => {
	test("invokes custom sink and swallows sink errors", () => {
		const writes: string[] = [];
		expect(writeOscAtomic("\x1b]7577;test\x1b\\", (s) => (writes.push(s), true))).toBe(true);
		expect(writes).toEqual(["\x1b]7577;test\x1b\\"]);
		expect(
			writeOscAtomic("\x1b]7577;test\x1b\\", () => {
				throw new Error("EPIPE");
			}),
		).toBe(false);
	});
});
