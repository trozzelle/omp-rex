import { describe, expect, test } from "bun:test";
import {
	FORWARD_OPEN_STARTUP_MS,
	FORWARD_TUNNEL_SETTLE_MS,
	createForwardManager,
	forwardTargetHost,
	formatManagedForwardSummary,
	type ForwardManager,
	type ForwardManagerDeps,
	type ManagedForward,
} from "../src/rex-forwards.ts";
import type { RexEventStreamHandle, RexForwardListResult, RexSimpleResult } from "../src/rex.ts";
import { flushAsync } from "./helpers.ts";

interface FakeTimer {
	readonly fn: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

interface FakeTimers {
	setTimer(fn: () => void, delayMs: number): unknown;
	clearTimer(handle: unknown): void;
	pending(delayMs?: number): FakeTimer[];
	fire(delayMs: number): void;
}

function createFakeTimers(): FakeTimers {
	const all: FakeTimer[] = [];
	const pending = (delayMs?: number): FakeTimer[] =>
		all.filter((t) => !t.cleared && (delayMs === undefined || t.delayMs === delayMs));
	return {
		setTimer(fn: () => void, delayMs: number): unknown {
			all.push({ fn, delayMs, cleared: false });
			return all.length - 1;
		},
		clearTimer(handle: unknown): void {
			const timer = all[handle as number];
			if (timer) timer.cleared = true;
		},
		pending,
		fire(delayMs: number): void {
			const timer = pending(delayMs)[0];
			if (!timer) throw new Error(`no pending ${delayMs}ms timer`);
			timer.cleared = true;
			timer.fn();
		},
	};
}

interface FakeHandle extends RexEventStreamHandle {
	killed: boolean;
	emitLine(line: string): void;
	emitClose(code: number | null, error?: string): void;
}

/** Mirrors the real event stream: `kill()` drops every listener, so no close is reported afterwards. */
function createFakeHandle(opts: { readonly keepListenersAfterKill?: boolean } = {}): FakeHandle {
	let lineListeners: Array<(line: string) => void> = [];
	let closeListeners: Array<(code: number | null, error?: string) => void> = [];
	const handle: FakeHandle = {
		killed: false,
		onLine(cb) {
			lineListeners.push(cb);
		},
		onClose(cb) {
			closeListeners.push(cb);
		},
		kill() {
			handle.killed = true;
			if (opts.keepListenersAfterKill !== true) {
				lineListeners = [];
				closeListeners = [];
			}
		},
		emitLine(line) {
			for (const cb of [...lineListeners]) cb(line);
		},
		emitClose(code, error) {
			for (const cb of [...closeListeners]) cb(code, error);
		},
	};
	return handle;
}

function forwardsOk(...ids: string[]): RexForwardListResult {
	return { ok: true, forwards: ids.map((id) => ({ id, state: "active" })) };
}

/** A listing whose forwards live in `sessionId`, as the server reports them. */
function forwardsIn(sessionId: string, ...ids: string[]): RexForwardListResult {
	return { ok: true, forwards: ids.map((id) => ({ id, state: "active", sessionId })) };
}

interface HarnessOptions {
	/** Successive `listForwards` replies; the last repeats. */
	readonly lists?: ReadonlyArray<RexForwardListResult | (() => Promise<RexForwardListResult>)>;
	readonly closeResult?: RexSimpleResult;
	readonly keepListenersAfterKill?: boolean;
	readonly spawnError?: string;
	/** `closeForwards` waits on this before replying. */
	readonly closeGate?: Promise<void>;
}

interface Harness {
	readonly manager: ForwardManager;
	readonly timers: FakeTimers;
	readonly handles: FakeHandle[];
	readonly spawns: Array<{ args: readonly string[]; server: string | undefined }>;
	readonly listCalls: Array<{ server?: string; sessionId?: string; all?: boolean }>;
	readonly closeCalls: Array<{ server?: string; sessionId?: string; ids?: readonly string[] }>;
	readonly notifications: Array<{ message: string; level: string }>;
	readonly listSignals: Array<AbortSignal | undefined>;
	readonly closeSignals: Array<AbortSignal | undefined>;
	stateChanges(): number;
}

function harness(options: HarnessOptions = {}): Harness {
	const timers = createFakeTimers();
	const handles: FakeHandle[] = [];
	const spawns: Array<{ args: readonly string[]; server: string | undefined }> = [];
	const listCalls: Array<{ server?: string; sessionId?: string; all?: boolean }> = [];
	const closeCalls: Array<{ server?: string; sessionId?: string; ids?: readonly string[] }> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const listSignals: Array<AbortSignal | undefined> = [];
	const closeSignals: Array<AbortSignal | undefined> = [];
	let stateChanges = 0;
	let listIndex = 0;
	let clock = 5000;
	const lists = options.lists ?? [forwardsOk()];

	const deps: ForwardManagerDeps = {
		rex: {
			spawnForward(args, scope) {
				spawns.push({ args, server: scope?.server });
				if (options.spawnError !== undefined) return { ok: false, error: options.spawnError };
				const handle = createFakeHandle({ keepListenersAfterKill: options.keepListenersAfterKill });
				handles.push(handle);
				return { ok: true, handle };
			},
			async listForwards(opts, signal) {
				listCalls.push({ ...opts });
				listSignals.push(signal);
				const reply = lists[Math.min(listIndex++, lists.length - 1)];
				return typeof reply === "function" ? reply() : reply;
			},
			async closeForwards(opts, signal) {
				closeCalls.push({ ...opts });
				closeSignals.push(signal);
				await options.closeGate;
				return options.closeResult ?? { ok: true };
			},
		},
		notify: (message, level) => notifications.push({ message, level }),
		onStateChanged: () => {
			stateChanges++;
		},
		nowMs: () => clock++,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
	};
	const manager: ForwardManager = createForwardManager(deps);
	return {
		manager,
		timers,
		handles,
		spawns,
		listCalls,
		closeCalls,
		notifications,
		listSignals,
		closeSignals,
		stateChanges: () => stateChanges,
	};
}

/** Starts an open forward, lets it spawn, and returns the pending result with its handle. */
async function startingOpen(h: Harness, opts: Parameters<ForwardManager["startOpen"]>[0], signal?: AbortSignal) {
	const result = h.manager.startOpen(opts, signal);
	await flushAsync();
	return { result, handle: h.handles[h.handles.length - 1] };
}

async function openForward(h: Harness, target = "http://127.0.0.1:3000", extra: object = {}): Promise<ManagedForward> {
	const { result, handle } = await startingOpen(h, { target, ...extra });
	handle.emitLine("http://127.0.0.1:41000");
	const res = await result;
	if (!res.ok) throw new Error(res.error);
	return res.forward;
}

describe("startOpen", () => {
	test("settles ready on the first printed URL, builds args, and correlates the server forward id", async () => {
		const h = harness({ lists: [forwardsOk("block:old"), forwardsOk("block:old", "block:new")] });
		const { result, handle } = await startingOpen(h, {
			host: "studio",
			sessionId: "session:s1",
			target: "http://127.0.0.1:3000",
			bind: "127.0.0.1",
			port: 4000,
			urlOnly: true,
			paneBlockId: "block:p1",
		});
		expect(h.spawns).toEqual([
			{
				args: [
					"open",
					"-s",
					"session:s1",
					"-b",
					"127.0.0.1",
					"-p",
					"4000",
					"--url-only",
					"--",
					"http://127.0.0.1:3000",
				],
				server: "studio",
			},
		]);
		expect(h.timers.pending(FORWARD_OPEN_STARTUP_MS)).toHaveLength(1);

		handle.emitLine("Forwarding http://127.0.0.1:41000/app.");
		const res = await result;

		expect(res).toEqual({
			ok: true,
			forward: {
				id: "fwd-1",
				kind: "open",
				host: "studio",
				sessionId: "session:s1",
				serverForwardId: "block:new",
				serverForwardIds: ["block:new"],
				target: "http://127.0.0.1:3000",
				url: "http://127.0.0.1:41000/app",
				paneBlockId: "block:p1",
				createdAt: 5000,
			},
		});
		expect(h.timers.pending()).toHaveLength(0);
		expect(h.listCalls).toEqual([
			{ server: "studio", all: true },
			{ server: "studio", all: true },
		]);
		expect(h.manager.list()).toHaveLength(1);
		expect(h.stateChanges()).toBe(1);
	});

	test("omits optional args and the server scope for a local forward", async () => {
		const h = harness();
		await openForward(h, "3000");
		expect(h.spawns[0]).toEqual({ args: ["open", "--", "3000"], server: undefined });
		expect(h.listCalls[0]).toEqual({ all: true });
	});

	test("ignores output without a URL until one appears", async () => {
		const h = harness();
		const { result, handle } = await startingOpen(h, { target: "3000" });
		handle.emitLine("connecting to server");
		handle.emitLine("see ftp://example.com or http://");
		await flushAsync();
		expect(h.manager.list()).toHaveLength(0);
		handle.emitLine("http://localhost:5555");
		const res = await result;
		expect(res.ok && res.forward.url).toBe("http://localhost:5555");
	});

	test("recognizes a portless IPv6 URL and still trims punctuation that follows a URL", async () => {
		const cases: ReadonlyArray<readonly [line: string, url: string]> = [
			["Forwarding at http://[::1]", "http://[::1]"],
			["Forwarding at http://[::1].", "http://[::1]"],
			["Forwarding at http://[::1]:8080.", "http://[::1]:8080"],
			["(open http://[fd00::5]:3000/app)", "http://[fd00::5]:3000/app"],
			["listening on http://127.0.0.1:41000, ready", "http://127.0.0.1:41000"],
			["see (http://127.0.0.1:41000)", "http://127.0.0.1:41000"],
		];
		for (const [line, url] of cases) {
			const h = harness();
			const { result, handle } = await startingOpen(h, { target: "3000" });
			handle.emitLine(line);
			await flushAsync();
			// The URL itself settled startup: a pending startup timer would mean the URL was missed.
			expect({ line, startupTimersPending: h.timers.pending(FORWARD_OPEN_STARTUP_MS).length }).toEqual({
				line,
				startupTimersPending: 0,
			});
			const res = await result;
			expect({ line, url: res.ok ? res.forward.url : undefined }).toEqual({ line, url });
		}
	});

	test("settles ready without a URL when the startup timer elapses with the process alive", async () => {
		const h = harness();
		const { result, handle } = await startingOpen(h, { target: "3000" });
		h.timers.fire(FORWARD_OPEN_STARTUP_MS);
		const res = await result;
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.forward.url).toBeUndefined();
		expect(handle.killed).toBe(false);
		expect(h.manager.list()).toEqual([res.forward]);
	});

	test("returns sanitized stderr when the process exits before startup settles", async () => {
		const h = harness();
		const { result, handle } = await startingOpen(h, { target: "3000" });
		handle.emitClose(1, "\u001b[31merror:\u001b[0m no such\nblock\u0007");
		const res = await result;
		expect(res).toEqual({ ok: false, error: "error: no such block" });
		expect(h.manager.list()).toHaveLength(0);
		expect(h.stateChanges()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("reports the exit code, or an immediate exit, when there is no stderr", async () => {
		const withCode = harness();
		const first = await startingOpen(withCode, { target: "3000" });
		first.handle.emitClose(3);
		expect(await first.result).toEqual({ ok: false, error: "rex forward open exited with code 3" });

		const noCode = harness();
		const second = await startingOpen(noCode, { target: "3000" });
		second.handle.emitClose(null);
		expect(await second.result).toEqual({ ok: false, error: "rex forward open exited immediately" });
	});

	test("kills the process and returns aborted when the signal fires during startup", async () => {
		const h = harness();
		const controller = new AbortController();
		const { result, handle } = await startingOpen(h, { target: "3000" }, controller.signal);
		controller.abort();
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(handle.killed).toBe(true);
		expect(h.manager.list()).toHaveLength(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("does not spawn when already aborted, or when aborted while snapshotting forwards", async () => {
		const pre = harness();
		const preAborted = AbortSignal.abort();
		expect(await pre.manager.startOpen({ target: "3000" }, preAborted)).toEqual({ ok: false, error: "aborted" });
		expect(pre.spawns).toHaveLength(0);

		const controller = new AbortController();
		const during = harness({
			lists: [
				async () => {
					controller.abort();
					return forwardsOk();
				},
			],
		});
		expect(await during.manager.startOpen({ target: "3000" }, controller.signal)).toEqual({
			ok: false,
			error: "aborted",
		});
		expect(during.spawns).toHaveLength(0);
	});

	test("closes the server forward it created when aborted after it appeared", async () => {
		const controller = new AbortController();
		const h = harness({
			lists: [
				forwardsOk(),
				async () => {
					controller.abort();
					return forwardsOk("block:new");
				},
			],
		});
		const { result, handle } = await startingOpen(h, { host: "studio", sessionId: "session:s1", target: "3000" }, controller.signal);
		handle.emitLine("http://127.0.0.1:41000");
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(handle.killed).toBe(true);
		expect(h.closeCalls).toEqual([{ server: "studio", ids: ["block:new"] }]);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("closes the server forward created before an abort during the startup wait", async () => {
		const controller = new AbortController();
		const h = harness({ lists: [forwardsOk("block:old"), forwardsOk("block:old", "block:new")] });
		const { result, handle } = await startingOpen(
			h,
			{ host: "studio", sessionId: "session:s1", target: "3000" },
			controller.signal,
		);
		controller.abort();
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(handle.killed).toBe(true);
		expect(h.closeCalls).toEqual([{ server: "studio", ids: ["block:new"] }]);
		expect(h.listCalls).toHaveLength(2);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("closes the server forward when the post-startup listing is aborted and fails", async () => {
		const controller = new AbortController();
		const h = harness({
			lists: [
				forwardsOk("block:old"),
				async () => {
					controller.abort();
					return { ok: false, error: "aborted" };
				},
				forwardsOk("block:old", "block:new"),
			],
		});
		const { result, handle } = await startingOpen(h, { target: "3000" }, controller.signal);
		handle.emitLine("http://127.0.0.1:41000");
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(handle.killed).toBe(true);
		expect(h.closeCalls).toEqual([{ ids: ["block:new"] }]);
	});

	test("does not touch the server when an aborted start created nothing", async () => {
		const controller = new AbortController();
		const h = harness({ lists: [forwardsOk("block:old")] });
		const { result, handle } = await startingOpen(h, { target: "3000" }, controller.signal);
		controller.abort();
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(handle.killed).toBe(true);
		expect(h.closeCalls).toHaveLength(0);
	});

	test("a failed or aborted start does not block later starts", async () => {
		const h = harness({ lists: [forwardsOk(), forwardsOk(), forwardsOk("block:f1")] });
		const failing = await startingOpen(h, { target: "3000" });
		failing.handle.emitClose(1, "boom");
		expect(await failing.result).toEqual({ ok: false, error: "boom" });
		const controller = new AbortController();
		const aborted = await startingOpen(h, { target: "3000" }, controller.signal);
		controller.abort();
		expect(await aborted.result).toEqual({ ok: false, error: "aborted" });
		const fwd = await openForward(h, "4000");
		expect(fwd.id).toBe("fwd-1");
		expect(h.manager.list()).toEqual([fwd]);
	});

	test("fails when the process exits right after the URL, before it is registered", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = harness({
			lists: [
				forwardsOk(),
				async () => {
					await gate;
					return forwardsOk("block:new");
				},
			],
		});
		const { result, handle } = await startingOpen(h, { target: "3000" });
		handle.emitLine("http://127.0.0.1:41000");
		await flushAsync();
		handle.emitClose(1, "bind failed");
		release();
		expect(await result).toEqual({ ok: false, error: "bind failed" });
		expect(h.manager.list()).toHaveLength(0);
		expect(h.notifications).toHaveLength(0);
	});

	test("closes the server forward of a process that dies the moment startup settles", async () => {
		const h = harness({ lists: [forwardsOk("block:old"), forwardsOk("block:old", "block:new")] });
		const { result, handle } = await startingOpen(h, { host: "studio", sessionId: "session:s1", target: "3000" });
		// The URL settles startup, and the process dies before the start resumes to look at it.
		handle.emitLine("http://127.0.0.1:41000");
		handle.emitClose(1, "bind failed");
		expect(await result).toEqual({ ok: false, error: "bind failed" });
		expect(handle.killed).toBe(true);
		expect(h.closeCalls).toEqual([{ server: "studio", ids: ["block:new"] }]);
		expect(h.listCalls).toHaveLength(2);
		expect(h.manager.list()).toHaveLength(0);
		expect(h.notifications).toHaveLength(0);
	});

	test("closes the server forward of a process that dies during the post-startup listing, without listing again", async () => {
		const gate = Promise.withResolvers<void>();
		const h = harness({
			lists: [
				forwardsOk("block:old"),
				async () => {
					await gate.promise;
					return forwardsOk("block:old", "block:new");
				},
			],
		});
		const { result, handle } = await startingOpen(h, { target: "3000" });
		handle.emitLine("http://127.0.0.1:41000");
		await flushAsync();
		handle.emitClose(1, "bind failed");
		gate.resolve();
		expect(await result).toEqual({ ok: false, error: "bind failed" });
		expect(handle.killed).toBe(true);
		expect(h.closeCalls).toEqual([{ ids: ["block:new"] }]);
		// The listing the start already took says what the dead process created.
		expect(h.listCalls).toHaveLength(2);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("a process that dies after startup without creating a server forward closes nothing", async () => {
		const h = harness({ lists: [forwardsOk("block:old")] });
		const { result, handle } = await startingOpen(h, { target: "3000" });
		handle.emitLine("http://127.0.0.1:41000");
		handle.emitClose(1, "bind failed");
		expect(await result).toEqual({ ok: false, error: "bind failed" });
		expect(h.closeCalls).toHaveLength(0);
	});

	test("leaves the server forward IDs and session unset when the diff is ambiguous, empty, or the listing fails", async () => {
		const unresolved = [
			harness({ lists: [forwardsIn("session:srv1", "a"), forwardsIn("session:srv1", "a", "b", "c")] }),
			harness({ lists: [forwardsIn("session:srv1", "a"), forwardsIn("session:srv1", "a")] }),
			harness({ lists: [{ ok: false, error: "boom" }, forwardsIn("session:srv1", "x")] }),
			harness({ lists: [forwardsIn("session:srv1", "a"), { ok: false, error: "boom" }] }),
		];
		for (const h of unresolved) {
			const fwd = await openForward(h);
			expect([fwd.serverForwardId, fwd.serverForwardIds, fwd.sessionId]).toEqual([undefined, [], undefined]);
		}
	});

	test("records the session the server reports for the forward it created when the caller named none", async () => {
		const h = harness({ lists: [forwardsOk("block:old"), forwardsIn("session:srv1", "block:old", "block:new")] });
		const fwd = await openForward(h, "3000", { host: "studio" });
		expect(fwd).toMatchObject({ host: "studio", sessionId: "session:srv1", serverForwardId: "block:new" });
		expect(fwd).not.toHaveProperty("sessionLabel");
		expect(h.manager.list()).toEqual([fwd]);
	});

	test("keeps the session label a caller used beside the canonical session ID the server reports", async () => {
		const h = harness({ lists: [forwardsOk(), forwardsIn("session:srv1", "block:new")] });
		const fwd = await openForward(h, "3000", { sessionId: "work" });
		expect(fwd).toMatchObject({ sessionId: "session:srv1", sessionLabel: "work" });
	});

	test("falls back to the caller's session when the server reports none, with no label when the two agree", async () => {
		const unreported = await openForward(harness({ lists: [forwardsOk(), forwardsOk("block:new")] }), "3000", {
			sessionId: "session:s1",
		});
		expect(unreported.sessionId).toBe("session:s1");
		expect(unreported).not.toHaveProperty("sessionLabel");

		const agreeing = await openForward(
			harness({ lists: [forwardsOk(), forwardsIn("session:s1", "block:new")] }),
			"3000",
			{ sessionId: "session:s1" },
		);
		expect(agreeing.sessionId).toBe("session:s1");
		expect(agreeing).not.toHaveProperty("sessionLabel");
	});

	test("does not claim a server forward already owned by another managed forward", async () => {
		const h = harness({
			lists: [forwardsOk(), forwardsOk("block:f1"), forwardsOk("block:f1"), forwardsOk("block:f1", "block:f2")],
		});
		const first = await openForward(h, "3000");
		const second = await openForward(h, "4000");
		expect(first.serverForwardId).toBe("block:f1");
		expect(second.serverForwardId).toBe("block:f2");
		expect(second.id).toBe("fwd-2");
	});

	test("treats host labels that differ only in case as one host when claiming server forwards", async () => {
		const h = harness({
			// The second start's baseline predates the first forward, so only the claim keeps the two apart.
			lists: [forwardsOk(), forwardsOk("block:f1"), forwardsOk(), forwardsOk("block:f1", "block:f2")],
		});
		const first = await openForward(h, "3000", { host: "Studio" });
		const second = await openForward(h, "4000", { host: "studio" });
		expect(first.serverForwardId).toBe("block:f1");
		expect(second.serverForwardId).toBe("block:f2");
	});

	test("runs concurrent starts one at a time so server ids cannot cross", async () => {
		const h = harness({
			lists: [forwardsOk(), forwardsOk("block:f1"), forwardsOk("block:f1"), forwardsOk("block:f1", "block:f2")],
		});
		const first = h.manager.startOpen({ target: "3000" });
		const second = h.manager.startOpen({ target: "4000" });
		await flushAsync();
		expect(h.spawns).toHaveLength(1);
		h.handles[0].emitLine("http://127.0.0.1:41000");
		await flushAsync();
		expect(h.spawns).toHaveLength(2);
		h.handles[1].emitLine("http://127.0.0.1:41001");
		const [a, b] = await Promise.all([first, second]);
		expect(a.ok && a.forward.serverForwardId).toBe("block:f1");
		expect(b.ok && b.forward.serverForwardId).toBe("block:f2");
	});

	test("rejects unsafe input without spawning", async () => {
		const h = harness();
		const cases = [
			{ target: "" },
			{ target: "   " },
			{ target: "-evil" },
			{ target: "http://x\u0000y" },
			{ target: "http://x\ny" },
			{ target: "3000", bind: "-x" },
			{ target: "3000", port: 70000 },
			{ target: "3000", port: 1.5 },
			{ target: "3000", host: "-S" },
			{ target: "3000", host: "bad host" },
			{ target: "3000", sessionId: "bad session" },
			{ target: "3000", paneBlockId: "bad pane" },
		];
		for (const c of cases) {
			const res = await h.manager.startOpen(c);
			expect(res.ok).toBe(false);
		}
		expect(h.spawns).toHaveLength(0);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("surfaces a failed spawn as a sanitized error", async () => {
		const h = harness({ spawnError: "invalid_rex_host\u0007" });
		expect(await h.manager.startOpen({ target: "3000" })).toEqual({ ok: false, error: "invalid_rex_host" });
	});
});

describe("startTunnel", () => {
	test("passes -s/-L/-R, scopes to the host, and registers only after the settle window", async () => {
		const h = harness({ lists: [forwardsOk("block:old"), forwardsOk("block:old", "block:t1", "block:t2")] });
		const result = h.manager.startTunnel({
			host: "studio",
			sessionId: "session:s1",
			local: ["8080:127.0.0.1:80", "9090:127.0.0.1:90"],
			remote: ["7070:127.0.0.1:70"],
		});
		await flushAsync();
		expect(h.spawns).toEqual([
			{
				args: [
					"new",
					"-s",
					"session:s1",
					"-L",
					"8080:127.0.0.1:80",
					"-L",
					"9090:127.0.0.1:90",
					"-R",
					"7070:127.0.0.1:70",
				],
				server: "studio",
			},
		]);
		expect(h.manager.list()).toHaveLength(0);
		expect(h.timers.pending(FORWARD_TUNNEL_SETTLE_MS)).toHaveLength(1);

		h.timers.fire(FORWARD_TUNNEL_SETTLE_MS);
		const res = await result;
		expect(res).toEqual({
			ok: true,
			forward: {
				id: "fwd-1",
				kind: "tunnel",
				host: "studio",
				sessionId: "session:s1",
				serverForwardId: "block:t1",
				serverForwardIds: ["block:t1", "block:t2"],
				target: "-L 8080:127.0.0.1:80 -L 9090:127.0.0.1:90 -R 7070:127.0.0.1:70",
				createdAt: 5000,
			},
		});
		expect(h.stateChanges()).toBe(1);

		// Every server forward the process created is cleaned up on close.
		await h.manager.close("fwd-1");
		expect(h.closeCalls).toEqual([
			{ server: "studio", ids: ["block:t1", "block:t2"] },
		]);
	});

	test("ignores printed URLs and waits for the settle timer", async () => {
		const h = harness();
		const result = h.manager.startTunnel({ local: ["8080:127.0.0.1:80"] });
		await flushAsync();
		h.handles[0].emitLine("http://127.0.0.1:41000");
		await flushAsync();
		expect(h.manager.list()).toHaveLength(0);
		h.timers.fire(FORWARD_TUNNEL_SETTLE_MS);
		expect((await result).ok).toBe(true);
	});

	test("records every server forward a multi-spec tunnel created and the session the server reports", async () => {
		const h = harness({
			lists: [forwardsOk("block:old"), forwardsIn("session:srv1", "block:old", "block:t1", "block:t2")],
		});
		const result = h.manager.startTunnel({ host: "studio", local: ["8080:127.0.0.1:80", "9090:127.0.0.1:90"] });
		await flushAsync();
		h.timers.fire(FORWARD_TUNNEL_SETTLE_MS);
		const res = await result;
		if (!res.ok) throw new Error(res.error);
		expect(res.forward).toMatchObject({
			sessionId: "session:srv1",
			serverForwardId: "block:t1",
			serverForwardIds: ["block:t1", "block:t2"],
		});
	});

	test("fails fast with the process error when it exits during the settle window", async () => {
		const h = harness();
		const result = h.manager.startTunnel({ local: ["8080:127.0.0.1:80"] });
		await flushAsync();
		h.handles[0].emitClose(1, "listen tcp 127.0.0.1:8080: address already in use");
		expect(await result).toEqual({ ok: false, error: "listen tcp 127.0.0.1:8080: address already in use" });
		expect(h.manager.list()).toHaveLength(0);
		expect(h.stateChanges()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("kills the process when aborted during the settle window", async () => {
		const h = harness();
		const controller = new AbortController();
		const result = h.manager.startTunnel({ remote: ["8080:127.0.0.1:80"] }, controller.signal);
		await flushAsync();
		controller.abort();
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(h.handles[0].killed).toBe(true);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("requires at least one safe -L or -R spec", async () => {
		const h = harness();
		const cases = [
			{},
			{ local: [], remote: [] },
			{ local: [""] },
			{ local: ["  "] },
			{ remote: ["-L"] },
			{ local: ["8080:127.0.0.1:80", "bad\u0000spec"] },
			{ local: ["8080:127.0.0.1:80\n-R"] },
			{ local: ["8080:127.0.0.1:80"], host: "-x" },
			{ local: ["8080:127.0.0.1:80"], sessionId: "bad session" },
		];
		for (const c of cases) {
			expect((await h.manager.startTunnel(c)).ok).toBe(false);
		}
		expect(h.spawns).toHaveLength(0);
	});
});

describe("close", () => {
	test("closes by managed id: kills the process, removes the entry, and cleans the server forward", async () => {
		const h = harness({ lists: [forwardsOk(), forwardsOk("block:f1")] });
		const fwd = await openForward(h, "3000", { host: "studio", sessionId: "session:s1" });
		const handle = h.handles[0];
		const before = h.stateChanges();

		const res = await h.manager.close(fwd.id);

		expect(res).toEqual({ ok: true, closed: fwd });
		expect(handle.killed).toBe(true);
		expect(h.manager.list()).toHaveLength(0);
		expect(h.stateChanges()).toBe(before + 1);
		expect(h.closeCalls).toEqual([{ server: "studio", ids: ["block:f1"] }]);
		expect(h.notifications).toHaveLength(0);
	});

	test("closes by server forward id", async () => {
		const h = harness({ lists: [forwardsOk(), forwardsOk("block:f1")] });
		const fwd = await openForward(h);
		const res = await h.manager.close("block:f1");
		expect(res).toEqual({ ok: true, closed: fwd });
		expect(h.manager.list()).toHaveLength(0);
	});

	test("closes a multi-spec tunnel by any of its server forward IDs and cleans all of them", async () => {
		const h = harness({ lists: [forwardsOk(), forwardsOk("block:t1", "block:t2")] });
		const started = h.manager.startTunnel({ host: "studio", local: ["8080:127.0.0.1:80", "9090:127.0.0.1:90"] });
		await flushAsync();
		h.timers.fire(FORWARD_TUNNEL_SETTLE_MS);
		const res = await started;
		if (!res.ok) throw new Error(res.error);

		expect(await h.manager.close("block:t2")).toEqual({ ok: true, closed: res.forward });
		expect(h.closeCalls).toEqual([{ server: "studio", ids: ["block:t1", "block:t2"] }]);
		expect(h.handles[0].killed).toBe(true);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("skips server cleanup when no server forward id is known", async () => {
		const h = harness();
		const fwd = await openForward(h);
		expect(await h.manager.close(fwd.id)).toEqual({ ok: true, closed: fwd });
		expect(h.closeCalls).toHaveLength(0);
	});

	test("reports unknown ids and closes each forward once", async () => {
		const h = harness();
		const fwd = await openForward(h);
		expect(await h.manager.close("fwd-99")).toEqual({ ok: false, error: "unknown managed forward: fwd-99" });
		expect((await h.manager.close(fwd.id)).ok).toBe(true);
		expect((await h.manager.close(fwd.id)).ok).toBe(false);
	});

	test("returns a sanitized warning, but still closes, when server cleanup fails", async () => {
		const h = harness({
			lists: [forwardsOk(), forwardsOk("block:f1")],
			closeResult: { ok: false, error: "no such\nforward" },
		});
		const fwd = await openForward(h);
		const res = await h.manager.close(fwd.id);
		expect(res).toEqual({ ok: true, closed: fwd, warning: "Server forward cleanup failed: no such forward" });
		expect(h.manager.list()).toHaveLength(0);
	});

	test("an exit reported after an intentional close does not notify", async () => {
		const h = harness({ keepListenersAfterKill: true });
		const fwd = await openForward(h);
		const before = h.stateChanges();
		await h.manager.close(fwd.id);
		h.handles[0].emitClose(143);
		expect(h.notifications).toHaveLength(0);
		expect(h.stateChanges()).toBe(before + 1);
	});
});

describe("closeAll", () => {
	test("closes forwards across local and remote hosts and cleans each server forward", async () => {
		const h = harness({
			lists: [
				forwardsOk(),
				forwardsOk("block:local1"),
				forwardsOk(),
				forwardsOk("block:remote1"),
				forwardsOk(),
				forwardsOk(),
			],
		});
		const local = await openForward(h, "3000");
		const remote = await openForward(h, "4000", { host: "studio", sessionId: "session:r1" });
		const bare = await openForward(h, "5000", { host: "studio" });
		expect(local.serverForwardId).toBe("block:local1");
		expect(remote.serverForwardId).toBe("block:remote1");
		expect(bare.serverForwardId).toBeUndefined();

		const res = await h.manager.closeAll();

		expect(res).toEqual({ closedCount: 3, warnings: [] });
		expect(h.handles.every((hd) => hd.killed)).toBe(true);
		expect(h.manager.list()).toHaveLength(0);
		expect(h.closeCalls).toEqual([
			{ ids: ["block:local1"] },
			{ server: "studio", ids: ["block:remote1"] },
		]);
		expect(h.notifications).toHaveLength(0);
	});

	test("collects cleanup warnings and is a no-op when nothing is managed", async () => {
		const h = harness({
			lists: [forwardsOk(), forwardsOk("block:f1")],
			closeResult: { ok: false, error: "gone" },
		});
		await openForward(h);
		expect(await h.manager.closeAll()).toEqual({
			closedCount: 1,
			warnings: ["fwd-1: Server forward cleanup failed: gone"],
		});
		expect(await h.manager.closeAll()).toEqual({ closedCount: 0, warnings: [] });
	});

	test("does not resolve until an in-flight start has finished closing its server forward", async () => {
		let releaseClose!: () => void;
		const closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		const h = harness({
			lists: [forwardsOk("block:old"), forwardsOk("block:old", "block:new")],
			closeGate,
		});
		const { result } = await startingOpen(h, { target: "3000" });
		let resolved = false;
		const closing = h.manager.closeAll().then((res) => {
			resolved = true;
			return res;
		});
		await flushAsync();
		expect(h.closeCalls).toEqual([{ ids: ["block:new"] }]);
		expect(resolved).toBe(false);
		releaseClose();
		expect(await closing).toEqual({ closedCount: 0, warnings: [] });
		expect(await result).toEqual({ ok: false, error: "aborted" });
	});

	test("bounds teardown of in-flight starts with the closeAll signal", async () => {
		const h = harness({ lists: [forwardsOk("block:old"), forwardsOk("block:old", "block:new")] });
		await startingOpen(h, { target: "3000" });
		const controller = new AbortController();
		await h.manager.closeAll(controller.signal);
		expect(h.listSignals[h.listSignals.length - 1]).toBe(controller.signal);
		expect(h.closeSignals).toEqual([controller.signal]);
	});

	test("an overlapping closeAll does not take over the teardown signal of a start the first call aborted", async () => {
		const listGate = Promise.withResolvers<void>();
		const h = harness({
			lists: [
				forwardsOk("block:old"),
				async () => {
					await listGate.promise;
					return forwardsOk("block:old", "block:new");
				},
			],
		});
		const first = new AbortController();
		const second = new AbortController();
		const { result } = await startingOpen(h, { target: "3000" });

		const closingFirst = h.manager.closeAll(first.signal);
		await flushAsync();
		// The aborted start is listing the server's forwards under the first call's signal.
		expect(h.listSignals.at(-1)).toBe(first.signal);
		const closingSecond = h.manager.closeAll(second.signal);
		listGate.resolve();
		await Promise.all([closingFirst, closingSecond]);

		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(h.closeCalls).toEqual([{ ids: ["block:new"] }]);
		// `toEqual` cannot tell two AbortSignals apart, so compare identity.
		expect(h.closeSignals).toHaveLength(1);
		expect(h.closeSignals[0]).toBe(first.signal);
	});

	test("a start aborted on its own is torn down without the signal of an earlier overlapping closeAll", async () => {
		const first = new AbortController();
		const second = new AbortController();
		const h = harness({ lists: [forwardsOk(), forwardsOk(), forwardsOk("block:old"), forwardsOk("block:old", "block:new")] });
		await startingOpen(h, { target: "3000" });
		await Promise.all([h.manager.closeAll(first.signal), h.manager.closeAll(second.signal)]);
		first.abort();
		second.abort();

		const own = new AbortController();
		const later = await startingOpen(h, { target: "4000" }, own.signal);
		own.abort();
		expect(await later.result).toEqual({ ok: false, error: "aborted" });
		// Neither listing nor closing the forward the aborted start created is tied to a dead closeAll signal.
		expect(h.closeCalls).toEqual([{ ids: ["block:new"] }]);
		expect(h.listSignals.at(-1)).toBeUndefined();
		expect(h.closeSignals.at(-1)).toBeUndefined();
	});

	test("does not wait for, or abort, a start enqueued after it was called", async () => {
		const h = harness({ lists: [forwardsOk(), forwardsOk(), forwardsOk(), forwardsOk("block:late")] });
		const early = await startingOpen(h, { target: "3000" });
		const closing = h.manager.closeAll();
		const late = h.manager.startOpen({ target: "4000" });
		expect(await closing).toEqual({ closedCount: 0, warnings: [] });
		expect(await early.result).toEqual({ ok: false, error: "aborted" });

		// The later start was not part of this call: it runs on and registers normally.
		await flushAsync();
		expect(h.handles).toHaveLength(2);
		h.handles[1]!.emitLine("http://127.0.0.1:41001");
		const res = await late;
		expect(res.ok && res.forward.serverForwardId).toBe("block:late");
		expect(h.manager.list()).toHaveLength(1);
	});

	test("aborts forwards that are still starting", async () => {
		const h = harness();
		const { result, handle } = await startingOpen(h, { target: "3000" });
		const closed = await h.manager.closeAll();
		expect(closed.closedCount).toBe(0);
		expect(await result).toEqual({ ok: false, error: "aborted" });
		expect(handle.killed).toBe(true);
		expect(h.manager.list()).toHaveLength(0);
	});
});

describe("unexpected exit", () => {
	test("removes the entry and notifies once with a sanitized reason", async () => {
		const h = harness();
		const fwd = await openForward(h, "http://127.0.0.1:3000");
		const before = h.stateChanges();

		h.handles[0].emitClose(1, "connection\nlost\u0007");

		expect(h.manager.list()).toHaveLength(0);
		expect(h.stateChanges()).toBe(before + 1);
		expect(h.notifications).toEqual([
			{
				message: `Port forward ${fwd.id} (http://127.0.0.1:3000) stopped unexpectedly: connection lost`,
				level: "warning",
			},
		]);

		h.handles[0].emitClose(1, "again");
		expect(h.notifications).toHaveLength(1);
	});

	test("reports the exit code when stderr is empty, for tunnels too", async () => {
		const h = harness();
		const result = h.manager.startTunnel({ local: ["8080:127.0.0.1:80"] });
		await flushAsync();
		h.timers.fire(FORWARD_TUNNEL_SETTLE_MS);
		await result;
		h.handles[0].emitClose(2);
		expect(h.notifications).toEqual([
			{
				message: "Port forward fwd-1 (-L 8080:127.0.0.1:80) stopped unexpectedly: rex forward new exited with code 2",
				level: "warning",
			},
		]);
		expect(h.manager.list()).toHaveLength(0);
	});

	test("one forward exiting leaves the others registered", async () => {
		const h = harness();
		await openForward(h, "3000");
		const second = await openForward(h, "4000");
		h.handles[0].emitClose(1);
		expect(h.manager.list()).toEqual([second]);
	});
});

describe("formatManagedForwardSummary", () => {
	test("renders id, kind, target, url, and scope details on one line", () => {
		const fwd: ManagedForward = {
			id: "fwd-2",
			kind: "open",
			host: "studio",
			sessionId: "session:s1",
			serverForwardId: "block:f1",
			serverForwardIds: ["block:f1"],
			target: "http://127.0.0.1:3000",
			url: "http://127.0.0.1:41000",
			paneBlockId: "block:p1",
			createdAt: 1,
		};
		expect(formatManagedForwardSummary(fwd, "  ")).toBe(
			"  fwd-2 [open] http://127.0.0.1:3000 -> http://127.0.0.1:41000 (host: studio, session: session:s1, server id: block:f1, pane: block:p1)",
		);
		expect(
			formatManagedForwardSummary({ id: "fwd-3", kind: "tunnel", target: "-L 1:h:2\nx", serverForwardIds: [], createdAt: 1 }),
		).toBe("fwd-3 [tunnel] -L 1:h:2 x");
	});

	test("lists every server forward ID of a multi-spec tunnel", () => {
		const fwd: ManagedForward = {
			id: "fwd-4",
			kind: "tunnel",
			target: "-L 1:h:2 -L 3:h:4",
			serverForwardId: "block:t1",
			serverForwardIds: ["block:t1", "block:t2"],
			createdAt: 1,
		};
		expect(formatManagedForwardSummary(fwd)).toBe(
			"fwd-4 [tunnel] -L 1:h:2 -L 3:h:4 (server ids: block:t1, block:t2)",
		);
	});
});

describe("forwardTargetHost", () => {
	test("keeps the address a listener is bound to: IPv4 as reported, IPv6 in brackets and without its zone", () => {
		const cases: ReadonlyArray<readonly [address: string, host: string]> = [
			["127.0.0.1", "127.0.0.1"],
			["10.0.0.5", "10.0.0.5"],
			["  10.0.0.5  ", "10.0.0.5"],
			["::1", "[::1]"],
			["[::1]", "[::1]"],
			["fd00::1", "[fd00::1]"],
			["fe80::1%en0", "[fe80::1]"],
			["::ffff:10.0.0.5", "[::ffff:10.0.0.5]"],
		];
		for (const [address, host] of cases) expect({ address, host: forwardTargetHost(address) }).toEqual({ address, host });
	});

	test("routes wildcard binds, IPv4-mapped ones included, through loopback", () => {
		const wildcards = [
			"0.0.0.0",
			"*",
			"",
			"::",
			"[::]",
			"::0",
			"0:0:0:0:0:0:0:0",
			"::ffff:0.0.0.0",
			"[::ffff:0.0.0.0]",
			"::ffff:0:0",
			"::FFFF:0:0",
			"0:0:0:0:0:ffff:0:0",
		];
		for (const address of wildcards) {
			expect({ address, host: forwardTargetHost(address) }).toEqual({ address, host: "127.0.0.1" });
		}
	});

	test("falls back to loopback for anything that is not an IP address", () => {
		for (const address of ["not an address", "localhost", "example.com", "300.1.1.1"]) {
			expect({ address, host: forwardTargetHost(address) }).toEqual({ address, host: "127.0.0.1" });
		}
	});
});
