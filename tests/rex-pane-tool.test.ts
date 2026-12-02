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
});
