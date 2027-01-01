import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createPaneRegistry, type PaneRegistry } from "../src/pane-registry.ts";
import { IDLE_SETTLE_MS } from "../src/pane-wait-primitives.ts";
import {
	createPaneWatcher,
	type BlockEventListener,
	type BlockEventScope,
	type SuppressBlockEventsOptions,
} from "../src/pane-watcher.ts";
import {
	classifySessionClients,
	type RexClientPlatform,
	type RexConnectedClient,
	type SessionClientSummary,
} from "../src/rex-clients.ts";
import { createRexPaneTool, type RexPaneToolDefinition } from "../src/rex-pane-tool.ts";
import { createDefaultGitProcessPort } from "../src/rex-worktrees.ts";
import {
	REX_TERMINAL_CREATOR,
	createRexClient,
	type ProcessExecResult,
	type RexClient,
} from "../src/rex.ts";
import { createMemoryRexProcessAdapter, type MemoryRexProcessAdapter } from "./adapters.ts";
import { blockClosedLine, blockEventLine, flushAsync } from "./helpers.ts";

/** Event tap for tests that never wait on status. */
const noEventTap = (): (() => void) => () => {};
/** Status sink for tests whose probes need not reach a watcher. */
const noProbeSink = (): void => {};

interface FakeTimer {
	readonly fn: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

function createFakeTimers() {
	const all: FakeTimer[] = [];
	const pending = (delayMs: number): FakeTimer[] =>
		all.filter((t) => !t.cleared && t.delayMs === delayMs);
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

/** A real PaneWatcher on the first event stream, counting the tool's live block subscriptions. */
function createWatcherHarness(
	rex: RexClient,
	registry: PaneRegistry,
	hooks: {
		readonly notify?: (msg: string, level: string) => void;
		readonly onBlocksClosed?: (ids: readonly string[]) => void;
	} = {},
) {
	const reconnectTimers = createFakeTimers();
	const watcher = createPaneWatcher({
		rex,
		registry,
		wakeCooldownMs: 0,
		notify: hooks.notify ?? (() => {}),
		wake: () => {},
		persist: () => {},
		onBlocksClosed: hooks.onBlocksClosed,
		setTimer: reconnectTimers.setTimer,
		clearTimer: reconnectTimers.clearTimer,
	});
	watcher.setSessionId("session:s1");
	watcher.sync();
	let live = 0;
	return {
		watcher,
		reconnectTimers,
		suppressBlockEvents: watcher.suppressBlockEvents,
		subscribeBlockEvents(blockId: string, listener: BlockEventListener): () => void {
			live++;
			const unsubscribe = watcher.subscribeBlockEvents(blockId, listener);
			let active = true;
			return () => {
				if (active) {
					active = false;
					live--;
				}
				unsubscribe();
			};
		},
		liveSubscriptions: () => live,
	};
}

describe("rex_pane tool", () => {
	test("spawns, lists, reads (with truncation + meta), sends, and closes owned pane", async () => {
		let changedCount = 0;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-dev001"] }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "l1\nl2\nl3\nl4\nl5\n" };
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return {
						ok: true,
						stdout: JSON.stringify({ foreground: { pid: 50, name: "bun", cwd: "/repo" } }),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
					return {
						ok: true,
						stdout: JSON.stringify({
							status: "ok",
							ports: [{ address: "127.0.0.1", port: 3000, protocol: "tcp" }],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:self",
									label: "shell",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-dev001",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-sib999",
									label: "other",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {
				changedCount++;
			},
		});

		const spawned = await tool.execute(
			"c1",
			{ action: "spawn", command: ["bun", "run", "dev"], label: "dev" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(spawned.isError).toBeFalsy();
		expect(spawned.content[0].text).toContain("dev001");
		expect(changedCount).toBe(1);

		const listRes = await tool.execute(
			"c1b",
			{ action: "list", includeSessionBlocks: true },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(listRes.isError).toBeFalsy();
		expect(listRes.content[0].text).toContain("dev001");
		expect(listRes.content[0].text).toContain("sib999");

		const readRes = await tool.execute(
			"c2",
			{ action: "read", target: "dev", lines: 2 },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(readRes.content[0].text).toContain("[showing last 2 of 5 lines]");
		expect(readRes.content[0].text).toContain("l4\nl5");
		expect(readRes.content[0].text).toContain("127.0.0.1:3000");

		const sendRes = await tool.execute(
			"c3",
			{ action: "send", target: "dev001", keys: ["ctrl+c"] },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(sendRes.isError).toBeFalsy();

		const closeRes = await tool.execute(
			"c4",
			{ action: "close", target: "dev" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(closeRes.isError).toBeFalsy();
		expect(registry.liveCount()).toBe(0);
		expect(changedCount).toBe(2);
	});

	test("enforces read-only boundary on watched panes and refuses untracked/self panes", async () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "ok\n" }) });
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({
			blockId: "block:01a2-watch1",
			label: "logs",
			writable: false,
			createdAt: 1,
		});

		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		const sendWatched = await tool.execute(
			"c1",
			{ action: "send", target: "logs", text: "ls\n" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(sendWatched.isError).toBe(true);
		expect(sendWatched.content[0].text).toContain("/rex watch watch1 --writable");

		const closeWatched = await tool.execute(
			"c2",
			{ action: "close", target: "logs" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(closeWatched.isError).toBe(true);
		expect(closeWatched.content[0].text).toContain("owned");

		const readUntracked = await tool.execute(
			"c3",
			{ action: "read", target: "block:other" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(readUntracked.isError).toBe(true);
	});

	test("validates runtime parameter types, rejects unknown actions/placements, caps huge read output, and honors AbortSignal", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") return { ok: true, stdout: "Z".repeat(100_000) };
				if (args[0] === "split") return { ok: true, stdout: JSON.stringify({ block_ids: ["block:n1"] }) };
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-big001",
			label: "noisy",
			placement: "split-right",
			createdAt: 1,
		});
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		// Unknown action returns structured error rather than undefined
		const badAction = await tool.execute(
			"e1",
			{ action: "explode" } as unknown as Parameters<typeof tool.execute>[1],
		);
		expect(badAction.isError).toBe(true);

		// Invalid placement and non-string command elements return structured error
		const badPlace = await tool.execute("e2", {
			action: "spawn",
			command: ["bun", "dev"],
			placement: "sideways" as unknown as "split-right",
		});
		expect(badPlace.isError).toBe(true);

		const badCmd = await tool.execute("e3", {
			action: "spawn",
			command: [123] as unknown as string[],
		});
		expect(badCmd.isError).toBe(true);

		const badTarget = await tool.execute("e4", {
			action: "read",
			target: 42 as unknown as string,
		});
		expect(badTarget.isError).toBe(true);

		// Huge single-line read output is byte-capped with truncation marker
		const bigRead = await tool.execute("e5", {
			action: "read",
			target: "noisy",
			includeMeta: false,
		});
		expect(bigRead.isError).toBeFalsy();
		expect(bigRead.content[0].text.length).toBeLessThan(70_000);
		expect(bigRead.content[0].text).toContain("truncated");

		// Aborted signal cancels spawn without mutating registry
		const ac = new AbortController();
		ac.abort();
		const aborted = await tool.execute(
			"e6",
			{ action: "spawn", command: ["bun", "dev"], label: "aborted" },
			ac.signal,
		);
		expect(aborted.isError).toBe(true);
		expect(registry.list()).toHaveLength(1);
	});

	test("sends text on writable pane, suffixes duplicate labels, and notes stream-truncated scrollback", async () => {
		let spawnCount = 0;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					spawnCount++;
					return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-dup00${spawnCount}`] }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "tail line 1\ntail line 2\n", truncated: true };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		const s1 = await tool.execute("s1", { action: "spawn", command: ["bun", "dev"], label: "dev" });
		const s2 = await tool.execute("s2", { action: "spawn", command: ["bun", "dev"], label: "dev" });
		const s3 = await tool.execute("s3", { action: "spawn", command: ["bun", "dev"], label: "dev" });
		expect(s1.details?.label).toBe("dev");
		expect(s2.details?.label).toBe("dev-2");
		expect(s3.details?.label).toBe("dev-3");

		const sendTextRes = await tool.execute("t1", {
			action: "send",
			target: "dev-2",
			text: "echo hi\n",
		});
		expect(sendTextRes.isError).toBeFalsy();
		expect(proc.calls.some((c) => c.args[0] === "send" && c.args.includes("echo hi\n"))).toBe(true);

		const readTrunc = await tool.execute("r1", {
			action: "read",
			target: "dev",
			includeMeta: false,
			lines: 50,
		});
		expect(readTrunc.isError).toBeFalsy();
		expect(readTrunc.content[0].text).toContain("truncated from large scrollback");
		expect(readTrunc.content[0].text).toContain("tail line 2");
	});

	test("handoff spawns focused float pane, notifies UI, auto-closes and refocuses on exit 0", async () => {
		const notes: Array<{ msg: string; level: string }> = [];
		const closed: string[] = [];
		const focused: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-hnd001"] }) };
				if (args[0] === "api" && args[2] === "session.float_block") {
					return { ok: true, stdout: JSON.stringify({ layer_id: "layer:1", revision: 2 }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				if (args[0] === "wait") return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				if (args[0] === "capture") return { ok: true, stdout: "Successfully rebased\n" };
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			notify: (msg, level) => notes.push({ msg, level }),
		});

		const res = await tool.execute(
			"h1",
			{ action: "handoff", command: ["git", "rebase", "-i", "HEAD~2"], prompt: "Pick commits" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(res.isError).toBeFalsy();
		expect(notes[0].msg).toContain("Pick commits");
		expect(res.content[0].text).toContain("Successfully rebased");
		expect(closed).toEqual(["block:01a2-hnd001"]);
		expect(focused).toEqual(["block:01a2-hnd001", "block:self"]);
		expect(registry.has("block:01a2-hnd001")).toBe(false);
		expect(res.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: true });
	});

	test("handoff keeps pane open on non-zero exit (refocuses) and on timeout (does not steal focus)", async () => {
		let returnWhen: "fail" | "timeout" = "fail";
		const focused: string[] = [];
		const closed: string[] = [];
		let n = 0;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-hnd00${++n}`] }) };
				if (args[0] === "api") return { ok: true, stdout: JSON.stringify({ layer_id: "layer:1", revision: 2 }) };
				if (args[0] === "block" && args[1] === "focus") {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				if (args[0] === "wait") {
					return returnWhen === "fail"
						? { ok: false, error: "exit status 1", exitCode: 1, stdout: JSON.stringify({ exit_code: 1, error: "exit status 1" }) }
						: { ok: false, error: "wait timed out" };
				}
				if (args[0] === "capture") return { ok: true, stdout: "CONFLICT\n" };
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		const failRes = await tool.execute("h2", { action: "handoff", command: ["git", "rebase", "-i"] }, undefined, undefined, { cwd: "/repo" });
		expect(failRes.isError).toBeFalsy();
		expect(failRes.details).toMatchObject({ outcome: "exited", exitCode: 1, closed: false });
		expect(registry.has("block:01a2-hnd001")).toBe(true);
		expect(closed).toEqual([]);
		expect(focused).toEqual(["block:01a2-hnd001", "block:self"]);

		focused.length = 0;
		returnWhen = "timeout";
		const timeoutRes = await tool.execute("h3", { action: "handoff", command: ["ssh", "box"], timeoutSeconds: 10 }, undefined, undefined, { cwd: "/repo" });
		expect(timeoutRes.isError).toBeFalsy();
		expect(timeoutRes.details).toMatchObject({ outcome: "timed_out", closed: false });
		expect(registry.has("block:01a2-hnd002")).toBe(true);
		expect(focused).toEqual(["block:01a2-hnd002"]); // did NOT steal focus back to self on timeout
	});

	test("wait returns immediately for already-exited panes and awaits live tracked panes", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "wait") return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				if (args[0] === "capture") return { ok: true, stdout: "build ok\n" };
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:01a2-bld111", label: "build", placement: "split-below", createdAt: 1 });

		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		const liveWait = await tool.execute("w1", { action: "wait", target: "build", timeoutSeconds: 30 }, undefined, undefined, { cwd: "/repo" });
		expect(liveWait.isError).toBeFalsy();
		expect(liveWait.content[0].text).toContain("build ok");
		expect(liveWait.details).toMatchObject({ outcome: "exited", exitCode: 0, alreadyExited: false });

		const callCountBefore = proc.calls.length;
		const cachedWait = await tool.execute("w2", { action: "wait", target: "build", includeOutput: false }, undefined, undefined, { cwd: "/repo" });
		expect(cachedWait.isError).toBeFalsy();
		expect(cachedWait.details).toMatchObject({ outcome: "exited", exitCode: 0, alreadyExited: true });
		expect(proc.calls.length).toBe(callCountBefore);
	});

	test("handoff respects closeOnExit overrides, handles closed/aborted outcomes, and avoids duplicate unread exit events", async () => {
		let mode: "ok" | "fail" | "closed" | "abort" = "ok";
		let n = 0;
		const closed: string[] = [];
		const closedCallbacks: string[][] = [];
		const focused: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-hov00${++n}`] }) };
				if (args[0] === "api") return { ok: true, stdout: JSON.stringify({ layer_id: "l1", revision: 1 }) };
				if (args[0] === "block" && args[1] === "focus") {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				if (args[0] === "wait") {
					if (mode === "ok") return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
					if (mode === "fail") {
						return {
							ok: false,
							error: "exit status 1",
							exitCode: 1,
							stdout: JSON.stringify({ exit_code: 1, error: "exit status 1" }),
						};
					}
					if (mode === "closed") {
						return { ok: true, stdout: JSON.stringify({ type: "block_closed", block_id: `block:01a2-hov00${n}` }) };
					}
					return { ok: false, error: "aborted" };
				}
				if (args[0] === "capture") return { ok: true, stdout: "tail output\n" };
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			onBlocksClosed: (ids) => closedCallbacks.push([...ids]),
		});

		// 1. closeOnExit: false on exit 0 keeps pane open, refocuses, and hydrates exit without unread events
		const keepZero = await tool.execute(
			"ho1",
			{ action: "handoff", command: ["gh", "auth", "login"], closeOnExit: false },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(keepZero.isError).toBeFalsy();
		expect(keepZero.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: false });
		expect(registry.get("block:01a2-hov001")?.state).toBe("exited");
		expect(registry.drainUnreadEvents()).toEqual([]);
		expect(closed).toEqual([]);
		expect(focused).toEqual(["block:01a2-hov001", "block:self"]);

		// 2. closeOnExit: true on non-zero exit closes pane and invokes onBlocksClosed
		mode = "fail";
		focused.length = 0;
		const closeNonZero = await tool.execute(
			"ho2",
			{ action: "handoff", command: ["false"], closeOnExit: true },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(closeNonZero.isError).toBeFalsy();
		expect(closeNonZero.details).toMatchObject({ outcome: "exited", exitCode: 1, closed: true });
		expect(registry.has("block:01a2-hov002")).toBe(false);
		expect(closed).toEqual(["block:01a2-hov002"]);
		expect(closedCallbacks).toEqual([["block:01a2-hov002"]]);
		expect(focused).toEqual(["block:01a2-hov002", "block:self"]);

		// 3. User closes handoff pane manually -> outcome: "closed", removed, onBlocksClosed called, refocused
		mode = "closed";
		focused.length = 0;
		closedCallbacks.length = 0;
		const userClosed = await tool.execute(
			"ho3",
			{ action: "handoff", command: ["vim"] },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(userClosed.isError).toBeFalsy();
		expect(userClosed.details).toMatchObject({ outcome: "closed", closed: true });
		expect(registry.has("block:01a2-hov003")).toBe(false);
		expect(closedCallbacks).toEqual([["block:01a2-hov003"]]);
		expect(focused).toEqual(["block:01a2-hov003", "block:self"]);

		// 4. Aborted during wait -> returns error and keeps pane tracked
		mode = "abort";
		const ac = new AbortController();
		const aborted = await tool.execute(
			"ho4",
			{ action: "handoff", command: ["sleep", "60"] },
			ac.signal,
			undefined,
			{ cwd: "/repo" },
		);
		expect(aborted.isError).toBe(true);
		expect(aborted.content[0].text).toContain("aborted");
		expect(registry.has("block:01a2-hov004")).toBe(true);
	});

	test("wait handles non-zero exit (without unread event), closed, timed_out, and abort during capture", async () => {
		let returnWhen: "nonzero" | "closed" | "timeout" = "nonzero";
		let abortDuringCapture: AbortController | null = null;
		const closedCallbacks: string[][] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "wait") {
					if (returnWhen === "nonzero") {
						return {
							ok: false,
							error: "exit status 2",
							exitCode: 2,
							stdout: JSON.stringify({ exit_code: 2, error: "exit status 2" }),
						};
					}
					if (returnWhen === "closed") {
						return { ok: true, stdout: JSON.stringify({ type: "block_closed", block_id: args[3] }) };
					}
					return { ok: false, error: "wait timed out" };
				}
				if (args[0] === "capture") {
					if (abortDuringCapture) {
						abortDuringCapture.abort();
						return { ok: false, error: "aborted" };
					}
					return { ok: true, stdout: "failing test output\n" };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:01a2-wt0001", label: "test1", placement: "split-below", createdAt: 1 });
		registry.addOwned({ blockId: "block:01a2-wt0002", label: "test2", placement: "split-below", createdAt: 2 });
		registry.addOwned({ blockId: "block:01a2-wt0003", label: "test3", placement: "split-below", createdAt: 3 });
		registry.addOwned({ blockId: "block:01a2-wt0004", label: "test4", placement: "split-below", createdAt: 4 });

		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			onBlocksClosed: (ids) => closedCallbacks.push([...ids]),
		});

		// 1. Non-zero exit hydrates exit without emitting unread event
		const nz = await tool.execute("wt1", { action: "wait", target: "test1" });
		expect(nz.isError).toBeFalsy();
		expect(nz.details).toMatchObject({ outcome: "exited", exitCode: 2, alreadyExited: false });
		expect(nz.content[0].text).toContain("failing test output");
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 2. Abort during capture on already-exited pane returns error
		const acCached = new AbortController();
		abortDuringCapture = acCached;
		const abortedCached = await tool.execute("wt1-abort", { action: "wait", target: "test1" }, acCached.signal);
		expect(abortedCached.isError).toBe(true);
		expect(abortedCached.content[0].text).toContain("aborted");
		abortDuringCapture = null;

		// 3. Closed outcome removes pane and calls onBlocksClosed
		returnWhen = "closed";
		const cl = await tool.execute("wt2", { action: "wait", target: "test2" });
		expect(cl.isError).toBeFalsy();
		expect(cl.details).toMatchObject({ outcome: "closed", alreadyExited: false });
		expect(registry.has("block:01a2-wt0002")).toBe(false);
		expect(closedCallbacks).toEqual([["block:01a2-wt0002"]]);

		// 4. Timed out outcome keeps pane live
		returnWhen = "timeout";
		const to = await tool.execute("wt3", { action: "wait", target: "test3", timeoutSeconds: 5 });
		expect(to.isError).toBeFalsy();
		expect(to.details).toMatchObject({ outcome: "timed_out", alreadyExited: false });
		expect(registry.has("block:01a2-wt0003")).toBe(true);

		// 5. Abort during capture after live wait returns aborted error
		returnWhen = "nonzero";
		const acLive = new AbortController();
		abortDuringCapture = acLive;
		const abortedLive = await tool.execute("wt4", { action: "wait", target: "test4" }, acLive.signal);
		expect(abortedLive.isError).toBe(true);
		expect(abortedLive.content[0].text).toContain("aborted");
	});

	test("handles abort during handoff capture, handoff float_block, listBlocks, and sanitizes user labels", async () => {
		const closed: string[] = [];
		const focused: string[] = [];
		const notifications: string[] = [];
		let n = 0;
		let abortOnFloat: AbortController | null = null;
		let abortOnCapture: AbortController | null = null;
		let abortOnList: AbortController | null = null;

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-ab000${++n}`] }) };
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "session.float_block") {
					if (abortOnFloat) {
						abortOnFloat.abort();
						return { ok: false, error: "aborted" };
					}
					return { ok: true, stdout: JSON.stringify({ layer_id: "l1", revision: 1 }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				if (args[0] === "wait") {
					return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				}
				if (args[0] === "capture") {
					if (abortOnCapture) {
						abortOnCapture.abort();
						return { ok: false, error: "aborted" };
					}
					return { ok: true, stdout: "ok\n" };
				}
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				if (args[0] === "block" && args[1] === "ls") {
					if (abortOnList) {
						abortOnList.abort();
						return { ok: false, error: "aborted" };
					}
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			notify: (msg) => notifications.push(msg),
		});

		// 1. Abort during post-wait capture in handoff -> returns error, does NOT close pane or refocus
		const acCap = new AbortController();
		abortOnCapture = acCap;
		const capAborted = await tool.execute(
			"hc1",
			{ action: "handoff", command: ["gh", "auth"], label: "auth\n\x1b[31minject" },
			acCap.signal,
			undefined,
			{ cwd: "/repo" },
		);
		abortOnCapture = null;
		expect(capAborted.isError).toBe(true);
		expect(capAborted.content[0].text).toContain("aborted");
		expect(closed).toEqual([]);
		expect(focused).toEqual(["block:01a2-ab0001"]);
		expect(registry.get("block:01a2-ab0001")?.state).toBe("exited");
		expect(registry.get("block:01a2-ab0001")?.label).toBe("auth inject");
		expect(notifications[0]).not.toContain("\n");
		expect(notifications[0]).not.toContain("\x1b");

		// 2. Abort during session.float_block -> tracks pane without emitting "Interactive handoff opened" notification
		notifications.length = 0;
		const acFloat = new AbortController();
		abortOnFloat = acFloat;
		const floatAborted = await tool.execute(
			"hf1",
			{ action: "handoff", command: ["vim"] },
			acFloat.signal,
			undefined,
			{ cwd: "/repo" },
		);
		abortOnFloat = null;
		expect(floatAborted.isError).toBe(true);
		expect(floatAborted.content[0].text).toContain("aborted");
		expect(notifications).toEqual([]);
		expect(registry.has("block:01a2-ab0002")).toBe(true);

		// 3. Abort during listBlocks in handleList -> returns error
		const acList = new AbortController();
		abortOnList = acList;
		const listAborted = await tool.execute(
			"hl1",
			{ action: "list", includeSessionBlocks: true },
			acList.signal,
		);
		abortOnList = null;
		expect(listAborted.isError).toBe(true);
		expect(listAborted.content[0].text).toContain("aborted");
	});

	test("handoff sanitizes prompt, warns on auto-close failure, spawn handles float abort, and handoff/wait validate parameter types", async () => {
		const notifications: string[] = [];
		let n = 0;
		let abortOnFloat: AbortController | null = null;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-ed000${++n}`] }) };
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "session.float_block") {
					if (abortOnFloat) {
						abortOnFloat.abort();
						return { ok: false, error: "aborted" };
					}
					return { ok: true, stdout: JSON.stringify({ layer_id: "l1", revision: 1 }) };
				}
				if (args[0] === "wait") {
					return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "done\n" };
				}
				if (args[0] === "block" && args[1] === "close") {
					return { ok: false, error: "close_denied" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			notify: (msg) => notifications.push(msg),
		});

		// 1. handoff sanitizes prompt (strips ANSI/newlines & bounds length) and warns when auto-close fails
		const longPrompt = `Line1\n\x1b[31mLine2\x1b[0m ${"x".repeat(250)}`;
		const ho = await tool.execute(
			"ho-warn",
			{ action: "handoff", command: ["gh", "auth"], label: "auth", prompt: longPrompt },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(ho.isError).toBeFalsy();
		expect(ho.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: false });
		expect(ho.content[0].text).toContain("kept open");
		expect(ho.content[0].text).toContain("warning: Could not auto-close handoff pane (close_denied)");
		expect(registry.has("block:01a2-ed0001")).toBe(true);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).not.toContain("\n");
		expect(notifications[0]).not.toContain("\x1b");
		expect(notifications[0].length).toBeLessThan(260);

		// 2. spawn abort during session.float_block tracks the created pane and returns abort error
		const acSpawn = new AbortController();
		abortOnFloat = acSpawn;
		const spAborted = await tool.execute(
			"sp-abort",
			{ action: "spawn", command: ["npm", "run", "dev"], placement: "float" },
			acSpawn.signal,
			undefined,
			{ cwd: "/repo" },
		);
		abortOnFloat = null;
		expect(spAborted.isError).toBe(true);
		expect(spAborted.content[0].text).toContain("aborted");
		expect(registry.has("block:01a2-ed0002")).toBe(true);

		// 3. Invalid parameter types for handoff and wait
		expect(
			(
				await tool.execute("bad-hp", {
					action: "handoff",
					command: ["echo"],
					prompt: 123 as unknown as string,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await tool.execute("bad-ht", {
					action: "handoff",
					command: ["echo"],
					timeoutSeconds: Number.NaN,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await tool.execute("bad-hc", {
					action: "handoff",
					command: ["echo"],
					closeOnExit: "yes" as unknown as boolean,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await tool.execute("bad-hl", {
					action: "handoff",
					command: ["echo"],
					lines: Number.POSITIVE_INFINITY,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await tool.execute("bad-wt", {
					action: "wait",
					target: "auth",
					timeoutSeconds: "30" as unknown as number,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await tool.execute("bad-wl", {
					action: "wait",
					target: "auth",
					lines: Number.NaN,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await tool.execute("bad-wo", {
					action: "wait",
					target: "auth",
					includeOutput: "no" as unknown as boolean,
				})
			).isError,
		).toBe(true);
	});

	test("agents action scans session and server scopes, filters by state/includeSelf, and validates inputs", async () => {
		const fixedNow = Date.parse("2026-12-02T12:00:30.000Z");
		let sessionResolved: string | null = "session:s1";
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "ls" && args[1] === "--json") {
					return {
						ok: true,
						stdout: JSON.stringify({
							sessions: [
								{ session_id: "session:s1", label: "main" },
								{ session_id: "session:s2", label: "backend" },
							],
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					const sid = args[2];
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: sid,
							label: sid === "session:s1" ? "main" : "backend",
							windows: [{ window_id: "win:1" }],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					const sid = args[args.indexOf("-s") + 1];
					if (sid === "session:s1") {
						return {
							ok: true,
							stdout: JSON.stringify({
								blocks: [
									{
										block_id: "block:self",
										label: "coordinator",
										creator_name: "com.superlogical.terminal",
										flavor: "com.superlogical.terminal.shell",
										placement: "placed",
									},
									{
										block_id: "block:01a2-wrk001",
										label: "refactor-worker",
										creator_name: "com.superlogical.terminal",
										flavor: "com.superlogical.terminal.shell",
										placement: "placed",
									},
								],
							}),
						};
					}
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:01a2-ext002",
									label: "api-agent",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					const payload = JSON.parse(args[3] ?? "{}");
					if (payload.block_id === "block:self") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [
									{
										id: "",
										state: "working",
										app: "omp",
										title: "Coordinating",
										updated_at: "2026-12-02T12:00:25.000Z",
									},
								],
							}),
						};
					}
					if (payload.block_id === "block:01a2-wrk001") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [
									{
										id: "",
										state: "blocked",
										kind: "approval",
										app: "omp",
										message: "Approve rm -rf dist",
										updated_at: "2026-12-02T12:00:20.000Z",
									},
								],
							}),
						};
					}
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [
								{
									id: "",
									state: "working",
									app: "claude",
									progress: 40,
									title: "Running migrations",
									updated_at: "2026-12-02T12:00:15.000Z",
								},
							],
						}),
					};
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-wrk001",
			label: "refactor-worker",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: fixedNow - 1000,
		});

		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => sessionResolved,
			onRegistryChanged: () => {},
			nowMs: () => fixedNow,
		});

		// 1. Default session scope excludes self and highlights blocked worker
		const sessionScan = await tool.execute("ag1", { action: "agents" });
		expect(sessionScan.isError).toBeFalsy();
		expect(sessionScan.content[0].text).toContain("BLOCKED(approval)");
		expect(sessionScan.content[0].text).toContain("worker:interactive");
		expect(sessionScan.content[0].text).not.toContain("coordinator");
		expect(sessionScan.details).toMatchObject({
			action: "agents",
			scope: "session",
			state: "all",
			scannedBlocks: 1,
			truncated: false,
			skippedBlocks: 0,
		});
		expect((sessionScan.details?.agents as unknown[]).length).toBe(1);

		// 2. includeSelf: true + state: "working" returns self
		const selfScan = await tool.execute("ag2", {
			action: "agents",
			scope: "session",
			state: "working",
			includeSelf: true,
		});
		expect(selfScan.isError).toBeFalsy();
		expect(selfScan.content[0].text).toContain("coordinator");
		expect(selfScan.content[0].text).not.toContain("refactor-worker");

		// 3. Server scope succeeds even when resolveSessionId returns null
		sessionResolved = null;
		const serverScan = await tool.execute("ag3", { action: "agents", scope: "server" });
		expect(serverScan.isError).toBeFalsy();
		expect(serverScan.content[0].text).toContain("session=main");
		expect(serverScan.content[0].text).toContain("session=backend");
		expect(serverScan.details).toMatchObject({
			action: "agents",
			scope: "server",
			state: "all",
		});
		expect((serverScan.details?.agents as unknown[]).length).toBe(2);

		// 4. Session scope fails cleanly when resolveSessionId returns null
		const noSession = await tool.execute("ag4", { action: "agents", scope: "session" });
		expect(noSession.isError).toBe(true);
		expect(noSession.content[0].text).toContain("Unable to resolve current Rex session");

		// 5. Invalid agents params rejected
		expect(
			(await tool.execute("ag-bad1", { action: "agents", scope: "global" as unknown as "session" }))
				.isError,
		).toBe(true);
		expect(
			(await tool.execute("ag-bad2", { action: "agents", state: "crashed" as unknown as "all" }))
				.isError,
		).toBe(true);
		expect(
			(await tool.execute("ag-bad3", { action: "agents", includeSelf: "yes" as unknown as boolean }))
				.isError,
		).toBe(true);
	});

	test("worker action spawns non-blocking interactive omp workers with unique labels, flags, and validation", async () => {
		let splitCalls = 0;
		let serverStatus: { rex_version: string; api_revision: number } | null = {
			rex_version: "0.1.0-preview.26",
			api_revision: 25,
		};
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					splitCalls++;
					return {
						ok: true,
						stdout: JSON.stringify({ block_ids: [`block:01a2-wkr00${splitCalls}`] }),
					};
				}
				if (args[0] === "server" && args[1] === "status") {
					return serverStatus
						? { ok: true, stdout: JSON.stringify(serverStatus) }
						: { ok: false, error: "rex_server_unreachable" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		let registryChanges = 0;
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			ompBinPath: "/usr/local/bin/omp",
			env: { OMP_PROFILE: "work", ANTHROPIC_API_KEY: "sk-secret", PI_PROFILE: "" },
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {
				registryChanges++;
			},
			nowMs: () => 5000,
		});

		const w1 = await tool.execute(
			"wk1",
			{
				action: "worker",
				prompt: "Fix failing unit tests",
				model: "claude-sonnet-4",
				thinking: "high",
				approvalMode: "write",
				noSession: true,
				maxTime: "10m",
				maxCost: 2.5,
				wakeOnFail: true,
			},
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(w1.isError).toBeFalsy();
		expect(w1.content[0].text).toContain("Spawned visible omp worker");
		expect(w1.content[0].text).toContain("mode=interactive");
		expect(w1.content[0].text).toContain('Use rex_pane wait/read/send/close with target "omp-worker"');
		expect(w1.details).toEqual({
			action: "worker",
			blockId: "block:01a2-wkr001",
			label: "omp-worker",
			mode: "interactive",
			placement: "split-right",
			waited: false,
		});
		expect(registryChanges).toBe(1);

		const entry1 = registry.get("block:01a2-wkr001");
		expect(entry1?.role).toBe("owned");
		expect(entry1?.workerMode).toBe("interactive");
		expect(entry1?.wakeOnFail).toBe(true);
		expect(entry1?.command).toEqual([
			"/usr/local/bin/omp",
			"--model=claude-sonnet-4",
			"--thinking=high",
			"--approval-mode=write",
			"--no-session",
			"--max-time=10m",
			"--max-cost=2.5",
			"--",
			"Fix failing unit tests",
		]);

		// Login shell (provider credentials and PATH), argv intact, omp profile forwarded,
		// secrets never put on the command line; no --keep-open for interactive, no focus
		const splitCall = proc.calls.find((c) => c.args[0] === "split");
		expect(splitCall?.args).not.toContain("--shell=none");
		expect(splitCall?.args).not.toContain("--interactive");
		expect(splitCall?.args.filter((a) => a.startsWith("--env="))).toEqual(["--env=OMP_PROFILE=work"]);
		expect(splitCall?.args.slice(-3)).toEqual(["--max-cost=2.5", "--", "Fix failing unit tests"]);
		expect(splitCall?.args).not.toContain("--keep-open");
		expect(proc.calls.some((c) => c.args[0] === "block" && c.args[1] === "focus")).toBe(false);

		// Rex 0.1.0-preview.25 rejects `--env`: the worker still spawns, without the profile, and says so
		serverStatus = { rex_version: "0.1.0-preview.25", api_revision: 24 };
		const w2 = await tool.execute(
			"wk2",
			{ action: "worker", prompt: "Audit docs" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(w2.isError).toBeFalsy();
		expect(w2.details).toMatchObject({ label: "omp-worker-2", waited: false });
		const oldSplit = proc.calls.filter((c) => c.args[0] === "split")[1];
		expect(oldSplit?.args.some((a) => a.startsWith("--env"))).toBe(false);
		expect(w2.content[0].text).toContain(
			"warning: OMP_PROFILE not forwarded: Rex 0.1.0-preview.25 does not support --env (needs 0.1.0-preview.26 or newer)",
		);

		// An unknown server version is treated the same way
		serverStatus = null;
		const w3 = await tool.execute("wk3", { action: "worker", prompt: "Lint" }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(w3.isError).toBeFalsy();
		expect(proc.calls.filter((c) => c.args[0] === "split")[2]?.args.some((a) => a.startsWith("--env"))).toBe(
			false,
		);
		expect(w3.content[0].text).toContain(
			"OMP_PROFILE not forwarded: could not check the Rex version (rex_server_unreachable)",
		);

		// Validation errors
		expect((await tool.execute("wk-e1", { action: "worker", prompt: "   " })).isError).toBe(true);
		expect(
			(await tool.execute("wk-e2", { action: "worker", prompt: "hi", mode: "batch" as unknown as "print" }))
				.isError,
		).toBe(true);
		expect(
			(await tool.execute("wk-e3", { action: "worker", prompt: "hi", thinking: "turbo" as unknown as "high" }))
				.isError,
		).toBe(true);
		expect(
			(await tool.execute("wk-e4", { action: "worker", prompt: "hi", maxCost: -1 })).isError,
		).toBe(true);
		expect(
			(await tool.execute("wk-e5", { action: "worker", prompt: "hi", wait: "yes" as unknown as boolean }))
				.isError,
		).toBe(true);
	});

	test("worker action in print mode with wait=true awaits exit, captures output, and auto-closes only on exit 0", async () => {
		let exitCodeToReturn = 0;
		let n = 0;
		const closed: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-prt00${++n}`] }) };
				}
				if (args[0] === "wait") {
					return exitCodeToReturn === 0
						? { ok: true, stdout: JSON.stringify({ exit_code: 0 }) }
						: {
								ok: false,
								exitCode: exitCodeToReturn,
								error: `exit status ${exitCodeToReturn}`,
								stdout: JSON.stringify({
									exit_code: exitCodeToReturn,
									error: `exit status ${exitCodeToReturn}`,
								}),
							};
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "print worker output\n" };
				}
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			ompBinPath: "/usr/local/bin/omp",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		const okPrint = await tool.execute(
			"wp1",
			{
				action: "worker",
				mode: "print",
				prompt: "Summarize git diff",
				label: "diff-worker",
				wait: true,
				closeOnExit: true,
			},
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(okPrint.isError).toBeFalsy();
		expect(okPrint.content[0].text).toContain("print worker output");
		expect(okPrint.details).toMatchObject({
			action: "worker",
			mode: "print",
			waited: true,
			waitFor: "exit",
			outcome: "exited",
			exitCode: 0,
			closed: true,
		});
		expect(closed).toEqual(["block:01a2-prt001"]);
		expect(registry.has("block:01a2-prt001")).toBe(false);

		// Verify print worker spawned with -p and --keep-open
		const firstSplit = proc.calls.find((c) => c.args[0] === "split");
		expect(firstSplit?.args).toContain("--keep-open");
		expect(firstSplit?.args).toContain("-p");

		// Non-zero exit with closeOnExit: true keeps pane open for inspection
		closed.length = 0;
		exitCodeToReturn = 1;
		const failPrint = await tool.execute(
			"wp2",
			{
				action: "worker",
				mode: "print",
				prompt: "Run failing check",
				wait: true,
				closeOnExit: true,
			},
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(failPrint.isError).toBeFalsy();
		expect(failPrint.details).toMatchObject({
			action: "worker",
			mode: "print",
			waited: true,
			waitFor: "exit",
			outcome: "exited",
			exitCode: 1,
			closed: false,
		});
		expect(closed).toEqual([]);
		expect(registry.has("block:01a2-prt002")).toBe(true);
	});

