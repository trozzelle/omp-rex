import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createOmpRexExtension,
	type OmpExtensionApi,
	type OmpExtensionContext,
} from "../extensions/index.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { PANES_ENTRY_TYPE } from "../src/pane-registry.ts";
import { REX_CONTEXT_MARKER } from "../src/rex-context.ts";
import type { RexPaneToolDefinition } from "../src/rex-pane-tool.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";
function createFakePi() {
	const handlers = new Map<string, (event: unknown, ctx: OmpExtensionContext) => unknown>();
	const commands = new Map<
		string,
		{
			description: string;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
			handler: (rawArgs: string, ctx: OmpExtensionContext) => Promise<void> | void;
		}
	>();
	const tools = new Map<string, RexPaneToolDefinition>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const sentMessages: Array<{ msg: unknown; opts: unknown }> = [];

	const pi: OmpExtensionApi = {
		on(event, handler) {
			handlers.set(event, handler as (event: unknown, ctx: OmpExtensionContext) => unknown);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		appendEntry(customType, data) {
			appended.push({ customType, data });
		},
		sendMessage(msg, opts) {
			sentMessages.push({ msg, opts });
		},
	};

	return { pi, handlers, commands, tools, appended, sentMessages };
}

describe("omp-rex v2 extension integration", () => {
	test("does not register rex_pane outside Rex and /rex status reports unset", async () => {
		const fake = createFakePi();
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: JSON.stringify({ resume_rules: [] }) }),
		});
		const ext = createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: {},
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		});
		ext(fake.pi);

		expect(fake.tools.has("rex_pane")).toBe(false);
		expect(fake.commands.has("rex")).toBe(true);

		const notes: string[] = [];
		await fake.commands.get("rex")!.handler("status", {
			hasUI: true,
			ui: { notify: (m) => notes.push(m) },
		});
		expect(notes[0]).toContain("REX_BLOCK: (unset)");
	});

	test("reconciles persisted panes on session_start, injects & drains events on before_agent_start, wakes on fail, and respects closeOwnedOnExit", async () => {
		const fake = createFakePi();
		const closedBlocks: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:01a2-self00",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:01a2-self00",
									label: "omp",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-live01",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-watc02",
									label: "logs",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return { ok: true, stdout: JSON.stringify({ foreground: { pid: 99, name: "bun" } }) };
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
				if (args[0] === "capture") {
					return { ok: true, stdout: "Error: port already in use\n" };
				}
				if (args[0] === "block" && args[1] === "close") {
					closedBlocks.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const ext = createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, closeOwnedOnExit: true },
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		});
		ext(fake.pi);

		expect(fake.tools.has("rex_pane")).toBe(true);
		expect(fake.commands.get("rex")?.getArgumentCompletions?.("wa")).toEqual([
			{ value: "watch", label: "watch" },
		]);

		const notifications: Array<{ msg: string; level: string }> = [];
		const ctx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			sessionManager: {
				getBranch: () => [
					{
						type: "custom",
						customType: PANES_ENTRY_TYPE,
						data: {
							version: 1,
							sessionId: "session:s1",
							panes: [
								{
									blockId: "block:01a2-live01",
									label: "dev",
									role: "owned",
									writable: true,
									wakeOnFail: true,
									placement: "split-right",
									createdAt: 1,
								},
								{
									blockId: "block:01a2-watc02",
									label: "logs",
									role: "watched",
									writable: false,
									wakeOnFail: false,
									placement: "existing",
									createdAt: 2,
								},
								{
									blockId: "block:01a2-dead99",
									label: "old",
									role: "owned",
									writable: true,
									wakeOnFail: false,
									placement: "split-below",
									createdAt: 3,
								},
							],
						},
					},
				],
			},
			ui: {
				notify(msg, level) {
					notifications.push({ msg, level });
				},
			},
		};

		await fake.handlers.get("session_start")?.({}, ctx);

		// Pruned dead99 -> persisted cleaned snapshot, and watcher started
		expect(fake.appended).toHaveLength(1);
		expect(fake.appended[0].customType).toBe(PANES_ENTRY_TYPE);
		expect(proc.eventStreams).toHaveLength(1);

		// Emit non-zero child_exited on wakeOnFail owned pane
		proc.eventStreams[0].emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s1",
					event: {
						type: "block_event",
						payload: {
							block_id: "block:01a2-live01",
							creator_name: "com.superlogical.terminal",
							name: "child_exited",
							payload: { exit_code: 1, error: "exit status 1" },
						},
					},
				},
			}),
		);
		await new Promise((r) => setTimeout(r, 15));

		expect(notifications.some((n) => n.level === "warning" && n.msg.includes("dev"))).toBe(true);
		expect(fake.sentMessages).toHaveLength(1);
		expect(fake.sentMessages[0].opts).toEqual({ deliverAs: "followUp", triggerTurn: true });
		expect((fake.sentMessages[0].msg as { content: string }).content).toContain("port already in use");

		// First before_agent_start injects tracked panes + recent event and drains events
		const turn1 = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "System." },
			ctx,
		) as { systemPrompt?: string };
		expect(turn1.systemPrompt).toContain(REX_CONTEXT_MARKER);
		expect(turn1.systemPrompt).toContain("dev [live01]");
		expect(turn1.systemPrompt).toContain("Recent Rex pane events:");

		// Second turn does not repeat drained events
		const turn2 = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "System." },
			ctx,
		) as { systemPrompt?: string };
		expect(turn2.systemPrompt).toContain("dev [live01]");
		expect(turn2.systemPrompt).not.toContain("Recent Rex pane events:");

		// Shutdown stops watcher and closes only owned panes (never watched)
		await fake.handlers.get("session_shutdown")?.({}, ctx);
		expect(proc.eventStreams[0].killed).toBe(true);
		expect(closedBlocks).toEqual(["block:01a2-live01"]);
	});

	test("leaves owned panes running on shutdown when closeOwnedOnExit is false and skips context under --no-tools", async () => {
		const fake = createFakePi();
		const closedBlocks: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:self",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:own1"] }) };
				}
				if (args[0] === "block" && args[1] === "close") {
					closedBlocks.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const ext = createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts", "--no-tools"],
			rexProcess: proc,
		});
		ext(fake.pi);

		expect(
			fake.handlers.get("before_agent_start")?.({ systemPrompt: "Sys" }, { hasUI: true }),
		).toBeUndefined();

		await fake.tools.get("rex_pane")!.execute(
			"c1",
			{ action: "spawn", command: ["bun", "dev"], label: "dev" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		await fake.handlers.get("session_shutdown")?.({}, { hasUI: true });
		expect(closedBlocks).toEqual([]);
		expect(proc.eventStreams[0].killed).toBe(true);
	});

	test("clears tracked panes and stops watcher when switching to a session with no persisted panes", async () => {
		const fake = createFakePi();
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:self",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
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
									label: "omp",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-live01",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const ext = createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		});
		ext(fake.pi);

		await fake.handlers.get("session_start")?.(
			{},
			{
				hasUI: true,
				sessionManager: {
					getBranch: () => [
						{
							type: "custom",
							customType: PANES_ENTRY_TYPE,
							data: {
								version: 1,
								sessionId: "session:s1",
								panes: [
									{
										blockId: "block:01a2-live01",
										label: "dev",
										role: "owned",
										writable: true,
										wakeOnFail: false,
										placement: "split-right",
										createdAt: 1,
									},
								],
							},
						},
					],
				},
			},
		);
		expect(proc.eventStreams).toHaveLength(1);
		expect(proc.eventStreams[0].killed).toBe(false);

		await fake.handlers.get("session_switch")?.(
			{},
			{
				hasUI: true,
				sessionManager: { getBranch: () => [] },
			},
		);
		expect(proc.eventStreams[0].killed).toBe(true);

		const listAfter = await fake.tools.get("rex_pane")!.execute("l1", { action: "list" });
		expect(listAfter.content[0].text).toContain("No tracked Rex panes.");
	});

	test("isolates PaneRegistry across multiple bindings of the same extension factory and respects options.env/homeDir for config", async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-home-"));
		try {
			const cfgDir = path.join(tmpHome, ".omp", "agent", "omp-rex");
			fs.mkdirSync(cfgDir, { recursive: true });
			fs.writeFileSync(
				path.join(cfgDir, "config.json"),
				JSON.stringify({ closeOwnedOnExit: true, defaultPlacement: "float" }),
			);

			const closedBlocks: string[] = [];
			let spawnN = 0;
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "block" && args[1] === "inspect") {
						return {
							ok: true,
							stdout: JSON.stringify({
								session_id: "session:s1",
								block: {
									block_id: "block:self",
									label: "omp",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							}),
						};
					}
					if (args[0] === "split") {
						spawnN++;
						return { ok: true, stdout: JSON.stringify({ block_ids: [`block:own${spawnN}`] }) };
					}
					if (args[0] === "api" && args[1] === "call") {
						return { ok: true, stdout: JSON.stringify({ layer_id: "layer:1", revision: 1 }) };
					}
					if (args[0] === "block" && args[1] === "close") {
						closedBlocks.push(...args.slice(2));
						return { ok: true, stdout: "" };
					}
					return { ok: true, stdout: "{}" };
				},
			});

			const factory = createOmpRexExtension({
				env: { REX_BLOCK: "block:self" },
				homeDir: tmpHome,
				argv: ["omp", "cli.ts"],
				rexProcess: proc,
			});

			const fake1 = createFakePi();
			const fake2 = createFakePi();
			factory(fake1.pi);
			factory(fake2.pi);

			// Instance 1 spawns an owned pane (using defaultPlacement="float" loaded from tmpHome)
			const spawnRes = await fake1.tools.get("rex_pane")!.execute("s1", {
				action: "spawn",
				command: ["bun", "dev"],
				label: "dev1",
			});
			expect(spawnRes.details?.placement).toBe("float");

			// Instance 2 starts with empty persisted state and shuts down -> MUST NOT wipe or close Instance 1's pane
			await fake2.handlers.get("session_start")?.({}, { hasUI: true, sessionManager: { getBranch: () => [] } });
			await fake2.handlers.get("session_shutdown")?.({}, { hasUI: true });
			expect(closedBlocks).toEqual([]);

			const list1 = await fake1.tools.get("rex_pane")!.execute("l1", { action: "list" });
			expect(list1.content[0].text).toContain("dev1");

			// Instance 1 shutdown closes only its own pane within the 1500ms shutdown budget
			await fake1.handlers.get("session_shutdown")?.({}, { hasUI: true });
			expect(closedBlocks).toEqual(["block:own1"]);
			const closeCall = proc.calls.find((c) => c.args[0] === "block" && c.args[1] === "close");
			expect(closeCall?.timeoutMs).toBeLessThanOrEqual(1500);
		} finally {
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	test("quiesces session state before awaits on session_switch, cancels in-flight wakes, handles branch hooks, and preserves unread events on revive/missing prompt", async () => {
		const fake = createFakePi();
		let resolveCapture!: (v: { ok: true; stdout: string }) => void;
		let listFail = false;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:self",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					if (listFail) return { ok: false, error: "rex_timeout" };
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:self",
									label: "omp",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-live01",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-br0002",
									label: "branch-pane",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "capture") {
					return new Promise((resolve) => {
						resolveCapture = resolve;
					});
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const ext = createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		});
		ext(fake.pi);

		// Verify session_tree, session_branch, and session_clear are subscribed
		expect(fake.handlers.has("session_tree")).toBe(true);
		expect(fake.handlers.has("session_branch")).toBe(true);
		expect(fake.handlers.has("session_clear")).toBe(true);

		const makeEntry = (blockId: string, label: string, wakeOnFail = true) => [
			{
				type: "custom",
				customType: PANES_ENTRY_TYPE,
				data: {
					version: 1,
					sessionId: "session:s1",
					panes: [
						{
							blockId,
							label,
							role: "owned",
							writable: true,
							wakeOnFail,
							placement: "split-right",
							createdAt: 1,
						},
					],
				},
			},
		];

		// Session A starts with dev pane
		await fake.handlers.get("session_start")?.(
			{},
			{ hasUI: true, sessionManager: { getBranch: () => makeEntry("block:01a2-live01", "dev") } },
		);

		// Trigger child_exited wake in Session A (captureBlock stays pending)
		proc.eventStreams[0].emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s1",
					event: {
						type: "block_event",
						payload: {
							block_id: "block:01a2-live01",
							creator_name: "com.superlogical.terminal",
							name: "child_exited",
							payload: { exit_code: 1 },
						},
					},
				},
			}),
		);

		// Missing systemPrompt and reason="revive" MUST NOT drain unread events
		expect(fake.handlers.get("before_agent_start")?.({}, { hasUI: true })).toBeUndefined();
		expect(
			fake.handlers.get("before_agent_start")?.(
				{ systemPrompt: "Revive prompt", reason: "revive" },
				{ hasUI: true },
			),
		).toBeUndefined();

		// Real turn with string[] prompt receives the preserved unread event!
		const realTurn = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: ["Base array prompt."] },
			{ hasUI: true },
		) as { systemPrompt?: string[] };
		expect(Array.isArray(realTurn?.systemPrompt)).toBe(true);
		expect(realTurn.systemPrompt?.[1]).toContain("Recent Rex pane events:");
		expect(realTurn.systemPrompt?.[1]).toContain("exited with code 1");

		// Switch to Session B while listBlocks FAILS -> Session A panes MUST still be cleared, and Session A's in-flight wake MUST NOT fire into Session B
		listFail = true;
		await fake.handlers.get("session_switch")?.(
			{},
			{ hasUI: true, sessionManager: { getBranch: () => makeEntry("block:01a2-br0002", "branch-pane") } },
		);
		resolveCapture({ ok: true, stdout: "Session A error output\n" });
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.sentMessages).toHaveLength(0);
		const listAfterFailedSwitch = await fake.tools.get("rex_pane")!.execute("l1", { action: "list" });
		expect(listAfterFailedSwitch.content[0].text).toContain("No tracked Rex panes.");

		// Branch switch via session_tree restores branch-pane cleanly when listBlocks succeeds
		listFail = false;
		await fake.handlers.get("session_tree")?.(
			{},
			{ hasUI: true, sessionManager: { getBranch: () => makeEntry("block:01a2-br0002", "branch-pane") } },
		);
		const listAfterTree = await fake.tools.get("rex_pane")!.execute("l2", { action: "list" });
		expect(listAfterTree.content[0].text).toContain("branch-pane");

		// session_clear clears tracked panes
		await fake.handlers.get("session_clear")?.({}, { hasUI: true, sessionManager: { getBranch: () => [] } });
		const listAfterClear = await fake.tools.get("rex_pane")!.execute("l3", { action: "list" });
		expect(listAfterClear.content[0].text).toContain("No tracked Rex panes.");
	});

	test("overlapping session_start/session_switch aborts stale listBlocks and ignores superseded reconcile", async () => {
		const fake = createFakePi();
		let listCount = 0;
		let resolveFirstList!: (v: { ok: true; stdout: string }) => void;
		let markFirstListStarted!: () => void;
		const firstListStarted = new Promise<void>((resolve) => {
			markFirstListStarted = resolve;
		});
		let firstSignalAborted = false;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args, _timeout, signal) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:self",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					listCount++;
					if (listCount === 1) {
						signal?.addEventListener("abort", () => {
							firstSignalAborted = true;
						});
						markFirstListStarted();
						return new Promise((resolve) => {
							resolveFirstList = resolve;
						});
					}
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:01a2-sessB2",
									label: "paneB",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const ext = createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		});
		ext(fake.pi);

		const mkEntries = (blockId: string, label: string) => [
			{
				type: "custom",
				customType: PANES_ENTRY_TYPE,
				data: {
					version: 1,
					sessionId: "session:s1",
					panes: [
						{
							blockId,
							label,
							role: "owned",
							writable: true,
							wakeOnFail: false,
							placement: "split-right",
							createdAt: 1,
						},
					],
				},
			},
		];

		const startA = fake.handlers.get("session_start")?.(
			{},
			{ hasUI: true, sessionManager: { getBranch: () => mkEntries("block:01a2-sessA1", "paneA") } },
		);
		await firstListStarted;
		// Supersede with session_switch to Session B before Session A's listBlocks completes
		const switchB = fake.handlers.get("session_switch")?.(
			{},
			{ hasUI: true, sessionManager: { getBranch: () => mkEntries("block:01a2-sessB2", "paneB") } },
		);
		await switchB;
		expect(firstSignalAborted).toBe(true);

		// Resolve Session A's stale listBlocks -> must not overwrite Session B's panes
		resolveFirstList({
			ok: true,
			stdout: JSON.stringify({
				blocks: [
					{
						block_id: "block:01a2-sessA1",
						label: "paneA",
						creator_name: "com.superlogical.terminal",
						flavor: "com.superlogical.terminal.shell",
						placement: "placed",
					},
				],
			}),
		});
		await startA;

		const listed = await fake.tools.get("rex_pane")!.execute("l1", { action: "list" });
		expect(listed.content[0].text).toContain("paneB");
		expect(listed.content[0].text).not.toContain("paneA");
	});

	test("autoRename syncs block or session label with deduplication and respects off mode", async () => {
		const renames: Array<{ kind: string; target: string; label: string }> = [];
		const makeProc = () =>
			createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "block" && args[1] === "inspect") {
						return {
							ok: true,
							stdout: JSON.stringify({
								session_id: "session:s1",
								block: {
									block_id: "block:self",
									label: "shell",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							}),
						};
					}
					if (args[0] === "session" && args[1] === "inspect") {
						return {
							ok: true,
							stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }),
						};
					}
					if (args[0] === "block" && args[1] === "ls") {
						return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
					}
					if (args[0] === "block" && args[1] === "rename") {
						renames.push({ kind: "block", target: args[2], label: args[3] });
						return { ok: true, stdout: "" };
					}
					if (args[0] === "session" && args[1] === "rename") {
						renames.push({ kind: "session", target: args[2], label: args[3] });
						return { ok: true, stdout: "" };
					}
					return { ok: true, stdout: "" };
				},
			});

		// 1. Default autoRename: "block"
		let title = "Fix Rex Integration";
		const fakeBlock = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "block" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: makeProc(),
		})(fakeBlock.pi);

		const ctx = { hasUI: true, sessionManager: { getBranch: () => [], getSessionName: () => title } };
		await fakeBlock.handlers.get("session_start")?.({}, ctx);
		await fakeBlock.handlers.get("agent_end")?.({}, ctx); // unchanged title -> deduplicated
		expect(renames).toEqual([{ kind: "block", target: "block:self", label: "Fix Rex Integration" }]);

		title = "New Title";
		await fakeBlock.handlers.get("agent_end")?.({}, ctx);
		expect(renames).toHaveLength(2);
		expect(renames[1]).toEqual({ kind: "block", target: "block:self", label: "New Title" });

		// 2. autoRename: "session"
		renames.length = 0;
		const fakeSession = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "session" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: makeProc(),
		})(fakeSession.pi);
		await fakeSession.handlers.get("session_start")?.({}, ctx);
		expect(renames).toEqual([{ kind: "session", target: "session:s1", label: "New Title" }]);
		const turn = fakeSession.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Sys" },
			ctx,
		) as { systemPrompt?: string };
		expect(turn.systemPrompt).toContain('session="New Title" [session:s1], 1 window');

		// 3. autoRename: "off"
		renames.length = 0;
		const fakeOff = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: makeProc(),
		})(fakeOff.pi);
		await fakeOff.handlers.get("session_start")?.({}, ctx);
		await fakeOff.handlers.get("agent_end")?.({}, ctx);
		expect(renames).toEqual([]);
	});

	test("caches startup topology in context, deduplicates on watch, and forwards handoff UI notifications", async () => {
		const fake = createFakePi();
		const notes: Array<{ msg: string; level: string }> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:self",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							label: "omp-rex",
							windows: [{ window_id: "w1" }],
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
									label: "omp",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-sib111",
									label: "server",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "split") return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-hnd001"] }) };
				if (args[0] === "api") return { ok: true, stdout: JSON.stringify({ layer_id: "l1", revision: 1 }) };
				if (args[0] === "wait") return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				if (args[0] === "capture") return { ok: true, stdout: "done\n" };
				return { ok: true, stdout: "" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const ctx = {
			hasUI: true,
			cwd: "/repo",
			sessionManager: { getBranch: () => [] },
			ui: { notify: (msg: string, level: "info" | "warning" | "error") => notes.push({ msg, level }) },
		};
		await fake.handlers.get("session_start")?.({}, ctx);

		const turn1 = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turn1.systemPrompt).toContain('session="omp-rex" [session:s1], 1 window');
		expect(turn1.systemPrompt).toContain("Other panes in session (attach via /rex watch <id>): server [sib111]");

		// Watching sib111 moves it from Other panes to Tracked panes
		await fake.commands.get("rex")!.handler("watch sib111", ctx);
		const turn2 = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turn2.systemPrompt).toContain("server [sib111] (watched");
		expect(turn2.systemPrompt).not.toContain("Other panes in session");

		// Handoff notifies UI via latestNotify
		await fake.tools.get("rex_pane")!.execute(
			"h1",
			{ action: "handoff", command: ["git", "rebase", "-i"], prompt: "Finish rebase" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(notes.some((n) => n.msg.includes("Finish rebase"))).toBe(true);
	});

	test("prunes closed panes from workspaceTopology.siblingPanes across close, clean, handoff, and block_closed while refreshing on watch", async () => {
		const fake = createFakePi();
		let sessionBlocks = [
			{
				block_id: "block:self",
				label: "omp",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-own111",
				label: "dev1",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-own222",
				label: "dev2",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-sib333",
				label: "logs",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
		];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({ session_id: "session:s1", block: sessionBlocks[0] }),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({ session_id: "session:s1", label: "ws", windows: [{ window_id: "w1" }] }),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: sessionBlocks }) };
				}
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-hnd444"] }) };
				}
				if (args[0] === "api") {
					return { ok: true, stdout: JSON.stringify({ layer_id: "l1", revision: 1 }) };
				}
				if (args[0] === "wait") {
					return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
				}
				if (args[0] === "capture") return { ok: true, stdout: "ok\n" };
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const persistedEntries = [
			{
				type: "custom",
				customType: PANES_ENTRY_TYPE,
				data: {
					version: 1,
					sessionId: "session:s1",
					panes: [
						{
							blockId: "block:01a2-own111",
							label: "dev1",
							role: "owned",
							writable: true,
							wakeOnFail: false,
							placement: "split-right",
							createdAt: 1,
						},
						{
							blockId: "block:01a2-own222",
							label: "dev2",
							role: "owned",
							writable: true,
							wakeOnFail: false,
							placement: "split-right",
							createdAt: 2,
						},
					],
				},
			},
		];
		const ctx = { hasUI: true, cwd: "/repo", sessionManager: { getBranch: () => persistedEntries } };
		await fake.handlers.get("session_start")?.({}, ctx);

		// Closing own111 via rex_pane close MUST NOT make it reappear as an untracked sibling
		await fake.tools.get("rex_pane")!.execute("c1", { action: "close", target: "dev1" });
		const afterClose = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(afterClose.systemPrompt).not.toContain("own111");
		expect(afterClose.systemPrompt).toContain("logs [sib333]");

		// Closing sib333 via PaneWatcher block_closed prunes it even though untracked
		proc.eventStreams[0].emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:s1",
					event: { type: "block_closed", payload: { block_id: "block:01a2-sib333" } },
				},
			}),
		);
		const afterWatcherClose = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(afterWatcherClose.systemPrompt).not.toContain("sib333");

		// /rex watch refreshes sibling topology from listBlocks (picking up a new sibling sib555)
		sessionBlocks = [
			sessionBlocks[0],
			sessionBlocks[2],
			{
				block_id: "block:01a2-sib555",
				label: "shell-new",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-sib666",
				label: "extra",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
		];
		await fake.commands.get("rex")!.handler("watch sib555", ctx);
		const afterWatch = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(afterWatch.systemPrompt).toContain("extra [sib666]");

		// /rex clean closes own222 -> MUST NOT reappear as an untracked sibling
		await fake.commands.get("rex")!.handler("clean", ctx);
		const afterClean = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(afterClean.systemPrompt).not.toContain("own222");
		expect(afterClean.systemPrompt).toContain("extra [sib666]");

		// /rex unwatch sib555 leaves pane open -> SHOULD move to Other panes in session
		await fake.commands.get("rex")!.handler("unwatch sib555", ctx);
		const afterUnwatch = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(afterUnwatch.systemPrompt).toContain("shell-new [sib555]");

		// Handoff auto-close prunes the closed block even if a concurrent list cached it
		sessionBlocks = [
			...sessionBlocks,
			{
				block_id: "block:01a2-hnd444",
				label: "auth",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
		];
		await fake.commands.get("rex")!.handler("panes", ctx);
		await fake.tools.get("rex_pane")!.execute(
			"h1",
			{ action: "handoff", command: ["gh", "auth", "login"], label: "auth" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		const afterHandoff = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(afterHandoff.systemPrompt).not.toContain("hnd444");
	});

	test("autoRename retries after failure, serializes overlapping renames, and skips revive/non-UI before_agent_start", async () => {
		const appliedOrder: string[] = [];
		let failFirst = true;
		let releaseFirstRename!: () => void;
		let firstRenameStarted!: () => void;
		const firstRenameGate = new Promise<void>((r) => {
			firstRenameStarted = r;
		});
		let slowNext = false;

		const proc = createMemoryRexProcessAdapter({
			exec: async (_bin, args) => {
				if (args[0] === "block" && args[1] === "rename") {
					const label = args[3];
					if (failFirst) {
						failFirst = false;
						return { ok: false, error: "rex_timeout" };
					}
					if (slowNext) {
						slowNext = false;
						firstRenameStarted();
						await new Promise<void>((r) => {
							releaseFirstRename = r;
						});
					}
					appliedOrder.push(label);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const fake = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "block" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		let title = "Initial Title";
		const ctx = { hasUI: true, sessionManager: { getBranch: () => [], getSessionName: () => title } };

		// 1. Revive and non-UI before_agent_start do not trigger autoRename
		fake.handlers.get("before_agent_start")?.({ systemPrompt: "Sys", reason: "revive" }, ctx);
		fake.handlers.get("before_agent_start")?.({ systemPrompt: "Sys" }, { ...ctx, hasUI: false });
		await Promise.resolve();
		await Promise.resolve();
		expect(proc.calls.filter((c) => c.args[1] === "rename")).toHaveLength(0);

		// 2. First attempt fails -> does not cache label, next attempt retries and succeeds
		await fake.handlers.get("agent_end")?.({}, ctx);
		expect(appliedOrder).toEqual([]);
		await fake.handlers.get("agent_end")?.({}, ctx);
		expect(appliedOrder).toEqual(["Initial Title"]);

		// 3. Overlapping title changes execute strictly in order (never leave Rex on the older label)
		slowNext = true;
		const ctxOlder = { hasUI: true, sessionManager: { getSessionName: () => "Older Title" } };
		const ctxNewer = { hasUI: true, sessionManager: { getSessionName: () => "Newer Title" } };
		const p1 = fake.handlers.get("agent_end")?.({}, ctxOlder);
		await firstRenameGate;
		const p2 = fake.handlers.get("agent_end")?.({}, ctxNewer);
		// While p1 is still blocked, p2 must not have started yet
		expect(appliedOrder).toEqual(["Initial Title"]);
		releaseFirstRename();
		await Promise.all([p1, p2]);
		expect(appliedOrder).toEqual(["Initial Title", "Older Title", "Newer Title"]);
	});
});
