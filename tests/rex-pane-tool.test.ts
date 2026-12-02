import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createPaneRegistry } from "../src/pane-registry.ts";
import { createPaneWatcher } from "../src/pane-watcher.ts";
import { createRexPaneTool } from "../src/rex-pane-tool.ts";
import { REX_TERMINAL_CREATOR, createRexClient, type RexSessionEvent } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

function sessionBlockEventLine(
	blockId: string,
	name: string,
	payload: Record<string, unknown>,
): string {
	return JSON.stringify({
		type: "session_event",
		payload: {
			event: {
				type: "block_event",
				payload: {
					creator_name: REX_TERMINAL_CREATOR,
					block_id: blockId,
					name,
					payload,
				},
			},
		},
	});
}

function sessionBlockClosedLine(blockId: string): string {
	return JSON.stringify({
		type: "session_event",
		payload: {
			event: {
				type: "block_closed",
				payload: { block_id: blockId },
			},
		},
	});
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
		let waitMode: "fail" | "timeout" = "fail";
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
					return waitMode === "fail"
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
		waitMode = "timeout";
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

	test("wait handles non-zero exit (without unread event), closed, timed_out, abort during capture, and schema descriptions", async () => {
		let waitMode: "nonzero" | "closed" | "timeout" = "nonzero";
		let abortDuringCapture: AbortController | null = null;
		const closedCallbacks: string[][] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "wait") {
					if (waitMode === "nonzero") {
						return {
							ok: false,
							error: "exit status 2",
							exitCode: 2,
							stdout: JSON.stringify({ exit_code: 2, error: "exit status 2" }),
						};
					}
					if (waitMode === "closed") {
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
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			onBlocksClosed: (ids) => closedCallbacks.push([...ids]),
		});

		// Schema descriptions include handoff and wait where applicable
		const props = (tool.parameters as { properties: Record<string, { description: string }> }).properties;
		expect(props.target.description).toContain("wait");
		expect(props.lines.description).toContain("handoff");
		expect(props.lines.description).toContain("wait");
		expect(props.label.description).toContain("handoff");
		expect(props.cwd.description).toContain("handoff");
		expect(props.shell.description).toContain("handoff");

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
		waitMode = "closed";
		const cl = await tool.execute("wt2", { action: "wait", target: "test2" });
		expect(cl.isError).toBeFalsy();
		expect(cl.details).toMatchObject({ outcome: "closed", alreadyExited: false });
		expect(registry.has("block:01a2-wt0002")).toBe(false);
		expect(closedCallbacks).toEqual([["block:01a2-wt0002"]]);

		// 4. Timed out outcome keeps pane live
		waitMode = "timeout";
		const to = await tool.execute("wt3", { action: "wait", target: "test3", timeoutSeconds: 5 });
		expect(to.isError).toBeFalsy();
		expect(to.details).toMatchObject({ outcome: "timed_out", alreadyExited: false });
		expect(registry.has("block:01a2-wt0003")).toBe(true);

		// 5. Abort during capture after live wait returns aborted error
		waitMode = "nonzero";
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
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					splitCalls++;
					return {
						ok: true,
						stdout: JSON.stringify({ block_ids: [`block:01a2-wkr00${splitCalls}`] }),
					};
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
			ompBinPath: "/usr/local/bin/omp",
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

		// Verify CLI flags: shell=none, no --keep-open for interactive, no focus
		const splitCall = proc.calls.find((c) => c.args[0] === "split");
		expect(splitCall?.args).toContain("--shell=none");
		expect(splitCall?.args).not.toContain("--keep-open");
		expect(proc.calls.some((c) => c.args[0] === "block" && c.args[1] === "focus")).toBe(false);

		// Second unnamed worker derives unique label omp-worker-2
		const w2 = await tool.execute(
			"wk2",
			{ action: "worker", prompt: "Audit docs" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(w2.isError).toBeFalsy();
		expect(w2.details).toMatchObject({ label: "omp-worker-2", waited: false });

		// Validation errors
		expect((await tool.execute("wk-e1", { action: "worker", prompt: "   " })).isError).toBe(true);
		expect(
			(await tool.execute("wk-e2", { action: "worker", prompt: "hi", mode: "batch" as unknown as "print" }))
				.isError,
		).toBe(true);
		expect(
			(await tool.execute("wk-e3", { action: "worker", prompt: "hi", thinking: "turbo" })).isError,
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
		const listeners = new Map<string, Set<(ev: RexSessionEvent) => void>>();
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

		// Flush microtasks so spawn + subscription complete
		await new Promise((r) => setTimeout(r, 10));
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
				recordId: "subtask-1",
				status: { id: "subtask-1", state: "done", message: "subtask finished" },
			});
		}
		await new Promise((r) => setTimeout(r, 10));
		expect(settledEarly).toBe(false);

		// Root record with state=done resolves the wait and auto-closes owned pane
		for (const cb of blockListeners ?? []) {
			cb({
				kind: "program_status_changed",
				blockId: "block:01a2-int001",
				recordId: "",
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

	test("wait auto-mode resolves fast-finishing initial status probe and fallback session stream updates registry", async () => {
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
		registry.addOwned({
			blockId: "block:01a2-fst001",
			label: "fast-worker",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		registry.addOwned({
			blockId: "block:01a2-err002",
			label: "err-worker",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 2,
		});
		registry.addOwned({
			blockId: "block:01a2-prt003",
			label: "print-worker",
			placement: "split-right",
			workerMode: "print",
			createdAt: 3,
		});

		// Note: no subscribeBlockEvents provided -> exercises fallback subscribeSessionEvents stream!
		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		// 1. Fast-finishing interactive worker settles immediately from initial probe and kills fallback stream
		const fastRes = await tool.execute("wf1", { action: "wait", target: "fast-worker" });
		expect(fastRes.isError).toBeFalsy();
		expect(fastRes.details).toMatchObject({
			waitFor: "status",
			outcome: "status_done",
			closed: false,
		});
		expect(proc.eventStreams).toHaveLength(1);
		expect(proc.eventStreams[0].killed).toBe(true);
		expect(registry.get("block:01a2-fst001")?.programStatus?.state).toBe("done");
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 2. Fallback stream handles live root error status and updates registry without unread events
		initialRoot = null;
		const errPromise = tool.execute("wf2", { action: "wait", target: "err-worker" });
		await new Promise((r) => setTimeout(r, 10));
		expect(proc.eventStreams).toHaveLength(2);
		proc.eventStreams[1].emitLine(
			sessionBlockEventLine("block:01a2-err002", "program_status_changed", {
				id: "",
				record: { state: "error", message: "API quota exceeded" },
			}),
		);
		const errRes = await errPromise;
		expect(errRes.isError).toBeFalsy();
		expect(errRes.content[0].text).toContain("status=error");
		expect(errRes.content[0].text).toContain("API quota exceeded");
		expect(errRes.details).toMatchObject({
			waitFor: "status",
			outcome: "status_error",
			closed: false,
		});
		expect(proc.eventStreams[1].killed).toBe(true);
		expect(registry.get("block:01a2-err002")?.programStatus?.state).toBe("error");
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 3. Print worker with waitFor="auto" uses exit wait
		const printWait = await tool.execute("wf3", { action: "wait", target: "print-worker" });
		expect(printWait.isError).toBeFalsy();
		expect(printWait.details).toMatchObject({
			waitFor: "exit",
			outcome: "exited",
			exitCode: 0,
		});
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

		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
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
		await new Promise((r) => setTimeout(r, 15));
		expect(settled1).toBe(false);

		// Live done event settles wait1
		proc.eventStreams[0].emitLine(
			sessionBlockEventLine("block:01a2-snd001", "program_status_changed", {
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
		await new Promise((r) => setTimeout(r, 15));
		expect(settled2).toBe(false);

		proc.eventStreams[1].emitLine(
			sessionBlockEventLine("block:01a2-snd001", "program_status_changed", {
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

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 30_000,
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		expect(proc.eventStreams).toHaveLength(1);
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
		await new Promise((r) => setTimeout(r, 10));

		stream.emitLine(
			sessionBlockEventLine("block:01a2-blk001", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "approval", message: "Needs shell permission" },
			}),
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(settled1).toBe(false);
		expect(notifications).toHaveLength(1);
		expect(notifications[0].level).toBe("warning");
		expect(notifications[0].msg).toContain("blocked (approval)");
		expect(notifications[0].msg).toContain("/rex focus blk001");
		expect(focused).toEqual([]);

		// Subsequent done settles wait without emitting duplicate watcher finish notification
		stream.emitLine(
			sessionBlockEventLine("block:01a2-blk001", "program_status_changed", {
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
		await new Promise((r) => setTimeout(r, 10));

		stream.emitLine(
			sessionBlockEventLine("block:01a2-blk001", "program_status_changed", {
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

		watcher.stop();
	});

	test("status wait handles child_exited, block_closed, fake-timer timeout, AbortSignal, watched closeOnExit rejection, and schema fields", async () => {
		const timers = new Map<number, { fn: () => void; delayMs: number; cleared: boolean }>();
		let nextTimerId = 1;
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
		registry.addOwned({
			blockId: "block:01a2-stx001",
			label: "exit-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		registry.addOwned({
			blockId: "block:01a2-stc002",
			label: "close-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 2,
		});
		registry.addOwned({
			blockId: "block:01a2-stt003",
			label: "timeout-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 3,
		});
		registry.addOwned({
			blockId: "block:01a2-sta004",
			label: "abort-w",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 4,
		});
		registry.upsertWatched({
			blockId: "block:01a2-wat005",
			label: "watched-pane",
			createdAt: 5,
		});

		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			onBlocksClosed: (ids) => closedCallbacks.push([...ids]),
			setTimer: (fn, delayMs) => {
				const id = nextTimerId++;
				timers.set(id, { fn, delayMs, cleared: false });
				return id;
			},
			clearTimer: (handle) => {
				const t = timers.get(handle as number);
				if (t) t.cleared = true;
			},
		});

		// Verify JSON schema exposes new actions and parameters
		const schemaProps = (
			tool.parameters as { properties: Record<string, { enum?: string[]; description: string }> }
		).properties;
		expect(schemaProps.action.enum).toContain("agents");
		expect(schemaProps.action.enum).toContain("worker");
		for (const key of [
			"scope",
			"state",
			"includeSelf",
			"mode",
			"model",
			"thinking",
			"approvalMode",
			"noSession",
			"maxTime",
			"maxCost",
			"wait",
			"waitFor",
			"stopOnBlocked",
		]) {
			expect(schemaProps[key]).toBeDefined();
		}

		// 1. Watched pane rejects closeOnExit: true
		const watchedClose = await tool.execute("wc1", {
			action: "wait",
			target: "watched-pane",
			closeOnExit: true,
		});
		expect(watchedClose.isError).toBe(true);
		expect(watchedClose.content[0].text).toContain("owned");

		// 2. child_exited with code 0 + closeOnExit: true closes owned pane and clears timer
		const pExit = tool.execute("se1", {
			action: "wait",
			target: "exit-w",
			closeOnExit: true,
		});
		await new Promise((r) => setTimeout(r, 10));
		const exitTimerId = nextTimerId - 1;
		proc.eventStreams[0].emitLine(
			sessionBlockEventLine("block:01a2-stx001", "child_exited", { exit_code: 0 }),
		);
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
		expect(timers.get(exitTimerId)?.cleared).toBe(true);

		// 3. block_closed removes pane and invokes onBlocksClosed
		closedCallbacks.length = 0;
		const pClose = tool.execute("sc1", { action: "wait", target: "close-w" });
		await new Promise((r) => setTimeout(r, 10));
		proc.eventStreams[1].emitLine(sessionBlockClosedLine("block:01a2-stc002"));
		const rClose = await pClose;
		expect(rClose.isError).toBeFalsy();
		expect(rClose.details).toMatchObject({
			waitFor: "status",
			outcome: "closed",
			closed: true,
		});
		expect(registry.has("block:01a2-stc002")).toBe(false);
		expect(closedCallbacks).toEqual([["block:01a2-stc002"]]);

		// 4. Deterministic timeout via fake timer
		const pTimeout = tool.execute("st1", {
			action: "wait",
			target: "timeout-w",
			timeoutSeconds: 45,
		});
		await new Promise((r) => setTimeout(r, 10));
		const timeoutTimerId = nextTimerId - 1;
		expect(timers.get(timeoutTimerId)?.delayMs).toBe(45_000);
		timers.get(timeoutTimerId)?.fn();
		const rTimeout = await pTimeout;
		expect(rTimeout.isError).toBeFalsy();
		expect(rTimeout.details).toMatchObject({
			waitFor: "status",
			outcome: "timed_out",
			closed: false,
		});
		expect(proc.eventStreams[2].killed).toBe(true);

		// 5. AbortSignal aborts status wait cleanly and clears timer + stream
		const ac = new AbortController();
		const pAbort = tool.execute("sa1", { action: "wait", target: "abort-w" }, ac.signal);
		await new Promise((r) => setTimeout(r, 10));
		const abortTimerId = nextTimerId - 1;
		ac.abort();
		const rAbort = await pAbort;
		expect(rAbort.isError).toBe(true);
		expect(rAbort.content[0].text).toContain("aborted");
		expect(timers.get(abortTimerId)?.cleared).toBe(true);
		expect(proc.eventStreams[3].killed).toBe(true);
	});

	test("status wait fails fast on fallback stream close, ignores delayed initial probe after live status event, and includes paneRef on blocking worker abort", async () => {
		let resolveDelayedProbe: ((res: { ok: true; stdout: string }) => void) | null = null;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-abw001"] }) };
				}
				if (args[0] === "api" && args[2] === `${REX_TERMINAL_CREATOR}.program_status`) {
					const payload = JSON.parse(args[3] ?? "{}");
					if (payload.block_id === "block:01a2-rac001") {
						return new Promise((resolve) => {
							resolveDelayedProbe = resolve;
						});
					}
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "live output\n" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-dsc001",
			label: "disc-w",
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

		const tool = createRexPaneTool({
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ompBinPath: "/usr/local/bin/omp",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});

		// 1. Fallback stream disconnecting fails fast instead of hanging until timeout
		const pDiscErr = tool.execute("dc1", { action: "wait", target: "disc-w" });
		await new Promise((r) => setTimeout(r, 10));
		proc.eventStreams[0].emitClose(1, "socket disconnected");
		const rDiscErr = await pDiscErr;
		expect(rDiscErr.isError).toBe(true);
		expect(rDiscErr.content[0].text).toContain("Failed waiting for pane");
		expect(rDiscErr.content[0].text).toContain("socket disconnected");

		// Fallback stream closing without error string includes exit code
		const pDiscCode = tool.execute("dc2", { action: "wait", target: "disc-w" });
		await new Promise((r) => setTimeout(r, 10));
		proc.eventStreams[1].emitClose(137);
		const rDiscCode = await pDiscCode;
		expect(rDiscCode.isError).toBe(true);
		expect(rDiscCode.content[0].text).toContain("event stream closed (code 137)");

		// 2. Delayed initial "done" probe is ignored after a live "working" event arrives
		const pRace = tool.execute("rc1", { action: "wait", target: "race-w" });
		let settledRace = false;
		void pRace.then(() => {
			settledRace = true;
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(resolveDelayedProbe).not.toBeNull();

		// Live "working" arrives BEFORE the delayed initial probe finishes
		proc.eventStreams[2].emitLine(
			sessionBlockEventLine("block:01a2-rac001", "program_status_changed", {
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
		await new Promise((r) => setTimeout(r, 15));
		expect(settledRace).toBe(false);
		expect(registry.get("block:01a2-rac001")?.programStatus?.state).toBe("working");

		// Live "done" settles the wait cleanly
		proc.eventStreams[2].emitLine(
			sessionBlockEventLine("block:01a2-rac001", "program_status_changed", {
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
		await new Promise((r) => setTimeout(r, 10));
		ac.abort();
		const rWorkerAbort = await pWorkerAbort;
		expect(rWorkerAbort.isError).toBe(true);
		expect(rWorkerAbort.content[0].text).toContain('"slow-worker" [abw001]');
		expect(rWorkerAbort.content[0].text).toContain("pane remains open and tracked");
		expect(registry.has("block:01a2-abw001")).toBe(true);
	});
});