	test("worker action in interactive mode with wait=true ignores child status records, resolves on root done, and auto-closes", async () => {
		const listeners = new Map<string, Set<BlockEventListener>>();
		const closed: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-int001"] }) };
				}
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "Interactive worker finished cleanly\n" };
				}
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ompBinPath: "/usr/local/bin/omp",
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
			recordProbedStatus: noProbeSink,
		});

		const waitPromise = tool.execute(
			"wi1",
			{
				action: "worker",
				mode: "interactive",
				prompt: "Refactor auth module",
				label: "auth-worker",
				wait: true,
				closeOnExit: true,
			},
			undefined,
			undefined,
			{ cwd: "/repo" },
		);

		await flushAsync();
		const blockListeners = listeners.get("block:01a2-int001");
		expect(blockListeners?.size).toBe(1);

		// Child record with state=done MUST be ignored
		let settledEarly = false;
		void waitPromise.then(() => {
			settledEarly = true;
		});
		for (const cb of blockListeners ?? []) {
			cb({
				kind: "program_status_changed",
				blockId: "block:01a2-int001",
				root: false,
				status: { id: "subtask-1", state: "done", message: "subtask finished" },
			});
		}
		await flushAsync();
		expect(settledEarly).toBe(false);

		// Root record with state=done resolves the wait and auto-closes owned pane
		for (const cb of blockListeners ?? []) {
			cb({
				kind: "program_status_changed",
				blockId: "block:01a2-int001",
				root: true,
				status: { state: "done", message: "Auth refactor complete" },
			});
		}

		const res = await waitPromise;
		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toContain("status=done");
		expect(res.content[0].text).toContain("Auth refactor complete");
		expect(res.content[0].text).toContain("Interactive worker finished cleanly");
		expect(res.details).toMatchObject({
			action: "worker",
			mode: "interactive",
			waited: true,
			waitFor: "status",
			outcome: "status_done",
			closed: true,
		});
		expect(closed).toEqual(["block:01a2-int001"]);
		expect(registry.has("block:01a2-int001")).toBe(false);
		expect(listeners.get("block:01a2-int001")?.size).toBe(0);
	});

	test("wait auto-mode settles from a fresh initial probe or live watcher status, and print workers wait on exit", async () => {
		let initialRoot: Record<string, unknown> | null = {
			id: "",
			state: "done",
			app: "omp",
			message: "Already finished",
			updated_at: "2026-12-02T12:00:10.000Z",
		};
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					return {
						ok: true,
						stdout: JSON.stringify({ records: initialRoot ? [initialRoot] : [] }),
					};
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "fast output\n" };
				}
				if (args[0] === "wait") {
					return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		for (const [blockId, label, workerMode] of [
			["block:01a2-fst001", "fast-worker", "interactive"],
			["block:01a2-err002", "err-worker", "interactive"],
			["block:01a2-prt003", "print-worker", "print"],
		] as const) {
			registry.addOwned({ blockId, label, placement: "split-right", workerMode, createdAt: 1 });
		}
		const rex = createRexClient({ processPort: proc });
		const harness = createWatcherHarness(rex, registry);
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => harness.watcher.sync(),
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
		});

		// 1. Fast-finishing interactive worker settles immediately from the initial probe
		const fastRes = await tool.execute("wf1", { action: "wait", target: "fast-worker" });
		expect(fastRes.isError).toBeFalsy();
		expect(fastRes.details).toMatchObject({ waitFor: "status", outcome: "status_done", closed: false });
		expect(harness.liveSubscriptions()).toBe(0);
		expect(registry.get("block:01a2-fst001")?.programStatus?.state).toBe("done");
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 2. Live root error from the watcher stream settles the wait without unread events
		initialRoot = null;
		const errPromise = tool.execute("wf2", { action: "wait", target: "err-worker" });
		await flushAsync();
		expect(harness.liveSubscriptions()).toBe(1);
		proc.eventStreams[0].emitLine(
			blockEventLine("block:01a2-err002", "program_status_changed", {
				id: "",
				record: { state: "error", message: "API quota exceeded" },
			}),
		);
		const errRes = await errPromise;
		expect(errRes.isError).toBeFalsy();
		expect(errRes.content[0].text).toContain("status=error");
		expect(errRes.content[0].text).toContain("API quota exceeded");
		expect(errRes.details).toMatchObject({ waitFor: "status", outcome: "status_error", closed: false });
		expect(harness.liveSubscriptions()).toBe(0);
		expect(registry.get("block:01a2-err002")?.programStatus?.state).toBe("error");
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 3. Print worker with waitFor="auto" uses exit wait
		const printWait = await tool.execute("wf3", { action: "wait", target: "print-worker" });
		expect(printWait.isError).toBeFalsy();
		expect(printWait.details).toMatchObject({ waitFor: "exit", outcome: "exited", exitCode: 0 });
		harness.watcher.stop();
	});

	test("send records dispatch timestamp and stale-status guard ignores pre-send snapshots until live or fresh status arrives", async () => {
		let currentNow = Date.parse("2026-12-02T12:00:05.000Z");
		let probeStatus: Record<string, unknown> | null = {
			id: "",
			state: "done",
			message: "Turn 1 done",
			updated_at: "2026-12-02T12:00:00.000Z",
		};
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "send") return { ok: true, stdout: "" };
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					return {
						ok: true,
						stdout: JSON.stringify({ records: probeStatus ? [probeStatus] : [] }),
					};
				}
				if (args[0] === "capture") return { ok: true, stdout: "Turn 2 complete\n" };
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-snd001",
			label: "worker-a",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: Date.parse("2026-12-02T11:59:00.000Z"),
		});
		registry.recordProgramStatus(
			"block:01a2-snd001",
			{ state: "done", message: "Turn 1 done", updatedAt: "2026-12-02T12:00:00.000Z" },
			Date.parse("2026-12-02T12:00:00.000Z"),
		);

		const rex = createRexClient({ processPort: proc });
		const harness = createWatcherHarness(rex, registry);
		const stream = proc.eventStreams[0];
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
			nowMs: () => currentNow,
		});

		// Send follow-up prompt -> records lastDispatchedAt & lastDispatchedStatusAt
		const sent = await tool.execute("sd1", {
			action: "send",
			target: "worker-a",
			text: "Now update README\n",
		});
		expect(sent.isError).toBeFalsy();
		expect(registry.get("block:01a2-snd001")?.lastDispatchedAt).toBe(currentNow);
		expect(registry.get("block:01a2-snd001")?.lastDispatchedStatusAt).toBe(
			"2026-12-02T12:00:00.000Z",
		);

		// 1. Stale initial probe (matching lastDispatchedStatusAt) must NOT settle wait
		const wait1 = tool.execute("sd-w1", { action: "wait", target: "worker-a" });
		let settled1 = false;
		void wait1.then(() => {
			settled1 = true;
		});
		await flushAsync();
		expect(settled1).toBe(false);

		// Live done event settles wait1
		stream.emitLine(
			blockEventLine("block:01a2-snd001", "program_status_changed", {
				id: "",
				record: {
					state: "done",
					message: "Turn 2 done",
					updated_at: "2026-12-02T12:00:12.000Z",
				},
			}),
		);
		const res1 = await wait1;
		expect(res1.isError).toBeFalsy();
		expect(res1.content[0].text).toContain("Turn 2 done");

		// 2. Timestamp-less initial snapshot after a new send is also treated as stale
		currentNow = Date.parse("2026-12-02T12:00:20.000Z");
		await tool.execute("sd2", { action: "send", target: "worker-a", keys: ["enter"] });
		probeStatus = { id: "", state: "done", message: "No timestamp" };
		const wait2 = tool.execute("sd-w2", { action: "wait", target: "worker-a" });
		let settled2 = false;
		void wait2.then(() => {
			settled2 = true;
		});
		await flushAsync();
		expect(settled2).toBe(false);

		stream.emitLine(
			blockEventLine("block:01a2-snd001", "program_status_changed", {
				id: "",
				record: { state: "done", message: "Turn 3 done" },
			}),
		);
		const res2 = await wait2;
		expect(res2.isError).toBeFalsy();
		expect(res2.content[0].text).toContain("Turn 3 done");

		// 3. Fresh post-dispatch initial probe settles immediately
		probeStatus = {
			id: "",
			state: "done",
			message: "Turn 3 fast snapshot",
			updated_at: "2026-12-02T12:00:25.000Z",
		};
		const res3 = await tool.execute("sd-w3", { action: "wait", target: "worker-a" });
		expect(res3.isError).toBeFalsy();
		expect(res3.content[0].text).toContain("Turn 3 fast snapshot");
		harness.watcher.stop();
	});

	test("status wait coordinates with PaneWatcher for stopOnBlocked=false vs true without stealing focus", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const focused: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "worker output\n" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-blk001",
			label: "guarded",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		const harness = createWatcherHarness(rex, registry, {
			notify: (msg, level) => notifications.push({ msg, level }),
		});
		const stream = proc.eventStreams[0];
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => harness.watcher.sync(),
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
		});

		// 1. stopOnBlocked: false -> blocked alert surfaces via watcher without resolving wait or stealing focus
		const waitKeepGoing = tool.execute("sb1", {
			action: "wait",
			target: "guarded",
			stopOnBlocked: false,
		});
		let settled1 = false;
		void waitKeepGoing.then(() => {
			settled1 = true;
		});
		await flushAsync();

		stream.emitLine(
			blockEventLine("block:01a2-blk001", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "approval", message: "Needs shell permission" },
			}),
		);
		await flushAsync();
		expect(settled1).toBe(false);
		expect(notifications).toHaveLength(1);
		expect(notifications[0].level).toBe("warning");
		expect(notifications[0].msg).toContain("blocked(approval)");
		expect(notifications[0].msg).toContain("/rex focus blk001");
		expect(focused).toEqual([]);

		// Subsequent done settles wait without emitting duplicate watcher finish notification
		stream.emitLine(
			blockEventLine("block:01a2-blk001", "program_status_changed", {
				id: "",
				record: { state: "done", message: "Completed after approval" },
			}),
		);
		const res1 = await waitKeepGoing;
		expect(res1.isError).toBeFalsy();
		expect(res1.details).toMatchObject({ waitFor: "status", outcome: "status_done" });
		expect(notifications).toHaveLength(1);
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 2. stopOnBlocked: true -> immediately returns outcome="status_blocked", suppresses watcher alert, never steals focus
		notifications.length = 0;
		const waitStop = tool.execute("sb2", {
			action: "wait",
			target: "guarded",
			stopOnBlocked: true,
		});
		await flushAsync();

		stream.emitLine(
			blockEventLine("block:01a2-blk001", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "input", message: "Choose target environment" },
			}),
		);
		const res2 = await waitStop;
		expect(res2.isError).toBeFalsy();
		expect(res2.content[0].text).toContain("blocked(input)");
		expect(res2.content[0].text).toContain("Choose target environment");
		expect(res2.content[0].text).toContain("/rex focus blk001");
		expect(res2.details).toMatchObject({
			waitFor: "status",
			outcome: "status_blocked",
			closed: false,
			status: { state: "blocked", kind: "input", message: "Choose target environment" },
		});
		expect(notifications).toEqual([]);
		expect(focused).toEqual([]);
		expect(registry.drainUnreadEvents()).toEqual([]);
		expect(harness.liveSubscriptions()).toBe(0);

		harness.watcher.stop();
	});

	test("exit waits keep blocked and error alerts, wakes, and unread events from the watcher", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const wakes: string[] = [];
		let finishWait: ((res: { ok: true; stdout: string }) => void) | null = null;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "wait") {
					const { promise, resolve } = Promise.withResolvers<{ ok: true; stdout: string }>();
					finishWait = resolve;
					return promise;
				}
				if (args[0] === "capture") return { ok: true, stdout: "print output\n" };
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-ext001",
			label: "printer",
			placement: "split-right",
			workerMode: "print",
			wakeOnFail: true,
			createdAt: 1,
		});
		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 0,
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: (p) => wakes.push(p.reason),
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		const stream = proc.eventStreams[0];
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => watcher.sync(),
			suppressBlockEvents: watcher.suppressBlockEvents,
			subscribeBlockEvents: watcher.subscribeBlockEvents,
			recordProbedStatus: watcher.recordProbedStatus,
		});

		const waiting = tool.execute("ew1", { action: "wait", target: "printer", timeoutSeconds: 3600 });
		await flushAsync();
		expect(finishWait).not.toBeNull();

		stream.emitLine(
			blockEventLine("block:01a2-ext001", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "permission", message: "Allow bash?" },
			}),
		);
		stream.emitLine(
			blockEventLine("block:01a2-ext001", "program_status_changed", {
				id: "",
				record: { state: "error", message: "Provider rejected request" },
			}),
		);
		await flushAsync();
		expect(notifications).toEqual([
			{
				level: "warning",
				msg: 'Rex pane "printer" [ext001] blocked(permission): Allow bash?. Use /rex focus ext001 to inspect.',
			},
			{ level: "warning", msg: 'Rex pane "printer" [ext001] status: error (Provider rejected request).' },
		]);
		expect(wakes).toEqual(["reported error status (Provider rejected request)"]);
		expect(registry.drainUnreadEvents().map((e) => e.event.summary)).toEqual([
			"printer [ext001] status=blocked(permission): Allow bash?",
			"printer [ext001] status=error: Provider rejected request",
		]);

		finishWait!({ ok: true, stdout: JSON.stringify({ exit_code: 1 }) });
		const res = await waiting;
		expect(res.details).toMatchObject({ waitFor: "exit", outcome: "exited", exitCode: 1 });
		// The exit itself is reported by the wait, not toasted again
		expect(notifications).toHaveLength(2);
		watcher.stop();
	});

	test("status wait handles child_exited, block_closed, fake-timer timeout, AbortSignal, and watched closeOnExit rejection", async () => {
		const timers = createFakeTimers();
		const closed: string[] = [];
		const closedCallbacks: string[][] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "tail line\n" };
				}
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		for (const [blockId, label] of [
			["block:01a2-stx001", "exit-w"],
			["block:01a2-stc002", "close-w"],
			["block:01a2-stt003", "timeout-w"],
			["block:01a2-sta004", "abort-w"],
		] as const) {
			registry.addOwned({ blockId, label, placement: "split-right", workerMode: "interactive", createdAt: 1 });
		}
		registry.upsertWatched({
			blockId: "block:01a2-wat005",
			label: "watched-pane",
			createdAt: 5,
		});

		const rex = createRexClient({ processPort: proc });
		const harness = createWatcherHarness(rex, registry, {
			onBlocksClosed: (ids) => closedCallbacks.push([...ids]),
		});
		const stream = proc.eventStreams[0];
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => harness.watcher.sync(),
			onBlocksClosed: (ids) => closedCallbacks.push([...ids]),
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});

		// 1. Watched pane rejects closeOnExit: true
		const watchedClose = await tool.execute("wc1", {
			action: "wait",
			target: "watched-pane",
			closeOnExit: true,
		});
		expect(watchedClose.isError).toBe(true);
		expect(watchedClose.content[0].text).toContain("owned");

		// 2. child_exited with code 0 + closeOnExit: true closes owned pane and clears timer
		const pExit = tool.execute("se1", { action: "wait", target: "exit-w", closeOnExit: true });
		await flushAsync();
		expect(timers.pending(300_000)).toHaveLength(1);
		stream.emitLine(blockEventLine("block:01a2-stx001", "child_exited", { exit_code: 0 }));
		const rExit = await pExit;
		expect(rExit.isError).toBeFalsy();
		expect(rExit.details).toMatchObject({
			waitFor: "status",
			outcome: "exited",
			exitCode: 0,
			closed: true,
		});
		expect(closed).toEqual(["block:01a2-stx001"]);
		expect(registry.has("block:01a2-stx001")).toBe(false);
		expect(timers.pending(300_000)).toHaveLength(0);

		// 3. block_closed removes pane and reports it once
		closedCallbacks.length = 0;
		const pClose = tool.execute("sc1", { action: "wait", target: "close-w" });
		await flushAsync();
		stream.emitLine(blockClosedLine("block:01a2-stc002"));
		const rClose = await pClose;
		expect(rClose.isError).toBeFalsy();
		expect(rClose.details).toMatchObject({ waitFor: "status", outcome: "closed", closed: true });
		expect(registry.has("block:01a2-stc002")).toBe(false);
		expect(closedCallbacks).toEqual([["block:01a2-stc002"]]);

		// 4. Deterministic timeout via fake timer reports that no status arrived
		const pTimeout = tool.execute("st1", { action: "wait", target: "timeout-w", timeoutSeconds: 45 });
		await flushAsync();
		timers.fire(45_000);
		const rTimeout = await pTimeout;
		expect(rTimeout.isError).toBeFalsy();
		expect(rTimeout.content[0].text).toContain("after 45s. No status reported.");
		expect(rTimeout.details).toMatchObject({
			waitFor: "status",
			outcome: "timed_out",
			lastStatus: null,
			closed: false,
		});
		expect(harness.liveSubscriptions()).toBe(0);

		// 5. AbortSignal aborts status wait cleanly and clears timer + subscription
		const ac = new AbortController();
		const pAbort = tool.execute("sa1", { action: "wait", target: "abort-w" }, ac.signal);
		await flushAsync();
		expect(harness.liveSubscriptions()).toBe(1);
		ac.abort();
		const rAbort = await pAbort;
		expect(rAbort.isError).toBe(true);
		expect(rAbort.content[0].text).toContain("aborted");
		expect(timers.pending(300_000)).toHaveLength(0);
		expect(harness.liveSubscriptions()).toBe(0);
		harness.watcher.stop();
	});

	test("status wait goes idle after working only once the idle report outlasts the debounce, and timeouts report the last status", async () => {
		const timers = createFakeTimers();
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "capture") return { ok: true, stdout: "> \n" };
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-idl001",
			label: "idler",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		const rex = createRexClient({ processPort: proc });
		const harness = createWatcherHarness(rex, registry);
		const stream = proc.eventStreams[0];
		const emit = (name: string, payload: Record<string, unknown>) =>
			stream.emitLine(blockEventLine("block:01a2-idl001", name, payload));
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});

		// 1. Idle before any work (worker not started yet) never arms the debounce
		const p1 = tool.execute("id1", { action: "wait", target: "idler" });
		await flushAsync();
		emit("program_status_changed", { id: "", record: { state: "idle" } });
		expect(timers.pending(IDLE_SETTLE_MS)).toHaveLength(0);

		// 2. working -> idle (a retry pause) -> working cancels the debounce
		emit("program_status_changed", { id: "", record: { state: "working", msg: "Thinking" } });
		emit("program_status_changed", { id: "", record: { state: "idle" } });
		expect(timers.pending(IDLE_SETTLE_MS)).toHaveLength(1);
		emit("program_status_changed", { id: "", record: { state: "working", msg: "Retrying" } });
		expect(timers.pending(IDLE_SETTLE_MS)).toHaveLength(0);

		// 3. working -> idle that outlasts the debounce settles status_idle
		emit("program_status_changed", { id: "", record: { state: "idle", msg: "Interrupted" } });
		timers.fire(IDLE_SETTLE_MS);
		const r1 = await p1;
		expect(r1.isError).toBeFalsy();
		expect(r1.details).toMatchObject({
			waitFor: "status",
			outcome: "status_idle",
			status: { state: "idle", message: "Interrupted" },
			closed: false,
		});
		expect(r1.content[0].text).toContain("stopped working without reporting done (status=idle: Interrupted)");
		expect(timers.pending(300_000)).toHaveLength(0);

		// 4. Rex dropping the root record (Ctrl+C or new prompt) after working counts as idle;
		// a child record removal does not
		const p2 = tool.execute("id2", { action: "wait", target: "idler" });
		await flushAsync();
		emit("program_status_changed", { id: "", record: { state: "working" } });
		emit("program_status_removed", { ids: ["sub-1"], reason: "clear" });
		expect(timers.pending(IDLE_SETTLE_MS)).toHaveLength(0);
		emit("program_status_removed", { ids: ["", "sub-1"], reason: "prompt" });
		timers.fire(IDLE_SETTLE_MS);
		const r2 = await p2;
		expect(r2.details).toMatchObject({ outcome: "status_idle", status: null });
		expect(r2.content[0].text).toContain("(status cleared)");

		// 5. Timeout while still working reports the last root status
		const p3 = tool.execute("id3", { action: "wait", target: "idler", timeoutSeconds: 30 });
		await flushAsync();
		emit("program_status_changed", { id: "", record: { state: "working", msg: "Running tests" } });
		timers.fire(30_000);
		const r3 = await p3;
		expect(r3.content[0].text).toContain("Timed out waiting for pane");
		expect(r3.content[0].text).toContain("Last status: working: Running tests.");
		expect(r3.details).toMatchObject({
			outcome: "timed_out",
			lastStatus: { state: "working", message: "Running tests" },
		});
		expect(timers.pending(IDLE_SETTLE_MS)).toHaveLength(0);
		expect(harness.liveSubscriptions()).toBe(0);
		harness.watcher.stop();
	});

	test("status wait re-probes after the watcher reconnects, ignores a delayed initial probe after live status, and includes paneRef on blocking worker abort", async () => {
		let resolveDelayedProbe: ((res: { ok: true; stdout: string }) => void) | null = null;
		let gapRoot: Record<string, unknown> | null = null;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-abw001"] }) };
				}
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					const payload = JSON.parse(args[3] ?? "{}");
					if (payload.block_id === "block:01a2-rac001") {
						const { promise, resolve } = Promise.withResolvers<{ ok: true; stdout: string }>();
						resolveDelayedProbe = resolve;
						return promise;
					}
					if (payload.block_id === "block:01a2-gap001") {
						return { ok: true, stdout: JSON.stringify({ records: gapRoot ? [gapRoot] : [] }) };
					}
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: ["block:01a2-gap001", "block:01a2-rac001"].map((block_id) => ({
								block_id,
								label: block_id.slice(-6),
								creator_name: REX_TERMINAL_CREATOR,
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							})),
						}),
					};
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "live output\n" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-gap001",
			label: "gap-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		registry.addOwned({
			blockId: "block:01a2-rac001",
			label: "race-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 2,
		});

		const rex = createRexClient({ processPort: proc });
		const harness = createWatcherHarness(rex, registry);
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ompBinPath: "/usr/local/bin/omp",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => harness.watcher.sync(),
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
		});

		// 1. done reported while the watcher stream was down is picked up by the re-probe on reconnect
		const pGap = tool.execute("gp1", { action: "wait", target: "gap-w" });
		await flushAsync();
		proc.eventStreams[0].emitClose(1, "socket disconnected");
		gapRoot = { id: "", state: "done", message: "Finished during the gap" };
		harness.reconnectTimers.fire(500);
		expect(proc.eventStreams).toHaveLength(2);
		const rGap = await pGap;
		expect(rGap.isError).toBeFalsy();
		expect(rGap.content[0].text).toContain("Finished during the gap");
		expect(rGap.details).toMatchObject({ waitFor: "status", outcome: "status_done" });
		expect(harness.liveSubscriptions()).toBe(0);
		const stream = proc.eventStreams[1];

		// 2. Delayed initial "done" probe is ignored after a live "working" event arrives
		const pRace = tool.execute("rc1", { action: "wait", target: "race-w" });
		let settledRace = false;
		void pRace.then(() => {
			settledRace = true;
		});
		await flushAsync();
		expect(resolveDelayedProbe).not.toBeNull();

		// Live "working" arrives BEFORE the delayed initial probe finishes
		stream.emitLine(
			blockEventLine("block:01a2-rac001", "program_status_changed", {
				id: "",
				record: { state: "working", message: "Processing new turn" },
			}),
		);
		// Now the stale delayed initial probe resolves with "done"
		resolveDelayedProbe!({
			ok: true,
			stdout: JSON.stringify({
				records: [{ id: "", state: "done", message: "Old turn done" }],
			}),
		});
		await flushAsync();
		expect(settledRace).toBe(false);
		expect(registry.get("block:01a2-rac001")?.programStatus?.state).toBe("working");

		// Live "done" settles the wait cleanly
		stream.emitLine(
			blockEventLine("block:01a2-rac001", "program_status_changed", {
				id: "",
				record: { state: "done", message: "New turn complete" },
			}),
		);
		const rRace = await pRace;
		expect(rRace.isError).toBeFalsy();
		expect(rRace.content[0].text).toContain("New turn complete");
		expect(rRace.details).toMatchObject({ waitFor: "status", outcome: "status_done" });

		// 3. Aborting a blocking worker includes paneRef and leaves pane tracked
		const ac = new AbortController();
		const pWorkerAbort = tool.execute(
			"wa1",
			{ action: "worker", prompt: "Long task", label: "slow-worker", wait: true },
			ac.signal,
			undefined,
			{ cwd: "/repo" },
		);
		await flushAsync();
		ac.abort();
		const rWorkerAbort = await pWorkerAbort;
		expect(rWorkerAbort.isError).toBe(true);
		expect(rWorkerAbort.content[0].text).toContain('"slow-worker" [abw001]');
		expect(rWorkerAbort.content[0].text).toContain("pane remains open and tracked");
		expect(registry.has("block:01a2-abw001")).toBe(true);
		expect(harness.liveSubscriptions()).toBe(0);
		harness.watcher.stop();
	});

	test("status wait settles when its pane closes during a reconnect gap or after the registry drops it, and toasts a probed blocked status", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const liveBlocks = new Set(["block:01a2-gon001", "block:01a2-sol001", "block:01a2-prb001"]);
		const probeRoots: Record<string, Record<string, unknown>> = {
			"block:01a2-prb001": { id: "", state: "blocked", kind: "approval", message: "Approve edit" },
		};
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					const root = probeRoots[JSON.parse(args[3] ?? "{}").block_id];
					return { ok: true, stdout: JSON.stringify({ records: root ? [root] : [] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [...liveBlocks].map((block_id) => ({
								block_id,
								label: block_id.slice(-6),
								creator_name: REX_TERMINAL_CREATOR,
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							})),
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		for (const [blockId, label] of [
			["block:01a2-gon001", "gone-w"],
			["block:01a2-sol001", "solo-w"],
			["block:01a2-prb001", "probe-w"],
		] as const) {
			registry.addOwned({ blockId, label, placement: "split-right", workerMode: "interactive", createdAt: 1 });
		}
		const rex = createRexClient({ processPort: proc });
		const harness = createWatcherHarness(rex, registry, {
			notify: (msg, level) => notifications.push({ msg, level }),
		});
		const tool = createRexPaneTool({
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => harness.watcher.sync(),
			suppressBlockEvents: harness.suppressBlockEvents,
			subscribeBlockEvents: harness.subscribeBlockEvents,
			recordProbedStatus: harness.watcher.recordProbedStatus,
		});

		// 1. The pane closes while the event stream is down: reconcile reports it to the wait
		const pGone = tool.execute("gn1", { action: "wait", target: "gone-w", includeOutput: false });
		await flushAsync();
		proc.eventStreams[0].emitClose(1, "socket disconnected");
		liveBlocks.delete("block:01a2-gon001");
		harness.reconnectTimers.fire(500);
		const rGone = await pGone;
		expect(rGone.isError).toBeFalsy();
		expect(rGone.details).toMatchObject({ waitFor: "status", outcome: "closed" });
		expect(registry.has("block:01a2-gon001")).toBe(false);
		expect(harness.liveSubscriptions()).toBe(0);

		// 2. The registry drops the last live pane mid-wait (/rex unwatch, /rex clean): the stream stays up
		registry.remove("block:01a2-prb001");
		const pSolo = tool.execute("so1", { action: "wait", target: "solo-w", includeOutput: false });
		await flushAsync();
		registry.remove("block:01a2-sol001");
		harness.watcher.sync();
		const stream = proc.eventStreams[1];
		expect(stream.killed).toBe(false);
		expect(harness.watcher.status()).toBe("running");
		stream.emitLine(
			blockEventLine("block:01a2-sol001", "program_status_changed", {
				id: "",
				record: { state: "done", message: "Finished untracked" },
			}),
		);
		const rSolo = await pSolo;
		expect(rSolo.details).toMatchObject({ outcome: "status_done" });
		expect(rSolo.content[0].text).toContain("Finished untracked");
		// The last subscriber leaving lets the idle watcher close the stream
		expect(stream.killed).toBe(true);
		expect(harness.watcher.status()).toBe("idle");

		// 3. A blocked status seen by the probe before any live event still toasts (stopOnBlocked=false)
		registry.addOwned({
			blockId: "block:01a2-prb001",
			label: "probe-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 2,
		});
		harness.watcher.sync();
		const live = proc.eventStreams[2];
		notifications.length = 0;
		const pProbe = tool.execute("pb1", { action: "wait", target: "probe-w", includeOutput: false });
		await flushAsync();
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toMatchObject({ level: "warning" });
		expect(notifications[0].msg).toContain("blocked(approval): Approve edit");
		// The same status arriving live afterwards is not toasted twice
		live.emitLine(
			blockEventLine("block:01a2-prb001", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "approval", message: "Approve edit" },
			}),
		);
		live.emitLine(
			blockEventLine("block:01a2-prb001", "program_status_changed", { id: "", record: { state: "done" } }),
		);
		const rProbe = await pProbe;
		expect(rProbe.details).toMatchObject({ outcome: "status_done" });
		expect(notifications).toHaveLength(1);
		expect(registry.drainUnreadEvents()).toEqual([]);
		harness.watcher.stop();
	});
});

