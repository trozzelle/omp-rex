import { describe, expect, test } from "bun:test";
import { createPaneRegistry } from "../src/pane-registry.ts";
import { createAmbientRadar, type AmbientRadarTimerHandle } from "../src/rex-ambient-radar.ts";
import {
	REX_TERMINAL_CREATOR,
	type RexBlockInfo,
	type RexEventStreamHandle,
	type RexProgramStatus,
	type RexSessionListResult,
} from "../src/rex.ts";
import { flushAsync } from "./helpers.ts";

interface FakeStream extends RexEventStreamHandle {
	emitLine(line: string): void;
	close(code?: number | null, error?: string): void;
	killed: boolean;
}

function createFakeStream(): FakeStream {
	const lineCbs: Array<(line: string) => void> = [];
	const closeCbs: Array<(code: number | null, error?: string) => void> = [];
	const stream: FakeStream = {
		killed: false,
		onLine(cb) {
			lineCbs.push(cb);
		},
		onClose(cb) {
			closeCbs.push(cb);
		},
		kill() {
			stream.killed = true;
		},
		emitLine(line) {
			for (const cb of lineCbs) cb(line);
		},
		close(code = 1, error) {
			for (const cb of closeCbs) cb(code, error);
		},
	};
	return stream;
}

function serverBlockEventLine(
	sessionId: string,
	blockId: string,
	name: string,
	payload: Record<string, unknown>,
): string {
	return JSON.stringify({
		type: "session_event",
		payload: {
			session_id: sessionId,
			event: {
				type: "block_event",
				payload: {
					block_id: blockId,
					creator_name: REX_TERMINAL_CREATOR,
					name,
					payload,
				},
			},
		},
	});
}

function makeBlock(blockId: string, label: string): RexBlockInfo {
	return {
		blockId,
		label,
		creatorName: REX_TERMINAL_CREATOR,
		flavor: "terminal",
		placement: "tiled",
	};
}

