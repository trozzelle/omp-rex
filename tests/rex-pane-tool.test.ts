import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createPaneRegistry } from "../src/pane-registry.ts";
import { createRexPaneTool } from "../src/rex-pane-tool.ts";
import { createRexClient } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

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
});