const ALPHA = "block:01a2-alp001";
const BETA = "block:01a2-bet001";
const WATCHED = "block:01a2-wch001";

/** A tool over an in-memory Rex whose pane output, listening ports, and exits the test controls. */
function createPhase1Harness() {
	const captures = new Map<string, string>();
	const ports = new Map<string, number[]>();
	const exits = new Map<string, number>();
	/** Process state per block; a block without an entry has a running foreground process. */
	const processes = new Map<string, { foreground: unknown; last_exit: unknown }>();
	const spawnQueue: string[] = [];
	const timers = createFakeTimers();
	const proc = createMemoryRexProcessAdapter({
		exec: (_bin, args, _timeoutMs, signal) => {
			if (args[0] === "split") {
				const blockId = spawnQueue.shift() ?? "block:01a2-spn001";
				return { ok: true, stdout: JSON.stringify({ block_ids: [blockId] }) };
			}
			if (args[0] === "capture") return { ok: true, stdout: captures.get(args[2] ?? "") ?? "" };
			if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
				const open = ports.get(args[3] ?? "") ?? [];
				return {
					ok: true,
					stdout: JSON.stringify({
						status: "ok",
						ports: open.map((port) => ({ address: "127.0.0.1", port, protocol: "tcp" })),
					}),
				};
			}
			if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
				const state = processes.get(args[3] ?? "") ?? { foreground: { pid: 1, name: "node" }, last_exit: null };
				return { ok: true, stdout: JSON.stringify(state) };
			}
			if (args[0] === "wait") {
				const code = exits.get(args[3] ?? "");
				if (code !== undefined) return { ok: true, stdout: JSON.stringify({ exit_code: code }) };
				// A pane that never exits: the wait only ends when it is aborted.
				return new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve({ ok: false, error: "aborted" }), { once: true });
				});
			}
			return { ok: true, stdout: "" };
		},
	});
	const registry = createPaneRegistry("block:self");
	registry.addOwned({ blockId: ALPHA, label: "alpha", placement: "split-right", createdAt: 1 });
	registry.addOwned({ blockId: BETA, label: "beta", placement: "split-below", createdAt: 2 });
	registry.upsertWatched({ blockId: WATCHED, label: "logs", writable: false, createdAt: 3 });
	const tool = createRexPaneTool({
		rex: createRexClient({ processPort: proc }),
		registry,
		config: DEFAULT_CONFIG,
		rexBlock: "block:self",
		subscribeBlockEvents: noEventTap,
		recordProbedStatus: noProbeSink,
		resolveSessionId: async () => "session:s1",
		onRegistryChanged: () => {},
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		ompBinPath: "/usr/local/bin/omp",
		env: {},
	});
	const splits = (): number => proc.calls.filter((c) => c.args[0] === "split").length;
	return { tool, registry, captures, ports, exits, processes, spawnQueue, timers, proc, splits };
}

type Phase1Harness = ReturnType<typeof createPhase1Harness>;
type ToolParams = Parameters<Phase1Harness["tool"]["execute"]>[1];

/** Runs `params` and asserts an error mentioning `message`. */
async function expectToolError(h: Phase1Harness, params: Record<string, unknown>, message: string | RegExp) {
	const res = await h.tool.execute("err", params as unknown as ToolParams);
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toMatch(message);
	return res;
}

describe("rex_pane read: incremental and filtered", () => {
	test("sinceLastRead sets the cursor, reports unchanged, returns only appended lines, and falls back after a reset", async () => {
		const h = createPhase1Harness();
		const read = (extra: Record<string, unknown> = {}) =>
			h.tool.execute("r", { action: "read", target: "alpha", includeMeta: false, sinceLastRead: true, ...extra } as ToolParams);

		h.captures.set(ALPHA, "a\nb\n");
		const first = await read();
		expect(first.content[0].text).toContain("first incremental read; cursor set");
		expect(first.content[0].text).toContain("a\nb");
		expect(first.details).toMatchObject({ blockId: ALPHA, sinceLastRead: true, cursorKind: "first" });

		const unchanged = await read();
		expect(unchanged.content[0].text).toBe("(no new output since last read)");
		expect(unchanged.details).toMatchObject({ cursorKind: "unchanged" });

		h.captures.set(ALPHA, "a\nb\nc\nd\n");
		const delta = await read();
		expect(delta.content[0].text).toBe("c\nd");
		expect(delta.details).toMatchObject({ cursorKind: "delta" });

		// The screen was cleared and redrawn: nothing anchors the old cursor, so everything is returned.
		h.captures.set(ALPHA, "x\ny\n");
		const reset = await read();
		expect(reset.content[0].text).toContain("pane output reset or scrolled past last read");
		expect(reset.content[0].text).toContain("x\ny");
		expect(reset.details).toMatchObject({ cursorKind: "reset" });

		// A plain read returns the whole buffer and also moves the cursor to its end.
		const plain = await h.tool.execute("r", { action: "read", target: "alpha", includeMeta: false } as ToolParams);
		expect(plain.content[0].text).toBe("x\ny");
		expect(plain.details).toMatchObject({ sinceLastRead: false });
		expect(plain.details).not.toHaveProperty("cursorKind");
		const afterPlain = await read();
		expect(afterPlain.content[0].text).toBe("(no new output since last read)");
	});

	test("a pattern read filters the full buffer without moving the cursor; sinceLastRead plus pattern filters only new lines and advances it", async () => {
		const h = createPhase1Harness();
		h.captures.set(ALPHA, "Error one\nfine\nerror two\n");
		const read = (extra: Record<string, unknown>) =>
			h.tool.execute("r", { action: "read", target: "alpha", includeMeta: false, ...extra } as ToolParams);

		const sensitive = await read({ pattern: "error" });
		expect(sensitive.content[0].text).toContain("matched 1 line for /error/");
		expect(sensitive.content[0].text).toContain("error two");
		expect(sensitive.content[0].text).not.toContain("fine");
		expect(sensitive.details).toMatchObject({ pattern: "error", ignoreCase: false, matchCount: 1, sinceLastRead: false });

		const insensitive = await read({ pattern: "error", ignoreCase: true });
		expect(insensitive.content[0].text).toContain("Error one\nerror two");
		expect(insensitive.details).toMatchObject({ ignoreCase: true, matchCount: 2 });

		const none = await read({ pattern: "nothing-here" });
		expect(none.content[0].text).toContain("no lines matched /nothing-here/");
		expect(none.details).toMatchObject({ matchCount: 0 });

		// Filtered full-buffer peeks never touched the cursor.
		expect(h.registry.get(ALPHA)?.readCursor).toBeUndefined();

		const seed = await read({ pattern: "error", ignoreCase: true, sinceLastRead: true });
		expect(seed.content[0].text).toContain("Error one\nerror two");
		expect(h.registry.get(ALPHA)?.readCursor).toBeDefined();

		h.captures.set(ALPHA, "Error one\nfine\nerror two\nmore noise\nERROR three\n");
		const delta = await read({ pattern: "error", ignoreCase: true, sinceLastRead: true });
		expect(delta.content[0].text).toContain("matched 1 line for /error/i");
		expect(delta.content[0].text).toContain("ERROR three");
		expect(delta.content[0].text).not.toContain("Error one");
		expect(delta.details).toMatchObject({ cursorKind: "delta", matchCount: 1 });

		// Another filtered peek of the full buffer must not clobber the advanced cursor.
		await read({ pattern: "noise" });
		const quiet = await read({ sinceLastRead: true });
		expect(quiet.content[0].text).toBe("(no new output since last read)");
	});

	test("rejects invalid read pattern, ignoreCase, and sinceLastRead arguments", async () => {
		const h = createPhase1Harness();
		const base = { action: "read", target: "alpha", includeMeta: false };
		await expectToolError(h, { ...base, pattern: "(" }, /Invalid read pattern: Invalid regex pattern/);
		await expectToolError(h, { ...base, pattern: "" }, /Invalid read pattern/);
		await expectToolError(h, { ...base, pattern: "a".repeat(513) }, /maximum length of 512/);
		await expectToolError(h, { ...base, pattern: 5 }, /Invalid read pattern/);
		await expectToolError(h, { ...base, ignoreCase: true }, /ignoreCase requires a pattern/);
		await expectToolError(h, { ...base, pattern: "x", ignoreCase: "yes" }, /ignoreCase must be a boolean/);
		await expectToolError(h, { ...base, sinceLastRead: "yes" }, /sinceLastRead must be a boolean/);
		expect(h.registry.get(ALPHA)?.readCursor).toBeUndefined();
	});
});