describe("createAmbientRadar", () => {
	test("counts untracked blocked/errored agents, excludes local tracked and self, and deduplicates toasts", async () => {
		const registry = createPaneRegistry();
		registry.addOwned({
			blockId: "block:tracked",
			label: "tracked",
			wakeOnFail: false,
			placement: "split-right",
			createdAt: 1,
		});
		// A remote tracked pane sharing the same blockId as a local pane must NOT hide the local pane.
		registry.addOwned({
			blockId: "block:other-blocked",
			label: "remote-copy",
			host: "studio",
			wakeOnFail: false,
			placement: "split-right",
			createdAt: 2,
		});
		const statuses = new Map<string, RexProgramStatus>([
			[
				"block:self",
				{ state: "blocked", app: "omp", title: "Should ignore self", updatedAt: "2026-12-06T00:00:10Z" },
			],
			[
				"block:tracked",
				{ state: "blocked", app: "codex", title: "Should ignore tracked", updatedAt: "2026-12-06T00:00:10Z" },
			],
			[
				"block:other-blocked",
				{
					state: "blocked",
					kind: "permission",
					app: "claude",
					title: "Approve edit",
					updatedAt: "2026-12-06T00:01:00Z",
				},
			],
			[
				"block:other-err",
				{ state: "error", app: "codex", message: "Test failed", updatedAt: "2026-12-06T00:01:01Z" },
			],
			[
				"block:other-ok",
				{ state: "working", app: "opencode", message: "Running", updatedAt: "2026-12-06T00:01:02Z" },
			],
		]);

		const notifications: Array<{ message: string; level: string }> = [];
		let stateChanges = 0;

		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [] }),
				inspectSession: async (sessionId) => ({
					ok: true,
					sessionId,
					label: "main",
					windowCount: 1,
				}),
				listBlocks: async () => ({
					ok: true,
					blocks: [
						makeBlock("block:self", "self"),
						makeBlock("block:tracked", "tracked"),
						makeBlock("block:other-blocked", "api"),
						makeBlock("block:other-err", "worker"),
						makeBlock("block:other-ok", "build"),
					],
				}),
				queryBlockProgramStatus: async (_sessionId, blockId) => ({
					ok: true,
					root: statuses.get(blockId) ?? null,
				}),
			},
			registry,
			currentBlockId: "block:self",
			scope: "session",
			intervalMs: 30_000,
			notify: (message, level) => notifications.push({ message, level }),
			onStateChanged: () => stateChanges++,
		});

		// Session scope skips poll until sessionId is known
		await radar.pollNow();
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });
		expect(notifications).toHaveLength(0);

		radar.setSessionId("session:s1");
		await radar.pollNow();

		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 1 });
		expect(stateChanges).toBe(1);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.level).toBe("warning");
		expect(notifications[0]!.message).toContain("claude");
		expect(notifications[0]!.message).toContain("api");
		expect(notifications[0]!.message).toContain("Approve edit");
		expect(notifications[0]!.message).toContain("/rex focus");

		// Second poll with identical state does NOT fire duplicate toast or stateChange
		await radar.pollNow();
		expect(stateChanges).toBe(1);
		expect(notifications).toHaveLength(1);

		// Updated blocked timestamp fires a fresh toast
		statuses.set("block:other-blocked", {
			state: "blocked",
			kind: "question",
			app: "claude",
			title: "Next prompt",
			updatedAt: "2026-12-06T00:02:00Z",
		});
		await radar.pollNow();
		expect(notifications).toHaveLength(2);
		expect(notifications[1]!.message).toContain("Next prompt");

		// Clearing blocked prunes dedup map, so re-blocking with same timestamp fires again
		statuses.set("block:other-blocked", {
			state: "working",
			app: "claude",
			updatedAt: "2026-12-06T00:02:01Z",
		});
		await radar.pollNow();
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 1 });
		expect(stateChanges).toBe(2);

		statuses.set("block:other-blocked", {
			state: "blocked",
			app: "claude",
			title: "Next prompt",
			updatedAt: "2026-12-06T00:02:00Z",
		});
		await radar.pollNow();
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 1 });
		expect(notifications).toHaveLength(3);
	});

	test("never overlaps concurrent polls and schedules next poll via injected timer", async () => {
		const registry = createPaneRegistry();
		let resolveFirst!: (value: RexSessionListResult) => void;
		let listCalls = 0;

		const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => {
					listCalls++;
					if (listCalls === 1) {
						return new Promise<RexSessionListResult>((resolve) => {
							resolveFirst = resolve;
						});
					}
					return { ok: true, sessions: [] };
				},
				inspectSession: async (sessionId) => ({
					ok: true,
					sessionId,
					label: "main",
					windowCount: 1,
				}),
				listBlocks: async () => ({ ok: true, blocks: [] }),
				queryBlockProgramStatus: async () => ({ ok: true, root: null }),
			},
			registry,
			currentBlockId: "block:self",
			scope: "server",
			intervalMs: 15_000,
			notify: () => {},
			onStateChanged: () => {},
			setTimer: (fn, ms) => {
				const entry = { fn, ms, cleared: false };
				scheduled.push(entry);
				return entry as unknown as AmbientRadarTimerHandle;
			},
			clearTimer: (handle) => {
				(handle as unknown as { cleared: boolean }).cleared = true;
			},
		});

		radar.start();
		// While first scan is in flight, an overlapping pollNow() is skipped
		await radar.pollNow();
		expect(listCalls).toBe(1);

		resolveFirst({ ok: true, sessions: [] });
		await flushAsync();

		expect(scheduled).toHaveLength(1);
		expect(scheduled[0]!.ms).toBe(15_000);

		// Trigger timer callback -> runs second scan
		scheduled[0]!.fn();
		await flushAsync();
		expect(listCalls).toBe(2);

		radar.stop();
		expect(scheduled[scheduled.length - 1]!.cleared).toBe(true);
	});

	test("aborts in-flight scan and resets state on resetSession and stop", async () => {
		const registry = createPaneRegistry();
		let capturedSignal: AbortSignal | undefined;
		let resolveScan!: () => void;

		const notifications: string[] = [];
		let changes = 0;
		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [] }),
				inspectSession: async (sessionId) => ({
					ok: true,
					sessionId,
					label: "main",
					windowCount: 1,
				}),
				listBlocks: async (_sessionId, signal) => {
					capturedSignal = signal;
					await new Promise<void>((resolve) => {
						resolveScan = resolve;
					});
					return { ok: true, blocks: [makeBlock("block:b1", "api")] };
				},
				queryBlockProgramStatus: async () => ({
					ok: true,
					root: { state: "blocked", app: "claude", title: "Blocked" },
				}),
			},
			registry,
			currentBlockId: "block:self",
			scope: "session",
			intervalMs: 30_000,
			notify: (m) => notifications.push(m),
			onStateChanged: () => changes++,
		});

		radar.setSessionId("session:s1");
		const pollPromise = radar.pollNow();
		expect(capturedSignal?.aborted).toBe(false);

		radar.resetSession();
		expect(capturedSignal?.aborted).toBe(true);

		resolveScan();
		await pollPromise;
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });
		expect(notifications).toHaveLength(0);

		radar.stop();
		expect(changes).toBe(0);
	});

	test("swallows scan errors cleanly without throwing", async () => {
		const registry = createPaneRegistry();
		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: false, error: "rex server unavailable" }),
				inspectSession: async () => ({ ok: false, error: "rex server unavailable" }),
				listBlocks: async () => ({ ok: false, error: "rex server unavailable" }),
				queryBlockProgramStatus: async () => ({ ok: false, error: "rex server unavailable" }),
			},
			registry,
			currentBlockId: "block:self",
			scope: "server",
			intervalMs: 30_000,
			notify: () => {},
			onStateChanged: () => {},
		});

		await expect(radar.pollNow()).resolves.toBeUndefined();
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });
	});

	test("re-toasts when rootless/child-only blocked children change", async () => {
		const registry = createPaneRegistry();
		let children: RexProgramStatus[] = [
			{ id: "sub-1", state: "blocked", app: "claude", title: "Sub 1", updatedAt: "2026-12-06T00:01:00Z" },
		];

		const notifications: string[] = [];
		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [] }),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "main", windowCount: 1 }),
				listBlocks: async () => ({ ok: true, blocks: [makeBlock("block:rootless", "runner")] }),
				queryBlockProgramStatus: async () => ({ ok: true, root: null, children }),
			},
			registry,
			currentBlockId: "block:self",
			scope: "session",
			intervalMs: 30_000,
			notify: (msg) => notifications.push(msg),
			onStateChanged: () => {},
		});

		radar.setSessionId("session:s1");
		await radar.pollNow();
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });
		expect(notifications).toHaveLength(1);

		// Same child set -> deduplicated
		await radar.pollNow();
		expect(notifications).toHaveLength(1);

		// Second blocked child arrives -> dedup key changes -> fresh toast
		children = [
			{ id: "sub-1", state: "blocked", app: "claude", title: "Sub 1", updatedAt: "2026-12-06T00:01:00Z" },
			{ id: "sub-2", state: "blocked", app: "claude", title: "Sub 2", updatedAt: "2026-12-06T00:01:05Z" },
		];
		await radar.pollNow();
		expect(notifications).toHaveLength(2);
	});
});

