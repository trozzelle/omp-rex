import { describe, expect, test } from "bun:test";
import {
	STATE_SYMBOL,
	createProcessLedger,
	getLibcCandidates,
	getProcessLedger,
} from "../src/state.ts";
import { nodeTerminalAdapter, writeBufferToFd, writeOscAtomic } from "../src/terminal.ts";

describe("Process Ledger capture, scrubbing, and sequence minting", () => {
	test("captures valid OSC7577_TOKEN, scrubs env, and hides token inside closure", () => {
		const env: NodeJS.ProcessEnv = {
			OSC7577_TOKEN: "dummy-token-replace-me-1234",
			OMP_PROFILE: "work",
			TMUX: "/tmp/tmux-1000/default,123,0",
		};
		const ledger = createProcessLedger({
			env,
			cwd: "/tmp/project",
			execPath: "/usr/local/bin/omp",
			argv: ["bun", "/$bunfs/root/omp", "--model", "opus"],
		});

		const snap = ledger.snapshot();
		expect(ledger.tokenCaptured).toBe(true);
		expect(snap.tokenCaptured).toBe(true);
		expect(snap.tokenInvalid).toBe(false);
		expect(snap.tokenStatus).toBe("js_only");
		expect(env.OSC7577_TOKEN).toBeUndefined();
		expect(snap.launch.cwd).toBe("/tmp/project");
		expect(snap.launch.execBasename).toBe("omp");
		expect(snap.launch.envFlags.OMP_PROFILE).toBe(true);
		expect(snap.launch.envFlags.PI_PROFILE).toBe(false);
		expect(snap.launch.nestedTerminal).toBe("tmux");

		// Token must never be exposed on ledger or snapshot via keys, ownKeys, or JSON.
		expect(Object.keys(ledger)).not.toContain("token");
		expect(Reflect.ownKeys(ledger)).not.toContain("token");
		expect(JSON.stringify(ledger)).not.toContain("dummy-token-replace-me-1234");
		expect(JSON.stringify(snap)).not.toContain("dummy-token-replace-me-1234");
		expect(Object.isFrozen(ledger)).toBe(true);
		expect(Object.isFrozen(snap.launch.argv)).toBe(true);
		expect(Object.isFrozen(snap.launch.envFlags)).toBe(true);
	});

	test("marks malformed OSC7577_TOKEN as invalid, still scrubs env, and refuses minting", () => {
		const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: "too-short" };
		const ledger = createProcessLedger({
			env,
			cwd: "/tmp",
			execPath: "/usr/local/bin/omp",
			argv: ["bun", "omp"],
		});
		const snap = ledger.snapshot();
		expect(ledger.tokenCaptured).toBe(false);
		expect(snap.tokenCaptured).toBe(false);
		expect(snap.tokenInvalid).toBe(true);
		expect(snap.tokenStatus).toBe("invalid");
		expect(env.OSC7577_TOKEN).toBeUndefined();

		const minted = ledger.mintSequence({
			kind: "report",
			pid: 42,
			argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
			cwd: "/tmp",
			nowMs: 1_795_543_200_000,
		});
		expect(minted).toEqual({ ok: false, reason: "invalid_osc7577_token" });
	});

	test("getProcessLedger stores non-enumerable singleton on globalThis with tokenCaptured", () => {
		const a = getProcessLedger();
		const b = getProcessLedger();
		expect(a).toBe(b);
		const desc = Object.getOwnPropertyDescriptor(globalThis, STATE_SYMBOL);
		expect(desc?.enumerable).toBe(false);
		expect(desc?.writable).toBe(false);
		expect(typeof a.tokenCaptured).toBe("boolean");
	});

	test("mintSequence enforces monotonic timestamps and clear-only-when-reported invariant", () => {
		const ledger = createProcessLedger({
			env: { OSC7577_TOKEN: "dummy-token-replace-me-1234" },
			cwd: "/tmp",
			execPath: "/usr/local/bin/omp",
			argv: ["bun", "omp"],
		});

		// Cannot mint clear before a report has been recorded.
		expect(ledger.mintSequence({ kind: "clear", pid: 100, nowMs: 1_795_543_200_000 })).toEqual({
			ok: false,
			reason: "not_reported",
		});

		const m1 = ledger.mintSequence({
			kind: "report",
			pid: 100,
			argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
			cwd: "/tmp",
			nowMs: 1_795_543_200_500,
		});
		expect(m1.ok).toBe(true);
		if (m1.ok) expect(m1.timestamp).toBe(1_795_543_200);

		// Clock regression must clamp to lastTime.
		const m2 = ledger.mintSequence({
			kind: "report",
			pid: 100,
			argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
			cwd: "/tmp",
			nowMs: 1_795_543_100_000,
		});
		expect(m2.ok).toBe(true);
		if (m2.ok) expect(m2.timestamp).toBe(1_795_543_200);

		// Forward clock advances lastTime, and clear succeeds once reported.
		ledger.record({
			kind: "reported",
			report: {
				argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
				cwd: "/tmp",
				timestamp: 1_795_543_200,
				sessionId: "01a165a8-7467-71cb-b28d-0704b3a35a64",
				sequenceBytes: 120,
			},
		});
		const cleared = ledger.mintSequence({ kind: "clear", pid: 100, nowMs: 1_795_543_205_900 });
		expect(cleared.ok).toBe(true);
		if (cleared.ok) {
			expect(cleared.timestamp).toBe(1_795_543_205);
			expect(cleared.sequence).toContain(":clear=1:");
		}
	});

	test("includes musl libc candidates on Linux", () => {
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
		expect(typeof nodeTerminalAdapter.isInteractiveTty).toBe("function");
		expect(typeof nodeTerminalAdapter.writeOsc).toBe("function");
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

	test("stops retrying after maxRetryMs on persistent EAGAIN, >32 EINTR, written <= 0, and immediately on EPIPE", () => {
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

		expect(
			writeBufferToFd(1, buf, {
				writeSync: () => {
					const err = new Error("intr") as NodeJS.ErrnoException;
					err.code = "EINTR";
					throw err;
				},
			}),
		).toBe(false);

		expect(writeBufferToFd(1, buf, { writeSync: () => 0 })).toBe(false);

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