describe("rex_pane spawn with wait", () => {
	test("waits for a port, inferring waitFor from port, and never auto-closes a ready pane", async () => {
		const h = createPhase1Harness();
		h.spawnQueue.push("block:01a2-web001");
		h.ports.set("block:01a2-web001", [3000]);

		const res = await h.tool.execute(
			"s1",
			{ action: "spawn", command: ["bun", "dev"], label: "web", wait: true, port: 3000, closeOnExit: true },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toContain("3000");
		expect(res.details).toMatchObject({
			blockId: "block:01a2-web001",
			label: "web",
			waitFor: "port",
			outcome: "port_ready",
			closed: false,
			placement: DEFAULT_CONFIG.defaultPlacement,
			command: ["bun", "dev"],
			cwd: "/repo",
		});
		expect(h.registry.get("block:01a2-web001")).toBeDefined();
	});

	test("waits for a pattern, inferring waitFor from pattern, and honors ignoreCase", async () => {
		const h = createPhase1Harness();
		h.spawnQueue.push("block:01a2-srv001");
		h.captures.set("block:01a2-srv001", "booting\nServer LISTENING on :8080\n");

		const res = await h.tool.execute(
			"s2",
			{ action: "spawn", command: ["bun", "dev"], label: "srv", wait: true, pattern: "listening", ignoreCase: true },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({
			waitFor: "pattern",
			outcome: "pattern_matched",
			pattern: "listening",
			ignoreCase: true,
			matchedLine: "Server LISTENING on :8080",
		});
		expect(res.content[0].text).toContain("Server LISTENING on :8080");
		expect(h.registry.get("block:01a2-srv001")?.readCursor).toBeDefined();
	});

	test("waits for exit, auto-closing the pane only when closeOnExit is true and the exit is clean", async () => {
		const h = createPhase1Harness();
		h.spawnQueue.push("block:01a2-job001", "block:01a2-job002");
		h.exits.set("block:01a2-job001", 0);
		h.exits.set("block:01a2-job002", 0);
		h.captures.set("block:01a2-job001", "built\n");

		const kept = await h.tool.execute("s3", { action: "spawn", command: ["make"], label: "job1", wait: true, waitFor: "exit" });
		expect(kept.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: false, waitFor: "exit" });
		expect(kept.content[0].text).toContain("built");
		expect(h.registry.get("block:01a2-job001")).toBeDefined();

		const closed = await h.tool.execute("s4", { action: "spawn", command: ["make"], label: "job2", wait: true, closeOnExit: true });
		expect(closed.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: true, waitFor: "exit" });
		expect(h.registry.get("block:01a2-job002")).toBeUndefined();
	});

	test("supports three-state closeOnExit ('on_success', 'always', 'never') on spawn and wait", async () => {
		const h = createPhase1Harness();
		h.spawnQueue.push("block:01a2-cs01", "block:01a2-cs02", "block:01a2-cs03", "block:01a2-cs04");
		h.exits.set("block:01a2-cs01", 2);
		h.exits.set("block:01a2-cs02", 2);
		h.exits.set("block:01a2-cs03", 0);
		h.exits.set("block:01a2-cs04", 0);

		const onSuccessFail = await h.tool.execute("cs1", {
			action: "spawn",
			command: ["false"],
			label: "cs1",
			wait: true,
			closeOnExit: "on_success",
		});
		expect(onSuccessFail.details).toMatchObject({ outcome: "exited", exitCode: 2, closed: false });
		expect(h.registry.get("block:01a2-cs01")).toBeDefined();

		const alwaysFail = await h.tool.execute("cs2", {
			action: "spawn",
			command: ["false"],
			label: "cs2",
			wait: true,
			closeOnExit: "always",
		});
		expect(alwaysFail.details).toMatchObject({ outcome: "exited", exitCode: 2, closed: true });
		expect(h.registry.get("block:01a2-cs02")).toBeUndefined();

		const neverOk = await h.tool.execute("cs3", {
			action: "spawn",
			command: ["true"],
			label: "cs3",
			wait: true,
			closeOnExit: "never",
		});
		expect(neverOk.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: false });
		expect(h.registry.get("block:01a2-cs03")).toBeDefined();

		// closeOnExit: "never" is treated as a no-op default even without wait:true,
		// while "on_success" and "always" are rejected without wait:true.
		const noWaitNever = await h.tool.execute("cs4", {
			action: "spawn",
			command: ["true"],
			label: "cs4",
			closeOnExit: "never",
		});
		expect(noWaitNever.isError).toBeFalsy();
		await expectToolError(
			h,
			{ action: "spawn", command: ["true"], closeOnExit: "always" },
			/spawn closeOnExit only applies when wait is true/,
		);
		await expectToolError(
			h,
			{ action: "spawn", command: ["true"], wait: true, closeOnExit: "sometimes" },
			/spawn closeOnExit must be a boolean or one of: on_success, always, never/,
		);

		// Watched pane rejects "always" and "on_success", allows "never".
		h.exits.set(WATCHED, 0);
		await expectToolError(
			h,
			{ action: "wait", target: "logs", closeOnExit: "always" },
			/Refusing closeOnExit on .*logs/,
		);
		await expectToolError(
			h,
			{ action: "wait", target: "logs", closeOnExit: "on_success" },
			/Refusing closeOnExit on .*logs/,
		);
		const watchedNever = await h.tool.execute("cs5", {
			action: "wait",
			target: "logs",
			closeOnExit: "never",
		});
		expect(watchedNever.isError).toBeFalsy();
		expect(watchedNever.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: false });

		// Schema uses anyOf (not oneOf) so provider schema normalizers retain constraints
		const props = h.tool.parameters.properties as Record<string, Record<string, unknown>>;
		expect(Array.isArray(props.closeOnExit?.anyOf)).toBe(true);
		expect(props.closeOnExit?.oneOf).toBeUndefined();
	});

	test("streams progress updates via onUpdate during wait and exposes renderCall/renderResult", async () => {
		const h = createPhase1Harness();
		h.spawnQueue.push("block:01a2-prog1");
		h.exits.set("block:01a2-prog1", 0);
		h.captures.set("block:01a2-prog1", "all checks green\n");

		const partials: Array<{ text: string; progress: unknown }> = [];
		const res = await h.tool.execute(
			"prog-1",
			{ action: "spawn", command: ["bun", "test"], label: "tests", wait: true },
			undefined,
			(partial) => {
				partials.push({
					text: partial.content[0]?.text ?? "",
					progress: partial.details?.progress,
				});
			},
		);

		expect(res.isError).toBeFalsy();
		expect(partials.length).toBeGreaterThanOrEqual(1);
		expect(partials[0]!.progress).toBe(true);
		expect(partials[0]!.text).toContain("tests");

		const callView = h.tool.renderCall?.(
			{ action: "spawn", command: ["bun", "test"], label: "tests", wait: true },
			undefined,
		);
		expect(callView?.render(120)[0]).toContain("rex_pane spawn");
		const resView = h.tool.renderResult?.(res, { expanded: false, isPartial: false });
		expect(resView?.render(120)[0]).toContain("✓");
	});

	test("validates wait arguments before spawning anything", async () => {
		const h = createPhase1Harness();
		const base = { action: "spawn", command: ["bun", "dev"], wait: true };
		await expectToolError(h, { ...base, pattern: "(" }, /Invalid spawn pattern/);
		await expectToolError(h, { ...base, port: 0 }, /port must be an integer between 1 and 65535/);
		await expectToolError(h, { ...base, port: 3000, pattern: "ready" }, /either port or pattern/);
		await expectToolError(h, { ...base, ignoreCase: true }, /ignoreCase requires a pattern/);
		await expectToolError(h, { ...base, waitFor: "pattern" }, /requires a pattern/);
		await expectToolError(h, { ...base, pattern: "ready", sinceLastRead: true }, /spawn does not support sinceLastRead\./);
		await expectToolError(h, { ...base, wait: "yes" }, /spawn wait must be a boolean/);
		expect(h.splits()).toBe(0);
		expect(h.registry.list()).toHaveLength(3);
	});

	test("rejects wait-only parameters unless wait is true", async () => {
		const h = createPhase1Harness();
		const waitOnly: Record<string, unknown> = {
			waitFor: "exit",
			port: 3000,
			pattern: "ready",
			ignoreCase: true,
			timeoutSeconds: 10,
			stopOnBlocked: true,
			closeOnExit: true,
			includeOutput: false,
			lines: 10,
		};
		for (const [key, value] of Object.entries(waitOnly)) {
			await expectToolError(h, { action: "spawn", command: ["bun", "dev"], [key]: value }, new RegExp(`spawn ${key} only applies when wait is true`));
		}
		await expectToolError(h, { action: "spawn", command: ["bun", "dev"], wait: false, port: 3000 }, /spawn port only applies when wait is true/);
		await expectToolError(h, { action: "spawn", command: ["bun", "dev"], pattern: "x", ignoreCase: true }, /spawn pattern, ignoreCase only apply when wait is true/);
		expect(h.splits()).toBe(0);

		// Without wait, spawn is unchanged.
		const plain = await h.tool.execute("s", { action: "spawn", command: ["bun", "dev"], label: "plain" });
		expect(plain.isError).toBeFalsy();
		expect(plain.content[0].text).toContain("Spawned owned Rex pane");
		expect(h.splits()).toBe(1);
	});

	test("rejects sinceLastRead on spawn whether or not it waits", async () => {
		const h = createPhase1Harness();
		const base = { action: "spawn", command: ["bun", "dev"], sinceLastRead: true };
		await expectToolError(h, base, /spawn does not support sinceLastRead\./);
		await expectToolError(h, { ...base, wait: true }, /spawn does not support sinceLastRead\./);
		await expectToolError(h, { ...base, wait: true, pattern: "ready" }, /spawn does not support sinceLastRead\./);
		expect(h.splits()).toBe(0);
	});
});

describe("rex_pane wait: ready waits and fan-in", () => {
	test("single-target port wait: matches the requested port, times out on a different one", async () => {
		const h = createPhase1Harness();
		h.ports.set(ALPHA, [8080]);
		const hit = await h.tool.execute("w1", { action: "wait", target: "alpha", port: 8080, timeoutSeconds: 5 });
		expect(hit.isError).toBeFalsy();
		expect(hit.details).toMatchObject({ outcome: "port_ready", waitFor: "port", blockId: ALPHA });

		const pending = h.tool.execute("w2", { action: "wait", target: "alpha", port: 9999, timeoutSeconds: 5 });
		await flushAsync();
		h.timers.fire(5000);
		const miss = await pending;
		expect(miss.isError).toBeFalsy();
		expect(miss.details).toMatchObject({ outcome: "timed_out", waitFor: "port" });
		expect(miss.content[0].text).toContain("port 9999");
	});

	test("pattern wait with sinceLastRead ignores stale output, and a following read does not repeat what the wait returned", async () => {
		const h = createPhase1Harness();
		h.captures.set(ALPHA, "boot: ready\n");
		await h.tool.execute("r0", { action: "read", target: "alpha", includeMeta: false, sinceLastRead: true });

		const pending = h.tool.execute("w", {
			action: "wait",
			target: "alpha",
			pattern: "READY",
			ignoreCase: true,
			sinceLastRead: true,
			timeoutSeconds: 5,
		});
		await flushAsync();
		// The stale "ready" predates the cursor, so the wait is still pending.
		expect(h.timers.pending(250)).toHaveLength(1);
		h.captures.set(ALPHA, "boot: ready\nserver Ready on :3000\n");
		h.timers.fire(250);
		const res = await pending;

		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({
			outcome: "pattern_matched",
			waitFor: "pattern",
			pattern: "READY",
			ignoreCase: true,
			matchedLine: "server Ready on :3000",
		});
		expect(res.content[0].text).toContain("server Ready on :3000");

		const followUp = await h.tool.execute("r1", { action: "read", target: "alpha", includeMeta: false, sinceLastRead: true });
		expect(followUp.content[0].text).toBe("(no new output since last read)");
	});

	test("returnWhen all waits for every pane and consolidates the outcomes", async () => {
		const h = createPhase1Harness();
		h.exits.set(ALPHA, 0);
		h.exits.set(BETA, 3);
		h.captures.set(ALPHA, "alpha done\n");
		h.captures.set(BETA, "beta failed\n");

		const res = await h.tool.execute("m1", { action: "wait", targets: ["alpha", "beta"], timeoutSeconds: 5 });
		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toContain("Waited on 2 panes (all): 2 settled");
		expect(res.content[0].text).toContain("alpha done");
		expect(res.content[0].text).toContain("beta failed");
		expect(res.details).toMatchObject({ returnWhen: "all", timedOut: false, settledCount: 2, totalCount: 2 });
		expect(res.details?.results).toHaveLength(2);
	});

	test("returnWhen any returns on the first settled pane, names it, and summarizes the rest", async () => {
		const h = createPhase1Harness();
		h.ports.set(ALPHA, [3000]);

		const res = await h.tool.execute("m2", {
			action: "wait",
			targets: [BETA, "alpha"],
			returnWhen: "any",
			port: 3000,
			timeoutSeconds: 5,
		});
		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({
			returnWhen: "any",
			timedOut: false,
			winnerBlockId: ALPHA,
			settledCount: 1,
			totalCount: 2,
		});
		expect(res.content[0].text).toContain("(any)");
		expect(res.content[0].text).toContain("Remaining panes:");
		expect(h.registry.get(ALPHA)).toBeDefined();
	});

	test("fan-in pattern wait with sinceLastRead is allowed and shares the pattern across panes", async () => {
		const h = createPhase1Harness();
		h.captures.set(ALPHA, "ok\n");
		h.captures.set(BETA, "ready now\n");
		const res = await h.tool.execute("m3", {
			action: "wait",
			targets: ["alpha", "beta"],
			returnWhen: "any",
			pattern: "ready",
			sinceLastRead: true,
			timeoutSeconds: 5,
		});
		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ winnerBlockId: BETA });
	});

	test("rejects invalid target selection and wait combinations before waiting", async () => {
		const h = createPhase1Harness();
		await expectToolError(h, { action: "wait", target: "alpha", targets: ["beta"] }, /either target or targets, not both/);
		await expectToolError(h, { action: "wait" }, /requires target .* or targets/);
		await expectToolError(h, { action: "wait", targets: [] }, /1-16 non-empty strings/);
		await expectToolError(h, { action: "wait", targets: ["alpha", ""] }, /1-16 non-empty strings/);
		await expectToolError(h, { action: "wait", targets: "alpha" }, /1-16 non-empty strings/);
		await expectToolError(h, { action: "wait", targets: Array.from({ length: 17 }, (_, i) => `p${i}`) }, /1-16 non-empty strings/);
		await expectToolError(h, { action: "wait", targets: ["alpha", ALPHA] }, /distinct panes/);
		await expectToolError(h, { action: "wait", targets: ["alpha", "nope"] }, /nope/);
		await expectToolError(h, { action: "wait", targets: ["alpha", "beta"], returnWhen: "some" }, /Invalid wait returnWhen "some"/);
		await expectToolError(h, { action: "wait", target: "alpha", returnWhen: "any" }, /returnWhen applies only with targets/);
		await expectToolError(h, { action: "wait", targets: ["alpha", "logs"], closeOnExit: true }, /Refusing closeOnExit on .*logs/);
		await expectToolError(h, { action: "wait", target: "alpha", port: 3000, pattern: "x" }, /either port or pattern/);
		await expectToolError(h, { action: "wait", targets: ["alpha", "beta"], sinceLastRead: true }, /sinceLastRead applies only to pattern waits/);
		await expectToolError(h, { action: "wait", target: "alpha", port: 3000, sinceLastRead: true }, /sinceLastRead applies only to pattern waits/);
		await expectToolError(h, { action: "wait", target: "alpha", sinceLastRead: "yes", pattern: "x" }, /sinceLastRead must be a boolean/);
		// Nothing above started a wait.
		expect(h.proc.calls.filter((c) => c.args[0] === "wait")).toHaveLength(0);
	});

	test("validates port, pattern, and waitFor combinations", async () => {
		const h = createPhase1Harness();
		const base = { action: "wait", target: "alpha" };
		await expectToolError(h, { ...base, port: 0 }, /port must be an integer between 1 and 65535/);
		await expectToolError(h, { ...base, port: 65536 }, /port must be an integer between 1 and 65535/);
		await expectToolError(h, { ...base, port: 80.5 }, /port must be an integer/);
		await expectToolError(h, { ...base, port: "80" }, /port must be an integer/);
		await expectToolError(h, { ...base, port: 3000, waitFor: "exit" }, /port conflicts with waitFor "exit"/);
		await expectToolError(h, { ...base, port: 3000, waitFor: "status" }, /port conflicts with waitFor "status"/);
		await expectToolError(h, { ...base, port: 3000, waitFor: "pattern" }, /port conflicts with waitFor "pattern"|requires a pattern/);
		await expectToolError(h, { ...base, pattern: "x", waitFor: "exit" }, /pattern conflicts with waitFor "exit"/);
		await expectToolError(h, { ...base, pattern: "x", waitFor: "status" }, /pattern conflicts with waitFor "status"/);
		await expectToolError(h, { ...base, pattern: "x", waitFor: "port" }, /pattern conflicts with waitFor "port"/);
		await expectToolError(h, { ...base, waitFor: "pattern" }, /waitFor "pattern" requires a pattern/);
		await expectToolError(h, { ...base, ignoreCase: true }, /ignoreCase requires a pattern/);
		await expectToolError(h, { ...base, pattern: "(" }, /Invalid wait pattern: Invalid regex pattern/);
		await expectToolError(h, { ...base, pattern: "a".repeat(513) }, /maximum length of 512/);
		await expectToolError(h, { ...base, waitFor: "bogus" }, /Invalid wait waitFor "bogus"/);
	});

	test("rejects port and pattern on worker without wait, and passes pattern through when waiting", async () => {
		const h = createPhase1Harness();
		const base = { action: "worker", prompt: "do it", mode: "print" };
		await expectToolError(h, { ...base, port: 3000 }, /worker port only applies when wait is true/);
		await expectToolError(h, { ...base, pattern: "x", ignoreCase: true }, /worker pattern, ignoreCase only apply when wait is true/);
		await expectToolError(h, { ...base, sinceLastRead: true }, /worker does not support sinceLastRead\./);
		await expectToolError(h, { ...base, wait: true, pattern: "x", sinceLastRead: true }, /worker does not support sinceLastRead\./);
		expect(h.splits()).toBe(0);

		h.spawnQueue.push("block:01a2-wrk001");
		h.captures.set("block:01a2-wrk001", "step 1\nALL DONE\n");
		const res = await h.tool.execute("wk", { ...base, wait: true, pattern: "all done", ignoreCase: true, timeoutSeconds: 5 } as ToolParams);
		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ action: "worker", waitFor: "pattern", outcome: "pattern_matched", matchedLine: "ALL DONE" });
	});

	test("handoff rejects the ready-wait parameters, but accepts explicit defaults", async () => {
		const h = createPhase1Harness();
		const extras: Record<string, unknown> = {
			port: 3000,
			pattern: "ready",
			ignoreCase: true,
			sinceLastRead: true,
			stopOnBlocked: true,
			waitFor: "port",
		};
		for (const [key, value] of Object.entries(extras)) {
			await expectToolError(
				h,
				{ action: "handoff", command: ["git", "rebase", "-i"], [key]: value },
				/handoff always waits for the pane to exit; waitFor, stopOnBlocked, port, pattern, ignoreCase, and sinceLastRead do not apply to handoff\./,
			);
		}
		expect(h.splits()).toBe(0);

		h.spawnQueue.push("block:01a2-hnd001");
		h.exits.set("block:01a2-hnd001", 0);
		const accepted = await h.tool.execute("h", {
			action: "handoff",
			command: ["git", "rebase", "-i"],
			waitFor: "auto",
			ignoreCase: false,
			stopOnBlocked: false,
			sinceLastRead: false,
		} as ToolParams);
		expect(accepted.isError).toBeFalsy();
		expect(accepted.details).toMatchObject({ action: "handoff", outcome: "exited", exitCode: 0, closed: true });
	});

	test("explicit default values are accepted where the parameter does not apply", async () => {
		const h = createPhase1Harness();
		h.captures.set(ALPHA, "line\n");
		const read = await h.tool.execute("d1", { action: "read", target: "alpha", includeMeta: false, ignoreCase: false } as ToolParams);
		expect(read.isError).toBeFalsy();
		expect(read.content[0].text).toBe("line");

		h.spawnQueue.push("block:01a2-dflt01");
		const spawned = await h.tool.execute("d2", {
			action: "spawn",
			command: ["bun", "dev"],
			label: "dflt",
			includeOutput: true,
			closeOnExit: false,
			stopOnBlocked: false,
			ignoreCase: false,
			waitFor: "auto",
			sinceLastRead: false,
			returnWhen: "all",
		} as ToolParams);
		expect(spawned.isError).toBeFalsy();
		expect(spawned.content[0].text).toContain("Spawned owned Rex pane");
		expect(h.splits()).toBe(1);

		h.exits.set(ALPHA, 0);
		const waited = await h.tool.execute("d3", { action: "wait", target: "alpha", returnWhen: "all", sinceLastRead: false } as ToolParams);
		expect(waited.isError).toBeFalsy();
		expect(waited.details).toMatchObject({ outcome: "exited", exitCode: 0 });
	});

	test("targets and non-default returnWhen are rejected on non-wait actions before any work happens", async () => {
		const h = createPhase1Harness();
		const spawnArgs = { command: ["bun", "dev"] };
		await expectToolError(h, { action: "read", target: "alpha", targets: ["alpha"] }, /^read does not accept targets; it applies only to wait\.$/);
		await expectToolError(h, { action: "spawn", ...spawnArgs, returnWhen: "any" }, /^spawn does not accept returnWhen; it applies only to wait\.$/);
		await expectToolError(
			h,
			{ action: "close", target: "alpha", targets: ["alpha", "beta"], returnWhen: "any" },
			/^close does not accept targets or returnWhen; they apply only to wait\.$/,
		);
		expect(h.proc.calls).toHaveLength(0);
		expect(h.registry.get(ALPHA)).toBeDefined();
	});

	test("read with sinceLastRead reports lines cut by `lines` as skipped, and the cursor moves past them", async () => {
		const h = createPhase1Harness();
		const read = (extra: Record<string, unknown> = {}) =>
			h.tool.execute("r", { action: "read", target: "alpha", includeMeta: false, sinceLastRead: true, ...extra } as ToolParams);
		h.captures.set(ALPHA, "a\nb\n");
		await read();

		h.captures.set(ALPHA, "a\nb\nc\nd\ne\nf\ng\n");
		const cut = await read({ lines: 2 });
		expect(cut.content[0].text).toContain("showing last 2 of 5 lines");
		expect(cut.content[0].text).toContain("cursor moved past 3 earlier lines not shown");
		expect(cut.content[0].text.endsWith("f\ng")).toBe(true);
		expect(cut.content[0].text).not.toContain("\nc\n");

		const quiet = await read();
		expect(quiet.content[0].text).toBe("(no new output since last read)");
	});

	test("worker without wait rejects wait-only parameters instead of ignoring them", async () => {
		const h = createPhase1Harness();
		const base = { action: "worker", prompt: "do it", mode: "print" };
		await expectToolError(h, { ...base, timeoutSeconds: 10 }, /^worker timeoutSeconds only applies when wait is true\.$/);
		await expectToolError(h, { ...base, lines: 5 }, /^worker lines only applies when wait is true\.$/);
		await expectToolError(h, { ...base, waitFor: "port" }, /^worker waitFor only applies when wait is true\.$/);
		await expectToolError(h, { ...base, timeoutSeconds: 10, lines: 5 }, /^worker timeoutSeconds, lines only apply when wait is true\.$/);
		expect(h.splits()).toBe(0);
	});

	test("a port wait on a pane whose process already exited settles as exited instead of timing out", async () => {
		const h = createPhase1Harness();
		h.spawnQueue.push("block:01a2-web001");
		h.processes.set("block:01a2-web001", { foreground: null, last_exit: { exit_code: 127 } });

		const res = await h.tool.execute("s", { action: "spawn", command: ["bun", "dev"], label: "web", wait: true, port: 3000, timeoutSeconds: 5 } as ToolParams);
		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ waitFor: "port", outcome: "exited", exitCode: 127 });
	});

	test("a sinceLastRead pattern wait reports whether it had a read cursor to search from", async () => {
		const h = createPhase1Harness();
		h.captures.set(ALPHA, "boot: ready\n");
		const wait = () =>
			h.tool.execute("w", { action: "wait", target: "alpha", pattern: "ready", sinceLastRead: true, timeoutSeconds: 5 } as ToolParams);

		// Never read: the whole buffer is searched, and the result says so.
		const none = await wait();
		expect(none.isError).toBeFalsy();
		expect(none.details).toMatchObject({ outcome: "pattern_matched", cursor: "none", matchedLine: "boot: ready" });
		expect(none.content[0].text).toContain("note: the pane had no read cursor");

		await h.tool.execute("r", { action: "read", target: "alpha", includeMeta: false, sinceLastRead: true });
		h.captures.set(ALPHA, "boot: ready\nserver ready on :3000\n");
		const found = await wait();
		expect(found.details).toMatchObject({ outcome: "pattern_matched", cursor: "found", matchedLine: "server ready on :3000" });
		expect(found.content[0].text).not.toContain("note:");
	});

	test("a sinceLastRead pattern match without output still moves the cursor, so an identical wait does not match again", async () => {
		const h = createPhase1Harness();
		h.captures.set(ALPHA, "boot\n");
		await h.tool.execute("r", { action: "read", target: "alpha", includeMeta: false, sinceLastRead: true });
		h.captures.set(ALPHA, "boot\nserver ready\n");
		const params = {
			action: "wait",
			target: "alpha",
			pattern: "ready",
			sinceLastRead: true,
			includeOutput: false,
			timeoutSeconds: 5,
		} as ToolParams;

		const first = await h.tool.execute("w1", params);
		expect(first.details).toMatchObject({ outcome: "pattern_matched", matchedLine: "server ready" });
		expect(h.registry.get(ALPHA)?.readCursor).toBeDefined();

		const second = h.tool.execute("w2", params);
		await flushAsync();
		expect(h.timers.pending(250)).toHaveLength(1);
		h.timers.fire(5000);
		const res = await second;
		expect(res.details).toMatchObject({ outcome: "timed_out", waitFor: "pattern" });
	});
});

const GPU_JOB = "block:01a2-gpu001";
const LOCAL_JOB = "block:01a2-loc001";

interface RemoteSessionFixture {
	readonly session_id: string;
	readonly label: string;
}

interface RemoteHarnessOptions {
	/** Sessions each host lists; a host missing here fails every call that reaches it. */
	readonly sessions?: Readonly<Record<string, readonly RemoteSessionFixture[]>>;
	/** `server status` per host; a host missing here does not answer. */
	readonly serverStatus?: Readonly<Record<string, { readonly rex_version: string; readonly api_revision: number }>>;
	/** Blocks per session ID, for agent scans. */
	readonly blocks?: Readonly<Record<string, readonly { readonly block_id: string; readonly label: string }[]>>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly spawnError?: string;
	readonly getSessionClients?: Parameters<typeof createRexPaneTool>[0]["getSessionClients"];
}

/** A `rex` call as the tool issued it: the host `-S` routed it to (none: the local server) and the command that ran there. */
interface RoutedCall {
	readonly host: string | undefined;
	readonly args: readonly string[];
}

interface RemoteHarness {
	readonly tool: RexPaneToolDefinition;
	readonly registry: PaneRegistry;
	readonly proc: MemoryRexProcessAdapter;
	readonly captures: Map<string, string>;
	/** Exit codes `rex wait` reports per block. */
	readonly exits: Map<string, number>;
	/** Block event subscriptions the tool's waits made, with the scope they declared. */
	readonly subscriptions: Array<{ readonly blockId: string; readonly scope: BlockEventScope | undefined }>;
	/** Block IDs reported through onBlocksClosed, one entry per call. */
	readonly closedNotified: string[][];
	/** Block event suppressions the tool asked for, with the options it passed. */
	readonly suppressions: Array<{ readonly blockId: string; readonly options: SuppressBlockEventsOptions | undefined }>;
	localSessionLookups(): number;
	fireTimer(delayMs: number): void;
	routed(): RoutedCall[];
}

