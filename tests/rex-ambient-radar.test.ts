import { describe, expect, test } from "bun:test";
import { createPaneRegistry } from "../src/pane-registry.ts";
import { createAmbientRadar, type AmbientRadarTimerHandle } from "../src/rex-ambient-radar.ts";
import {
	REX_TERMINAL_CREATOR,
	type RexBlockInfo,
	type RexProgramStatus,
	type RexSessionListResult,
} from "../src/rex.ts";
import { flushAsync } from "./helpers.ts";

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
