import { describe, expect, test } from "bun:test";
import {
	STATE_SYMBOL,
	captureAndScrubState,
	getLibcCandidates,
	getOrInitState,
	nextMonotonicTime,
} from "../src/state.ts";
import { writeBufferToFd, writeOscAtomic } from "../src/terminal.ts";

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

	test("includes musl libc candidates on Linux and tracks tokenCEnvironScrubbed", () => {
		expect(getLibcCandidates("linux", "x64", "so")).toEqual([
			"libc.so.6",
			"libc.musl-x86_64.so.1",
			"ld-musl-x86_64.so.1",
			"libc.so",
		]);
		expect(getLibcCandidates("linux", "arm64", "so")).toEqual([
			"libc.so.6",
			"libc.musl-aarch64.so.1",
			"ld-musl-aarch64.so.1",
			"libc.so",
		]);
		expect(getLibcCandidates("darwin", "arm64", "dylib")).toEqual(["libSystem.dylib"]);

		const state = captureAndScrubState(
			{ OSC7577_TOKEN: "dummy-token-replace-me-1234" },
			"/tmp",
			"/usr/local/bin/omp",
			["bun", "omp"],
		);
		expect(state.tokenCaptured).toBe(true);
		expect(state.tokenCEnvironScrubbed).toBe(false);
		expect(Object.keys(state)).not.toContain("token");
		expect(JSON.stringify(state)).not.toContain("dummy-token-replace-me-1234");
		expect(Object.isFrozen(state.launchArgv)).toBe(true);
		expect(Object.isFrozen(state.launchEnvFlags)).toBe(true);
		const tokenDesc = Object.getOwnPropertyDescriptor(state, "token");
		expect(tokenDesc?.enumerable).toBe(false);
		expect(tokenDesc?.writable).toBe(false);
		expect(tokenDesc?.configurable).toBe(false);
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

	test("retries partial writes across EAGAIN, EWOULDBLOCK, and EINTR without truncating OSC sequence", () => {
		const seq = "\x1b]7577;pid=1:time=2:clear=1:mac=abcd\x1b\\";
		const buf = Buffer.from(seq, "utf8");
		const chunks: Buffer[] = [];
		const sleeps: number[] = [];
		let now = 0;
		let step = 0;

		const ok = writeBufferToFd(1, buf, {
			nowMs: () => now,
			sleepMs: (ms) => {
				sleeps.push(ms);
				now += ms;
			},
			writeSync: (_fd, b, offset, length) => {
				step++;
				if (step === 1) {
					const n = Math.min(10, length);
					chunks.push(Buffer.from(b.subarray(offset, offset + n)));
					return n;
				}
				if (step === 2) {
					const err = new Error("again") as NodeJS.ErrnoException;
					err.code = "EAGAIN";
					throw err;
				}
				if (step === 3) {
					const err = new Error("intr") as NodeJS.ErrnoException;
					err.code = "EINTR";
					throw err;
				}
				if (step === 4) {
					const err = new Error("wouldblock") as NodeJS.ErrnoException;
					err.code = "EWOULDBLOCK";
					throw err;
				}
				chunks.push(Buffer.from(b.subarray(offset, offset + length)));
				return length;
			},
		});

		expect(ok).toBe(true);
		expect(Buffer.concat(chunks).toString("utf8")).toBe(seq);
		expect(sleeps.length).toBe(2);
	});

	test("stops retrying after maxRetryMs on persistent EAGAIN and immediately on EPIPE", () => {
		const buf = Buffer.from("\x1b]7577;test\x1b\\", "utf8");
		let now = 0;
		const timedOut = writeBufferToFd(1, buf, {
			maxRetryMs: 10,
			nowMs: () => now,
			sleepMs: (ms) => {
				now += ms;
			},
			writeSync: () => {
				const err = new Error("again") as NodeJS.ErrnoException;
				err.code = "EAGAIN";
				throw err;
			},
		});
		expect(timedOut).toBe(false);
		expect(now).toBe(10);

		let calls = 0;
		const hardErr = writeBufferToFd(1, buf, {
			writeSync: () => {
				calls++;
				const err = new Error("pipe") as NodeJS.ErrnoException;
				err.code = "EPIPE";
				throw err;
			},
		});
		expect(hardErr).toBe(false);
		expect(calls).toBe(1);
	});
});