/** The tool over an in-memory Rex that answers per host, with a local pane and a pane on `gpu-box` tracked. */
function createRemoteHarness(options: RemoteHarnessOptions = {}): RemoteHarness {
	const captures = new Map<string, string>();
	const exits = new Map<string, number>();
	const subscriptions: Array<{ blockId: string; scope: BlockEventScope | undefined }> = [];
	const closedNotified: string[][] = [];
	const suppressions: RemoteHarness["suppressions"] = [];
	const timers = createFakeTimers();
	let localLookups = 0;
	let spawned = 0;
	const proc = createMemoryRexProcessAdapter({
		exec: (_bin, args) => {
			const host = args[0] === "-S" ? args[1] : undefined;
			const rest = host !== undefined ? args.slice(2) : args;
			const [command, sub] = rest;
			const sessions = host !== undefined ? options.sessions?.[host] : [{ session_id: "session:s1", label: "local" }];
			if (command === "ls" && sub === "--json") {
				return sessions ? { ok: true, stdout: JSON.stringify({ sessions }) } : { ok: false, error: "unknown host" };
			}
			if (command === "session" && sub === "new") {
				return { ok: true, stdout: JSON.stringify({ session_id: "session:new1", label: rest[3] ?? "" }) };
			}
			if (command === "session" && sub === "inspect") {
				const found = sessions?.find((s) => s.session_id === rest[2]);
				return { ok: true, stdout: JSON.stringify({ session_id: rest[2], label: found?.label ?? "", windows: [] }) };
			}
			if (command === "split" || command === "run") {
				if (options.spawnError) return { ok: false, error: options.spawnError };
				return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-gpu00${++spawned}`] }) };
			}
			if (command === "capture") return { ok: true, stdout: captures.get(rest[2] ?? "") ?? "" };
			if (command === "block" && sub === "call" && rest[4] === "ports") {
				return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
			}
			if (command === "block" && sub === "call" && rest[4] === "process") {
				return { ok: true, stdout: JSON.stringify({ foreground: { pid: 7, name: "python" }, last_exit: null }) };
			}
			if (command === "block" && sub === "ls") {
				const blocks = options.blocks?.[rest[3] ?? ""] ?? [];
				return {
					ok: true,
					stdout: JSON.stringify({
						blocks: blocks.map((b) => ({
							...b,
							creator_name: REX_TERMINAL_CREATOR,
							flavor: "com.superlogical.terminal.shell",
							placement: "placed",
						})),
					}),
				};
			}
			if (command === "api" && sub === "call") {
				return {
					ok: true,
					stdout: JSON.stringify({ records: [{ id: "", state: "working", app: "claude", title: "Refactoring" }] }),
				};
			}
			if (command === "server" && sub === "status") {
				const status = host !== undefined ? options.serverStatus?.[host] : undefined;
				return status ? { ok: true, stdout: JSON.stringify(status) } : { ok: false, error: "rex_server_unreachable" };
			}
			if (command === "wait") {
				const code = exits.get(rest[3] ?? "");
				return code !== undefined ? { ok: true, stdout: JSON.stringify({ exit_code: code }) } : { ok: false, error: "no exit" };
			}
			return { ok: true, stdout: "" };
		},
	});
	const registry = createPaneRegistry("block:self");
	registry.addOwned({ blockId: LOCAL_JOB, label: "local-job", placement: "split-right", createdAt: 1 });
	registry.addOwned({
		blockId: GPU_JOB,
		label: "gpu-job",
		placement: "window",
		host: "gpu-box",
		sessionId: "session:r1",
		createdAt: 2,
	});
	const tool = createRexPaneTool({
		rex: createRexClient({ processPort: proc }),
		registry,
		config: DEFAULT_CONFIG,
		rexBlock: "block:self",
		subscribeBlockEvents: (blockId, listener, scope) => {
			subscriptions.push({ blockId, scope });
			return () => {};
		},
		recordProbedStatus: noProbeSink,
		suppressBlockEvents: (blockId, options) => {
			suppressions.push({ blockId, options });
			return () => {};
		},
		resolveSessionId: async () => {
			localLookups++;
			return "session:s1";
		},
		onRegistryChanged: () => {},
		onBlocksClosed: (blockIds) => closedNotified.push([...blockIds]),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		ompBinPath: "/Users/me/.local/bin/omp",
		env: options.env ?? {},
		...(options.getSessionClients ? { getSessionClients: options.getSessionClients } : {}),
	});
	return {
		tool,
		registry,
		proc,
		captures,
		exits,
		subscriptions,
		closedNotified,
		suppressions,
		localSessionLookups: () => localLookups,
		fireTimer: (delayMs) => timers.fire(delayMs),
		routed: () =>
			proc.calls.map((call): RoutedCall =>
				call.args[0] === "-S"
					? { host: call.args[1], args: call.args.slice(2) }
					: { host: undefined, args: call.args },
			),
	};
}

/** The calls `rex` received for `host` (undefined: the local server) that run `command`. */
function callsFor(h: RemoteHarness, host: string | undefined, command: string): readonly (readonly string[])[] {
	return h.routed().filter((call) => call.host === host && call.args[0] === command).map((call) => call.args);
}

const GPU_SESSIONS = {
	"gpu-box": [
		{ session_id: "session:r1", label: "main" },
		{ session_id: "session:r2", label: "other" },
	],
};

describe("rex_pane spawn on a remote host", () => {
	test("uses the host's first session in a window, with no local anchor, cwd, or session, and tracks where the pane lives", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS });
		const res = await h.tool.execute(
			"c1",
			{ action: "spawn", host: "gpu-box", command: ["htop"], label: "top" },
			undefined,
			undefined,
			{ cwd: "/Users/me/proj" },
		);

		expect(res.isError).toBeFalsy();
		expect(h.routed()).toEqual([
			{ host: "gpu-box", args: ["ls", "--json"] },
			{
				host: "gpu-box",
				args: ["run", "-s", "session:r1", "--label=top", "--focus=false", "--keep-open", "--json", "--", "htop"],
			},
		]);
		expect(h.registry.get("block:01a2-gpu001")).toMatchObject({
			role: "owned",
			label: "top",
			host: "gpu-box",
			sessionId: "session:r1",
			placement: "window",
		});
		expect(res.details).toMatchObject({
			blockId: "block:01a2-gpu001",
			host: "gpu-box",
			sessionId: "session:r1",
			placement: "window",
		});
		expect(res.details).not.toHaveProperty("cwd");
		expect(res.content[0].text).toContain("gpu-box");
		expect(h.localSessionLookups()).toBe(0);
	});

	test("keeps an explicit placement, cwd, and ratio, still without a local anchor", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS });
		const res = await h.tool.execute("c1", {
			action: "spawn",
			host: "gpu-box",
			command: ["htop"],
			label: "top",
			placement: "split-below",
			ratio: 30,
			cwd: "/home/me/proj",
		});

		expect(res.isError).toBeFalsy();
		expect(callsFor(h, "gpu-box", "split")).toEqual([
			[
				"split",
				"-s",
				"session:r1",
				"--split=below",
				"--ratio=30",
				"--cwd=/home/me/proj",
				"--label=top",
				"--focus=false",
				"--keep-open",
				"--json",
				"--",
				"htop",
			],
		]);
		expect(res.details).toMatchObject({ placement: "split-below", cwd: "/home/me/proj" });
	});

	test("creates an omp-remote session when the host has none and spawns into it", async () => {
		const h = createRemoteHarness({ sessions: { "gpu-box": [] } });
		const res = await h.tool.execute("c1", { action: "spawn", host: "gpu-box", command: ["htop"], label: "top" });

		expect(res.isError).toBeFalsy();
		expect(h.routed().map((call) => call.args.slice(0, 3))).toEqual([
			["ls", "--json"],
			["session", "new", "--json"],
			["run", "-s", "session:new1"],
		]);
		expect(callsFor(h, "gpu-box", "session")).toEqual([["session", "new", "--json", "omp-remote"]]);
		expect(h.registry.get("block:01a2-gpu001")).toMatchObject({ host: "gpu-box", sessionId: "session:new1" });
	});

	test("an explicit session ID is used as given, and a label is resolved through the host's sessions", async () => {
		const byId = createRemoteHarness({ sessions: GPU_SESSIONS });
		await byId.tool.execute("c1", { action: "spawn", host: "gpu-box", command: ["htop"], session: "session:r2" });
		expect(callsFor(byId, "gpu-box", "ls")).toEqual([]);
		expect(callsFor(byId, "gpu-box", "run")[0]?.slice(0, 3)).toEqual(["run", "-s", "session:r2"]);
		expect(byId.registry.get("block:01a2-gpu001")).toMatchObject({ sessionId: "session:r2" });

		const byLabel = createRemoteHarness({ sessions: GPU_SESSIONS });
		await byLabel.tool.execute("c2", { action: "spawn", host: "gpu-box", command: ["htop"], session: "Other" });
		expect(callsFor(byLabel, "gpu-box", "ls")).toHaveLength(1);
		expect(callsFor(byLabel, "gpu-box", "run")[0]?.slice(0, 3)).toEqual(["run", "-s", "session:r2"]);
		expect(byLabel.registry.get("block:01a2-gpu001")).toMatchObject({ sessionId: "session:r2" });
	});

	test("a session label the host does not have is an error naming its sessions, and nothing spawns", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS });
		const res = await h.tool.execute("c1", { action: "spawn", host: "gpu-box", command: ["htop"], session: "nope" });

		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("nope");
		expect(res.content[0].text).toContain("main");
		expect(callsFor(h, "gpu-box", "run")).toEqual([]);
		expect(h.registry.list()).toHaveLength(2);
	});

	test("reports an unreachable host and a failed spawn without tracking a pane", async () => {
		const unreachable = createRemoteHarness({ sessions: {} });
		const down = await unreachable.tool.execute("c1", { action: "spawn", host: "gpu-box", command: ["htop"] });
		expect(down.isError).toBe(true);
		expect(down.content[0].text).toContain("gpu-box");
		expect(down.content[0].text).toContain("unknown host");
		expect(unreachable.registry.list()).toHaveLength(2);

		const failing = createRemoteHarness({ sessions: GPU_SESSIONS, spawnError: "no such directory" });
		const failed = await failing.tool.execute("c2", { action: "spawn", host: "gpu-box", command: ["htop"] });
		expect(failed.isError).toBe(true);
		expect(failed.content[0].text).toContain("no such directory");
		expect(failing.registry.list()).toHaveLength(2);
	});

	test("rejects session without host and malformed host or session values before running rex", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS });
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ action: "spawn", command: ["htop"], session: "session:r1" }, /session requires host/],
			[{ action: "worker", prompt: "x", session: "session:r1" }, /session requires host/],
			[{ action: "spawn", command: ["htop"], host: "-x" }, /host must be/],
			[
				{ action: "spawn", command: ["htop"], host: "-x" },
				/Rex host label \(from rex_remote hosts\) or server address/,
			],
			[{ action: "spawn", command: ["htop"], host: "two words" }, /host must be/],
			[{ action: "worker", prompt: "x", host: "" }, /host must be/],
			[{ action: "spawn", command: ["htop"], host: "gpu-box", session: "-bad" }, /session must be/],
			[{ action: "spawn", command: ["htop"], host: "gpu-box", session: 5 }, /session must be/],
			[{ action: "worker", prompt: "x", host: "gpu-box", session: "a\nb" }, /session must be/],
		];
		for (const [params, message] of cases) {
			const res = await h.tool.execute("c", params as unknown as Parameters<typeof h.tool.execute>[1]);
			expect({ params, isError: res.isError }).toEqual({ params, isError: true });
			expect(res.content[0].text).toMatch(message);
		}
		expect(h.proc.calls).toHaveLength(0);
	});
});

describe("rex_pane worker on a remote host", () => {
	const profileEnv = {
		OMP_PROFILE: "work",
		PI_CODING_AGENT_DIR: "/Users/me/.omp/agent-work",
		ANTHROPIC_API_KEY: "sk-secret",
	};

	test("runs omp from the host's PATH, forwards the profile (not this machine's data dir) when the host's Rex supports --env, and tracks host and session", async () => {
		const h = createRemoteHarness({
			sessions: GPU_SESSIONS,
			serverStatus: { "gpu-box": { rex_version: "0.1.0-preview.27", api_revision: 30 } },
			env: profileEnv,
		});
		const res = await h.tool.execute(
			"c1",
			{ action: "worker", host: "gpu-box", prompt: "Fix the tests" },
			undefined,
			undefined,
			{ cwd: "/Users/me/proj" },
		);

		expect(res.isError).toBeFalsy();
		expect(h.routed()).toEqual([
			{ host: "gpu-box", args: ["ls", "--json"] },
			{ host: "gpu-box", args: ["server", "status", "--json"] },
			{
				host: "gpu-box",
				args: [
					"run",
					"-s",
					"session:r1",
					"--label=omp-worker",
					"--focus=false",
					"--env=OMP_PROFILE=work",
					"--json",
					"--",
					"omp",
					"--",
					"Fix the tests",
				],
			},
		]);
		expect(h.registry.get("block:01a2-gpu001")).toMatchObject({
			role: "owned",
			workerMode: "interactive",
			host: "gpu-box",
			sessionId: "session:r1",
			command: ["omp", "--", "Fix the tests"],
		});
		expect(res.details).toMatchObject({ action: "worker", host: "gpu-box", sessionId: "session:r1", placement: "window" });
		expect(h.localSessionLookups()).toBe(0);
	});

	test("starts without the profile, and says so, when the host's Rex predates --env", async () => {
		const h = createRemoteHarness({
			sessions: GPU_SESSIONS,
			serverStatus: { "gpu-box": { rex_version: "0.1.0-preview.25", api_revision: 24 } },
			env: profileEnv,
		});
		const res = await h.tool.execute("c1", { action: "worker", host: "gpu-box", prompt: "Audit docs" });

		expect(res.isError).toBeFalsy();
		expect(callsFor(h, "gpu-box", "run")[0]?.some((arg) => arg.startsWith("--env"))).toBe(false);
		expect(res.content[0].text).toContain("OMP_PROFILE not forwarded");
		expect(res.content[0].text).toContain("0.1.0-preview.25");
	});

	test("asks the host's Rex about --env only when there is a profile to forward", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS, env: { PI_CODING_AGENT_DIR: "/Users/me/.omp/agent-work" } });
		const res = await h.tool.execute("c1", { action: "worker", host: "gpu-box", prompt: "Audit docs" });

		expect(res.isError).toBeFalsy();
		expect(callsFor(h, "gpu-box", "server")).toEqual([]);
		expect(callsFor(h, "gpu-box", "run")[0]?.some((arg) => arg.startsWith("--env"))).toBe(false);
		expect(res.content[0].text).not.toContain("not forwarded");
	});

	test("a local worker still runs the local omp path and checks the local server", async () => {
		const h = createRemoteHarness({ env: { OMP_PROFILE: "work" } });
		await h.tool.execute("c1", { action: "worker", prompt: "Fix the tests" });

		expect(callsFor(h, undefined, "server")).toHaveLength(1);
		expect(h.registry.get("block:01a2-gpu001")).toMatchObject({
			command: ["/Users/me/.local/bin/omp", "--", "Fix the tests"],
		});
		expect(h.registry.get("block:01a2-gpu001")?.host).toBeUndefined();
	});
});

describe("rex_pane on tracked remote panes", () => {
	test("read, send, close, and list route a remote pane through its host and leave local panes alone", async () => {
		const h = createRemoteHarness();
		h.captures.set(GPU_JOB, "step 1\nstep 2\n");
		h.captures.set(LOCAL_JOB, "local out\n");

		const read = await h.tool.execute("c1", { action: "read", target: "gpu-job" });
		expect(read.isError).toBeFalsy();
		expect(read.content[0].text).toContain("step 2");
		expect(read.content[0].text).toContain("host=gpu-box");
		const localRead = await h.tool.execute("c2", { action: "read", target: "local-job", includeMeta: false });
		expect(localRead.content[0].text).toContain("local out");

		await h.tool.execute("c3", { action: "send", target: "gpu-job", text: "ls\n", keys: ["enter"] });
		const listed = await h.tool.execute("c4", { action: "list" });
		expect(listed.content[0].text).toContain("host=gpu-box");
		const closed = await h.tool.execute("c5", { action: "close", target: "gpu-job" });
		expect(closed.isError).toBeFalsy();

		const toHost = (blockId: string) =>
			h.routed().filter((call) => call.args.includes(blockId));
		expect(toHost(GPU_JOB).every((call) => call.host === "gpu-box")).toBe(true);
		expect(toHost(GPU_JOB).map((call) => call.args.slice(0, 3))).toEqual(
			expect.arrayContaining([
				["capture", "-b", GPU_JOB],
				["block", "call", "-b"],
				["send", "-b", GPU_JOB],
				["send-key", "-b", GPU_JOB],
				["block", "close", GPU_JOB],
			]),
		);
		expect(toHost(LOCAL_JOB).every((call) => call.host === undefined)).toBe(true);
		expect(h.registry.has(GPU_JOB)).toBe(false);
		expect(h.localSessionLookups()).toBe(0);
	});

	test("closing a remote pane never reports it for local sibling pruning, but closing a local pane does", async () => {
		const h = createRemoteHarness();

		expect((await h.tool.execute("c1", { action: "close", target: "gpu-job" })).isError).toBeFalsy();
		expect(h.registry.has(GPU_JOB)).toBe(false);
		expect(h.closedNotified).toEqual([]);

		expect((await h.tool.execute("c2", { action: "close", target: "local-job" })).isError).toBeFalsy();
		expect(h.closedNotified).toEqual([[LOCAL_JOB]]);
	});

	test("an exit wait runs in the pane's own session on its host, and closeOnExit closes it there", async () => {
		const h = createRemoteHarness();
		h.exits.set(GPU_JOB, 0);
		h.captures.set(GPU_JOB, "all done\n");

		const res = await h.tool.execute("c1", {
			action: "wait",
			target: "gpu-job",
			waitFor: "exit",
			timeoutSeconds: 5,
			closeOnExit: true,
		});

		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: true });
		expect(res.content[0].text).toContain("all done");
		expect(callsFor(h, "gpu-box", "wait")).toEqual([["wait", "-s", "session:r1", GPU_JOB, "--for", "5s", "--json"]]);
		expect(callsFor(h, "gpu-box", "block").some((args) => args[1] === "close" && args[2] === GPU_JOB)).toBe(true);
		expect(h.proc.calls.every((call) => call.args[0] === "-S")).toBe(true);
		expect(h.registry.has(GPU_JOB)).toBe(false);
		expect(h.localSessionLookups()).toBe(0);
	});

	test("a pattern wait declares the pane's host and session to the block event tap", async () => {
		const h = createRemoteHarness();
		h.captures.set(GPU_JOB, "server ready\n");

		const res = await h.tool.execute("c1", { action: "wait", target: "gpu-job", pattern: "ready", timeoutSeconds: 5 });

		expect(res.details).toMatchObject({ outcome: "pattern_matched" });
		expect(h.subscriptions).toEqual([{ blockId: GPU_JOB, scope: { host: "gpu-box", sessionId: "session:r1" } }]);
	});

	test("spawn with wait on a host waits in the host's session", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS });
		h.exits.set("block:01a2-gpu001", 0);

		const res = await h.tool.execute("c1", {
			action: "spawn",
			host: "gpu-box",
			command: ["make"],
			label: "build",
			wait: true,
			waitFor: "exit",
			timeoutSeconds: 5,
		});

		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ outcome: "exited", host: "gpu-box" });
		expect(callsFor(h, "gpu-box", "wait")).toEqual([
			["wait", "-s", "session:r1", "block:01a2-gpu001", "--for", "5s", "--json"],
		]);
		expect(h.localSessionLookups()).toBe(0);
	});

	test("a pane the registry tracks without a session cannot be waited on for exit", async () => {
		const h = createRemoteHarness();
		h.registry.addOwned({ blockId: "block:01a2-nos001", label: "nosession", placement: "window", host: "gpu-box", createdAt: 3 });

		const res = await h.tool.execute("c1", { action: "wait", target: "nosession", waitFor: "exit", timeoutSeconds: 5 });

		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("gpu-box");
		expect(h.proc.calls).toHaveLength(0);
	});

	test("host and session are rejected on actions that route through a tracked pane or run locally", async () => {
		const h = createRemoteHarness();
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ action: "list", host: "gpu-box" }, /list does not accept host/],
			[{ action: "read", target: "gpu-job", host: "gpu-box" }, /read does not accept host/],
			[{ action: "send", target: "gpu-job", text: "x", session: "session:r1" }, /send does not accept session/],
			[{ action: "close", target: "gpu-job", host: "gpu-box", session: "session:r1" }, /close does not accept host, session/],
			[{ action: "wait", target: "gpu-job", host: "gpu-box" }, /wait does not accept host/],
			[{ action: "handoff", command: ["vim"], host: "gpu-box" }, /handoff runs in the local Rex session/],
			[{ action: "handoff", command: ["vim"], session: "session:r1" }, /handoff runs in the local Rex session/],
		];
		for (const [params, message] of cases) {
			const res = await h.tool.execute("c", params as unknown as Parameters<typeof h.tool.execute>[1]);
			expect({ params, isError: res.isError }).toEqual({ params, isError: true });
			expect(res.content[0].text).toMatch(message);
		}
		expect(h.proc.calls).toHaveLength(0);
		expect(h.localSessionLookups()).toBe(0);
	});
});

describe("rex_pane agents on a remote host", () => {
	const blocks = { "session:r1": [{ block_id: "block:01a2-ag1001", label: "claude" }] };

	test("scans the host's whole server by default without using the local session or pane", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS, blocks });
		const res = await h.tool.execute("c1", { action: "agents", host: "gpu-box" });

		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ action: "agents", scope: "server", host: "gpu-box", scannedBlocks: 1 });
		expect((res.details?.agents as unknown[]).length).toBe(1);
		expect(res.content[0].text).toContain("WORKING");
		expect(h.proc.calls.every((call) => call.args[0] === "-S" && call.args[1] === "gpu-box")).toBe(true);
		expect(callsFor(h, "gpu-box", "ls")).toHaveLength(1);
		expect(callsFor(h, "gpu-box", "api").length).toBeGreaterThan(0);
		expect(h.localSessionLookups()).toBe(0);
	});

	test("a session scan on a host needs a session, which may be an ID or a label", async () => {
		const noSession = createRemoteHarness({ sessions: GPU_SESSIONS, blocks });
		const missing = await noSession.tool.execute("c1", { action: "agents", host: "gpu-box", scope: "session" });
		expect(missing.isError).toBe(true);
		expect(missing.content[0].text).toContain("session");
		expect(noSession.proc.calls).toHaveLength(0);

		const byLabel = createRemoteHarness({ sessions: GPU_SESSIONS, blocks });
		const scanned = await byLabel.tool.execute("c2", { action: "agents", host: "gpu-box", scope: "session", session: "main" });
		expect(scanned.isError).toBeFalsy();
		expect(scanned.details).toMatchObject({ scope: "session", host: "gpu-box", scannedBlocks: 1 });
		expect(callsFor(byLabel, "gpu-box", "block")[0]).toEqual(["block", "ls", "-s", "session:r1", "--json", "--short=false"]);

		const byId = createRemoteHarness({ sessions: GPU_SESSIONS, blocks });
		await byId.tool.execute("c3", { action: "agents", host: "gpu-box", scope: "session", session: "session:r1" });
		expect(callsFor(byId, "gpu-box", "ls")).toEqual([]);
		expect(callsFor(byId, "gpu-box", "block")[0]).toEqual(["block", "ls", "-s", "session:r1", "--json", "--short=false"]);
	});

	test("rejects an invalid host, and a session without a host, before running rex", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS, blocks });
		for (const params of [
			{ action: "agents", host: "-x" },
			{ action: "agents", host: "two words" },
			{ action: "agents", session: "session:r1" },
			{ action: "agents", host: "gpu-box", session: "-bad" },
		]) {
			const res = await h.tool.execute("c", params as unknown as Parameters<typeof h.tool.execute>[1]);
			expect({ params, isError: res.isError }).toEqual({ params, isError: true });
		}
		expect(h.proc.calls).toHaveLength(0);
	});

	test("local agent scans are unchanged by the host option", async () => {
		const h = createRemoteHarness({ blocks: { "session:s1": [{ block_id: "block:01a2-ag2002", label: "local-agent" }] } });
		const res = await h.tool.execute("c1", { action: "agents" });

		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ scope: "session", scannedBlocks: 1 });
		expect(res.details).not.toHaveProperty("host");
		expect(h.proc.calls.every((call) => call.args[0] !== "-S")).toBe(true);
	});
});

describe("rex_pane working directory validation", () => {
	test("a cwd with control characters is refused before anything is spawned, whichever action takes it", async () => {
		const h = createRemoteHarness({ sessions: GPU_SESSIONS });
		const cwds = ["/srv/app\nrm -rf /", "/srv/app\u001b[31m", "/srv/\u0000app", "/srv/app\u009b"];
		for (const cwd of cwds) {
			const requests: Array<Record<string, unknown>> = [
				{ action: "spawn", command: ["htop"], cwd },
				{ action: "spawn", host: "gpu-box", command: ["htop"], cwd },
				{ action: "handoff", command: ["vim"], cwd },
				{ action: "worker", prompt: "fix it", cwd },
				{ action: "worker", host: "gpu-box", prompt: "fix it", cwd },
			];
			for (const params of requests) {
				const res = await h.tool.execute("c", params as unknown as Parameters<typeof h.tool.execute>[1]);
				expect({ params, isError: res.isError, text: res.content[0].text }).toEqual({
					params,
					isError: true,
					text: expect.stringContaining("cwd must not contain control characters"),
				});
			}
		}
		expect(h.proc.calls).toHaveLength(0);
		expect(h.registry.list()).toHaveLength(2);
	});

	test("an ordinary cwd, spaces and non-ASCII included, still reaches the spawn", async () => {
		const h = createRemoteHarness();
		const res = await h.tool.execute("c", { action: "spawn", command: ["htop"], cwd: "/srv/my app/日本語" });

		expect(res.isError).toBeFalsy();
		expect(callsFor(h, undefined, "split")[0]).toContain("--cwd=/srv/my app/日本語");
	});
});

describe("rex_pane output of untrusted text", () => {
	const DIRTY = "bad\n\u001b[31mred\u001b[0m\u202e end";
	const CLEAN = "bad red end";
	const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202e]/;

	function toolOver(exec: Parameters<typeof createMemoryRexProcessAdapter>[0]["exec"]) {
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:01a2-dev001", label: "dev", placement: "split-right", createdAt: 1 });
		return createRexPaneTool({
			rex: createRexClient({ processPort: createMemoryRexProcessAdapter({ exec }) }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			env: {},
		});
	}

	test("a CLI error is shown as one clean line by every action that reports it", async () => {
		const tool = toolOver(() => ({ ok: false, error: DIRTY }));
		const requests: Array<Record<string, unknown>> = [
			{ action: "spawn", command: ["htop"] },
			{ action: "handoff", command: ["vim"] },
			{ action: "worker", prompt: "fix it" },
			{ action: "read", target: "dev" },
			{ action: "send", target: "dev", text: "ls\n" },
			{ action: "send", target: "dev", keys: ["enter"] },
			{ action: "close", target: "dev" },
		];
		for (const params of requests) {
			const res = await tool.execute("c", params as unknown as Parameters<typeof tool.execute>[1]);
			const out = res.content[0].text;
			expect({ params, isError: res.isError, showsError: out.includes(CLEAN), hasControl: CONTROL.test(out) }).toEqual({
				params,
				isError: true,
				showsError: true,
				hasControl: false,
			});
		}
	});

	test("the warning of a pane that could not be floated is one clean line", async () => {
		const tool = toolOver((_bin, args) =>
			args[0] === "split"
				? { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-flt001"] }) }
				: { ok: false, error: DIRTY },
		);
		const res = await tool.execute("c", { action: "spawn", command: ["htop"], placement: "float" });

		expect(res.isError).toBeFalsy();
		const warning = res.content[0].text.split("\n").find((line) => line.includes("warning:"));
		expect(warning).toBe(`  warning: Could not float pane (${CLEAN}); kept as split-right.`);
		expect(res.content[0].text.split("\n").some((line) => CONTROL.test(line))).toBe(false);
	});

	test("the working directory a read reports is one clean line", async () => {
		const tool = toolOver((_bin, args) => {
			if (args[0] === "capture") return { ok: true, stdout: "output\n" };
			if (args[0] === "block" && args[4] === "process") {
				return { ok: true, stdout: JSON.stringify({ foreground: { pid: 50, name: "bun", cwd: "/repo\n\u001b[31mevil\u202e" } }) };
			}
			return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
		});
		const res = await tool.execute("c", { action: "read", target: "dev" });

		expect(res.isError).toBeFalsy();
		const lines = res.content[0].text.split("\n");
		expect(lines).toContain("cwd: /repo evil");
		expect(lines.some((line) => CONTROL.test(line))).toBe(false);
	});

	test("the directory a spawn reports has its invisible and reordering characters removed", async () => {
		const tool = toolOver((_bin, args) =>
			args[0] === "split" ? { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-new001"] }) } : { ok: true, stdout: "" },
		);
		const res = await tool.execute("c", { action: "spawn", command: ["htop"], cwd: "/work/\u202esrc\u200b" });

		expect(res.isError).toBeFalsy();
		expect(res.content[0].text.split("\n")).toContain("  cwd: /work/src");
	});
});

describe("rex_pane on a pane that shares its block ID with a pane on another host", () => {
	/** The local `local-job` and a `gpu-twin` on gpu-box carry one block ID. */
	function twinHarness() {
		const h = createRemoteHarness();
		h.registry.addOwned({
			blockId: LOCAL_JOB,
			label: "gpu-twin",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 5,
		});
		return h;
	}

	test("read keeps its read cursor on the pane it read, and sinceLastRead follows that pane's cursor", async () => {
		const h = twinHarness();
		h.captures.set(LOCAL_JOB, "line 1\nline 2\n");
		const first = await h.tool.execute("c1", { action: "read", target: "gpu-twin", sinceLastRead: true, includeMeta: false });
		expect(first.isError).toBeFalsy();
		expect(h.registry.get(LOCAL_JOB, { host: "gpu-box" })?.readCursor).toBeDefined();
		expect(h.registry.get(LOCAL_JOB, { host: undefined })?.readCursor).toBeUndefined();

		h.captures.set(LOCAL_JOB, "line 1\nline 2\nline 3\n");
		const next = await h.tool.execute("c2", { action: "read", target: "gpu-twin", sinceLastRead: true, includeMeta: false });
		expect(next.content[0].text).toContain("line 3");
		expect(next.content[0].text).not.toContain("line 1");
		expect(callsFor(h, "gpu-box", "capture")).toHaveLength(2);
		expect(callsFor(h, undefined, "capture")).toHaveLength(0);
	});

	test("send records the dispatch on the pane it sent to", async () => {
		const h = twinHarness();
		const res = await h.tool.execute("c", { action: "send", target: "gpu-twin", text: "ls\n" });

		expect(res.isError).toBeFalsy();
		expect(h.registry.get(LOCAL_JOB, { host: "gpu-box" })?.lastDispatchedAt).toBeDefined();
		expect(h.registry.get(LOCAL_JOB, { host: undefined })?.lastDispatchedAt).toBeUndefined();
	});

	test("list refreshes each pane's process and ports on that pane's own host", async () => {
		const h = twinHarness();
		await h.tool.execute("c", { action: "list" });

		const onGpu = callsFor(h, "gpu-box", "block").filter((args) => args.includes(LOCAL_JOB));
		expect(onGpu.map((args) => args[4]).sort()).toEqual(["ports", "process"]);
		const onLocal = callsFor(h, undefined, "block").filter((args) => args.includes(LOCAL_JOB));
		expect(onLocal.map((args) => args[4]).sort()).toEqual(["ports", "process"]);
	});

	test("close mutes watcher events for the pane's own host and leaves the other pane tracked", async () => {
		const h = twinHarness();
		const res = await h.tool.execute("c", { action: "close", target: "gpu-twin" });

		expect(res.isError).toBeFalsy();
		expect(h.suppressions.map((s) => ({ blockId: s.blockId, host: s.options?.host }))).toEqual([
			{ blockId: LOCAL_JOB, host: "gpu-box" },
		]);
		expect(h.registry.has(LOCAL_JOB, { host: "gpu-box" })).toBe(false);
		expect(h.registry.has(LOCAL_JOB, { host: undefined })).toBe(true);
	});

	test("panes on two remote hosts with one block ID are each reached through their own host", async () => {
		const h = createRemoteHarness();
		for (const [label, host, sessionId] of [
			["pa", "host-a", "session:a1"],
			["pb", "host-b", "session:b1"],
		] as const) {
			h.registry.addOwned({ blockId: "block:01a2-shr001", label, placement: "window", host, sessionId, createdAt: 6 });
		}
		h.captures.set("block:01a2-shr001", "shared output\n");

		const res = await h.tool.execute("c", { action: "read", target: "pb", includeMeta: false });

		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toContain("shared output");
		expect(callsFor(h, "host-b", "capture")).toHaveLength(1);
		expect(callsFor(h, "host-a", "capture")).toHaveLength(0);
	});

	test("a fan-in wait takes panes that share a block ID on different hosts as the distinct panes they are", async () => {
		const h = twinHarness();
		h.exits.set(LOCAL_JOB, 0);

		const res = await h.tool.execute("c", {
			action: "wait",
			targets: ["local-job", "gpu-twin"],
			waitFor: "exit",
			timeoutSeconds: 5,
			includeOutput: false,
		});

		expect(res.isError).toBeFalsy();
		expect(res.content[0].text).toContain('"local-job"');
		expect(res.content[0].text).toContain('"gpu-twin"');
		expect(callsFor(h, "gpu-box", "wait")).toHaveLength(1);
		expect(callsFor(h, undefined, "wait")).toHaveLength(1);
	});
});

describe("rex_pane client awareness", () => {
	type ClientOptions = { readonly force?: boolean; readonly signal?: AbortSignal };
	const app = (id: string, platform: RexClientPlatform): RexConnectedClient => ({
		clientId: id,
		connectionState: "connected",
		sessionIds: ["session:s1"],
		info: { kind: "app", platform },
	});
	const cli: RexConnectedClient = {
		clientId: "cli1",
		connectionState: "connected",
		sessionIds: ["session:s1"],
		info: { kind: "cli", platform: "linux" },
	};
	const mobileOnly = classifySessionClients([app("a1", "ios")]);
	const desktop = classifySessionClients([app("a1", "macos")]);
	const mixed = classifySessionClients([app("a1", "ios"), app("a2", "macos")]);
	const detached = classifySessionClients([cli]);

	function harness(
		clients: SessionClientSummary | null | (() => Promise<SessionClientSummary | null>),
		options: { readonly withHook?: boolean } = {},
	) {
		const asked: Array<{ sessionId: string; options?: ClientOptions }> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split" || args[0] === "run") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-new001"] }) };
				}
				if (args[0] === "api" && args[2] === "session.float_block") {
					return { ok: true, stdout: JSON.stringify({ layer_id: "layer:1", revision: 2 }) };
				}
				if (args[0] === "wait") return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				if (args[0] === "capture") return { ok: true, stdout: "done\n" };
				if (args[0] === "block" && args[1] === "close") return { ok: true, stdout: "" };
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			...(options.withHook === false
				? {}
				: {
						getSessionClients: async (sessionId: string, opts?: ClientOptions) => {
							asked.push({ sessionId, ...(opts ? { options: opts } : {}) });
							return typeof clients === "function" ? clients() : clients;
						},
					}),
		});
		/** The Rex CLI invocations that created a block. */
		const spawns = () => proc.calls.map((c) => c.args).filter((args) => args[0] === "split" || args[0] === "run");
		return { tool, registry, proc, asked, spawns };
	}

	describe("default placement", () => {
		test("a session with only iOS apps gets a window for spawn and worker when placement is omitted", async () => {
			const h = harness(mobileOnly);

			const spawned = await h.tool.execute("s1", { action: "spawn", command: ["htop"], label: "top" });
			const worker = await h.tool.execute("w1", { action: "worker", prompt: "fix it", label: "fixer" });

			expect(spawned.isError).toBeFalsy();
			expect(worker.isError).toBeFalsy();
			expect(h.spawns().map((args) => args[0])).toEqual(["run", "run"]);
			expect(h.spawns().every((args) => !args.some((arg) => arg.startsWith("--split")))).toBe(true);
			expect(spawned.details).toMatchObject({ placement: "window" });
			expect(worker.details).toMatchObject({ placement: "window" });
			expect(h.asked.map((a) => a.sessionId)).toEqual(["session:s1", "session:s1"]);
			expect(h.asked.every((a) => a.options?.force === false)).toBe(true);
		});

		test("an explicit placement wins over a mobile-only session", async () => {
			const h = harness(mobileOnly);

			await h.tool.execute("s1", { action: "spawn", command: ["htop"], placement: "split-below" });
			await h.tool.execute("w1", { action: "worker", prompt: "fix it", placement: "float" });

			expect(h.spawns()[0]?.slice(0, 5)).toEqual(["split", "-s", "session:s1", "-b", "block:self"]);
			expect(h.spawns()[0]).toContain("--split=below");
			expect(h.spawns()[1]).toContain("--split=right");
			expect(h.proc.calls.some((c) => c.args[0] === "api" && c.args[2] === "session.float_block")).toBe(true);
			expect(h.asked).toEqual([]);
		});

		test("desktop, mixed, detached, unknown, and hookless sessions keep the configured default", async () => {
			const cases: Array<[string, ReturnType<typeof harness>]> = [
				["desktop", harness(desktop)],
				["mixed", harness(mixed)],
				["detached", harness(detached)],
				["unknown", harness(null)],
				["no hook", harness(null, { withHook: false })],
			];
			for (const [name, h] of cases) {
				const spawned = await h.tool.execute("s", { action: "spawn", command: ["htop"] });
				const worker = await h.tool.execute("w", { action: "worker", prompt: "fix it" });
				expect({ name, spawn: spawned.details?.placement, worker: worker.details?.placement }).toEqual({
					name,
					spawn: DEFAULT_CONFIG.defaultPlacement,
					worker: DEFAULT_CONFIG.defaultPlacement,
				});
				expect(h.spawns().map((args) => args[0])).toEqual(["split", "split"]);
			}
		});

		test("a lookup that could not determine the clients leaves the configured default", async () => {
			const h = harness(async () => null);
			const res = await h.tool.execute("s", { action: "spawn", command: ["htop"] });
			expect(res.isError).toBeFalsy();
			expect(res.details).toMatchObject({ placement: DEFAULT_CONFIG.defaultPlacement });
		});

		test("a remote spawn never consults the local clients and keeps its window default", async () => {
			let asked = 0;
			const h = createRemoteHarness({
				sessions: GPU_SESSIONS,
				getSessionClients: async () => {
					asked++;
					return mobileOnly;
				},
			});
			const res = await h.tool.execute("c1", { action: "spawn", host: "gpu-box", command: ["htop"], label: "top" });
			expect(res.isError).toBeFalsy();
			expect(res.details).toMatchObject({ host: "gpu-box", placement: "window" });
			expect(asked).toBe(0);
		});

		test("aborting while the clients are being looked up spawns nothing", async () => {
			const controller = new AbortController();
			const h = harness(async () => {
				controller.abort();
				return mobileOnly;
			});
			const spawned = await h.tool.execute("s", { action: "spawn", command: ["htop"] }, controller.signal);
			expect(spawned.isError).toBe(true);
			expect(spawned.content[0].text).toBe("rex_pane spawn aborted.");

			const controller2 = new AbortController();
			const h2 = harness(async () => {
				controller2.abort();
				return mobileOnly;
			});
			const worker = await h2.tool.execute("w", { action: "worker", prompt: "fix it" }, controller2.signal);
			expect(worker.isError).toBe(true);
			expect(worker.content[0].text).toBe("rex_pane worker aborted.");
			expect(h.spawns()).toEqual([]);
			expect(h2.spawns()).toEqual([]);
			expect(h.registry.list()).toEqual([]);
		});
	});

	describe("handoff guard", () => {
		const handoff = { action: "handoff", command: ["git", "rebase", "-i"] } as const;
		const ctx = { cwd: "/repo" };

		test("a detached session fails fast with no_interactive_client, after a forced lookup, and spawns nothing", async () => {
			const h = harness(detached);
			const res = await h.tool.execute("h1", handoff, undefined, undefined, ctx);

			expect(res.isError).toBe(true);
			expect(res.details).toEqual({ error: "no_interactive_client" });
			expect(res.content[0].text).toContain("no interactive Rex app client is attached");
			expect(res.content[0].text).toContain("allowDetached: true");
			expect(h.asked).toHaveLength(1);
			expect(h.asked[0]?.sessionId).toBe("session:s1");
			expect(h.asked[0]?.options?.force).toBe(true);
			expect(h.spawns()).toEqual([]);
			expect(h.registry.list()).toEqual([]);
		});

		test("a session with no clients at all counts as detached", async () => {
			const h = harness(classifySessionClients([]));
			const res = await h.tool.execute("h1", handoff, undefined, undefined, ctx);
			expect(res.details).toEqual({ error: "no_interactive_client" });
		});

		test("allowDetached: true skips the check entirely and hands off", async () => {
			const h = harness(detached);
			const res = await h.tool.execute("h1", { ...handoff, allowDetached: true }, undefined, undefined, ctx);

			expect(res.isError).toBeFalsy();
			expect(res.details).toMatchObject({ action: "handoff", outcome: "exited" });
			expect(h.asked).toEqual([]);
			expect(h.spawns()).toHaveLength(1);
		});

		test("an explicit allowDetached: false still checks", async () => {
			const h = harness(detached);
			const res = await h.tool.execute("h1", { ...handoff, allowDetached: false }, undefined, undefined, ctx);
			expect(res.details).toEqual({ error: "no_interactive_client" });
			expect(h.asked).toHaveLength(1);
		});

		test("an attached interactive app, mobile or desktop, lets the handoff through", async () => {
			for (const summary of [desktop, mobileOnly, mixed]) {
				const h = harness(summary);
				const res = await h.tool.execute("h1", handoff, undefined, undefined, ctx);
				expect(res.isError).toBeFalsy();
				expect(h.asked[0]?.options?.force).toBe(true);
				expect(h.spawns()).toHaveLength(1);
			}
		});

		test("clients that cannot be determined fail open, as does a tool without the hook", async () => {
			const unknown = harness(null);
			const res = await unknown.tool.execute("h1", handoff, undefined, undefined, ctx);
			expect(res.isError).toBeFalsy();
			expect(unknown.spawns()).toHaveLength(1);

			const hookless = harness(detached, { withHook: false });
			const res2 = await hookless.tool.execute("h2", handoff, undefined, undefined, ctx);
			expect(res2.isError).toBeFalsy();
			expect(hookless.spawns()).toHaveLength(1);
		});

		test("aborting during the check reports an abort and spawns nothing", async () => {
			const controller = new AbortController();
			const h = harness(async () => {
				controller.abort();
				return detached;
			});
			const res = await h.tool.execute("h1", handoff, controller.signal, undefined, ctx);
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toBe("rex_pane handoff aborted.");
			expect(res.details).toBeUndefined();
			expect(h.spawns()).toEqual([]);
		});

		test("a non-boolean allowDetached is refused before anything is asked or spawned", async () => {
			const h = harness(detached);
			const res = await h.tool.execute(
				"h1",
				{ ...handoff, allowDetached: "yes" } as unknown as Parameters<typeof h.tool.execute>[1],
				undefined,
				undefined,
				ctx,
			);
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toBe("handoff allowDetached must be a boolean.");
			expect(h.asked).toEqual([]);
			expect(h.proc.calls).toEqual([]);
		});
	});

	describe("allowDetached on other actions", () => {
		test("is rejected wherever it does not apply, but accepted as its false default", async () => {
			const h = harness(desktop);
			const requests: Array<Record<string, unknown>> = [
				{ action: "spawn", command: ["htop"] },
				{ action: "worker", prompt: "fix it" },
				{ action: "list" },
				{ action: "read", target: "block:01a2-new001" },
				{ action: "send", target: "block:01a2-new001", text: "x" },
				{ action: "close", target: "block:01a2-new001" },
				{ action: "wait", target: "block:01a2-new001" },
				{ action: "agents" },
			];
			for (const request of requests) {
				const res = await h.tool.execute("a", {
					...request,
					allowDetached: true,
				} as unknown as Parameters<typeof h.tool.execute>[1]);
				expect({ action: request.action, error: res.isError, text: res.content[0].text }).toEqual({
					action: request.action,
					error: true,
					text: `${String(request.action)} does not accept allowDetached; it applies only to handoff.`,
				});
			}
			expect(h.proc.calls).toEqual([]);

			const accepted = await h.tool.execute("a", { action: "spawn", command: ["htop"], allowDetached: false });
			expect(accepted.isError).toBeFalsy();
		});

		test("is documented in the tool schema for handoff", () => {
			const { tool } = harness(desktop);
			const props = tool.parameters.properties as Record<string, { type?: string; description?: string }>;
			expect(props.allowDetached?.type).toBe("boolean");
			expect(props.allowDetached?.description).toContain("handoff");
		});
	});
});

describe("rex_pane agents with child status records", () => {
	test("details.agents carries children and rootless, and leaves both out for a root-only pane", async () => {
		const block = (id: string, label: string) => ({
			block_id: id,
			label,
			creator_name: REX_TERMINAL_CREATOR,
			flavor: "com.superlogical.terminal.shell",
			placement: "placed",
		});
		const records: Record<string, unknown[]> = {
			"block:01a2-rooted1": [
				{ id: "", state: "working", app: "omp", title: "Root" },
				{ id: "c1", state: "blocked", app: "claude", title: "Sub task" },
			],
			"block:01a2-rootls1": [{ id: "c9", state: "working", app: "claude", title: "Orphan child" }],
			"block:01a2-plain01": [{ id: "", state: "working", app: "omp", title: "Plain" }],
		};
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								block("block:self", "self"),
								block("block:01a2-rooted1", "rooted"),
								block("block:01a2-rootls1", "rootless"),
								block("block:01a2-plain01", "plain"),
							],
						}),
					};
				}
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					const payload = JSON.parse(args[3] ?? "{}");
					return { ok: true, stdout: JSON.stringify({ records: records[payload.block_id] ?? [] }) };
				}
				return { ok: true, stdout: "" };
			},
		});
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry: createPaneRegistry("block:self"),
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		const res = await tool.execute("ag", { action: "agents" });

		expect(res.isError).toBeFalsy();
		const agents = res.details?.agents as Array<Record<string, any>>;
		const byLabel = new Map(agents.map((a) => [a.label as string, a]));
		expect(byLabel.get("rooted")?.children).toMatchObject([{ id: "c1", state: "blocked", app: "claude" }]);
		expect(byLabel.get("rooted")).not.toHaveProperty("rootless");
		expect(byLabel.get("rootless")?.children).toMatchObject([{ id: "c9", state: "working" }]);
		expect(byLabel.get("rootless")?.rootless).toBe(true);
		expect(byLabel.get("plain")).not.toHaveProperty("children");
		expect(byLabel.get("plain")).not.toHaveProperty("rootless");
	});
});

const LAYOUT_PEER = "block:01a2-gpu003";
const LAYOUT_OTHER_SESSION = "block:01a2-gpu004";
const LAYOUT_OTHER_HOST = "block:01a2-box001";
const LAYOUT_UNTRACKED = "block:01a2-unt001";

type LayoutToolParams = Parameters<RexPaneToolDefinition["execute"]>[1];

interface LayoutApiCall {
	/** The host `-S` routed the call to; undefined for the local server. */
	readonly host: string | undefined;
	readonly method: string;
	readonly payload: Record<string, unknown>;
}

/**
 * The tool over an in-memory Rex that records `session.*` API calls. Tracked: two local owned panes
 * (alpha, beta), a local watched pane (logs), and remote panes on gpu-box (gpu-job and gpu-peer in
 * session:r1, gpu-far in session:r2) and on other-box (far-box).
 */
function createLayoutHarness(options: { readonly failMethod?: string } = {}) {
	const apiCalls: LayoutApiCall[] = [];
	let changed = 0;
	let sessionLookups = 0;
	const proc = createMemoryRexProcessAdapter({
		exec: (_bin, args) => {
			const host = args[0] === "-S" ? args[1] : undefined;
			const rest = host !== undefined ? args.slice(2) : args;
			if (rest[0] === "api" && rest[1] === "call") {
				const method = rest[2] ?? "";
				const payload = JSON.parse(rest[3] ?? "{}") as Record<string, unknown>;
				apiCalls.push({ host, method, payload });
				if (method === options.failMethod) return { ok: false, error: "rex exploded" };
				if (method === "session.zoom_block") {
					return { ok: true, stdout: JSON.stringify({ block_id: payload.block_id, zoomed: payload.zoom ?? true }) };
				}
				if (method === "session.float_block") {
					return { ok: true, stdout: JSON.stringify({ layer_id: "layer:1", revision: 2 }) };
				}
				return { ok: true, stdout: JSON.stringify({ revision: 2 }) };
			}
			return { ok: true, stdout: "" };
		},
	});
	const registry = createPaneRegistry("block:self");
	registry.addOwned({ blockId: ALPHA, label: "alpha", placement: "split-right", createdAt: 1 });
	registry.addOwned({ blockId: BETA, label: "beta", placement: "split-below", createdAt: 2 });
	registry.upsertWatched({ blockId: WATCHED, label: "logs", writable: false, createdAt: 3 });
	registry.addOwned({
		blockId: GPU_JOB,
		label: "gpu-job",
		placement: "window",
		host: "gpu-box",
		sessionId: "session:r1",
		createdAt: 4,
	});
	registry.addOwned({
		blockId: LAYOUT_PEER,
		label: "gpu-peer",
		placement: "window",
		host: "gpu-box",
		sessionId: "session:r1",
		createdAt: 5,
	});
	registry.addOwned({
		blockId: LAYOUT_OTHER_SESSION,
		label: "gpu-far",
		placement: "window",
		host: "gpu-box",
		sessionId: "session:r2",
		createdAt: 6,
	});
	registry.addOwned({
		blockId: LAYOUT_OTHER_HOST,
		label: "far-box",
		placement: "window",
		host: "other-box",
		sessionId: "session:r9",
		createdAt: 7,
	});
	const tool = createRexPaneTool({
		rex: createRexClient({ processPort: proc }),
		registry,
		config: DEFAULT_CONFIG,
		rexBlock: "block:self",
		subscribeBlockEvents: noEventTap,
		recordProbedStatus: noProbeSink,
		resolveSessionId: async () => {
			sessionLookups++;
			return "session:s1";
		},
		onRegistryChanged: () => {
			changed++;
		},
	});
	return {
		tool,
		registry,
		proc,
		apiCalls,
		changed: () => changed,
		sessionLookups: () => sessionLookups,
		run: (params: Record<string, unknown>, ctx?: { readonly cwd?: string }) =>
			tool.execute("layout", { action: "layout", ...params } as unknown as LayoutToolParams, undefined, undefined, ctx),
	};
}

type LayoutHarness = ReturnType<typeof createLayoutHarness>;

async function expectLayoutError(h: LayoutHarness, params: Record<string, unknown>, message: string | RegExp) {
	const callsBefore = h.apiCalls.length;
	const res = await h.run(params);
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toMatch(message);
	expect(h.apiCalls.length).toBe(callsBefore);
	return res;
}

describe("rex_pane layout: parameter validation", () => {
	test("requires a known op", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, {}, /requires op.*zoom.*presets/);
		await expectLayoutError(h, { op: "explode" }, /requires op/);
		await expectLayoutError(h, { op: 3 }, /requires op/);
	});

	test("layout-only parameters are rejected on every other action", async () => {
		const h = createLayoutHarness();
		for (const [key, value] of [
			["op", "zoom"],
			["anchor", "alpha"],
			["direction", "horizontal"],
			["side", "after"],
			["zoom", true],
		] as const) {
			const res = await h.tool.execute("c", { action: "list", [key]: value } as unknown as LayoutToolParams);
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toContain(`list does not accept ${key}`);
			expect(res.content[0].text).toContain("only to layout");
		}
		const res = await h.tool.execute("c", {
			action: "read",
			target: "alpha",
			op: "zoom",
			zoom: false,
		} as unknown as LayoutToolParams);
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("read does not accept op, zoom");
	});

	test("host and session are rejected: tracked panes route to their own host", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "zoom", host: "gpu-box" }, /layout does not accept host/);
		await expectLayoutError(h, { op: "presets", session: "main" }, /layout does not accept session/);
	});

	test("parameters of another op are rejected instead of silently ignored", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "zoom", target: "alpha", anchor: "beta" }, /zoom does not accept anchor/);
		await expectLayoutError(h, { op: "zoom", ratio: 50 }, /zoom does not accept ratio/);
		await expectLayoutError(h, { op: "float", target: "alpha", zoom: true }, /float does not accept zoom/);
		await expectLayoutError(h, { op: "float", target: "alpha", direction: "vertical" }, /float does not accept direction/);
		await expectLayoutError(
			h,
			{ op: "resize", target: "alpha", anchor: "beta", direction: "horizontal", ratio: 40, side: "after" },
			/resize does not accept side/,
		);
		await expectLayoutError(h, { op: "swap", target: "alpha", anchor: "beta", ratio: 40 }, /swap does not accept ratio/);
		await expectLayoutError(h, { op: "swap", target: "alpha", anchor: "beta", side: "after" }, /swap does not accept side/);
		await expectLayoutError(h, { op: "park", target: "alpha", anchor: "beta" }, /park does not accept anchor/);
		await expectLayoutError(h, { op: "dock", target: "alpha", zoom: true }, /dock does not accept zoom/);
		await expectLayoutError(h, { op: "move", target: "alpha", anchor: "beta", zoom: false }, /move does not accept zoom/);
	});

	test("typed parameters are validated", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "zoom", zoom: "yes" }, /zoom must be a boolean/);
		await expectLayoutError(
			h,
			{ op: "dock", target: "alpha", direction: "diagonal" },
			/direction must be one of: horizontal, vertical/,
		);
		await expectLayoutError(h, { op: "dock", target: "alpha", side: "middle" }, /side must be one of: before, after/);
		await expectLayoutError(h, { op: "dock", target: "alpha", ratio: "half" }, /ratio must be a finite number/);
		await expectLayoutError(h, { op: "dock", target: "alpha", ratio: Number.NaN }, /ratio must be a finite number/);
		await expectLayoutError(h, { op: "float", target: 7 }, /target/);
		await expectLayoutError(h, { op: "float", target: "  " }, /target/);
		await expectLayoutError(h, { op: "float" }, /requires target/);
		await expectLayoutError(h, { op: "swap", target: "alpha", anchor: 3 }, /anchor/);
	});

	test("a Rex client without the layout methods reports it instead of throwing", async () => {
		const h = createLayoutHarness();
		const bare = createRexPaneTool({
			rex: {} as never,
			registry: h.registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});
		const res = await bare.execute("c", { action: "layout", op: "zoom" } as unknown as LayoutToolParams);
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toMatch(/does not support layout zoom/);
	});
});

describe("rex_pane layout: target resolution", () => {
	test("self works by name in any case and by REX_BLOCK, in the local session", async () => {
		const h = createLayoutHarness();
		for (const self of ["self", "SELF", " Self ", "block:self"]) {
			const res = await h.run({ op: "zoom", target: self });
			expect(res.isError).toBeFalsy();
		}
		expect(h.apiCalls).toHaveLength(4);
		expect(h.apiCalls.every((c) => c.host === undefined && c.payload.block_id === "block:self")).toBe(true);
		expect(h.apiCalls.every((c) => c.payload.session_id === "session:s1")).toBe(true);
	});

	test("an untracked sibling pane is never manipulated, by any op", async () => {
		const h = createLayoutHarness();
		for (const params of [
			{ op: "zoom", target: LAYOUT_UNTRACKED },
			{ op: "float", target: LAYOUT_UNTRACKED },
			{ op: "dock", target: LAYOUT_UNTRACKED },
			{ op: "park", target: LAYOUT_UNTRACKED },
			{ op: "move", target: "alpha", anchor: LAYOUT_UNTRACKED },
			{ op: "swap", target: LAYOUT_UNTRACKED, anchor: "alpha" },
			{ op: "resize", target: "alpha", anchor: LAYOUT_UNTRACKED, direction: "horizontal", ratio: 50 },
		]) {
			await expectLayoutError(h, params, /not tracked/);
		}
	});

	test("tracked panes resolve by label, full block ID, and short ID, owned or watched", async () => {
		const h = createLayoutHarness();
		for (const target of ["alpha", ALPHA, "alp001", "logs"]) {
			const res = await h.run({ op: "float", target });
			expect(res.isError).toBeFalsy();
		}
		expect(h.apiCalls.map((c) => c.payload.block_id)).toEqual([ALPHA, ALPHA, ALPHA, WATCHED]);
	});

	test("a remote pane without a recorded session is refused", async () => {
		const h = createLayoutHarness();
		h.registry.upsertWatched({ blockId: "block:01a2-nos001", label: "nosession", writable: false, createdAt: 9, host: "gpu-box" });
		const res = await h.run({ op: "float", target: "nosession" });
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toMatch(/nosession.*no recorded Rex session|no recorded Rex session.*nosession/);
		expect(h.apiCalls).toHaveLength(0);
	});

	test("a local session that cannot be resolved fails local ops but not remote ones", async () => {
		const h = createLayoutHarness();
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: h.proc }),
			registry: h.registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
			resolveSessionId: async () => null,
			onRegistryChanged: () => {},
		});
		const local = await tool.execute("c", { action: "layout", op: "float", target: "alpha" } as unknown as LayoutToolParams);
		expect(local.isError).toBe(true);
		expect(local.content[0].text).toContain("Unable to resolve current Rex session");
		const remote = await tool.execute("c", { action: "layout", op: "float", target: "gpu-job" } as unknown as LayoutToolParams);
		expect(remote.isError).toBeFalsy();
	});
});

describe("rex_pane layout zoom", () => {
	test("defaults to self and toggles when zoom is omitted", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "zoom" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{ host: undefined, method: "session.zoom_block", payload: { session_id: "session:s1", block_id: "block:self" } },
		]);
		expect(res.content[0].text).toMatch(/Zoomed/);
		expect(res.details).toMatchObject({ action: "layout", op: "zoom", blockId: "block:self", zoomed: true });
	});

	test("zoom true and false are passed through and reported", async () => {
		const h = createLayoutHarness();
		const on = await h.run({ op: "zoom", target: "alpha", zoom: true });
		expect(on.details).toMatchObject({ zoomed: true });
		const off = await h.run({ op: "zoom", target: "alpha", zoom: false });
		expect(off.details).toMatchObject({ zoomed: false });
		expect(off.content[0].text).toMatch(/Unzoomed/);
		expect(h.apiCalls.map((c) => c.payload)).toEqual([
			{ session_id: "session:s1", block_id: ALPHA, zoom: true },
			{ session_id: "session:s1", block_id: ALPHA, zoom: false },
		]);
	});

	test("a remote pane is zoomed through its host in its own session, without resolving the local session", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "zoom", target: "gpu-job" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{ host: "gpu-box", method: "session.zoom_block", payload: { session_id: "session:r1", block_id: GPU_JOB } },
		]);
		expect(h.sessionLookups()).toBe(0);
	});

	test("a Rex failure is reported as an error", async () => {
		const h = createLayoutHarness({ failMethod: "session.zoom_block" });
		const res = await h.run({ op: "zoom" });
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("rex exploded");
	});
});

describe("rex_pane layout resize", () => {
	test("resizes the target against the anchor with ratio as a fraction", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "resize", target: "alpha", anchor: "beta", direction: "vertical", ratio: 30 });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{
				host: undefined,
				method: "session.resize_pane",
				payload: {
					session_id: "session:s1",
					direction: "vertical",
					before_block_id: ALPHA,
					after_block_id: BETA,
					ratio: 0.3,
				},
			},
		]);
		expect(res.details).toMatchObject({ action: "layout", op: "resize", blockId: ALPHA, anchorBlockId: BETA, ratio: 30 });
	});

	test("ratio is clamped to 10..90", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "resize", target: "alpha", anchor: "beta", direction: "horizontal", ratio: 5 });
		await h.run({ op: "resize", target: "alpha", anchor: "beta", direction: "horizontal", ratio: 400 });
		expect(h.apiCalls.map((c) => c.payload.ratio)).toEqual([0.1, 0.9]);
	});

	test("self can be either side", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "resize", target: "self", anchor: "alpha", direction: "horizontal", ratio: 50 });
		await h.run({ op: "resize", target: "alpha", anchor: "self", direction: "horizontal", ratio: 50 });
		expect(h.apiCalls.map((c) => [c.payload.before_block_id, c.payload.after_block_id])).toEqual([
			["block:self", ALPHA],
			[ALPHA, "block:self"],
		]);
	});

	test("two remote panes of one session resize through their host", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "resize", target: "gpu-job", anchor: "gpu-peer", direction: "horizontal", ratio: 60 });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toMatchObject([
			{ host: "gpu-box", payload: { session_id: "session:r1", before_block_id: GPU_JOB, after_block_id: LAYOUT_PEER } },
		]);
		expect(h.sessionLookups()).toBe(0);
	});

	test("requires target, anchor, direction, and ratio", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "resize", anchor: "beta", direction: "horizontal", ratio: 50 }, /requires target/);
		await expectLayoutError(h, { op: "resize", target: "alpha", direction: "horizontal", ratio: 50 }, /requires anchor/);
		await expectLayoutError(h, { op: "resize", target: "alpha", anchor: "beta", ratio: 50 }, /requires direction/);
		await expectLayoutError(h, { op: "resize", target: "alpha", anchor: "beta", direction: "horizontal" }, /requires ratio/);
	});

	test("panes on different hosts or in different sessions, or the same pane twice, are refused", async () => {
		const h = createLayoutHarness();
		const base = { op: "resize", direction: "horizontal", ratio: 50 };
		await expectLayoutError(h, { ...base, target: "alpha", anchor: "gpu-job" }, /same Rex host and session/);
		await expectLayoutError(h, { ...base, target: "gpu-job", anchor: "far-box" }, /same Rex host and session/);
		await expectLayoutError(h, { ...base, target: "gpu-job", anchor: "gpu-far" }, /same Rex host and session/);
		await expectLayoutError(h, { ...base, target: "self", anchor: "gpu-job" }, /same Rex host and session/);
		await expectLayoutError(h, { ...base, target: "alpha", anchor: "alpha" }, /different panes/);
		await expectLayoutError(h, { ...base, target: "alpha", anchor: ALPHA }, /different panes/);
		await expectLayoutError(h, { ...base, target: "self", anchor: "block:self" }, /different panes/);
	});
});

describe("rex_pane layout float", () => {
	test("floats a tracked pane or self", async () => {
		const h = createLayoutHarness();
		const own = await h.run({ op: "float", target: "self" });
		const tracked = await h.run({ op: "float", target: "alpha" });
		expect(own.isError).toBeFalsy();
		expect(tracked.isError).toBeFalsy();
		expect(h.apiCalls).toMatchObject([
			{ method: "session.float_block", payload: { session_id: "session:s1", block_id: "block:self" } },
			{ method: "session.float_block", payload: { session_id: "session:s1", block_id: ALPHA } },
		]);
		expect(tracked.details).toMatchObject({ action: "layout", op: "float", blockId: ALPHA });
	});

	test("a remote pane floats through its host", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "float", target: "gpu-job" });
		expect(h.apiCalls).toMatchObject([
			{ host: "gpu-box", method: "session.float_block", payload: { session_id: "session:r1", block_id: GPU_JOB } },
		]);
	});

	test("floating a parked pane unparks it and tells the registry owner", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "park", target: "alpha" });
		const changedAfterPark = h.changed();
		await h.run({ op: "float", target: "alpha" });
		expect(h.registry.get(ALPHA)?.parked).toBeUndefined();
		expect(h.changed()).toBe(changedAfterPark + 1);
	});

	test("floating an unparked pane, and self, leaves the registry untouched", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "float", target: "alpha" });
		await h.run({ op: "float", target: "self" });
		expect(h.changed()).toBe(0);
	});

	test("a Rex failure keeps the pane parked", async () => {
		const h = createLayoutHarness({ failMethod: "session.float_block" });
		await h.run({ op: "park", target: "alpha" });
		const res = await h.run({ op: "float", target: "alpha" });
		expect(res.isError).toBe(true);
		expect(h.registry.get(ALPHA)?.parked).toBe(true);
	});
});

describe("rex_pane layout dock and move", () => {
	test("dock of a local pane anchors to self with horizontal, after, 50% by default", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "dock", target: "alpha" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{
				host: undefined,
				method: "session.move_block",
				payload: {
					session_id: "session:s1",
					block_id: ALPHA,
					anchor_block_id: "block:self",
					direction: "horizontal",
					side: "after",
					ratio: 0.5,
				},
			},
		]);
		expect(res.details).toMatchObject({
			action: "layout",
			op: "dock",
			blockId: ALPHA,
			anchorBlockId: "block:self",
			direction: "horizontal",
			side: "after",
			ratio: 50,
		});
	});

	test("dock accepts an explicit anchor, direction, side, and ratio", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "dock", target: "alpha", anchor: "beta", direction: "vertical", side: "before", ratio: 25 });
		expect(h.apiCalls[0].payload).toEqual({
			session_id: "session:s1",
			block_id: ALPHA,
			anchor_block_id: BETA,
			direction: "vertical",
			side: "before",
			ratio: 0.25,
		});
		expect(res.details).toMatchObject({
			action: "layout",
			op: "dock",
			blockId: ALPHA,
			anchorBlockId: BETA,
			direction: "vertical",
			side: "before",
			ratio: 25,
		});
	});

	test("dock of self needs an anchor, as self cannot dock to itself", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "dock", target: "self" }, /different panes/);
		const res = await h.run({ op: "dock", target: "self", anchor: "alpha" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls[0].payload).toMatchObject({ block_id: "block:self", anchor_block_id: ALPHA });
	});

	test("dock of a remote pane requires an anchor, which must be in the same host and session", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "dock", target: "gpu-job" }, /remote.*requires anchor|requires anchor.*remote/);
		await expectLayoutError(h, { op: "dock", target: "gpu-job", anchor: "self" }, /same Rex host and session/);
		await expectLayoutError(h, { op: "dock", target: "gpu-job", anchor: "gpu-far" }, /same Rex host and session/);
		const res = await h.run({ op: "dock", target: "gpu-job", anchor: "gpu-peer", side: "before" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{
				host: "gpu-box",
				method: "session.move_block",
				payload: {
					session_id: "session:r1",
					block_id: GPU_JOB,
					anchor_block_id: LAYOUT_PEER,
					direction: "horizontal",
					side: "before",
					ratio: 0.5,
				},
			},
		]);
	});

	test("dock unparks a parked pane and notifies once; docking an unparked pane does not notify", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "park", target: "alpha" });
		expect(h.registry.get(ALPHA)?.parked).toBe(true);
		const changedAfterPark = h.changed();
		await h.run({ op: "dock", target: "alpha" });
		expect(h.registry.get(ALPHA)?.parked).toBeUndefined();
		expect(h.changed()).toBe(changedAfterPark + 1);
		await h.run({ op: "dock", target: "alpha" });
		expect(h.changed()).toBe(changedAfterPark + 1);
	});

	test("dock unparks a remote pane in its own host's registry scope", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "park", target: "gpu-job" });
		expect(h.registry.get(GPU_JOB, { host: "gpu-box" })?.parked).toBe(true);
		await h.run({ op: "dock", target: "gpu-job", anchor: "gpu-peer" });
		expect(h.registry.get(GPU_JOB, { host: "gpu-box" })?.parked).toBeUndefined();
	});

	test("a failed dock keeps the pane parked", async () => {
		const h = createLayoutHarness({ failMethod: "session.move_block" });
		await h.run({ op: "park", target: "alpha" });
		const res = await h.run({ op: "dock", target: "alpha" });
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("rex exploded");
		expect(h.registry.get(ALPHA)?.parked).toBe(true);
	});

	test("move needs a target and anchor, and sends direction, side, and ratio", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "move", target: "alpha" }, /requires anchor/);
		await expectLayoutError(h, { op: "move", anchor: "alpha" }, /requires target/);
		const res = await h.run({ op: "move", target: "alpha", anchor: "beta", direction: "vertical", ratio: 70 });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{
				host: undefined,
				method: "session.move_block",
				payload: {
					session_id: "session:s1",
					block_id: ALPHA,
					anchor_block_id: BETA,
					direction: "vertical",
					side: "after",
					ratio: 0.7,
				},
			},
		]);
		expect(res.details).toMatchObject({
			action: "layout",
			op: "move",
			blockId: ALPHA,
			anchorBlockId: BETA,
			direction: "vertical",
			side: "after",
			ratio: 70,
		});
	});

	test("move refuses cross-host, cross-session, and same-pane pairs", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "move", target: "alpha", anchor: "gpu-job" }, /same Rex host and session/);
		await expectLayoutError(h, { op: "move", target: "gpu-job", anchor: "gpu-far" }, /same Rex host and session/);
		await expectLayoutError(h, { op: "move", target: "gpu-job", anchor: "far-box" }, /same Rex host and session/);
		await expectLayoutError(h, { op: "move", target: "alpha", anchor: "alpha" }, /different panes/);
	});

	test("move can relocate self next to a tracked pane, and unparks a tracked target", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "move", target: "self", anchor: "alpha" });
		expect(h.apiCalls[0].payload).toMatchObject({ block_id: "block:self", anchor_block_id: ALPHA });
		expect(h.changed()).toBe(0);

		await h.run({ op: "park", target: "alpha" });
		await h.run({ op: "move", target: "alpha", anchor: "beta" });
		expect(h.registry.get(ALPHA)?.parked).toBeUndefined();
	});
});

describe("rex_pane layout swap", () => {
	test("swaps two panes of the same session", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "swap", target: "alpha", anchor: "self" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{
				host: undefined,
				method: "session.swap_blocks",
				payload: { session_id: "session:s1", block_id: ALPHA, other_block_id: "block:self" },
			},
		]);
		expect(res.details).toMatchObject({ action: "layout", op: "swap", blockId: ALPHA, anchorBlockId: "block:self" });
	});

	test("swaps remote panes through their host", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "swap", target: "gpu-job", anchor: "gpu-peer" });
		expect(h.apiCalls).toMatchObject([
			{ host: "gpu-box", method: "session.swap_blocks", payload: { session_id: "session:r1", block_id: GPU_JOB, other_block_id: LAYOUT_PEER } },
		]);
	});

	test("requires both panes and refuses mismatched or identical pairs", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "swap", target: "alpha" }, /requires anchor/);
		await expectLayoutError(h, { op: "swap", target: "alpha", anchor: "gpu-job" }, /same Rex host and session/);
		await expectLayoutError(h, { op: "swap", target: "gpu-job", anchor: "gpu-far" }, /same Rex host and session/);
		await expectLayoutError(h, { op: "swap", target: "gpu-job", anchor: "gpu-job" }, /different panes/);
		await expectLayoutError(h, { op: "swap", target: "self", anchor: "self" }, /different panes/);
	});
});

describe("rex_pane layout park", () => {
	test("detaches a tracked pane and marks it parked, visible in list", async () => {
		const h = createLayoutHarness();
		const res = await h.run({ op: "park", target: "alpha" });
		expect(res.isError).toBeFalsy();
		expect(h.apiCalls).toEqual([
			{ host: undefined, method: "session.detach_block", payload: { session_id: "session:s1", block_id: ALPHA } },
		]);
		expect(h.registry.get(ALPHA)?.parked).toBe(true);
		expect(h.changed()).toBe(1);
		expect(res.details).toMatchObject({ action: "layout", op: "park", blockId: ALPHA });

		const listed = await h.tool.execute("c", { action: "list" } as unknown as LayoutToolParams);
		expect(listed.content[0].text).toMatch(/alpha.*, parked/);
	});

	test("refuses to park the current OMP pane, however it is named", async () => {
		const h = createLayoutHarness();
		for (const target of ["self", "Self", "block:self"]) {
			await expectLayoutError(h, { op: "park", target }, /Cannot park the current OMP pane/);
		}
		expect(h.changed()).toBe(0);
	});

	test("parks a remote pane through its host, marked in that host's scope", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "park", target: "gpu-job" });
		expect(h.apiCalls).toEqual([
			{ host: "gpu-box", method: "session.detach_block", payload: { session_id: "session:r1", block_id: GPU_JOB } },
		]);
		expect(h.registry.get(GPU_JOB, { host: "gpu-box" })?.parked).toBe(true);
		expect(h.registry.get(ALPHA)?.parked).toBeUndefined();
	});

	test("parking an already parked pane does not notify again; a Rex failure parks nothing", async () => {
		const h = createLayoutHarness();
		await h.run({ op: "park", target: "alpha" });
		await h.run({ op: "park", target: "alpha" });
		expect(h.changed()).toBe(1);

		const failing = createLayoutHarness({ failMethod: "session.detach_block" });
		const res = await failing.run({ op: "park", target: "beta" });
		expect(res.isError).toBe(true);
		expect(failing.registry.get(BETA)?.parked).toBeUndefined();
		expect(failing.changed()).toBe(0);
	});

	test("requires a target", async () => {
		const h = createLayoutHarness();
		await expectLayoutError(h, { op: "park" }, /requires target/);
	});
});

describe("rex_pane layout presets", () => {
	function withProject<T>(files: Record<string, string>, run: (dir: string) => Promise<T>): Promise<T> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-layout-"));
		for (const [rel, content] of Object.entries(files)) {
			const file = path.join(dir, rel);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, content);
		}
		return run(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
	}

	const PRESET_FILE = JSON.stringify({
		version: 1,
		presets: {
			dev: {
				description: "API and web",
				layout: {
					split: {
						direction: "horizontal",
						before: { pane: { label: "api", command: ["bun", "run", "api"], ready: { port: 3000 } } },
						after: { pane: { label: "web", command: ["bun", "run", "web"] } },
					},
				},
			},
			solo: { layout: { pane: { label: "shell" } } },
		},
	});

	test("lists the project's presets without running anything", async () => {
		await withProject({ ".omp/omp-rex.json": PRESET_FILE }, async (dir) => {
			const h = createLayoutHarness();
			const res = await h.run({ op: "presets" }, { cwd: dir });
			expect(res.isError).toBeFalsy();
			const text = res.content[0].text;
			expect(text).toContain("dev (2 panes: api, web; 1 ready check) — API and web");
			expect(text).toContain("solo (1 pane: shell)");
			expect(text).toContain("/rex layout <name>");
			expect(res.details).toEqual({
				action: "layout",
				op: "presets",
				found: true,
				presets: [
					{ name: "dev", description: "API and web", paneCount: 2, paneLabels: ["api", "web"], readyCount: 1 },
					{ name: "solo", description: undefined, paneCount: 1, paneLabels: ["shell"], readyCount: 0 },
				],
			});
			expect(h.proc.calls).toHaveLength(0);
			expect(h.sessionLookups()).toBe(0);
		});
	});

	test("a project without a presets file has none, which is not an error", async () => {
		await withProject({}, async (dir) => {
			const h = createLayoutHarness();
			const res = await h.run({ op: "presets" }, { cwd: dir });
			expect(res.isError).toBeFalsy();
			expect(res.content[0].text).toContain("No project layout presets found");
			expect(res.content[0].text).toContain(path.join(dir, ".omp", "omp-rex.json"));
			expect(res.details).toEqual({ action: "layout", op: "presets", found: false, presets: [] });
		});
	});

	test("a presets file defining no presets is reported as none, found", async () => {
		await withProject({ ".omp/omp-rex.json": JSON.stringify({ version: 1, presets: {} }) }, async (dir) => {
			const h = createLayoutHarness();
			const res = await h.run({ op: "presets" }, { cwd: dir });
			expect(res.isError).toBeFalsy();
			expect(res.content[0].text).toContain("No project layout presets found");
			expect(res.details).toEqual({ action: "layout", op: "presets", found: true, presets: [] });
		});
	});

	test("an invalid presets file is an error naming the file and the broken rule", async () => {
		await withProject({ ".omp/omp-rex.json": "{ not json" }, async (dir) => {
			const h = createLayoutHarness();
			const res = await h.run({ op: "presets" }, { cwd: dir });
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toContain(path.join(dir, ".omp", "omp-rex.json"));
		});
		const bad = JSON.stringify({ version: 1, presets: { dev: { layout: { pane: { label: "x", shell: "zsh" } } } } });
		await withProject({ ".omp/omp-rex.json": bad }, async (dir) => {
			const h = createLayoutHarness();
			const res = await h.run({ op: "presets" }, { cwd: dir });
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toContain("shell must be");
		});
	});

	test("rejects every pane-targeting parameter", async () => {
		const h = createLayoutHarness();
		for (const extra of [
			{ target: "alpha" },
			{ anchor: "beta" },
			{ direction: "horizontal" },
			{ side: "after" },
			{ ratio: 50 },
			{ zoom: true },
		]) {
			const [key] = Object.keys(extra);
			await expectLayoutError(h, { op: "presets", ...extra }, new RegExp(`presets does not accept ${key}`));
		}
	});
});

describe("rex_pane Phase 7 terminal safety and introspection (send guard, inspect, reset, clipboard)", () => {
	function makeToolWithState(opts: {
		inputMode?: ProcessExecResult;
		modes?: ProcessExecResult;
		reset?: ProcessExecResult;
		clipboard?: ProcessExecResult;
		capture?: ProcessExecResult;
	} = {}) {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				const method = args[0] === "-S" ? args[4] : args[2];
				const cmd = args[0] === "-S" ? args[2] : args[0];
				if (cmd === "api" && method === "com.superlogical.terminal.input_mode") {
					return (
						opts.inputMode ?? {
							ok: true,
							stdout: JSON.stringify({ canonical: true, echo: true, signals: true }),
						}
					);
				}
				if (cmd === "api" && method === "com.superlogical.terminal.modes") {
					return (
						opts.modes ?? {
							ok: true,
							stdout: JSON.stringify({ screen: "primary", modes: [] }),
						}
					);
				}
				if (cmd === "api" && method === "com.superlogical.terminal.reset") {
					return opts.reset ?? { ok: true, stdout: "{}" };
				}
				if (cmd === "api" && method === "com.superlogical.terminal.clipboard_read") {
					return (
						opts.clipboard ?? {
							ok: true,
							stdout: JSON.stringify({ id: 3, data: "copied text", total: 11, eof: true }),
						}
					);
				}
				if (cmd === "api" && method === "com.superlogical.terminal.program_status") {
					return {
						ok: true,
						stdout: JSON.stringify({ records: [{ state: "working", app: "sudo", title: "Auth" }] }),
					};
				}
				if (cmd === "block" && (args[1] === "call" || args[3] === "call")) {
					const subMethod = args[args.length - 1];
					if (subMethod === "process") {
						return {
							ok: true,
							stdout: JSON.stringify({ foreground: { pid: 99, name: "sudo", cwd: "/repo" } }),
						};
					}
					if (subMethod === "ports") {
						return { ok: true, stdout: JSON.stringify({ ports: [] }) };
					}
				}
				if (cmd === "capture") {
					return opts.capture ?? { ok: true, stdout: "line 1\nline 2\n" };
				}
				if (cmd === "send" || cmd === "send-key") {
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-own1",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		registry.upsertWatched({
			blockId: "block:01a2-ro1",
			label: "logs",
			writable: false,
			createdAt: 2,
		});
		registry.upsertWatched({
			blockId: "block:01a2-rw1",
			label: "shell",
			writable: true,
			createdAt: 3,
		});
		registry.addOwned({
			blockId: "block:01a2-rem1",
			label: "gpu-job",
			host: "studio",
			sessionId: "session:rs1",
			placement: "window",
			createdAt: 4,
		});

		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
		});
		return { tool, proc, registry };
	}

	test("send blocks text on cooked no-echo password prompt, allows keys, allows override, and warns on alt_screen", async () => {
		const { tool, proc } = makeToolWithState({
			inputMode: {
				ok: true,
				stdout: JSON.stringify({ canonical: true, echo: false, signals: true }),
			},
		});

		const blocked = await tool.execute("1", { action: "send", target: "dev", text: "secret\n" });
		expect(blocked.isError).toBe(true);
		expect(blocked.content[0]!.text).toContain("echo disabled in canonical mode");
		expect(blocked.details).toMatchObject({ reason: "password_prompt" });
		expect(proc.calls.some((c) => c.args[0] === "send")).toBe(false);

		// Keys-only (e.g. ctrl+c) is allowed even during password prompt
		const cancel = await tool.execute("2", { action: "send", target: "dev", keys: ["ctrl+c"] });
		expect(cancel.isError).toBeFalsy();
		expect(proc.calls.some((c) => c.args[0] === "send-key")).toBe(true);

		// Explicit allowHiddenInput overrides password prompt guard
		const override = await tool.execute("3", {
			action: "send",
			target: "dev",
			text: "input\n",
			allowHiddenInput: true,
		});
		expect(override.isError).toBeFalsy();
		expect(proc.calls.some((c) => c.args[0] === "send")).toBe(true);

		// Raw-mode alternate screen TUI allows text and attaches advisory note
		const tui = makeToolWithState({
			inputMode: {
				ok: true,
				stdout: JSON.stringify({ canonical: false, echo: false, signals: false }),
			},
			modes: {
				ok: true,
				stdout: JSON.stringify({ screen: "alternate", modes: [] }),
			},
		});
		const tuiSend = await tui.tool.execute("4", { action: "send", target: "dev", text: "q" });
		expect(tuiSend.isError).toBeFalsy();
		expect(tuiSend.content[0]!.text).toContain("alternate-screen mode");
		expect(tuiSend.details).toMatchObject({ screen: "alternate" });
	});

	test("inspect returns refreshed metadata, inputMode, screen, and active modes without moving readCursor", async () => {
		const { tool, registry } = makeToolWithState({
			inputMode: {
				ok: true,
				stdout: JSON.stringify({ canonical: true, echo: false, signals: true }),
			},
			modes: {
				ok: true,
				stdout: JSON.stringify({
					screen: "alternate",
					modes: [
						{ name: "auto_wrap", number: 7, set: true, default: true },
						{ name: "bracketed_paste", number: 2004, set: true },
					],
				}),
			},
		});

		const res = await tool.execute("1", { action: "inspect", target: "dev" });
		expect(res.isError).toBeFalsy();
		expect(res.content[0]!.text).toContain("cwd: /repo");
		expect(res.content[0]!.text).toContain("[password prompt]");
		expect(res.content[0]!.text).toContain("screen: alternate");
		expect(res.content[0]!.text).toContain("active modes: bracketed_paste");
		expect(res.details).toMatchObject({
			action: "inspect",
			passwordPrompt: true,
			screen: "alternate",
			activeModes: ["bracketed_paste"],
		});
		expect(registry.get("block:01a2-own1")?.readCursor).toBeUndefined();

		// Remote pane inspect routes with -S studio
		const rem = await tool.execute("2", { action: "inspect", target: "gpu-job" });
		expect(rem.isError).toBeFalsy();
		expect(rem.details).toMatchObject({ host: "studio" });
	});

	test("reset clears screen/scrollback and readCursor on writable panes and refuses read-only watched panes", async () => {
		const { tool, registry } = makeToolWithState();

		// Establish a read cursor via read
		await tool.execute("1", { action: "read", target: "dev", includeMeta: false });
		expect(registry.get("block:01a2-own1")?.readCursor).toBeDefined();

		// Reset clears readCursor so next sinceLastRead starts fresh as baseline
		const reset = await tool.execute("2", { action: "reset", target: "dev" });
		expect(reset.isError).toBeFalsy();
		expect(reset.content[0]!.text).toContain("Reset terminal screen and scrollback");
		expect(registry.get("block:01a2-own1")?.readCursor).toBeUndefined();

		const after = await tool.execute("3", {
			action: "read",
			target: "dev",
			sinceLastRead: true,
			includeMeta: false,
		});
		expect(after.details).toMatchObject({ cursorKind: "first" });

		// Writable watched pane succeeds; read-only watched pane is refused
		expect((await tool.execute("4", { action: "reset", target: "shell" })).isError).toBeFalsy();
		const ro = await tool.execute("5", { action: "reset", target: "logs" });
		expect(ro.isError).toBe(true);
		expect(ro.content[0]!.text).toContain("read-only");
	});

	test("clipboard reads OSC 52 copies on readable panes, handles not_found, and rejects misplaced params", async () => {
		const { tool } = makeToolWithState();

		const clip = await tool.execute("1", {
			action: "clipboard",
			target: "logs",
			clipboardId: 3,
			offset: 0,
			maxBytes: 1024,
		});
		expect(clip.isError).toBeFalsy();
		expect(clip.content[0]!.text).toContain("Clipboard copy #3");
		expect(clip.content[0]!.text).toContain("copied text");
		expect(clip.details).toMatchObject({
			action: "clipboard",
			id: 3,
			total: 11,
			bytesRead: 11,
			eof: true,
			truncated: false,
		});

		// Clipboard not-found returns friendly error, while block-not-found stays a real failure
		const missing = makeToolWithState({
			clipboard: { ok: false, error: "not found: no clipboard write is stored" },
		});
		const missRes = await missing.tool.execute("2", { action: "clipboard", target: "dev" });
		expect(missRes.isError).toBe(true);
		expect(missRes.content[0]!.text).toContain("No recent clipboard copy");
		expect(missRes.details).toMatchObject({ reason: "not_found" });

		const blockMissing = makeToolWithState({
			clipboard: { ok: false, error: "block not found: block:01a2-own1 (status=404 code=not_found)" },
		});
		const blockMissRes = await blockMissing.tool.execute("2b", { action: "clipboard", target: "dev" });
		expect(blockMissRes.isError).toBe(true);
		expect(blockMissRes.content[0]!.text).toContain("Failed to read clipboard");
		expect(blockMissRes.content[0]!.text).not.toContain("No recent clipboard copy");

		// maxBytes=0 is rejected
		const zeroMax = await tool.execute("2c", { action: "clipboard", target: "dev", maxBytes: 0 });
		expect(zeroMax.isError).toBe(true);
		expect(zeroMax.content[0]!.text).toContain("positive integer");

		// Misplaced option checks (default allowHiddenInput=false is accepted; non-default rejected)
		const defaultAllow = await tool.execute("3a", {
			action: "read",
			target: "dev",
			allowHiddenInput: false,
			includeMeta: false,
		});
		expect(defaultAllow.isError).toBeFalsy();

		const badAllow = await tool.execute("3b", {
			action: "read",
			target: "dev",
			allowHiddenInput: true,
		});
		expect(badAllow.isError).toBe(true);
		expect(badAllow.content[0]!.text).toContain("allowHiddenInput");

		const badClip = await tool.execute("4", {
			action: "inspect",
			target: "dev",
			maxBytes: 100,
		});
		expect(badClip.isError).toBe(true);
		expect(badClip.content[0]!.text).toContain("maxBytes");
	});

	test("send blocks both text and keys together on password prompt and honors abort during safety probe", async () => {
		const { tool, proc } = makeToolWithState({
			inputMode: {
				ok: true,
				stdout: JSON.stringify({ canonical: true, echo: false, signals: true }),
			},
		});
		const combined = await tool.execute("1", {
			action: "send",
			target: "dev",
			text: "secret",
			keys: ["enter"],
		});
		expect(combined.isError).toBe(true);
		expect(proc.calls.some((c) => c.args[0] === "send" || c.args[0] === "send-key")).toBe(false);

		// Abort during probe prevents sending
		const ac = new AbortController();
		const abortProc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[2] === "com.superlogical.terminal.input_mode") {
					ac.abort();
					return { ok: false, error: "aborted" };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const reg = createPaneRegistry("block:self");
		reg.addOwned({ blockId: "block:01a2-own1", label: "dev", placement: "split-right", createdAt: 1 });
		const abortTool = createRexPaneTool({
			rex: createRexClient({ processPort: abortProc }),
			registry: reg,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			subscribeBlockEvents: noEventTap,
			recordProbedStatus: noProbeSink,
		});
		const aborted = await abortTool.execute(
			"2",
			{ action: "send", target: "dev", text: "hi" },
			ac.signal,
		);
		expect(aborted.isError).toBe(true);
		expect(aborted.content[0]!.text).toContain("aborted");
		expect(abortProc.calls.some((c) => c.args[0] === "send")).toBe(false);
	});

	test("remote inspect/reset/clipboard route with -S <host> and reject remote panes missing a recorded session", async () => {
		const { tool, proc, registry } = makeToolWithState();

		await tool.execute("1", { action: "inspect", target: "gpu-job" });
		await tool.execute("2", { action: "reset", target: "gpu-job" });
		await tool.execute("3", { action: "clipboard", target: "gpu-job" });

		const remoteApiCalls = proc.calls
			.filter((c) => c.args[0] === "-S" && c.args[1] === "studio" && c.args[2] === "api")
			.map((c) => c.args[4]);
		expect(remoteApiCalls).toContain("com.superlogical.terminal.input_mode");
		expect(remoteApiCalls).toContain("com.superlogical.terminal.modes");
		expect(remoteApiCalls).toContain("com.superlogical.terminal.reset");
		expect(remoteApiCalls).toContain("com.superlogical.terminal.clipboard_read");

		// Remote pane without a recorded sessionId never falls back to local session
		registry.addOwned({
			blockId: "block:01a2-nosess",
			label: "orphan-remote",
			host: "studio",
			placement: "window",
			createdAt: 5,
		});
		const resetNoSess = await tool.execute("4", { action: "reset", target: "orphan-remote" });
		expect(resetNoSess.isError).toBe(true);
		expect(resetNoSess.content[0]!.text).toContain("has no recorded Rex session");

		const clipNoSess = await tool.execute("5", { action: "clipboard", target: "orphan-remote" });
		expect(clipNoSess.isError).toBe(true);
		expect(clipNoSess.content[0]!.text).toContain("has no recorded Rex session");

		const inspectNoSess = await tool.execute("6", { action: "inspect", target: "orphan-remote" });
		expect(inspectNoSess.isError).toBeFalsy();
		expect(inspectNoSess.content[0]!.text).toContain("no recorded Rex session on host studio");
	});

	describe("worker worktrees", () => {
		const wtTmpDirs: string[] = [];
		const mkTmp = (prefix: string): string => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
			wtTmpDirs.push(dir);
			return dir;
		};
		const initRepo = (): { repoRoot: string; firstCommit: string } => {
			const dir = mkTmp("omp-rex-tool-repo-");
			execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], {
				cwd: dir,
				stdio: "ignore",
			});
			execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
			fs.writeFileSync(path.join(dir, "README.md"), "# v1\n");
			execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
			const firstCommit = execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: dir,
				encoding: "utf8",
			}).trim();
			fs.writeFileSync(path.join(dir, "README.md"), "# v2\n");
			execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "second"], { cwd: dir, stdio: "ignore" });
			return { repoRoot: fs.realpathSync(dir), firstCommit };
		};

		afterEach(() => {
			while (wtTmpDirs.length > 0) {
				fs.rmSync(wtTmpDirs.pop()!, { recursive: true, force: true });
			}
		});

		test("schema uses anyOf (never oneOf) for worktree and defines worktreeBase", () => {
			const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
			const tool = createRexPaneTool({
				rex: createRexClient({ processPort: proc }),
				registry: createPaneRegistry("block:self"),
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			});
			const props = tool.parameters.properties as Record<string, Record<string, unknown>>;
			expect(props.worktree).toBeDefined();
			expect(props.worktree!.anyOf).toEqual([{ type: "boolean" }, { type: "string" }]);
			expect(props.worktree!.oneOf).toBeUndefined();
			expect(props.worktreeBase).toMatchObject({ type: "string" });
			expect(JSON.stringify(tool.parameters)).not.toContain('"oneOf"');
		});

		test("rejects worktree and worktreeBase on non-worker actions and rejects remote host", async () => {
			const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
			const registry = createPaneRegistry("block:self");
			registry.addOwned({ blockId: "block:01a2-p1", label: "p1", placement: "split-right", createdAt: 1 });
			const tool = createRexPaneTool({
				rex: createRexClient({ processPort: proc }),
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			});

			for (const action of ["spawn", "list", "read", "send", "close", "wait", "inspect"] as const) {
				const resWt = await tool.execute("nw1", {
					action,
					target: "p1",
					command: ["echo", "hi"],
					worktree: true,
				});
				expect(resWt.isError).toBe(true);
				expect(resWt.content[0]!.text).toContain("only to worker");

				const resWtFalse = await tool.execute("nw2", {
					action,
					target: "p1",
					command: ["echo", "hi"],
					worktree: false,
				});
				expect(resWtFalse.isError).toBe(true);
				expect(resWtFalse.content[0]!.text).toContain("only to worker");

				const resBase = await tool.execute("nw3", {
					action,
					target: "p1",
					command: ["echo", "hi"],
					worktreeBase: "main",
				});
				expect(resBase.isError).toBe(true);
				expect(resBase.content[0]!.text).toContain("only to worker");
			}

			const remoteWt = await tool.execute("rw1", {
				action: "worker",
				prompt: "Fix tests",
				host: "studio",
				worktree: "fix-tests",
			});
			expect(remoteWt.isError).toBe(true);
			expect(remoteWt.content[0]!.text).toContain("local workers, not remote hosts");
			expect(proc.calls).toEqual([]);
		});

		test("spawns worker in isolated worktree (non-wait and wait+closeOnExit) without deleting worktree on pane close", async () => {
			const { repoRoot, firstCommit } = initRepo();
			const homeDir = mkTmp("omp-rex-tool-home-");
			let n = 0;
			const closed: string[] = [];
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "split") {
						return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-wt00${++n}`] }) };
					}
					if (args[0] === "wait") {
						return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
					}
					if (args[0] === "capture") {
						return { ok: true, stdout: "worker done\n" };
					}
					if (args[0] === "block" && args[1] === "close") {
						closed.push(...args.slice(2));
						return { ok: true, stdout: "" };
					}
					return { ok: true, stdout: "" };
				},
			});

			const registry = createPaneRegistry("block:self");
			const tool = createRexPaneTool({
				rex: createRexClient({ processPort: proc }),
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				ompBinPath: "/usr/local/bin/omp",
				env: {},
				git: createDefaultGitProcessPort(),
				homeDir,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
				nowMs: () => 1000,
			});

			// 1. Non-wait worker with named worktree and worktreeBase
			const res = await tool.execute(
				"wt-nw",
				{
					action: "worker",
					prompt: "Implement feature",
					label: "feat-worker",
					worktree: "feat-x",
					worktreeBase: firstCommit,
				},
				undefined,
				undefined,
				{ cwd: repoRoot },
			);
			expect(res.isError).toBeFalsy();
			const details = res.details as {
				worktree?: { path: string; branch: string; repoRoot: string };
			};
			expect(details.worktree).toBeDefined();
			expect(details.worktree!.branch).toBe("omp-rex/feat-x");
			expect(details.worktree!.repoRoot).toBe(repoRoot);
			expect(fs.existsSync(details.worktree!.path)).toBe(true);
			expect(fs.readFileSync(path.join(details.worktree!.path, "README.md"), "utf8")).toBe("# v1\n");
			expect(res.content[0]!.text).toContain(
				`worktree: ${details.worktree!.path} (branch omp-rex/feat-x)`,
			);

			const splitCall = proc.calls.find((c) => c.args[0] === "split");
			expect(splitCall!.args).toContain(`--cwd=${details.worktree!.path}`);
			expect(registry.get("block:01a2-wt001")?.worktree).toEqual(details.worktree);

			// 2. Auto-named worktree with wait=true and closeOnExit=true preserves worktree on exit
			const waitRes = await tool.execute(
				"wt-w",
				{
					action: "worker",
					mode: "print",
					prompt: "Run checks",
					label: "check-worker",
					worktree: true,
					wait: true,
					closeOnExit: true,
				},
				undefined,
				undefined,
				{ cwd: repoRoot },
			);
			expect(waitRes.isError).toBeFalsy();
			const waitDetails = waitRes.details as {
				closed?: boolean;
				worktree?: { path: string; branch: string; repoRoot: string };
			};
			expect(waitDetails.closed).toBe(true);
			expect(waitDetails.worktree).toBeDefined();
			expect(waitDetails.worktree!.branch).toMatch(/^omp-rex\/check-worker-[0-9a-f]{6}$/);
			expect(waitDetails.worktree!.repoRoot).toBe(repoRoot);
			expect(closed).toEqual(["block:01a2-wt002"]);
			expect(registry.has("block:01a2-wt002")).toBe(false);
			// Closing the pane MUST NOT delete the worktree or its branch.
			expect(fs.existsSync(waitDetails.worktree!.path)).toBe(true);
			const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
				cwd: repoRoot,
				encoding: "utf8",
			});
			expect(wtList).toContain(waitDetails.worktree!.path);
		});

		test("rolls back created worktree and branch when spawnBlock fails", async () => {
			const { repoRoot } = initRepo();
			const homeDir = mkTmp("omp-rex-tool-home-rb-");
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "split") {
						return { ok: false, error: "rex_split_failed" };
					}
					return { ok: true, stdout: "" };
				},
			});
			const registry = createPaneRegistry("block:self");
			const tool = createRexPaneTool({
				rex: createRexClient({ processPort: proc }),
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				env: {},
				git: createDefaultGitProcessPort(),
				homeDir,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			});

			const res = await tool.execute(
				"wt-rb",
				{
					action: "worker",
					prompt: "Should roll back",
					worktree: "rollback-me",
				},
				undefined,
				undefined,
				{ cwd: repoRoot },
			);
			expect(res.isError).toBe(true);
			expect(res.content[0]!.text).toContain("Failed to spawn omp worker pane");
			expect(registry.list()).toEqual([]);

			const branches = execFileSync("git", ["branch", "--list", "omp-rex/rollback-me"], {
				cwd: repoRoot,
				encoding: "utf8",
			}).trim();
			expect(branches).toBe("");
			const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
				cwd: repoRoot,
				encoding: "utf8",
			});
			expect(wtList).not.toContain("rollback-me");

			// Ambiguous spawn outcome (e.g. invalid_rex_json after pane may have started) retains worktree instead of rolling back
			const ambiguousProc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "split") {
						return { ok: true, stdout: "not-json" };
					}
					return { ok: true, stdout: "" };
				},
			});
			const ambiguousTool = createRexPaneTool({
				rex: createRexClient({ processPort: ambiguousProc }),
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				env: {},
				git: createDefaultGitProcessPort(),
				homeDir,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			});
			const ambiguousRes = await ambiguousTool.execute(
				"wt-amb",
				{ action: "worker", prompt: "Ambiguous spawn", worktree: "keep-on-ambiguous" },
				undefined,
				undefined,
				{ cwd: repoRoot },
			);
			expect(ambiguousRes.isError).toBe(true);
			expect(ambiguousRes.content[0]!.text).toContain("Retained worktree");
			expect(ambiguousRes.content[0]!.text).toContain("omp-rex/keep-on-ambiguous");
			expect(ambiguousRes.content[0]!.text).toContain("ambiguous");
			const keptBranches = execFileSync("git", ["branch", "--list", "omp-rex/keep-on-ambiguous"], {
				cwd: repoRoot,
				encoding: "utf8",
			}).trim();
			expect(keptBranches).toContain("omp-rex/keep-on-ambiguous");
			const keptWtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
				cwd: repoRoot,
				encoding: "utf8",
			});
			expect(keptWtList).toContain("keep-on-ambiguous");

			// Retained ambiguous worktree MUST be protected against same-session prune, and context deadline / output_too_large also retain
			const { pruneManagedWorktrees } = await import("../src/rex-worktrees.ts");
			const pruneAfterAmbiguous = await pruneManagedWorktrees(createDefaultGitProcessPort(), {
				cwd: repoRoot,
				trackedPanes: registry.list(),
				homeDir,
				env: {},
			});
			expect(pruneAfterAmbiguous.ok).toBe(true);
			if (pruneAfterAmbiguous.ok) {
				expect(pruneAfterAmbiguous.removed).toEqual([]);
				expect(pruneAfterAmbiguous.skippedProtected.some((w) => w.slug === "keep-on-ambiguous")).toBe(true);
			}

			for (const [slug, errStr] of [
				["keep-deadline", "rpc error: context deadline exceeded"],
				["keep-large", "rex_output_too_large"],
			] as const) {
				const errProc = createMemoryRexProcessAdapter({
					exec: (_bin, args) => (args[0] === "split" ? { ok: false, error: errStr } : { ok: true, stdout: "" }),
				});
				const errTool = createRexPaneTool({
					rex: createRexClient({ processPort: errProc }),
					registry,
					config: DEFAULT_CONFIG,
					rexBlock: "block:self",
					subscribeBlockEvents: noEventTap,
					recordProbedStatus: noProbeSink,
					env: {},
					git: createDefaultGitProcessPort(),
					homeDir,
					resolveSessionId: async () => "session:s1",
					onRegistryChanged: () => {},
				});
				const errRes = await errTool.execute(
					`wt-${slug}`,
					{ action: "worker", prompt: "Ambiguous", worktree: slug },
					undefined,
					undefined,
					{ cwd: repoRoot },
				);
				expect(errRes.isError).toBe(true);
				expect(errRes.content[0]!.text).toContain("Retained worktree");
				const br = execFileSync("git", ["branch", "--list", `omp-rex/${slug}`], {
					cwd: repoRoot,
					encoding: "utf8",
				}).trim();
				expect(br).toContain(`omp-rex/${slug}`);
			}
		});

		test("returns error without spawning when worktree creation fails or signal aborts before spawn", async () => {
			const nonGitDir = mkTmp("omp-rex-nongit-");
			const homeDir = mkTmp("omp-rex-home-fail-");
			const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
			const registry = createPaneRegistry("block:self");
			const tool = createRexPaneTool({
				rex: createRexClient({ processPort: proc }),
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				env: {},
				git: createDefaultGitProcessPort(),
				homeDir,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			});

			const nonGitRes = await tool.execute(
				"wt-ng",
				{ action: "worker", prompt: "Work", worktree: "feat-ng" },
				undefined,
				undefined,
				{ cwd: nonGitDir },
			);
			expect(nonGitRes.isError).toBe(true);
			expect(nonGitRes.content[0]!.text).toContain("Not inside a Git repository");
			expect(proc.calls.some((c) => c.args[0] === "split")).toBe(false);

			// Signal aborted during git worktree add rolls back / aborts without calling spawnBlock
			const { repoRoot } = initRepo();
			const ac = new AbortController();
			const realGit = createDefaultGitProcessPort();
			const abortingGit: typeof realGit = {
				async exec(args, cwd, timeoutMs, signal) {
					const res = await realGit.exec(args, cwd, timeoutMs, signal);
					if (args[0] === "worktree" && args[1] === "add") {
						ac.abort();
					}
					return res;
				},
			};
			const abortTool = createRexPaneTool({
				rex: createRexClient({ processPort: proc }),
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				subscribeBlockEvents: noEventTap,
				recordProbedStatus: noProbeSink,
				env: {},
				git: abortingGit,
				homeDir,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			});
			const abortRes = await abortTool.execute(
				"wt-ab",
				{ action: "worker", prompt: "Abort test", worktree: "abort-me" },
				ac.signal,
				undefined,
				{ cwd: repoRoot },
			);
			expect(abortRes.isError).toBe(true);
			expect(abortRes.content[0]!.text).toContain("aborted");
			expect(proc.calls.some((c) => c.args[0] === "split")).toBe(false);
			const branches = execFileSync("git", ["branch", "--list", "omp-rex/abort-me"], {
				cwd: repoRoot,
				encoding: "utf8",
			}).trim();
			expect(branches).toBe("");
		});
	});
});
