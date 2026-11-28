import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
	LEGACY_LEDGER_SYMBOL,
	PROCESS_LEDGER_SYMBOL,
	createProcessLedger,
	getLibcCandidates,
	getProcessLedger,
} from "../src/process-ledger.ts";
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

	test("getProcessLedger stores non-enumerable singleton under versioned key on globalThis", () => {
		expect(Symbol.keyFor(PROCESS_LEDGER_SYMBOL)).toBe("omp-rex.ledger.v2");
		expect(Symbol.keyFor(LEGACY_LEDGER_SYMBOL)).toBe("omp-rex");
		const a = getProcessLedger();
		const b = getProcessLedger();
		expect(a).toBe(b);
		const desc = Object.getOwnPropertyDescriptor(globalThis, PROCESS_LEDGER_SYMBOL);
		expect(desc?.enumerable).toBe(false);
		expect(desc?.writable).toBe(false);
		expect(desc?.configurable).toBe(false);
		expect(typeof a.tokenCaptured).toBe("boolean");
	});

	test("migrates legacy v1 global at Symbol.for('omp-rex') into versioned ledger and hides token in closure", () => {
		const secret = "legacy-upgrade-token-1234567890";
		const legacyState = {
			lastTime: 1_795_543_250,
			hasReported: true,
			lastReport: {
				argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
				cwd: "/work/legacy",
				timestamp: 1_795_543_250,
				sessionId: "01a165a8-7467-71cb-b28d-0704b3a35a64",
				sequenceBytes: 128,
			},
			lastSkipReason: null,
			pendingSessionId: null,
			warnedUntrusted: true,
			inlinePromptWarning: false,
		};
		Object.defineProperties(legacyState, {
			token: { value: secret, writable: false, enumerable: false, configurable: false },
			tokenCaptured: { value: true, writable: false, enumerable: true, configurable: false },
			tokenCEnvironScrubbed: { value: true, writable: false, enumerable: true, configurable: false },
			tokenInvalid: { value: false, writable: false, enumerable: true, configurable: false },
			launchCwd: { value: "/work/legacy", writable: false, enumerable: true, configurable: false },
			launchExecBasename: { value: "omp", writable: false, enumerable: true, configurable: false },
			launchArgv: {
				value: Object.freeze(["bun", "/$bunfs/root/omp", "--model", "opus"]),
				writable: false,
				enumerable: true,
				configurable: false,
			},
			launchEnvFlags: {
				value: Object.freeze({ OMP_PROFILE: true, PI_PROFILE: false }),
				writable: false,
				enumerable: true,
				configurable: false,
			},
			nestedTerminal: { value: "tmux", writable: false, enumerable: true, configurable: false },
		});

		const host: Record<symbol, unknown> = {};
		Object.defineProperty(host, LEGACY_LEDGER_SYMBOL, {
			value: legacyState,
			writable: false,
			enumerable: false,
			configurable: false,
		});

		const ledger = getProcessLedger(host);
		expect(getProcessLedger(host)).toBe(ledger);
		expect(host[PROCESS_LEDGER_SYMBOL]).toBe(ledger);
		expect(ledger.tokenCaptured).toBe(true);
		expect(ledger.launch.cwd).toBe("/work/legacy");
		expect(ledger.launch.execBasename).toBe("omp");
		expect(ledger.launch.argv).toEqual(["bun", "/$bunfs/root/omp", "--model", "opus"]);
		expect(ledger.launch.envFlags.OMP_PROFILE).toBe(true);
		expect(ledger.launch.envFlags.PI_PROFILE).toBe(false);
		expect(ledger.launch.nestedTerminal).toBe("tmux");

		const snap = ledger.snapshot();
		expect(snap.tokenStatus).toBe("scrubbed");
		expect(snap.hasReported).toBe(true);
		expect(snap.lastReport?.sessionId).toBe("01a165a8-7467-71cb-b28d-0704b3a35a64");
		expect(snap.warnedUntrusted).toBe(true);
		expect(Reflect.ownKeys(ledger)).not.toContain("token");
		expect(JSON.stringify(snap)).not.toContain(secret);

		// Preserves monotonic timestamp and can mint clear=1 using migrated closure token.
		const cleared = ledger.mintSequence({ kind: "clear", pid: 77, nowMs: 1_795_543_200_000 });
		expect(cleared.ok).toBe(true);
		if (cleared.ok) {
			expect(cleared.timestamp).toBe(1_795_543_250);
			expect(cleared.sequence).toContain(":clear=1:");
		}
	});

	test("handles foreign globals at legacy or versioned symbol without throwing", () => {
		// Foreign non-legacy object at legacy key -> ignored, creates fresh v2 ledger.
		const hostWithForeignLegacy: Record<symbol, unknown> = {};
		Object.defineProperty(hostWithForeignLegacy, LEGACY_LEDGER_SYMBOL, {
			value: { foreign: true },
			writable: false,
			enumerable: false,
			configurable: false,
		});
		const freshLedger = getProcessLedger(hostWithForeignLegacy);
		expect(hostWithForeignLegacy[PROCESS_LEDGER_SYMBOL]).toBe(freshLedger);
		expect(Array.isArray(freshLedger.launch.argv)).toBe(true);
		expect(typeof freshLedger.snapshot).toBe("function");

		// Foreign non-ledger object occupying versioned v2 key -> returns inert ledger with restart reason.
		const hostWithForeignV2: Record<symbol, unknown> = {};
		Object.defineProperty(hostWithForeignV2, PROCESS_LEDGER_SYMBOL, {
			value: { notALedger: true },
			writable: false,
			enumerable: false,
			configurable: false,
		});
		const inert = getProcessLedger(hostWithForeignV2);
		expect(inert.tokenCaptured).toBe(false);
		expect(Array.isArray(inert.launch.argv)).toBe(true);
		expect(inert.snapshot().unavailableReason).toBe("incompatible_process_ledger_restart_omp");
		expect(inert.snapshot().lastSkipReason).toBe("incompatible_process_ledger_restart_omp");
		expect(
			inert.mintSequence({
				kind: "report",
				pid: 10,
				argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
				cwd: "/tmp",
			}),
		).toEqual({ ok: false, reason: "incompatible_process_ledger_restart_omp" });
	});

	test("importing extensions/index.ts succeeds when a non-configurable legacy v1 global is already seeded", () => {
		const extPath = path.resolve(import.meta.dir, "..", "extensions", "index.ts");
		const script = `
			const legacy = {
				lastTime: 1795543250,
				hasReported: true,
				lastReport: null,
				lastSkipReason: null,
				pendingSessionId: null,
				warnedUntrusted: false,
				inlinePromptWarning: false,
			};
			Object.defineProperties(legacy, {
				token: { value: "legacy-subprocess-token-123456", writable: false, enumerable: false, configurable: false },
				tokenCaptured: { value: true, writable: false, enumerable: true, configurable: false },
				tokenCEnvironScrubbed: { value: true, writable: false, enumerable: true, configurable: false },
				tokenInvalid: { value: false, writable: false, enumerable: true, configurable: false },
				launchCwd: { value: "/tmp/legacy", writable: false, enumerable: true, configurable: false },
				launchExecBasename: { value: "omp", writable: false, enumerable: true, configurable: false },
				launchArgv: { value: Object.freeze(["bun", "omp"]), writable: false, enumerable: true, configurable: false },
				launchEnvFlags: { value: Object.freeze({}), writable: false, enumerable: true, configurable: false },
				nestedTerminal: { value: null, writable: false, enumerable: true, configurable: false },
			});
			Object.defineProperty(globalThis, Symbol.for("omp-rex"), {
				value: legacy,
				writable: false,
				enumerable: false,
				configurable: false,
			});
			const mod = await import(${JSON.stringify(extPath)});
			const v2 = globalThis[Symbol.for("omp-rex.ledger.v2")];
			if (typeof mod.default !== "function" || !v2?.tokenCaptured || v2.launch?.cwd !== "/tmp/legacy") {
				process.exit(1);
			}
			const cleared = v2.mintSequence({ kind: "clear", pid: 42, nowMs: 1795543260000 });
			if (!cleared.ok || !cleared.sequence.includes(":clear=1:")) {
				process.exit(2);
			}
		`;
		const env = { ...process.env };
		delete env.OSC7577_TOKEN;
		const res = spawnSync("bun", ["-e", script], { encoding: "utf8", env });
		expect(res.stderr).toBe("");
		expect(res.status).toBe(0);

		// Also verify importing succeeds without crashing when a foreign non-ledger object sits at the v2 symbol.
		const foreignScript = `
			Object.defineProperty(globalThis, Symbol.for("omp-rex.ledger.v2"), {
				value: { foreign: true },
				writable: false,
				enumerable: false,
				configurable: false,
			});
			const mod = await import(${JSON.stringify(extPath)});
			if (typeof mod.default !== "function") process.exit(1);
		`;
		const foreignRes = spawnSync("bun", ["-e", foreignScript], { encoding: "utf8", env });
		expect(foreignRes.stderr).toBe("");
		expect(foreignRes.status).toBe(0);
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