describe("createAmbientRadar event-driven mode", () => {
	test("streams session events with zero periodic timers, updates on root/child status, session_view_changed, close, and syncs tracked panes", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		const notifications: Array<{ message: string; level: string }> = [];
		let scanCalls = 0;
		let currentLabel = "api";

		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [] }),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "main", windowCount: 1 }),
				listBlocks: async () => {
					scanCalls++;
					return { ok: true, blocks: [makeBlock("block:01a2-sib1", currentLabel)] };
				},
				queryBlockProgramStatus: async () => ({ ok: true, root: null }),
				subscribeSessionEvents: () => {
					const s = createFakeStream();
					streams.push(s);
					return s;
				},
			},
			registry,
			currentBlockId: "block:self",
			scope: "session",
			intervalMs: 30_000,
			notify: (message, level) => notifications.push({ message, level }),
			onStateChanged: () => {},
			setTimer: (fn, ms) => {
				const h = { fn, ms, cleared: false };
				timers.push(h);
				return h as unknown as AmbientRadarTimerHandle;
			},
			clearTimer: (h) => {
				(h as unknown as { cleared: boolean }).cleared = true;
			},
		});

		radar.start();
		expect(radar.mode()).toBe("idle");
		expect(streams).toHaveLength(0);
		expect(timers).toHaveLength(0);

		radar.setSessionId("session:s1");
		await flushAsync();
		expect(radar.mode()).toBe("events");
		expect(streams).toHaveLength(1);
		expect(scanCalls).toBe(1);
		expect(timers).toHaveLength(0);

		// Relabeling in Rex emits session_view_changed -> radar refreshes block labels via listBlocks
		currentLabel = "deploy";
		streams[0]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s1",
					event: { type: "session_view_changed", payload: { revision: 4 } },
				},
			}),
		);
		await flushAsync();
		expect(scanCalls).toBe(2);

		streams[0]!.emitLine(
			serverBlockEventLine("session:s1", "block:01a2-sib1", "program_status_changed", {
				id: "",
				record: {
					state: "blocked",
					app: "claude",
					title: "Approve push",
					updated_at: "2026-12-12T10:00:00Z",
				},
			}),
		);
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.message).toContain("deploy");
		expect(notifications[0]!.message).toContain("Approve push");
		// Tracking the pane immediately excludes it via syncTracked()
		registry.upsertWatched({ blockId: "block:01a2-sib1", label: "deploy", createdAt: 1 });
		radar.syncTracked();
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });

		// Unwatching immediately restores count without firing a duplicate surprise toast
		registry.remove("block:01a2-sib1");
		radar.syncTracked();
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });
		expect(notifications).toHaveLength(1);

		// Child blocked record on another pane triggers toast, then program_status_removed clears it
		streams[0]!.emitLine(
			serverBlockEventLine("session:s1", "block:01a2-sib2", "program_status_changed", {
				id: "sub-1",
				record: {
					id: "sub-1",
					state: "blocked",
					app: "codex",
					title: "Confirm rm",
					updated_at: "2026-12-12T10:01:00Z",
				},
			}),
		);
		expect(radar.snapshot()).toEqual({ otherBlocked: 2, otherErrored: 0 });
		expect(notifications).toHaveLength(2);
		expect(notifications[1]!.message).toContain("Confirm rm");

		streams[0]!.emitLine(
			serverBlockEventLine("session:s1", "block:01a2-sib2", "program_status_removed", {
				ids: ["sub-1"],
			}),
		);
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });

		// Closing block removes it immediately
		streams[0]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s1",
					event: { type: "block_closed", payload: { block_id: "block:01a2-sib1" } },
				},
			}),
		);
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });
		expect(timers).toHaveLength(0);

		radar.stop();
		expect(streams[0]!.killed).toBe(true);
		expect(radar.mode()).toBe("idle");
	});

	test("buffers live server events during baseline hydration and clears blocks on session_destroyed", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		let resolveSessions!: (value: RexSessionListResult) => void;
		const notifications: string[] = [];

		const radar = createAmbientRadar({
			rex: {
				listSessions: () =>
					new Promise<RexSessionListResult>((resolve) => {
						resolveSessions = resolve;
					}),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "s", windowCount: 1 }),
				listBlocks: async (sid) => ({
					ok: true,
					blocks: sid === "session:s2" ? [makeBlock("block:01a2-b2", "worker")] : [],
				}),
				queryBlockProgramStatus: async () => ({
					ok: true,
					root: { state: "error", app: "codex", message: "Crashed" },
				}),
				subscribeServerEvents: () => {
					const s = createFakeStream();
					streams.push(s);
					return s;
				},
			},
			registry,
			currentBlockId: "block:self",
			scope: "server",
			intervalMs: 30_000,
			notify: (msg) => notifications.push(msg),
			onStateChanged: () => {},
		});

		radar.start();
		expect(streams).toHaveLength(1);
		expect(radar.mode()).toBe("events");

		// Event arrives while baseline scan is still pending
		streams[0]!.emitLine(
			serverBlockEventLine("session:s3", "block:01a2-b3", "program_status_changed", {
				id: "",
				record: {
					state: "blocked",
					app: "claude",
					title: "Approve early",
					updated_at: "2026-12-12T10:02:00Z",
				},
			}),
		);
		// Still hydrating -> not applied yet
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });

		// Resolve baseline hydration -> contains errored b2 AND replayed blocked b3
		resolveSessions({ ok: true, sessions: [{ sessionId: "session:s2", label: "s2" }] });
		await flushAsync();
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 1 });
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toContain("Approve early");

		// Destroying session:s2 removes b2, leaving b3
		streams[0]!.emitLine(
			JSON.stringify({ type: "session_destroyed", payload: { session_id: "session:s2" } }),
		);
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });

		// Destroying session:s3 removes b3
		streams[0]!.emitLine(
			JSON.stringify({ type: "session_destroyed", payload: { session_id: "session:s3" } }),
		);
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });

		radar.stop();
	});

	test("reconnects with exponential backoff, re-hydrates, and falls back to polling on unsupported flag or repeated drops", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		let scanCount = 0;

		const makeRadar = () =>
			createAmbientRadar({
				rex: {
					listSessions: async () => {
						scanCount++;
						return { ok: true, sessions: [] };
					},
					inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "main", windowCount: 1 }),
					listBlocks: async () => ({ ok: true, blocks: [] }),
					queryBlockProgramStatus: async () => ({ ok: true, root: null }),
					subscribeServerEvents: () => {
						const s = createFakeStream();
						streams.push(s);
						return s;
					},
				},
				registry,
				currentBlockId: "block:self",
				scope: "server",
				intervalMs: 15_000,
				notify: () => {},
				onStateChanged: () => {},
				setTimer: (fn, ms) => {
					const h = { fn, ms, cleared: false };
					timers.push(h);
					return h as unknown as AmbientRadarTimerHandle;
				},
				clearTimer: (h) => {
					(h as unknown as { cleared: boolean }).cleared = true;
				},
			});

		// Case 1: Immediate unsupported-flag error switches straight to polling
		const r1 = makeRadar();
		r1.start();
		await flushAsync();
		streams.at(-1)!.close(2, "Error: unknown flag: --all");
		await flushAsync();
		expect(r1.mode()).toBe("polling");
		expect(timers.at(-1)?.ms).toBe(15_000);
		r1.stop();

		// Case 2: 3 consecutive immediate drops back off 500ms -> 1000ms -> fallback to polling
		timers.length = 0;
		streams.length = 0;
		scanCount = 0;
		const r2 = makeRadar();
		r2.start();
		await flushAsync();
		expect(scanCount).toBe(1);

		// Drop 1 -> enters reconnecting and schedules 500ms reconnect
		streams[0]!.close(1, "eof");
		expect(r2.mode()).toBe("reconnecting");
		expect(timers).toHaveLength(1);
		expect(timers[0]!.ms).toBe(500);

		// Reconnect 1 opens stream 2 + re-hydrates; Drop 2 -> stays reconnecting and schedules 1000ms reconnect
		timers[0]!.fn();
		expect(r2.mode()).toBe("reconnecting");
		await flushAsync();
		expect(r2.mode()).toBe("events");
		expect(streams).toHaveLength(2);
		expect(scanCount).toBe(2);
		streams[1]!.close(1, "eof");
		expect(r2.mode()).toBe("reconnecting");
		expect(timers).toHaveLength(2);
		expect(timers[1]!.ms).toBe(1000);

		// Reconnect 2 opens stream 3; Drop 3 (3rd consecutive unstable drop) -> switches to polling
		timers[1]!.fn();
		await flushAsync();
		expect(streams).toHaveLength(3);
		streams[2]!.close(1, "eof");
		await flushAsync();
		expect(r2.mode()).toBe("polling");
		expect(timers.at(-1)?.ms).toBe(15_000);
		r2.stop();
		expect(timers.at(-1)?.cleared).toBe(true);
	});

	test("retries failed baseline hydration with backoff and recovers once scan succeeds", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		const notifications: string[] = [];
		let listAttempt = 0;

		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [] }),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "main", windowCount: 1 }),
				listBlocks: async () => {
					listAttempt++;
					if (listAttempt === 1) return { ok: false, error: "server busy" };
					return { ok: true, blocks: [makeBlock("block:01a2-pre1", "db-migrate")] };
				},
				queryBlockProgramStatus: async () => ({
					ok: true,
					root: { state: "blocked", app: "claude", title: "Run migration?" },
				}),
				subscribeSessionEvents: () => {
					const s = createFakeStream();
					streams.push(s);
					return s;
				},
			},
			registry,
			currentBlockId: "block:self",
			scope: "session",
			intervalMs: 30_000,
			notify: (m) => notifications.push(m),
			onStateChanged: () => {},
			setTimer: (fn, ms) => {
				const h = { fn, ms, cleared: false };
				timers.push(h);
				return h as unknown as AmbientRadarTimerHandle;
			},
			clearTimer: (h) => {
				(h as unknown as { cleared: boolean }).cleared = true;
			},
		});

		radar.setSessionId("session:s1");
		radar.start();
		await flushAsync();
		expect(listAttempt).toBe(1);
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });
		expect(timers).toHaveLength(1);
		expect(timers[0]!.ms).toBe(500);

		// Retry hydration succeeds and surfaces the pre-existing blocked agent
		timers[0]!.fn();
		await flushAsync();
		expect(listAttempt).toBe(2);
		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toContain("db-migrate");
		expect(timers).toHaveLength(1);
		radar.stop();
	});

	test("refreshes labels and probes initial status on block_created (including moved windows)", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		const notifications: string[] = [];
		let blocksInS2 = [makeBlock("block:01a2-init", "init")];

		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [{ sessionId: "session:s2", label: "work" }] }),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "work", windowCount: 1 }),
				listBlocks: async () => ({ ok: true, blocks: blocksInS2 }),
				queryBlockProgramStatus: async (_sessionId, blockId) =>
					blockId === "block:01a2-moved"
						? {
								ok: true,
								root: {
									state: "blocked",
									app: "claude",
									title: "Moved window prompt",
									updatedAt: "2026-12-12T11:00:00Z",
								},
							}
						: { ok: true, root: null },
				subscribeServerEvents: () => {
					const s = createFakeStream();
					streams.push(s);
					return s;
				},
			},
			registry,
			currentBlockId: "block:self",
			scope: "server",
			intervalMs: 30_000,
			notify: (m) => notifications.push(m),
			onStateChanged: () => {},
		});

		radar.start();
		await flushAsync();
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });

		// A window containing a blocked agent moves into session:s2
		blocksInS2 = [...blocksInS2, makeBlock("block:01a2-moved", "reviewer")];
		streams[0]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s2",
					event: { type: "block_created", payload: { block_id: "block:01a2-moved" } },
				},
			}),
		);
		streams[0]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s2",
					event: { type: "session_view_changed", payload: { revision: 9 } },
				},
			}),
		);
		await flushAsync();

		expect(radar.snapshot()).toEqual({ otherBlocked: 1, otherErrored: 0 });
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toContain("reviewer");
		expect(notifications[0]).toContain("Moved window prompt");
		radar.stop();
	});

	test("flapping streams with client_connected/other lines still back off and fall back, resetSession clears transient fallback, and stable streams reset backoff", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		let fakeNow = 10_000;

		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [] }),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "main", windowCount: 1 }),
				listBlocks: async () => ({ ok: true, blocks: [] }),
				queryBlockProgramStatus: async () => ({ ok: true, root: null }),
				subscribeServerEvents: () => {
					const s = createFakeStream();
					streams.push(s);
					return s;
				},
			},
			registry,
			currentBlockId: "block:self",
			scope: "server",
			intervalMs: 15_000,
			notify: () => {},
			onStateChanged: () => {},
			now: () => fakeNow,
			setTimer: (fn, ms) => {
				const h = { fn, ms, cleared: false };
				timers.push(h);
				return h as unknown as AmbientRadarTimerHandle;
			},
			clearTimer: (h) => {
				(h as unknown as { cleared: boolean }).cleared = true;
			},
		});

		const clientConnectedLine = JSON.stringify({
			type: "session_event",
			payload: {
				session_id: "session:s1",
				event: { type: "client_connected", payload: { client_id: "client:1" } },
			},
		});

		radar.start();
		await flushAsync();

		// Flapping stream emits client_connected ("other") then dies 50ms later -> still counts as failure
		streams[0]!.emitLine(clientConnectedLine);
		fakeNow += 50;
		streams[0]!.close(1, "event_line_too_large");
		expect(radar.mode()).toBe("reconnecting");
		expect(timers[0]!.ms).toBe(500);

		timers[0]!.fn();
		await flushAsync();
		streams[1]!.emitLine(clientConnectedLine);
		fakeNow += 50;
		streams[1]!.close(1, "event_line_too_large");
		expect(timers[1]!.ms).toBe(1000);

		timers[1]!.fn();
		await flushAsync();
		streams[2]!.emitLine(clientConnectedLine);
		fakeNow += 50;
		streams[2]!.close(1, "event_line_too_large");
		await flushAsync();
		expect(radar.mode()).toBe("polling");

		// resetSession clears transient polling fallback so the next start streams again
		radar.resetSession();
		expect(radar.mode()).toBe("idle");
		radar.start();
		await flushAsync();
		expect(radar.mode()).toBe("events");
		expect(streams).toHaveLength(4);

		// A stream that stays up >= 5s resets failures/backoff cleanly when it drops
		fakeNow += 6_000;
		streams[3]!.close(1, "server restarted");
		expect(radar.mode()).toBe("reconnecting");
		expect(timers.at(-1)!.ms).toBe(500);

		// Whereas an unsupported-flag error stays permanent across resetSession
		timers.at(-1)!.fn();
		await flushAsync();
		streams[4]!.close(2, "Error: unknown flag: --all");
		await flushAsync();
		expect(radar.mode()).toBe("polling");
		radar.resetSession();
		radar.start();
		await flushAsync();
		expect(radar.mode()).toBe("polling");
		expect(streams).toHaveLength(5);
		radar.stop();
	});

	test("ignores late block_created probe result if block closes while probe is in flight", async () => {
		const registry = createPaneRegistry("block:self");
		const streams: FakeStream[] = [];
		const notifications: string[] = [];
		let resolveProbe!: (value: { ok: true; root: RexProgramStatus | null }) => void;

		const radar = createAmbientRadar({
			rex: {
				listSessions: async () => ({ ok: true, sessions: [{ sessionId: "session:s2", label: "work" }] }),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "work", windowCount: 1 }),
				listBlocks: async () => ({ ok: true, blocks: [makeBlock("block:01a2-race", "ephemeral")] }),
				queryBlockProgramStatus: async (_sid, blockId) => {
					if (blockId === "block:01a2-race") {
						return new Promise((resolve) => {
							resolveProbe = resolve;
						});
					}
					return { ok: true, root: null };
				},
				subscribeServerEvents: () => {
					const s = createFakeStream();
					streams.push(s);
					return s;
				},
			},
			registry,
			currentBlockId: "block:self",
			scope: "server",
			intervalMs: 30_000,
			notify: (m) => notifications.push(m),
			onStateChanged: () => {},
		});

		radar.start();
		await flushAsync();
		// Resolve baseline hydration probe cleanly with no status
		resolveProbe({ ok: true, root: null });
		await flushAsync();
		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });

		// block_created starts a status probe that stays in flight
		streams[0]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s2",
					event: { type: "block_created", payload: { block_id: "block:01a2-race" } },
				},
			}),
		);
		await flushAsync();

		// Block closes BEFORE the probe resolves
		streams[0]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s2",
					event: { type: "block_closed", payload: { block_id: "block:01a2-race" } },
				},
			}),
		);

		// Late probe resolves with a blocked status -> must be ignored
		resolveProbe({
			ok: true,
			root: { state: "blocked", app: "claude", title: "Stale prompt" },
		});
		await flushAsync();

		expect(radar.snapshot()).toEqual({ otherBlocked: 0, otherErrored: 0 });
		expect(notifications).toHaveLength(0);
		radar.stop();
	});

	function createServerHarness(opts: {
		listSessions?: () => Promise<RexSessionListResult>;
		listBlocks?: (
			sessionId: string,
		) => Promise<{ ok: true; blocks: RexBlockInfo[] } | { ok: false; error: string }>;
		queryBlockProgramStatus?: (
			sessionId: string,
			blockId: string,
		) => Promise<{ ok: true; root: RexProgramStatus | null } | { ok: false; error: string }>;
	}, intervalMs = 15_000) {
		const streams: FakeStream[] = [];
		const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		const notifications: string[] = [];
		const clock = { now: 10_000 };
		const radar = createAmbientRadar({
			rex: {
				listSessions:
					opts.listSessions ?? (async () => ({ ok: true, sessions: [{ sessionId: "session:s1", label: "main" }] })),
				inspectSession: async (sessionId) => ({ ok: true, sessionId, label: "main", windowCount: 1 }),
				listBlocks: async (sid) => (opts.listBlocks ? opts.listBlocks(sid) : { ok: true, blocks: [] }),
				queryBlockProgramStatus: async (sid, blockId) =>
					opts.queryBlockProgramStatus
						? opts.queryBlockProgramStatus(sid, blockId)
						: { ok: true, root: null },
				subscribeServerEvents: () => {
					const st = createFakeStream();
					streams.push(st);
					return st;
				},
			},
			registry: createPaneRegistry("block:self"),
			currentBlockId: "block:self",
			scope: "server",
			intervalMs,
			notify: (message) => notifications.push(message),
			onStateChanged: () => {},
			now: () => clock.now,
			setTimer: (fn, ms) => {
				const h = { fn, ms, cleared: false };
				timers.push(h);
				return h as unknown as AmbientRadarTimerHandle;
			},
			clearTimer: (h) => {
				(h as unknown as { cleared: boolean }).cleared = true;
			},
		});
		return { radar, streams, timers, notifications, clock };
	}

	const blockedRecord = (title: string): RexProgramStatus => ({
		state: "blocked",
		app: "claude",
		title,
		updatedAt: `2026-12-12T10:00:00Z#${title}`,
	});

	test("partial baseline scan preserves unprobed blocks and retries hydration with backoff", async () => {
		let failB = false;
		const h = createServerHarness({
			listBlocks: async () => ({
				ok: true,
				blocks: [makeBlock("block:aaaa", "a"), makeBlock("block:bbbb", "b")],
			}),
			queryBlockProgramStatus: async (_sid, blockId) =>
				blockId === "block:bbbb" && failB
					? { ok: false, error: "rex_timeout" }
					: { ok: true, root: blockedRecord(blockId) },
		});
		h.radar.start();
		await flushAsync();
		expect(h.radar.snapshot().otherBlocked).toBe(2);

		failB = true;
		h.streams[0]!.close(1, "dropped");
		h.timers.at(-1)!.fn();
		await flushAsync();
		// Failed probe for B must not wipe B; a rehydrate retry is scheduled.
		expect(h.radar.snapshot().otherBlocked).toBe(2);
		const retry1 = h.timers.at(-1)!;
		expect(retry1.cleared).toBe(false);
		expect(retry1.ms).toBe(500);

		retry1.fn();
		await flushAsync();
		expect(h.radar.snapshot().otherBlocked).toBe(2);
		expect(h.timers.at(-1)!.ms).toBe(1000);

		failB = false;
		const lastRetry = h.timers.at(-1)!;
		const timerCount = h.timers.length;
		lastRetry.fn();
		await flushAsync();
		expect(h.timers.length).toBe(timerCount);
		expect(h.radar.snapshot().otherBlocked).toBe(2);
		// Clean scan: no further retry timer is pending.
		h.radar.stop();
	});

	test("partial scan prunes vanished blocks but keeps failed-session and truncated-tail blocks", async () => {
		let failS2 = false;
		let s1Blocks = ["block:aaaa", "block:bbbb"];
		const h = createServerHarness({
			listSessions: async () => ({
				ok: true,
				sessions: [
					{ sessionId: "session:s1", label: "one" },
					{ sessionId: "session:s2", label: "two" },
				],
			}),
			listBlocks: async (sid) =>
				sid === "session:s1"
					? { ok: true, blocks: s1Blocks.map((b) => makeBlock(b, b)) }
					: failS2
						? { ok: false, error: "rex_timeout" }
						: { ok: true, blocks: [makeBlock("block:cccc", "c")] },
			queryBlockProgramStatus: async (_sid, blockId) => ({ ok: true, root: blockedRecord(blockId) }),
		});
		h.radar.start();
		await flushAsync();
		expect(h.radar.snapshot().otherBlocked).toBe(3);

		failS2 = true;
		s1Blocks = ["block:aaaa"];
		h.streams[0]!.close(1, "dropped");
		h.timers.at(-1)!.fn();
		await flushAsync();
		// bbbb vanished from a successful listing; cccc lives in the failed session and is kept.
		expect(h.radar.snapshot().otherBlocked).toBe(2);
		h.radar.stop();
	});

	test("truncated scan keeps the unscanned tail but prunes blocks absent from the listing", async () => {
		const ids = Array.from({ length: 70 }, (_, i) => `block:t${String(i).padStart(2, "0")}`);
		const h = createServerHarness({
			listBlocks: async () => ({ ok: true, blocks: ids.map((b) => makeBlock(b, b)) }),
			queryBlockProgramStatus: async (_sid, blockId) => ({ ok: true, root: blockedRecord(blockId) }),
		});
		h.radar.start();
		await flushAsync();
		expect(h.radar.snapshot().otherBlocked).toBe(64);
		const blockedEvent = (blockId: string) =>
			serverBlockEventLine("session:s1", blockId, "program_status_changed", {
				id: "",
				record: { state: "blocked", app: "claude", updated_at: "2026-12-12T10:00:00Z" },
			});
		h.streams[0]!.emitLine(blockedEvent("block:t69"));
		h.streams[0]!.emitLine(blockedEvent("block:gone"));
		expect(h.radar.snapshot().otherBlocked).toBe(66);

		h.streams[0]!.close(1, "dropped");
		h.timers.at(-1)!.fn();
		await flushAsync();
		expect(h.radar.snapshot().otherBlocked).toBe(65);
		h.radar.stop();
	});

	test("persistent partial scans back off up to the configured interval", async () => {
		const h = createServerHarness(
			{
				listBlocks: async () => ({ ok: true, blocks: [makeBlock("block:aaaa", "a")] }),
				queryBlockProgramStatus: async () => ({ ok: false, error: "rex_timeout" }),
			},
			30_000,
		);
		h.radar.start();
		await flushAsync();
		const delays: number[] = [];
		for (let i = 0; i < 9; i++) {
			const t = h.timers.at(-1)!;
			delays.push(t.ms);
			t.fn();
			await flushAsync();
		}
		expect(delays.some((d) => d > 10_000)).toBe(true);
		expect(Math.max(...delays)).toBe(30_000);
		expect(h.timers.at(-1)!.ms).toBe(30_000);
		h.radar.stop();
	});

	test("non-blocked root updates do not re-toast an already-toasted blocked child", async () => {
		const h = createServerHarness({});
		h.radar.start();
		await flushAsync();
		const root = (state: string, at: string) =>
			serverBlockEventLine("session:s1", "block:cccc", "program_status_changed", {
				id: "",
				record: { state, app: "claude", updated_at: at },
			});
		h.streams[0]!.emitLine(root("working", "2026-12-12T10:00:00Z"));
		h.streams[0]!.emitLine(
			serverBlockEventLine("session:s1", "block:cccc", "program_status_changed", {
				id: "sub-1",
				record: { id: "sub-1", state: "blocked", app: "codex", title: "Confirm", updated_at: "2026-12-12T10:00:01Z" },
			}),
		);
		expect(h.notifications).toHaveLength(1);
		h.streams[0]!.emitLine(root("working", "2026-12-12T10:00:05Z"));
		h.streams[0]!.emitLine(root("idle", "2026-12-12T10:00:09Z"));
		expect(h.notifications).toHaveLength(1);
		expect(h.radar.snapshot().otherBlocked).toBe(1);
		h.radar.stop();
	});

	test("slow stream timeouts with no lines and failed hydration still count as failures", async () => {
		const h = createServerHarness({ listSessions: async () => ({ ok: false, error: "rex_timeout" }) });
		h.radar.start();
		await flushAsync();
		for (let i = 0; i < 3; i++) {
			h.clock.now += 6_000;
			h.streams[i]!.close(1, "timeout");
			if (i < 2) {
				h.timers.at(-1)!.fn();
				await flushAsync();
			}
		}
		await flushAsync();
		expect(h.radar.mode()).toBe("polling");
		expect(h.streams).toHaveLength(3);
		h.radar.stop();
	});

	test("a reconnected stream that delivers an event flips reconnecting to events even if hydration failed", async () => {
		const h = createServerHarness({ listSessions: async () => ({ ok: false, error: "rex_timeout" }) });
		h.radar.start();
		await flushAsync();
		h.streams[0]!.close(1, "dropped");
		expect(h.radar.mode()).toBe("reconnecting");
		h.timers.at(-1)!.fn();
		await flushAsync();
		expect(h.radar.mode()).toBe("reconnecting");
		h.streams[1]!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: { session_id: "session:s1", event: { type: "client_connected", payload: { client_id: "c" } } },
			}),
		);
		expect(h.radar.mode()).toBe("events");
		h.radar.stop();
	});

	test("block_created beyond the queued-session cap is ignored without failing the refresh", async () => {
		const probed: string[] = [];
		const h = createServerHarness({
			listSessions: async () => ({ ok: true, sessions: [] }),
			queryBlockProgramStatus: async (_sid, blockId) => {
				probed.push(blockId);
				return { ok: true, root: blockedRecord(blockId) };
			},
		});
		h.radar.start();
		await flushAsync();
		for (let i = 0; i < 40; i++) {
			h.streams[0]!.emitLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: `session:s${i}`,
						event: { type: "block_created", payload: { block_id: `block:n${i}` } },
					},
				}),
			);
		}
		await flushAsync();
		expect(probed).toHaveLength(32);
		expect(probed).not.toContain("block:n32");
		expect(h.radar.snapshot().otherBlocked).toBe(32);
		h.radar.stop();
	});
});
