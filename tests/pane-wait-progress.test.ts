import { describe, expect, test } from "bun:test";
import { compileOutputPattern } from "../src/pane-output.ts";
import { createPaneRegistry, type PaneEntry, type PaneRegistry } from "../src/pane-registry.ts";
import { runMultiPaneWait } from "../src/pane-wait-fanin.ts";
import type { PaneWaitTimers, WaitCondition } from "../src/pane-wait-primitives.ts";
import {
	DEFAULT_PROGRESS_INTERVAL_MS,
	formatElapsed,
	startFaninWaitProgress,
	startSingleWaitProgress,
	type PaneWaitProgressUpdate,
} from "../src/pane-wait-progress.ts";
import { runPaneWait, type PaneWaitDeps } from "../src/pane-wait.ts";
import type { BlockEventListener, BlockStreamEvent } from "../src/pane-watcher.ts";
import type { RexCaptureResult, RexProgramStatus, RexServerScope, RexWaitResult } from "../src/rex.ts";
import { flushAsync } from "./helpers.ts";

interface FakeTimer {
	readonly fn: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

interface FakeClockTimers extends PaneWaitTimers {
	advance(ms: number): void;
	pending(delayMs?: number): FakeTimer[];
	clearCalls(): number;
}

function createFakeClockTimers(initialMs = 1_000_000): FakeClockTimers {
	let now = initialMs;
	let clears = 0;
	const scheduled: FakeTimer[] = [];

	return {
		nowMs: () => now,
		setTimer(fn: () => void, delayMs: number): unknown {
			const entry: FakeTimer = { fn, delayMs, cleared: false };
			scheduled.push(entry);
			return entry;
		},
		clearTimer(handle: unknown): void {
			clears++;
			const entry = scheduled.find((item) => item === handle);
			if (entry) entry.cleared = true;
		},
		advance(ms: number): void {
			now += ms;
			const due = scheduled.filter((item) => !item.cleared && item.delayMs <= ms);
			for (const entry of due) {
				entry.cleared = true;
				entry.fn();
			}
		},
		pending(delayMs?: number): FakeTimer[] {
			return scheduled.filter(
				(item) => !item.cleared && (delayMs === undefined || item.delayMs === delayMs),
			);
		},
		clearCalls: () => clears,
	};
}

function makeEntry(overrides: Partial<PaneEntry> & { readonly blockId: string; readonly label: string }): PaneEntry {
	return {
		role: "owned",
		writable: true,
		wakeOnFail: false,
		placement: "split-right",
		createdAt: 1,
		state: "running",
		ports: [],
		unreadEvents: [],
		...overrides,
	};
}

describe("formatElapsed", () => {
	test("formats seconds and minutes with zero-padded seconds", () => {
		expect(formatElapsed(0)).toBe("0s");
		expect(formatElapsed(42)).toBe("42s");
		expect(formatElapsed(59)).toBe("59s");
		expect(formatElapsed(60)).toBe("1m00s");
		expect(formatElapsed(65)).toBe("1m05s");
		expect(formatElapsed(3661)).toBe("61m01s");
	});

	test("clamps negative, fractional, and non-finite inputs", () => {
		expect(formatElapsed(-5)).toBe("0s");
		expect(formatElapsed(-0.1)).toBe("0s");
		expect(formatElapsed(42.9)).toBe("42s");
		expect(formatElapsed(Number.NaN)).toBe("0s");
		expect(formatElapsed(Number.POSITIVE_INFINITY)).toBe("0s");
	});
});

describe("startSingleWaitProgress", () => {
	test("emits immediate 0s update and ticks with sanitized capture tail line", async () => {
		const timers = createFakeClockTimers();
		const entry = makeEntry({ blockId: "block:01a2-dev001", label: "dev" });
		const updates: PaneWaitProgressUpdate[] = [];
		const longAnsiLine = `\x1b[32mPASS\x1b[0m\t${"a".repeat(120)}`;
		let captureReply: string | undefined = longAnsiLine;

		const stop = startSingleWaitProgress({
			action: "worker",
			entry,
			condition: { kind: "exit" },
			getEntry: () => entry,
			captureTailLine: async () => captureReply,
			timers,
			onProgress: (u) => updates.push(u),
		});

		expect(updates).toHaveLength(1);
		expect(updates[0]).toEqual({
			text: 'Waiting on "dev" [dev001] (exit · 0s)',
			details: {
				progress: true,
				action: "worker",
				elapsedSeconds: 0,
				label: "dev",
				blockId: "block:01a2-dev001",
				condition: "exit",
			},
		});
		expect(timers.pending(DEFAULT_PROGRESS_INTERVAL_MS)).toHaveLength(1);

		timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		await flushAsync();

		expect(updates).toHaveLength(2);
		expect(updates[1]!.details.elapsedSeconds).toBe(2);
		expect(updates[1]!.details.latestLine).toBeDefined();
		expect(updates[1]!.details.latestLine!.length).toBeLessThanOrEqual(100);
		expect(updates[1]!.details.latestLine).toStartWith("PASS ");
		expect(updates[1]!.details.latestLine).toEndWith("…");
		expect(updates[1]!.text).toBe(
			`Waiting on "dev" [dev001] (exit · 2s) · ${updates[1]!.details.latestLine}`,
		);
		expect(timers.pending(DEFAULT_PROGRESS_INTERVAL_MS)).toHaveLength(1);

		captureReply = "   \x1b[31m\x1b[0m   ";
		timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		await flushAsync();

		expect(updates).toHaveLength(3);
		expect(updates[2]!.text).toBe('Waiting on "dev" [dev001] (exit · 4s)');
		expect(updates[2]!.details.latestLine).toBeUndefined();

		stop();
	});

	test("formats condition descriptions for status, port, and pattern waits", () => {
		const compiled = compileOutputPattern("listening on :(\\d+)", true);
		if (!compiled.ok) throw new Error(compiled.error);
		const entry = makeEntry({ blockId: "block:01a2-dev001", label: "srv" });
		const conditions: Array<{ readonly cond: WaitCondition; readonly expected: string }> = [
			{ cond: { kind: "status", stopOnBlocked: true }, expected: "status" },
			{ cond: { kind: "port", port: 3000 }, expected: "port 3000" },
			{ cond: { kind: "port" }, expected: "any port" },
			{ cond: { kind: "pattern", pattern: compiled.compiled, sinceLastRead: false }, expected: "pattern /listening on :(\\d+)/i" },
		];

		for (const { cond, expected } of conditions) {
			const timers = createFakeClockTimers();
			const updates: PaneWaitProgressUpdate[] = [];
			const stop = startSingleWaitProgress({
				action: "wait",
				entry,
				condition: cond,
				getEntry: () => entry,
				timers,
				onProgress: (u) => updates.push(u),
			});
			expect(updates[0]!.details.condition).toBe(expected);
			expect(updates[0]!.text).toBe(`Waiting on "srv" [dev001] (${expected} · 0s)`);
			stop();
		}
	});

	test("prefers OSC 7501 programStatus over captureTailLine without calling capture", async () => {
		const timers = createFakeClockTimers();
		let status: RexProgramStatus | null = {
			state: "working",
			title: "Building project",
			message: "running tests",
		};
		const baseEntry = makeEntry({ blockId: "block:01a2-dev001", label: "agent" });
		let captureCalls = 0;
		const updates: PaneWaitProgressUpdate[] = [];

		const stop = startSingleWaitProgress({
			action: "handoff",
			entry: baseEntry,
			condition: { kind: "status", stopOnBlocked: true },
			getEntry: () => ({ ...baseEntry, programStatus: status }),
			captureTailLine: async () => {
				captureCalls++;
				return "tail output line";
			},
			timers,
			onProgress: (u) => updates.push(u),
		});

		timers.advance(2000);
		expect(captureCalls).toBe(0);
		expect(updates).toHaveLength(2);
		expect(updates[1]!.text).toBe(
			'Waiting on "agent" [dev001] (status · 2s) · working: Building project — running tests',
		);
		expect(updates[1]!.details.latestLine).toBe("working: Building project — running tests");

		status = { state: "blocked", kind: "permission" };
		timers.advance(2000);
		expect(captureCalls).toBe(0);
		expect(updates[2]!.details.latestLine).toBe("blocked(permission)");

		// Once programStatus clears, falls back to captureTailLine.
		status = null;
		timers.advance(2000);
		await flushAsync();
		expect(captureCalls).toBe(1);
		expect(updates[3]!.details.latestLine).toBe("tail output line");

		stop();
	});

	test("does not overlap slow async captures and survives capture or callback errors", async () => {
		const timers = createFakeClockTimers();
		const entry = makeEntry({ blockId: "block:01a2-dev001", label: "slow" });
		const updates: PaneWaitProgressUpdate[] = [];
		let pendingCapture = Promise.withResolvers<string | undefined>();
		let captureCalls = 0;
		let throwInCallback = false;

		const stop = startSingleWaitProgress({
			action: "spawn",
			entry,
			condition: { kind: "exit" },
			getEntry: () => entry,
			captureTailLine: async () => {
				captureCalls++;
				if (captureCalls === 2) throw new Error("rex capture failed");
				return pendingCapture.promise;
			},
			timers,
			intervalMs: 1000,
			onProgress: (u) => {
				updates.push(u);
				if (throwInCallback) throw new Error("ui error");
			},
		});

		// Fire tick 1 -> capture starts and stays pending; no next timer scheduled yet.
		timers.advance(1000);
		expect(captureCalls).toBe(1);
		expect(timers.pending(1000)).toHaveLength(0);
		expect(updates).toHaveLength(1);

		pendingCapture.resolve("step 1 ok");
		await flushAsync();
		expect(updates).toHaveLength(2);
		expect(updates[1]!.details.latestLine).toBe("step 1 ok");
		expect(timers.pending(1000)).toHaveLength(1);

		// Fire tick 2 -> capture rejects AND callback throws; wait still recovers and schedules tick 3.
		throwInCallback = true;
		timers.advance(1000);
		await flushAsync();
		expect(captureCalls).toBe(2);
		expect(updates).toHaveLength(3);
		expect(updates[2]!.text).toBe('Waiting on "slow" [dev001] (exit · 2s)');
		expect(timers.pending(1000)).toHaveLength(1);

		// Tick 3 succeeds normally.
		throwInCallback = false;
		pendingCapture = Promise.withResolvers<string | undefined>();
		timers.advance(1000);
		pendingCapture.resolve("step 3 ok");
		await flushAsync();
		expect(updates).toHaveLength(4);
		expect(updates[3]!.details.latestLine).toBe("step 3 ok");

		stop();
	});

	test("stop is idempotent, clears timers, and suppresses in-flight capture and abort emissions", async () => {
		const timers = createFakeClockTimers();
		const entry = makeEntry({ blockId: "block:01a2-dev001", label: "stop" });
		const updates: PaneWaitProgressUpdate[] = [];
		const inFlight = Promise.withResolvers<string | undefined>();

		const stop = startSingleWaitProgress({
			action: "wait",
			entry,
			condition: { kind: "exit" },
			getEntry: () => entry,
			captureTailLine: () => inFlight.promise,
			timers,
			onProgress: (u) => updates.push(u),
		});

		timers.advance(2000);
		// Stop while capture is in flight.
		stop();
		const clearsAfterFirstStop = timers.clearCalls();
		stop();
		expect(timers.clearCalls()).toBe(clearsAfterFirstStop);

		inFlight.resolve("late line");
		await flushAsync();
		expect(updates).toHaveLength(1);
		expect(timers.pending()).toHaveLength(0);

		// AbortSignal mid-wait clears pending timer and suppresses further ticks.
		const controller = new AbortController();
		const timers2 = createFakeClockTimers();
		const updates2: PaneWaitProgressUpdate[] = [];
		startSingleWaitProgress({
			action: "wait",
			entry,
			condition: { kind: "exit" },
			getEntry: () => entry,
			timers: timers2,
			signal: controller.signal,
			onProgress: (u) => updates2.push(u),
		});
		expect(updates2).toHaveLength(1);
		expect(timers2.pending(DEFAULT_PROGRESS_INTERVAL_MS)).toHaveLength(1);
		controller.abort();
		expect(timers2.pending()).toHaveLength(0);
		timers2.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		expect(updates2).toHaveLength(1);

		// Already-aborted signal emits nothing and schedules nothing.
		const timers3 = createFakeClockTimers();
		const updates3: PaneWaitProgressUpdate[] = [];
		const stop3 = startSingleWaitProgress({
			action: "wait",
			entry,
			condition: { kind: "exit" },
			getEntry: () => entry,
			timers: timers3,
			signal: AbortSignal.abort(),
			onProgress: (u) => updates3.push(u),
		});
		stop3();
		expect(updates3).toHaveLength(0);
		expect(timers3.pending()).toHaveLength(0);
	});
});

describe("startFaninWaitProgress", () => {
	test("emits 0/N settled, caps labels at 4 (+N more), handles markSettled, ticks, and stop", () => {
		const timers = createFakeClockTimers();
		const entries = [
			makeEntry({ blockId: "block:01", label: "api" }),
			makeEntry({ blockId: "block:02", label: "web" }),
			makeEntry({ blockId: "block:03", label: "db" }),
			makeEntry({ blockId: "block:04", label: "worker" }),
			makeEntry({ blockId: "block:05", label: "lint" }),
			makeEntry({ blockId: "block:06", label: "test" }),
		];
		const updates: PaneWaitProgressUpdate[] = [];

		const progress = startFaninWaitProgress({
			entries,
			timers,
			onProgress: (u) => updates.push(u),
		});

		expect(updates).toHaveLength(1);
		expect(updates[0]).toEqual({
			text: "Waiting on 6 panes (0/6 settled · 0s) · remaining: api, web, db, worker (+2 more)",
			details: {
				progress: true,
				action: "wait",
				elapsedSeconds: 0,
				settledCount: 0,
				totalCount: 6,
			},
		});

		// Mark pane 1 settled with summary, and verify duplicate/out-of-bounds are ignored.
		progress.markSettled(1, "exited 0");
		progress.markSettled(1, "duplicate");
		progress.markSettled(-1);
		progress.markSettled(99);
		expect(updates).toHaveLength(2);
		expect(updates[1]).toEqual({
			text: "Waiting on 6 panes (1/6 settled · 0s) · remaining: api, db, worker, lint (+1 more) · exited 0",
			details: {
				progress: true,
				action: "wait",
				elapsedSeconds: 0,
				settledCount: 1,
				totalCount: 6,
				latestLine: "exited 0",
			},
		});

		// Mark one more so remaining drops to 4 labels (no (+N more) suffix).
		progress.markSettled(0);
		expect(updates[2]!.text).toBe(
			"Waiting on 6 panes (2/6 settled · 0s) · remaining: db, worker, lint, test",
		);

		// Timer tick updates elapsed time.
		timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		expect(updates).toHaveLength(4);
		expect(updates[3]).toEqual({
			text: "Waiting on 6 panes (2/6 settled · 2s) · remaining: db, worker, lint, test",
			details: {
				progress: true,
				action: "wait",
				elapsedSeconds: 2,
				settledCount: 2,
				totalCount: 6,
			},
		});

		// Settle the rest and verify no dangling remaining list.
		progress.markSettled(2);
		progress.markSettled(3);
		progress.markSettled(4);
		progress.markSettled(5);
		expect(updates[7]!.text).toBe("Waiting on 6 panes (6/6 settled · 2s)");

		// stop() clears pending timer and suppresses later calls.
		progress.stop();
		expect(timers.pending()).toHaveLength(0);
		timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		expect(updates).toHaveLength(8);
	});

	test("suppresses emissions after abort", () => {
		const timers = createFakeClockTimers();
		const controller = new AbortController();
		const entries = [
			makeEntry({ blockId: "block:01", label: "a" }),
			makeEntry({ blockId: "block:02", label: "b" }),
		];
		const updates: PaneWaitProgressUpdate[] = [];

		const progress = startFaninWaitProgress({
			entries,
			timers,
			signal: controller.signal,
			onProgress: (u) => updates.push(u),
		});
		expect(updates).toHaveLength(1);

		controller.abort();
		expect(timers.pending()).toHaveLength(0);
		progress.markSettled(0);
		timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		expect(updates).toHaveLength(1);
	});
});

describe("runPaneWait and runMultiPaneWait progress wiring", () => {
	function createWaitDeps(options?: {
		readonly captureReplies?: readonly RexCaptureResult[];
	}): {
		readonly timers: FakeClockTimers;
		readonly registry: PaneRegistry;
		readonly deps: PaneWaitDeps;
		readonly captureScopes: Array<RexServerScope | undefined>;
		resolveExit(blockId: string, exitCode: number): void;
	} {
		const timers = createFakeClockTimers();
		const registry = createPaneRegistry("block:self");
		const listeners = new Map<string, Set<BlockEventListener>>();
		const waitResolvers = new Map<string, (result: RexWaitResult) => void>();
		const captureScopes: Array<RexServerScope | undefined> = [];
		let captureIdx = 0;

		const rex = {
			queryBlockPorts: async () => ({ ok: true, ports: [] }),
			queryBlockProcess: async () => ({ ok: true, foreground: { pid: 1, name: "sh" }, lastExit: null }),
			captureBlock: async (_blockId: string, _signal?: AbortSignal, scope?: RexServerScope) => {
				captureScopes.push(scope);
				const list = options?.captureReplies;
				if (!list || list.length === 0) return { ok: true, text: "" };
				return list[Math.min(captureIdx++, list.length - 1)]!;
			},
			waitBlock: async (_sessionId: string, blockId: string) => {
				const { promise, resolve } = Promise.withResolvers<RexWaitResult>();
				waitResolvers.set(blockId, resolve);
				return promise;
			},
			queryBlockProgramStatus: async () => ({ ok: true, root: null }),
			closeBlocks: async () => ({ ok: true }),
		} as unknown as PaneWaitDeps["rex"];

		const deps: PaneWaitDeps = {
			rex,
			registry,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			subscribeBlockEvents: (blockId, listener) => {
				let set = listeners.get(blockId);
				if (!set) {
					set = new Set();
					listeners.set(blockId, set);
				}
				set.add(listener);
				return () => {
					set?.delete(listener);
				};
			},
			recordProbedStatus: () => {},
		};

		return {
			timers,
			registry,
			deps,
			captureScopes,
			resolveExit(blockId: string, exitCode: number): void {
				waitResolvers.get(blockId)?.({ ok: true, outcome: "exited", exitCode });
			},
		};
	}

	test("runPaneWait emits progress updates with last non-empty line and stops before finishing", async () => {
		const h = createWaitDeps({
			captureReplies: [{ ok: true, text: "line 1\ncompiling module\n  \n\n" }],
		});
		const entry = h.registry.addOwned({
			blockId: "block:01a2-dev001",
			label: "build",
			placement: "split-right",
			host: "remote-a",
			sessionId: "session:r1",
			createdAt: 1,
		});
		const updates: PaneWaitProgressUpdate[] = [];

		const waitPromise = runPaneWait(h.deps, {
			action: "spawn",
			entry,
			condition: { kind: "exit" },
			timeoutSeconds: 30,
			closeOn: "never",
			includeOutput: true,
			maxLines: 50,
			timers: h.timers,
			onProgress: (u) => updates.push(u),
		});

		await flushAsync();
		expect(updates).toHaveLength(1);
		expect(updates[0]!.text).toBe('Waiting on "build" [dev001] (exit · 0s)');

		h.timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		await flushAsync();
		expect(updates).toHaveLength(2);
		expect(updates[1]!.details.latestLine).toBe("compiling module");
		expect(h.captureScopes).toEqual([{ server: "remote-a" }]);

		h.resolveExit(entry.blockId, 0);
		const report = await waitPromise;
		expect(report.ok).toBe(true);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("runMultiPaneWait emits fan-in progress as panes settle and cleans up timers", async () => {
		const h = createWaitDeps();
		const entryA = h.registry.addOwned({
			blockId: "block:01a2-aaa001",
			label: "alpha",
			placement: "split-right",
			createdAt: 1,
		});
		const entryB = h.registry.addOwned({
			blockId: "block:01a2-bbb002",
			label: "beta",
			placement: "split-right",
			createdAt: 2,
		});
		const updates: PaneWaitProgressUpdate[] = [];

		const waitPromise = runMultiPaneWait(h.deps, {
			entries: [entryA, entryB],
			spec: { kind: "exit" },
			returnWhen: "all",
			timeoutSeconds: 30,
			closeOn: "never",
			includeOutput: false,
			maxLines: 50,
			timers: h.timers,
			onProgress: (u) => updates.push(u),
		});

		await flushAsync();
		expect(updates).toHaveLength(1);
		expect(updates[0]!.text).toBe("Waiting on 2 panes (0/2 settled · 0s) · remaining: alpha, beta");

		h.resolveExit(entryA.blockId, 0);
		await flushAsync();
		expect(updates).toHaveLength(2);
		expect(updates[1]!.text).toBe("Waiting on 2 panes (1/2 settled · 0s) · remaining: beta");

		h.timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		expect(updates).toHaveLength(3);
		expect(updates[2]!.text).toBe("Waiting on 2 panes (1/2 settled · 2s) · remaining: beta");

		h.resolveExit(entryB.blockId, 0);
		const report = await waitPromise;
		expect(report.ok).toBe(true);
		expect(updates).toHaveLength(4);
		expect(updates[3]!.text).toBe("Waiting on 2 panes (2/2 settled · 2s)");
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("runPaneWait skips ANSI-only trailing lines in progress updates and aborts in-flight capture on settle", async () => {
		const h = createWaitDeps();
		const entry = h.registry.addOwned({
			blockId: "block:01a2-ansi01",
			label: "build",
			placement: "split-below",
			createdAt: 1,
		});
		let capturedSignal: AbortSignal | undefined;
		let captureCount = 0;
		const deps = {
			...h.deps,
			rex: {
				...h.deps.rex,
				captureBlock: async (_blockId: string, signal?: AbortSignal) => {
					captureCount++;
					if (captureCount === 1) {
						return { ok: true as const, text: "compiled 12 files\n\x1b[0m\n", truncated: false };
					}
					if (captureCount === 2) {
						capturedSignal = signal;
						return new Promise<{ ok: false; error: string }>((resolve) => {
							signal?.addEventListener("abort", () => resolve({ ok: false, error: "aborted" }), {
								once: true,
							});
						});
					}
					return { ok: true as const, text: "done\n", truncated: false };
				},
			},
		};
		const updates: PaneWaitProgressUpdate[] = [];
		const waitPromise = runPaneWait(deps, {
			action: "spawn",
			entry,
			sessionId: "session:s1",
			condition: { kind: "exit" },
			timeoutSeconds: 30,
			closeOn: "never",
			includeOutput: true,
			maxLines: 50,
			timers: h.timers,
			onProgress: (u) => updates.push(u),
		});

		h.timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		await flushAsync();
		expect(updates.at(-1)!.details.latestLine).toBe("compiled 12 files");

		// Second tick starts a hanging capture; settling the wait aborts its signal immediately
		h.timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		await flushAsync();
		expect(capturedSignal?.aborted).toBe(false);

		h.resolveExit(entry.blockId, 0);
		const report = await waitPromise;
		expect(report.ok).toBe(true);
		expect(capturedSignal?.aborted).toBe(true);
	});

	test("runPaneWait omits captureTailLine when includeOutput is false (e.g. sensitive handoff)", async () => {
		const h = createWaitDeps({
			captureReplies: [{ ok: true, text: "MFA secret code 123456\n", truncated: false }],
		});
		const entry = h.registry.addOwned({
			blockId: "block:01a2-mfa001",
			label: "mfa",
			placement: "float",
			createdAt: 1,
		});
		const updates: PaneWaitProgressUpdate[] = [];
		const waitPromise = runPaneWait(h.deps, {
			action: "handoff",
			entry,
			sessionId: "session:s1",
			condition: { kind: "exit" },
			timeoutSeconds: 30,
			closeOn: "never",
			includeOutput: false,
			maxLines: 50,
			timers: h.timers,
			onProgress: (u) => updates.push(u),
		});

		h.timers.advance(DEFAULT_PROGRESS_INTERVAL_MS);
		await flushAsync();
		expect(updates).toHaveLength(2);
		expect(updates[1]!.text).toBe('Waiting on "mfa" [mfa001] (exit · 2s)');
		expect(updates[1]!.details.latestLine).toBeUndefined();
		expect(h.captureScopes).toHaveLength(0);

		h.resolveExit(entry.blockId, 0);
		const report = await waitPromise;
		expect(report.ok).toBe(true);
	});

	test("startFaninWaitProgress tracks failed panes separately from settled panes", () => {
		const timers = createFakeClockTimers();
		const updates: PaneWaitProgressUpdate[] = [];
		const entries = [
			makeEntry({ blockId: "block:01a2-f01", label: "api" }),
			makeEntry({ blockId: "block:01a2-f02", label: "web" }),
		];
		const progress = startFaninWaitProgress({
			entries,
			timers,
			onProgress: (u) => updates.push(u),
		});

		progress.markFailed(0);
		expect(updates.at(-1)!.text).toBe("Waiting on 2 panes (0/2 settled, 1 failed · 0s) · remaining: web");
		expect(updates.at(-1)!.details).toMatchObject({ settledCount: 0, failedCount: 1, totalCount: 2 });

		progress.markSettled(1);
		expect(updates.at(-1)!.text).toBe("Waiting on 2 panes (1/2 settled, 1 failed · 0s)");
		expect(updates.at(-1)!.details).toMatchObject({ settledCount: 1, failedCount: 1, totalCount: 2 });

		progress.stop();
	});
});
