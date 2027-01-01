import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createOmpRexExtension,
	type OmpCustomMessage,
	type OmpExtensionApi,
	type OmpExtensionContext,
} from "../extensions/index.ts";
import { DEFAULT_CONFIG, type OmpRexConfig } from "../src/config.ts";
import { PANES_ENTRY_TYPE } from "../src/pane-registry.ts";
import { REX_CONTEXT_MARKER } from "../src/rex-context.ts";
import type { RexPaneToolDefinition } from "../src/rex-pane-tool.ts";
import type { RexRemoteToolDefinition } from "../src/rex-remote-tool.ts";
import type { RexUiComponent, RexUiTheme } from "../src/rex-ui.ts";
import type { ProcessExecResult } from "../src/rex.ts";
import { createMemoryRexProcessAdapter, type MemoryRexProcessAdapter } from "./adapters.ts";
import { blockClosedLine, blockEventLine, flushAsync, sessionEventLine } from "./helpers.ts";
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
	const remoteTools = new Map<string, RexRemoteToolDefinition>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const sentMessages: Array<{ msg: unknown; opts: unknown }> = [];
	const renderers = new Map<
		string,
		(
			message: OmpCustomMessage,
			options: { readonly expanded?: boolean } | undefined,
			theme: RexUiTheme,
		) => RexUiComponent | undefined
	>();
	const shortcuts = new Map<
		string,
		{
			readonly description?: string;
			readonly handler: (ctx: OmpExtensionContext) => Promise<void> | void;
		}
	>();

	const pi: OmpExtensionApi = {
		on(event, handler) {
			handlers.set(event, handler as (event: unknown, ctx: OmpExtensionContext) => unknown);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		registerTool(tool) {
			if (tool.name === "rex_remote") remoteTools.set(tool.name, tool);
			else tools.set(tool.name, tool);
		},
		appendEntry(customType, data) {
			appended.push({ customType, data });
		},
		sendMessage(msg, opts) {
			sentMessages.push({ msg, opts });
		},
		registerMessageRenderer(customType, renderer) {
			renderers.set(customType, renderer);
		},
		registerShortcut(shortcut, options) {
			shortcuts.set(shortcut, options);
		},
	};

	return { pi, handlers, commands, tools, remoteTools, appended, sentMessages, renderers, shortcuts };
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

		// Switch to Session B while listBlocks FAILS -> Session A panes MUST still be cleared (Session B's persisted pane is kept until a listing can vouch for it), and Session A's in-flight wake MUST NOT fire into Session B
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
		expect(listAfterFailedSwitch.content[0].text).not.toContain("dev [live01]");
		expect(listAfterFailedSwitch.content[0].text).toContain("branch-pane [br0002]");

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

	test("autoRename skips non-UI lifecycle hooks, aborts in-flight/queued renames on shutdown, and keeps sessionLabel consistent", async () => {
		const renameSignals: AbortSignal[] = [];
		const applied: string[] = [];
		let inspectSessionLabel = "Old Label";
		let holdNextInspect = false;
		let inspectStarted!: () => void;
		let inspectGate = new Promise<void>((r) => {
			inspectStarted = r;
		});
		let releaseInspect!: () => void;
		let blockFirstRename = false;
		let firstRenameStarted!: () => void;
		const firstRenameGate = new Promise<void>((r) => {
			firstRenameStarted = r;
		});
		let releaseFirstRename!: () => void;
		let throwOnRename = false;
		const proc = createMemoryRexProcessAdapter({
			exec: async (_bin, args, _timeout, signal) => {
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
					const labelAtStart = inspectSessionLabel;
					if (holdNextInspect) {
						holdNextInspect = false;
						inspectStarted();
						await new Promise<void>((r) => {
							releaseInspect = r;
						});
					}
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							label: labelAtStart,
							windows: [{}],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if ((args[0] === "block" || args[0] === "session") && args[1] === "rename") {
					if (throwOnRename) {
						throw new Error("unexpected adapter throw");
					}
					if (signal) renameSignals.push(signal);
					if (blockFirstRename) {
						blockFirstRename = false;
						firstRenameStarted();
						await new Promise<void>((r) => {
							releaseFirstRename = r;
						});
						if (signal?.aborted) return { ok: false, error: "aborted" };
					}
					applied.push(args[3]);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		// 1. Non-UI session_start, session_switch, agent_end MUST NOT trigger autoRename
		const fakeHeadless = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "block" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fakeHeadless.pi);
		const nonUiCtx: OmpExtensionContext = {
			hasUI: false,
			sessionManager: { getBranch: () => [], getSessionName: () => "Headless Task" },
		};
		await fakeHeadless.handlers.get("session_start")?.({}, nonUiCtx);
		await fakeHeadless.handlers.get("session_switch")?.({}, nonUiCtx);
		await fakeHeadless.handlers.get("agent_end")?.({}, nonUiCtx);
		expect(applied).toEqual([]);

		// 2a. session mode preserves external Rex session rename on dedup fast path
		const fakeSession = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "session" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fakeSession.pi);
		let currentSessionName = "Feature Work";
		const uiCtx: OmpExtensionContext = {
			hasUI: true,
			sessionManager: { getBranch: () => [], getSessionName: () => currentSessionName },
		};
		await fakeSession.handlers.get("session_start")?.({}, uiCtx);
		expect(applied).toEqual(["Feature Work"]);
		// External user rename in Rex -> reconcileSession reads "User Renamed"; dedup fast path must not clobber it
		inspectSessionLabel = "User Renamed";
		await fakeSession.handlers.get("session_switch")?.({}, uiCtx);
		expect(applied).toEqual(["Feature Work"]);
		const turnAfterExternal = fakeSession.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Sys" },
			uiCtx,
		) as { systemPrompt?: string };
		expect(turnAfterExternal.systemPrompt).toContain('session="User Renamed" [session:s1]');

		// 2b. stale in-flight inspectSession cannot overwrite a newer concurrent session rename
		inspectSessionLabel = "Stale Before Rename";
		holdNextInspect = true;
		inspectGate = new Promise<void>((r) => {
			inspectStarted = r;
		});
		const switchPromise = fakeSession.handlers.get("session_switch")?.({}, uiCtx) as Promise<void>;
		await inspectGate;
		currentSessionName = "Concurrent Title";
		await fakeSession.handlers.get("agent_end")?.({}, uiCtx);
		releaseInspect();
		await switchPromise;
		expect(applied).toEqual(["Feature Work", "Concurrent Title"]);
		const turnAfterRace = fakeSession.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Sys" },
			uiCtx,
		) as { systemPrompt?: string };
		expect(turnAfterRace.systemPrompt).toContain('session="Concurrent Title" [session:s1]');
		// 3. Unexpected exception inside autoRename is swallowed safely
		throwOnRename = true;
		await fakeSession.handlers.get("agent_end")?.(
			{},
			{ hasUI: true, sessionManager: { getSessionName: () => "Crashy Rename" } },
		);
		throwOnRename = false;

		// 4. session_shutdown aborts in-flight rename and suppresses queued renames
		const fakeShutdown = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "block" },
			env: { REX_BLOCK: "block:self" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fakeShutdown.pi);
		applied.length = 0;
		renameSignals.length = 0;
		blockFirstRename = true;
		const p1 = fakeShutdown.handlers.get("agent_end")?.(
			{},
			{ hasUI: true, sessionManager: { getSessionName: () => "In-Flight" } },
		);
		await firstRenameGate;
		const p2 = fakeShutdown.handlers.get("agent_end")?.(
			{},
			{ hasUI: true, sessionManager: { getSessionName: () => "Queued After Shutdown" } },
		);
		await fakeShutdown.handlers.get("session_shutdown")?.({}, { hasUI: true });
		expect(renameSignals[0]?.aborted).toBe(true);
		releaseFirstRename();
		await Promise.all([p1, p2]);
		expect(applied).toEqual([]);
	});

	test("suppresses duplicate PaneWatcher events and notifications during handoff, wait, and /rex clean", async () => {
		const fake = createFakePi();
		const notes: Array<{ msg: string; level: string }> = [];
		let spawnN = 0;
		let waitMode: "handoffClose" | "handoffKeep" | "handoffTimeout" | "waitFail" = "handoffClose";

		const emitEvent = (event: Record<string, unknown>) => {
			const stream = proc.eventStreams[proc.eventStreams.length - 1];
			stream?.emitLine(JSON.stringify({ type: "session_event", payload: { event } }));
		};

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
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "split") {
					spawnN++;
					return { ok: true, stdout: JSON.stringify({ block_ids: [`block:01a2-live0${spawnN}`] }) };
				}
				if (args[0] === "api" && args[1] === "call") {
					return { ok: true, stdout: JSON.stringify({ layer_id: "l1", revision: 1 }) };
				}
				if (args[0] === "wait") {
					const targetId = args[3];
					if (waitMode === "handoffClose") {
						// Live watcher receives child_exited before wait returns
						emitEvent({
							type: "block_event",
							payload: {
								block_id: targetId,
								creator_name: "com.superlogical.terminal",
								name: "child_exited",
								payload: { exit_code: 0 },
							},
						});
						return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
					}
					if (waitMode === "handoffKeep") {
						return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) };
					}
					if (waitMode === "handoffTimeout") {
						return { ok: false, error: "wait timed out" };
					}
					// waitFail: live watcher sees non-zero exit concurrently on a wakeOnFail pane
					emitEvent({
						type: "block_event",
						payload: {
							block_id: targetId,
							creator_name: "com.superlogical.terminal",
							name: "child_exited",
							payload: { exit_code: 1, error: "exit status 1" },
						},
					});
					return {
						ok: false,
						error: "exit status 1",
						exitCode: 1,
						stdout: JSON.stringify({ exit_code: 1, error: "exit status 1" }),
					};
				}
				if (args[0] === "capture") return { ok: true, stdout: "done\n" };
				if (args[0] === "block" && args[1] === "close") {
					// Live watcher receives block_closed while closeBlocks is in flight
					for (const id of args.slice(2)) {
						emitEvent({ type: "block_closed", payload: { block_id: id } });
					}
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const ctx: OmpExtensionContext = {
			hasUI: true,
			ui: { notify: (msg, level) => notes.push({ msg, level }) },
			sessionManager: { getBranch: () => [] },
		};
		await fake.handlers.get("session_start")?.({}, ctx);

		// 1. Handoff auto-close with concurrent child_exited + block_closed on live PaneWatcher
		const ho1 = await fake.tools.get("rex_pane")!.execute(
			"h1",
			{ action: "handoff", command: ["gh", "auth"], label: "auth" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(ho1.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: true });
		// Only the handoff-opened notice should be emitted (no duplicate exited/closed notices)
		expect(notes).toHaveLength(1);
		expect(notes[0].msg).toContain("Interactive handoff opened");
		const turn1 = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turn1.systemPrompt).not.toContain("Recent Rex pane events:");

		// 2. Handoff with closeOnExit: false where child_exited arrives on watcher AFTER handoff returns
		notes.length = 0;
		waitMode = "handoffKeep";
		const ho2 = await fake.tools.get("rex_pane")!.execute(
			"h2",
			{ action: "handoff", command: ["echo", "hi"], label: "keep", closeOnExit: false },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(ho2.details).toMatchObject({ outcome: "exited", exitCode: 0, closed: false });
		emitEvent({
			type: "block_event",
			payload: {
				block_id: "block:01a2-live02",
				creator_name: "com.superlogical.terminal",
				name: "child_exited",
				payload: { exit_code: 0 },
			},
		});
		expect(notes).toHaveLength(1);
		const turn2 = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turn2.systemPrompt).not.toContain("Recent Rex pane events:");

		// 3. rex_pane wait on a wakeOnFail owned pane suppresses duplicate event, notification, and wake
		notes.length = 0;
		await fake.tools.get("rex_pane")!.execute(
			"sp3",
			{ action: "spawn", command: ["bun", "test"], label: "tests", wakeOnFail: true },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		waitMode = "waitFail";
		const wt3 = await fake.tools.get("rex_pane")!.execute("w3", {
			action: "wait",
			target: "tests",
		});
		expect(wt3.details).toMatchObject({ outcome: "exited", exitCode: 1 });
		await Promise.resolve();
		expect(notes).toEqual([]);
		expect(fake.sentMessages).toEqual([]);

		// 4. Handoff timeout releases suppression so a later exit IS notified & recorded normally
		notes.length = 0;
		waitMode = "handoffTimeout";
		await fake.tools.get("rex_pane")!.execute(
			"h4",
			{ action: "handoff", command: ["vim"], label: "editor" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(notes).toHaveLength(1);
		emitEvent({
			type: "block_event",
			payload: {
				block_id: "block:01a2-live04",
				creator_name: "com.superlogical.terminal",
				name: "child_exited",
				payload: { exit_code: 0 },
			},
		});
		expect(notes).toHaveLength(2);
		expect(notes[1].msg).toContain("exited with code 0");

		// 5. Unsuppressed exit from step 4 DOES appear in "Recent Rex pane events:" before draining
		notes.length = 0;
		const turnWithExit = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turnWithExit.systemPrompt).toContain("Recent Rex pane events:");
		expect(turnWithExit.systemPrompt).toContain("exited with code 0");

		// 6. rex_pane close suppresses concurrent block_closed watcher notification & orphaned event
		await fake.tools.get("rex_pane")!.execute(
			"sp5",
			{ action: "spawn", command: ["sleep", "60"], label: "temp" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		notes.length = 0;
		const closeRes = await fake.tools.get("rex_pane")!.execute("cl5", {
			action: "close",
			target: "temp",
		});
		expect(closeRes.isError).toBeFalsy();
		expect(notes).toEqual([]);
		const turnAfterClose = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turnAfterClose.systemPrompt).not.toContain("Recent Rex pane events:");

		// 7. /rex clean suppresses watcher block_closed notification & orphaned events
		notes.length = 0;
		await fake.commands.get("rex")!.handler("clean", ctx);
		expect(notes).toHaveLength(1);
		expect(notes[0].msg).toContain("Closed 3 owned companion panes");
		const turnAfterClean = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(turnAfterClean.systemPrompt).not.toContain("Recent Rex pane events:");
	});

	test("runs interactive worker end-to-end over PaneWatcher's single event stream with blocked alerts and clean completion", async () => {
		const fake = createFakePi();
		const notes: Array<{ msg: string; level: string }> = [];
		let markProbeStarted!: () => void;
		const probeStarted = new Promise<void>((resolve) => {
			markProbeStarted = resolve;
		});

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
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-wrk001"] }) };
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "com.superlogical.terminal.program_status") {
					markProbeStarted();
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "capture") {
					return { ok: true, stdout: "check 1 ok\nAll checks passed\n" };
				}
				return { ok: true, stdout: "" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: "block:01a2-self00" },
			execPath: "/opt/omp/bin/omp",
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const ctx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			sessionManager: { getBranch: () => [] },
			ui: { notify: (msg, level) => notes.push({ msg, level }) },
		};
		await fake.handlers.get("session_start")?.({}, ctx);

		let settled = false;
		const workerPromise = fake.tools
			.get("rex_pane")!
			.execute(
				"w1",
				{ action: "worker", wait: true, prompt: "Run checks", label: "checker" },
				undefined,
				undefined,
				{ cwd: "/repo" },
			)
			.then((res) => {
				settled = true;
				return res;
			});

		await probeStarted;
		await Promise.resolve();

		// Verify spawnBlock used options.execPath via resolveOmpBinPath, ["--", "Run checks"], and the login shell
		const splitCall = proc.calls.find((c) => c.args[0] === "split");
		expect(splitCall).toBeDefined();
		expect(splitCall!.args).not.toContain("--shell=none");
		expect(splitCall!.args).toContain("--focus=false");
		const sepIdx = splitCall!.args.indexOf("--");
		expect(splitCall!.args.slice(sepIdx + 1)).toEqual(["/opt/omp/bin/omp", "--", "Run checks"]);

		// Verify ONLY ONE rex events stream is spawned (PaneWatcher's live stream, zero duplicate fallback streams)
		expect(proc.eventStreams).toHaveLength(1);
		expect(settled).toBe(false);

		const emitBlockEvent = (name: string, payload: Record<string, unknown>) => {
			proc.eventStreams[0].emitLine(
				JSON.stringify({
					type: "session_event",
					payload: {
						session_id: "session:s1",
						event: {
							type: "block_event",
							payload: {
								block_id: "block:01a2-wrk001",
								creator_name: "com.superlogical.terminal",
								name,
								payload,
							},
						},
					},
				}),
			);
		};

		// Emit blocked permission status -> warns UI with /rex focus hint, never steals focus, keeps waiting
		emitBlockEvent("program_status_changed", {
			id: "",
			record: {
				state: "blocked",
				kind: "permission",
				msg: "Allow bash?",
				app: "omp",
			},
		});
		await Promise.resolve();

		expect(notes).toHaveLength(1);
		expect(notes[0].level).toBe("warning");
		expect(notes[0].msg).toContain('"checker" [wrk001]');
		expect(notes[0].msg).toContain("blocked(permission): Allow bash?");
		expect(notes[0].msg).toContain("/rex focus wrk001");
		expect(proc.calls.filter((c) => c.args[0] === "block" && c.args[1] === "focus")).toHaveLength(0);
		expect(settled).toBe(false);
		expect(proc.eventStreams).toHaveLength(1);

		// Emit done status -> resolves cleanly, captures output, leaves pane open, no duplicate toast, no stale unreadEvents
		emitBlockEvent("program_status_changed", {
			id: "",
			record: {
				state: "done",
				msg: "Checks complete",
				app: "omp",
			},
		});

		const workerRes = await workerPromise;
		expect(workerRes.isError).toBeFalsy();
		expect(workerRes.details).toMatchObject({
			action: "worker",
			mode: "interactive",
			waitFor: "status",
			outcome: "status_done",
			closed: false,
			output: "check 1 ok\nAll checks passed",
		});
		expect(workerRes.content[0].text).toContain("status=done");
		expect(workerRes.content[0].text).toContain("All checks passed");
		expect(proc.calls.filter((c) => c.args[0] === "block" && c.args[1] === "close")).toHaveLength(0);
		expect(proc.calls.filter((c) => c.args[0] === "block" && c.args[1] === "focus")).toHaveLength(0);
		expect(notes).toHaveLength(1);
		expect(proc.eventStreams).toHaveLength(1);

		// Next turn context reflects tracked pane without stale unread events
		const nextTurn = fake.handlers.get("before_agent_start")?.(
			{ systemPrompt: "Base" },
			ctx,
		) as { systemPrompt?: string };
		expect(nextTurn.systemPrompt).toContain(REX_CONTEXT_MARKER);
		expect(nextTurn.systemPrompt).toContain("checker [wrk001]");
		expect(nextTurn.systemPrompt).not.toContain("Recent Rex pane events:");

		await fake.handlers.get("session_shutdown")?.({}, ctx);
	});

	test("supports /rex agents warning on blocked sibling and /rex focus for tracked and sibling panes", async () => {
		const fake = createFakePi();
		const notes: Array<{ msg: string; level: string }> = [];
		const focusedBlocks: string[] = [];

		const sessionBlocks = [
			{
				block_id: "block:01a2-self00",
				label: "omp",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-own100",
				label: "worker-a",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-sib200",
				label: "codex-sib",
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
						stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: sessionBlocks }) };
				}
				if (args[0] === "split") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-own100"] }) };
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "com.superlogical.terminal.program_status") {
					const payload = JSON.parse(args[3]) as { block_id: string };
					if (payload.block_id === "block:01a2-sib200") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [
									{
										state: "blocked",
										kind: "permission",
										msg: "Approve git push?",
										app: "codex",
									},
								],
							}),
						};
					}
					if (payload.block_id === "block:01a2-own100") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [
									{
										state: "working",
										msg: "Running suite",
										app: "omp",
									},
								],
							}),
						};
					}
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					focusedBlocks.push(args[2]);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const rexCmd = fake.commands.get("rex")!;
		expect(rexCmd.description).toContain("agents");
		expect(rexCmd.description).toContain("focus");

		const ctx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			sessionManager: { getBranch: () => [] },
			ui: { notify: (msg, level) => notes.push({ msg, level }) },
		};
		await fake.handlers.get("session_start")?.({}, ctx);

		// Spawn a tracked interactive worker (non-blocking) so registry has worker-a
		await fake.tools.get("rex_pane")!.execute(
			"w-bg",
			{ action: "worker", prompt: "Run suite", label: "worker-a" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);

		// /rex agents warns when a sibling agent is blocked and never steals focus
		await rexCmd.handler("agents", ctx);
		expect(notes).toHaveLength(1);
		expect(notes[0].level).toBe("warning");
		expect(notes[0].msg).toContain('BLOCKED(permission) codex "codex-sib" [sib200]');
		expect(notes[0].msg).toContain("Approve git push?");
		expect(notes[0].msg).toContain('WORKING omp "worker-a" [own100] (worker:interactive)');
		expect(notes[0].msg).toContain("/rex focus <shortId>");
		expect(focusedBlocks).toEqual([]);

		// /rex focus resolves a tracked pane by label
		notes.length = 0;
		await rexCmd.handler("focus worker-a", ctx);
		expect(notes).toEqual([{ level: "info", msg: 'Focused Rex pane "worker-a" [own100].' }]);
		expect(focusedBlocks).toEqual(["block:01a2-own100"]);

		// /rex focus resolves an untracked sibling block by short ID
		notes.length = 0;
		await rexCmd.handler("focus sib200", ctx);
		expect(notes).toEqual([{ level: "info", msg: 'Focused Rex pane "codex-sib" [sib200].' }]);
		expect(focusedBlocks).toEqual(["block:01a2-own100", "block:01a2-sib200"]);

		await fake.handlers.get("session_shutdown")?.({}, ctx);
	});
});

const SELF = "block:01a2-self00";
const THEME: RexUiTheme = { fg: (color, text) => `<${color}>${text}</${color}>` };

function terminal(blockId: string, label: string) {
	return {
		block_id: blockId,
		label,
		creator_name: "com.superlogical.terminal",
		flavor: "com.superlogical.terminal.shell",
		placement: "placed",
	};
}

/** Rex process stub for a session with a self block, one sibling, and spawnable companion panes. */
function createSessionProc(opts: { capture?: string; waitExitCode?: number } = {}) {
	const spawned: string[] = [];
	const proc = createMemoryRexProcessAdapter({
		exec: (_bin, args) => {
			if (args[0] === "block" && args[1] === "inspect") {
				return {
					ok: true,
					stdout: JSON.stringify({ session_id: "session:s1", block: terminal(SELF, "omp") }),
				};
			}
			if (args[0] === "session" && args[1] === "inspect") {
				return {
					ok: true,
					stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }),
				};
			}
			if (args[0] === "block" && args[1] === "ls") {
				return {
					ok: true,
					stdout: JSON.stringify({
						blocks: [
							terminal(SELF, "omp"),
							terminal("block:01a2-sib200", "logs"),
							...spawned.map((id) => terminal(id, "dev")),
						],
					}),
				};
			}
			if (args[0] === "split" || args[0] === "run") {
				spawned.push("block:01a2-own100");
				return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-own100"] }) };
			}
			if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
				return { ok: true, stdout: JSON.stringify({ foreground: { pid: 9, name: "bun" } }) };
			}
			if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
				return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
			}
			if (args[0] === "capture") {
				return { ok: true, stdout: opts.capture ?? "" };
			}
			if (args[0] === "wait" && opts.waitExitCode !== undefined) {
				return opts.waitExitCode === 0
					? { ok: true, stdout: JSON.stringify({ exit_code: 0 }) }
					: {
							ok: false,
							error: "exit status 1",
							exitCode: opts.waitExitCode,
							stdout: JSON.stringify({ exit_code: opts.waitExitCode, error: "exit status 1" }),
						};
			}
			if (args[0] === "block" && args[1] === "close") {
				return { ok: true, stdout: "" };
			}
			return { ok: true, stdout: "" };
		},
	});
	return proc;
}

function createUiCtx(overrides: Partial<NonNullable<OmpExtensionContext["ui"]>> = {}) {
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const notes: Array<{ msg: string; level: string }> = [];
	const ctx: OmpExtensionContext = {
		hasUI: true,
		cwd: "/repo",
		sessionManager: { getBranch: () => [] },
		ui: {
			notify: (msg, level) => notes.push({ msg, level }),
			setStatus: (key, text) => statuses.push({ key, text }),
			theme: THEME,
			...overrides,
		},
	};
	return { ctx, statuses, notes, lastStatus: () => statuses.at(-1)?.text };
}

describe("omp-rex live status bar", () => {
	test("tracks pane count, blocked and errored states, and clears when panes close", async () => {
		const fake = createFakePi();
		const proc = createSessionProc();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const ui = createUiCtx();
		const rexCmd = fake.commands.get("rex")!;

		await fake.handlers.get("session_start")?.({}, ui.ctx);
		expect(ui.statuses.length).toBeGreaterThan(0);
		expect(ui.statuses.every((s) => s.key === "omp-rex" && s.text === undefined)).toBe(true);

		await fake.tools.get("rex_pane")!.execute(
			"spawn",
			{ action: "spawn", command: ["bun", "run", "dev"], label: "dev" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(ui.lastStatus()).toBe("<dim>rex: 1 pane</dim>");

		await rexCmd.handler("watch sib200", ui.ctx);
		expect(ui.lastStatus()).toBe("<dim>rex: 2 panes</dim>");

		const stream = proc.eventStreams.at(-1)!;
		stream.emitLine(
			blockEventLine("block:01a2-sib200", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "approval", msg: "Approve?" },
			}),
		);
		await flushAsync();
		expect(ui.lastStatus()).toBe("<warning>rex: 2 panes · 1 blocked!</warning>");

		stream.emitLine(
			blockEventLine("block:01a2-sib200", "program_status_changed", {
				id: "",
				record: { state: "working", msg: "Running" },
			}),
		);
		await flushAsync();
		expect(ui.lastStatus()).toBe("<accent>rex: 2 panes · 1 working</accent>");

		stream.emitLine(
			blockEventLine("block:01a2-own100", "child_exited", { exit_code: 2, error: "boom" }),
		);
		await flushAsync();
		stream.emitLine(
			blockEventLine("block:01a2-sib200", "program_status_changed", {
				id: "",
				record: { state: "idle" },
			}),
		);
		await flushAsync();
		expect(ui.lastStatus()).toBe("<error>rex: 2 panes · 1 error</error>");

		stream.emitLine(blockClosedLine("block:01a2-own100"));
		await flushAsync();
		expect(ui.lastStatus()).toBe("<dim>rex: 1 pane</dim>");

		await rexCmd.handler("unwatch sib200", ui.ctx);
		expect(ui.lastStatus()).toBeUndefined();
		expect(ui.statuses.at(-1)?.key).toBe("omp-rex");
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("rex_pane wait that hydrates a non-zero exit repaints the bar without a watcher stream event", async () => {
		const fake = createFakePi();
		const proc = createSessionProc({ waitExitCode: 1 });
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const ui = createUiCtx();
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		const tool = fake.tools.get("rex_pane")!;
		await tool.execute(
			"spawn",
			{ action: "spawn", command: ["bun", "run", "dev"], label: "dev" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(ui.lastStatus()).toBe("<dim>rex: 1 pane</dim>");

		const waited = await tool.execute("wait", { action: "wait", target: "dev" });
		expect(waited.details).toMatchObject({ outcome: "exited", exitCode: 1 });
		expect(ui.lastStatus()).toBe("<error>rex: 1 pane · 1 error</error>");
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("clears the bar on session_shutdown and never repaints afterwards", async () => {
		const fake = createFakePi();
		const proc = createSessionProc();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off", closeOwnedOnExit: false },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const ui = createUiCtx();
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await fake.commands.get("rex")!.handler("watch sib200", ui.ctx);
		expect(ui.lastStatus()).toBe("<dim>rex: 1 pane</dim>");

		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
		expect(ui.lastStatus()).toBeUndefined();
		const callsAtShutdown = ui.statuses.length;

		await fake.commands.get("rex")!.handler("watch sib200 --wake", ui.ctx);
		expect(ui.statuses.slice(callsAtShutdown).every((s) => s.text === undefined)).toBe(true);
	});

	test("a throwing setStatus during session_shutdown never blocks watcher stop or owned-pane cleanup", async () => {
		const fake = createFakePi();
		const closed: string[] = [];
		const base = createSessionProc();
		const proc = createMemoryRexProcessAdapter({
			exec: async (bin, args, ...rest) => {
				if (args[0] === "block" && args[1] === "close") {
					closed.push(...args.slice(2));
					return { ok: true, stdout: "" };
				}
				return (base as unknown as { exec: (...a: unknown[]) => Promise<never> }).exec(bin, args, ...rest);
			},
		});
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off", closeOwnedOnExit: true },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		let throwOnSetStatus = false;
		const ui = createUiCtx({
			setStatus: () => {
				if (throwOnSetStatus) throw new Error("ui torn down");
			},
		});
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await fake.tools.get("rex_pane")!.execute(
			"spawn",
			{ action: "spawn", command: ["bun", "run", "dev"], label: "dev" },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(proc.eventStreams.length).toBeGreaterThan(0);

		throwOnSetStatus = true;
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
		expect(proc.eventStreams.every((s) => s.killed)).toBe(true);
		expect(closed).toEqual(["block:01a2-own100"]);
	});

	test("stays hidden when statusBar is disabled, outside Rex, or without UI", async () => {
		const off = createFakePi();
		const offProc = createSessionProc();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off", statusBar: false },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: offProc,
		})(off.pi);
		const offUi = createUiCtx();
		await off.handlers.get("session_start")?.({}, offUi.ctx);
		await off.commands.get("rex")!.handler("watch sib200", offUi.ctx);
		expect(offUi.statuses.length).toBeGreaterThan(0);
		expect(offUi.statuses.every((s) => s.text === undefined)).toBe(true);
		off.handlers.get("before_agent_start")?.({ systemPrompt: "System." }, offUi.ctx);
		expect(offUi.statuses.every((s) => s.text === undefined)).toBe(true);
		await off.handlers.get("session_shutdown")?.({}, offUi.ctx);

		const outside = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: {},
			argv: ["omp", "cli.ts"],
			rexProcess: createSessionProc(),
		})(outside.pi);
		const outUi = createUiCtx();
		await outside.handlers.get("session_start")?.({}, outUi.ctx);
		outside.handlers.get("before_agent_start")?.({ systemPrompt: "System." }, outUi.ctx);
		expect(outUi.statuses.every((s) => s.text === undefined)).toBe(true);

		const headless = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: createSessionProc(),
		})(headless.pi);
		const headlessUi = createUiCtx();
		const headlessCtx: OmpExtensionContext = { ...headlessUi.ctx, hasUI: false };
		await headless.handlers.get("session_start")?.({}, headlessCtx);
		await headless.commands.get("rex")!.handler("watch sib200", headlessCtx);
		expect(headlessUi.statuses).toEqual([]);
		await headless.handlers.get("session_shutdown")?.({}, headlessCtx);
	});

	test("refreshes before each agent turn so a session switch never leaves a stale bar", async () => {
		const fake = createFakePi();
		const proc = createSessionProc();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const ui = createUiCtx();
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await fake.commands.get("rex")!.handler("watch sib200", ui.ctx);
		expect(ui.lastStatus()).toBe("<dim>rex: 1 pane</dim>");

		// A new session with no persisted panes empties the registry and the bar.
		await fake.handlers.get("session_switch")?.({}, ui.ctx);
		expect(ui.lastStatus()).toBeUndefined();

		const before = ui.statuses.length;
		fake.handlers.get("before_agent_start")?.({ systemPrompt: "System." }, ui.ctx);
		expect(ui.statuses.length).toBe(before + 1);
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});
});

describe("omp-rex wake cards", () => {
	test("registers a pane-event renderer and sends structured card details with each wake", async () => {
		const fake = createFakePi();
		const proc = createSessionProc({ capture: "compiling\nError: port already in use\n" });
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const renderer = fake.renderers.get("omp-rex:pane-event");
		expect(renderer).toBeDefined();

		const ui = createUiCtx();
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await fake.commands.get("rex")!.handler("watch sib200 --wake", ui.ctx);
		proc.eventStreams.at(-1)!.emitLine(
			blockEventLine("block:01a2-sib200", "child_exited", { exit_code: 1, error: "exit status 1" }),
		);
		await flushAsync();

		expect(fake.sentMessages).toHaveLength(1);
		const msg = fake.sentMessages[0].msg as OmpCustomMessage;
		expect(msg.customType).toBe("omp-rex:pane-event");
		expect(msg.content).toContain("port already in use");
		expect(msg.details).toEqual({
			blockId: "block:01a2-sib200",
			label: "logs",
			role: "watched",
			reason: "exited with code 1 (exit status 1)",
			tail: "compiling\nError: port already in use",
		});

		const collapsed = renderer!(msg, { expanded: false }, THEME)!.render(240).join("\n");
		expect(collapsed).toContain("logs");
		expect(collapsed).toContain("exited with code 1");
		expect(collapsed).toContain("(expand for output tail)");
		expect(collapsed).not.toContain("compiling");

		const expanded = renderer!(msg, { expanded: true }, THEME)!.render(240).join("\n");
		expect(expanded).toContain("compiling");
		expect(expanded).toContain("Error: port already in use");
		expect(expanded).not.toContain("(expand for output tail)");

		const defaulted = renderer!(msg, undefined, THEME)!.render(240).join("\n");
		expect(defaulted).toContain("(expand for output tail)");

		// Messages without card details (for example from older sessions) fall back to default rendering.
		expect(renderer!({ customType: "omp-rex:pane-event", content: "plain" }, undefined, THEME)).toBeUndefined();
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});
});

describe("omp-rex /rex interactive and lua wiring", () => {
	function setup(extra: { env?: NodeJS.ProcessEnv; homeDir?: string; execPath?: string } = {}) {
		const fake = createFakePi();
		const proc = createSessionProc();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF, ...extra.env },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
			...(extra.homeDir ? { homeDir: extra.homeDir } : {}),
			...(extra.execPath ? { execPath: extra.execPath } : {}),
		})(fake.pi);
		return { fake, proc, rexCmd: fake.commands.get("rex")! };
	}

	test("forwards ctx.ui.select to /rex focus, watch, and unwatch only when the UI is available", async () => {
		const { fake, rexCmd } = setup();
		const selections: Array<{ title: string; options: string[] }> = [];
		const pick = (matcher: string) => async (title: string, options: string[]) => {
			selections.push({ title, options });
			return options.find((o) => o.includes(matcher));
		};

		const focusUi = createUiCtx({ select: pick("logs") });
		await fake.handlers.get("session_start")?.({}, focusUi.ctx);
		await rexCmd.handler("focus", focusUi.ctx);
		expect(selections.at(-1)?.title).toBe("Focus Rex pane");
		expect(focusUi.notes.at(-1)).toEqual({ level: "info", msg: 'Focused Rex pane "logs" [sib200].' });

		const watchUi = createUiCtx({ select: pick("logs") });
		await rexCmd.handler("watch --writable", watchUi.ctx);
		expect(selections.at(-1)?.title).toBe("Watch Rex pane");
		expect(watchUi.notes.at(-1)).toEqual({
			level: "info",
			msg: 'Watching "logs" [sib200] (rw, wake=false).',
		});

		const unwatchUi = createUiCtx({ select: pick("logs") });
		await rexCmd.handler("unwatch", unwatchUi.ctx);
		expect(selections.at(-1)?.title).toBe("Unwatch Rex pane");
		expect(unwatchUi.notes.at(-1)).toEqual({
			level: "info",
			msg: 'Stopped watching "logs" [sib200] (pane left open).',
		});

		const cancelUi = createUiCtx({ select: async () => undefined });
		await rexCmd.handler("focus", cancelUi.ctx);
		expect(cancelUi.notes.at(-1)).toEqual({ level: "info", msg: "Cancelled." });

		// Without hasUI the picker is never offered, even if a select function is present.
		const before = selections.length;
		const headless: OmpExtensionContext = {
			...createUiCtx({ select: pick("logs") }).ctx,
			hasUI: false,
		};
		await rexCmd.handler("focus", headless);
		await rexCmd.handler("watch", headless);
		await rexCmd.handler("unwatch", headless);
		expect(selections).toHaveLength(before);
		await fake.handlers.get("session_shutdown")?.({}, focusUi.ctx);
	});

	test("/rex lua --write honors the configured Rex config dir and the resolved omp binary", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-lua-"));
		try {
			const { rexCmd } = setup({
				env: { XDG_CONFIG_HOME: tmpDir },
				execPath: "/Users/u/.local/bin/omp",
			});
			const ui = createUiCtx();
			await rexCmd.handler("lua --write --no-env", ui.ctx);
			const luaPath = path.join(tmpDir, "rex", "omp.lua");
			expect(ui.notes.at(-1)?.level).toBe("info");
			expect(ui.notes.at(-1)?.msg).toContain(luaPath);
			expect(ui.notes.at(-1)?.msg).toContain('require("omp")');
			const content = fs.readFileSync(luaPath, "utf8");
			expect(content).toContain("omp_agents");
			expect(content).toContain("/Users/u/.local/bin/omp");
			expect(fs.statSync(luaPath).mode & 0o777).toBe(0o600);

			await rexCmd.handler("lua minimal --no-actions", ui.ctx);
			expect(ui.notes.at(-1)?.msg).toContain("/Users/u/.local/bin/omp");
			expect(ui.notes.at(-1)?.msg).not.toContain("omp_agents");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("/rex lua forwards the profile sessions dir and XDG_CONFIG_HOME init.lua hint", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-lua-env-"));
		try {
			const { rexCmd } = setup({
				env: { XDG_CONFIG_HOME: tmpDir, PI_CODING_AGENT_DIR: "/srv/agent" },
				execPath: "/Users/u/.local/bin/omp",
			});
			const ui = createUiCtx();
			await rexCmd.handler("lua --no-env", ui.ctx);
			expect(ui.notes.at(-1)?.msg).toContain('rex.match.under("/srv/agent/sessions")');
			expect(ui.notes.at(-1)?.msg).toContain(path.join(tmpDir, "rex", "init.lua"));

			await rexCmd.handler("lua --write --no-env", ui.ctx);
			const content = fs.readFileSync(path.join(tmpDir, "rex", "omp.lua"), "utf8");
			expect(content).toContain('rex.match.under("/srv/agent/sessions")');
			expect(ui.notes.at(-1)?.msg).toContain(path.join(tmpDir, "rex", "init.lua"));

			const profile = setup({ env: { OMP_PROFILE: "work" } });
			await profile.rexCmd.handler("lua minimal --no-actions", ui.ctx);
			expect(ui.notes.at(-1)?.msg).toContain("~/.omp/profiles/work/agent/sessions");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

// -- Multi-host panes, rex_remote, managed forwards, and their cleanup --

const GPU = "gpu-box";
const GPU_SESSION = "session:r1";
const LIVE = "block:01a2-live01";
const REM1 = "block:01a2-rem001";
const REM2 = "block:01a2-rem002";
const FAR1 = "block:01a2-far001";

interface HostCall {
	/** The Rex host the call is scoped to with `-S`; undefined for the local server. */
	readonly server: string | undefined;
	/** The arguments without a leading `-S <host>`. */
	readonly args: readonly string[];
	readonly signal: AbortSignal | undefined;
}

interface MultiHostProcOptions {
	/** What `block ls` lists per host (the empty key is the local session); a host without an entry does not answer. */
	readonly blocks?: Record<string, readonly unknown[]>;
	/** Runs before every reply, so a test can hold one back. */
	readonly before?: (call: HostCall) => Promise<void> | void;
	/** Replies ahead of the defaults; undefined falls through to them. */
	readonly reply?: (call: HostCall) => ProcessExecResult | undefined;
}

/** A `rex` process for a local session with a self block, plus whatever remote hosts a test configures. */
function createMultiHostProc(options: MultiHostProcOptions = {}): MemoryRexProcessAdapter {
	let spawned = 0;
	return createMemoryRexProcessAdapter({
		exec: async (_bin, args, _timeoutMs, signal) => {
			const server = args[0] === "-S" ? args[1] : undefined;
			const call: HostCall = { server, args: server === undefined ? args : args.slice(2), signal };
			await options.before?.(call);
			const custom = options.reply?.(call);
			if (custom) return custom;
			const [first, second] = call.args;
			if (first === "block" && second === "inspect") {
				return {
					ok: true,
					stdout: JSON.stringify({ session_id: "session:s1", block: terminal(SELF, "omp") }),
				};
			}
			if (first === "session" && second === "inspect") {
				return {
					ok: true,
					stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }),
				};
			}
			if (first === "block" && second === "ls") {
				const listed = options.blocks?.[server ?? ""];
				return listed
					? { ok: true, stdout: JSON.stringify({ blocks: listed }) }
					: { ok: false, error: "rex_server_unavailable" };
			}
			if (first === "split") {
				spawned++;
				const blockId = `block:01a2-new${String(spawned).padStart(3, "0")}`;
				return { ok: true, stdout: JSON.stringify({ block_ids: [blockId] }) };
			}
			if (first === "block" && second === "call" && call.args[4] === "process") {
				return { ok: true, stdout: JSON.stringify({ foreground: null, last_exit: null }) };
			}
			if (first === "block" && second === "call" && call.args[4] === "ports") {
				return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
			}
			return { ok: true, stdout: "{}" };
		},
	});
}

function multiHostSetup(options: MultiHostProcOptions & { config?: Partial<OmpRexConfig> } = {}) {
	const fake = createFakePi();
	const proc = createMultiHostProc(options);
	createOmpRexExtension({
		config: { ...DEFAULT_CONFIG, autoRename: "off", ...options.config },
		env: { REX_BLOCK: SELF },
		argv: ["omp", "cli.ts"],
		rexProcess: proc,
	})(fake.pi);
	return { fake, proc };
}

/** Holds back `gpu-box`'s block listing until `release()`; `held` settles once that listing is in flight. */
function holdGpuListing() {
	const held = Promise.withResolvers<void>();
	const open = Promise.withResolvers<void>();
	return {
		held: held.promise,
		release: open.resolve,
		before: async ({ server, args }: HostCall) => {
			if (server === GPU && args[0] === "block" && args[1] === "ls") {
				held.resolve();
				await open.promise;
			}
		},
	};
}

/** Stays pending until `signal` aborts, like a Rex call that hangs. */
function pendingUntilAborted(signal: AbortSignal | undefined): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	signal?.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

function persistedPane(blockId: string, extra: Record<string, unknown> = {}) {
	return {
		blockId,
		label: blockId.slice(-6),
		role: "owned",
		writable: true,
		wakeOnFail: false,
		placement: "split-right",
		createdAt: 1,
		...extra,
	};
}

const remotePane = (blockId: string, host: string, sessionId: string, extra: Record<string, unknown> = {}) =>
	persistedPane(blockId, { host, sessionId, ...extra });

function sessionWithPanes(panes: readonly unknown[]): OmpExtensionContext["sessionManager"] {
	return {
		getBranch: () => [
			{ type: "custom", customType: PANES_ENTRY_TYPE, data: { version: 1, sessionId: "session:s1", panes } },
		],
	};
}

interface PersistedSnapshot {
	readonly panes: ReadonlyArray<{ readonly blockId: string; readonly host?: string; readonly sessionId?: string }>;
}

const snapshotOf = (entry: { readonly data: unknown } | undefined) => entry?.data as PersistedSnapshot;
const idsOf = (snapshot: PersistedSnapshot) => snapshot.panes.map((pane) => pane.blockId).sort();
const argsOf = (proc: MemoryRexProcessAdapter) => proc.calls.map((call) => [...call.args]);

/** Starts a `forward open` on `gpu-box` through rex_remote and settles its startup with a printed URL. */
async function startGpuForward(tool: RexRemoteToolDefinition, proc: MemoryRexProcessAdapter) {
	const pending = tool.execute("fw", { action: "forward", op: "start", host: GPU, url: "http://127.0.0.1:3000" });
	await flushAsync();
	const stream = proc.eventStreams.find((s) => s.args.includes("forward"));
	if (!stream) throw new Error("no forward process was spawned");
	stream.emitLine("Forwarding http://127.0.0.1:54000");
	await pending;
	return stream;
}

describe("omp-rex rex_remote registration", () => {
	test("registers rex_pane and rex_remote inside Rex, and neither outside it", () => {
		const inside = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: createMultiHostProc(),
		})(inside.pi);
		expect([...inside.tools.keys()]).toEqual(["rex_pane"]);
		expect([...inside.remoteTools.keys()]).toEqual(["rex_remote"]);

		const outside = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: {},
			argv: ["omp", "cli.ts"],
			rexProcess: createMultiHostProc(),
		})(outside.pi);
		expect(outside.tools.size + outside.remoteTools.size).toBe(0);
		expect(outside.commands.has("rex")).toBe(true);
	});
});

describe("omp-rex remote pane reconciliation", () => {
	test("restores persisted remote panes per host and session, prunes only what a host lists as gone, and persists once", async () => {
		const blocks: Record<string, readonly unknown[]> = {
			"": [terminal(SELF, "omp"), terminal(LIVE, "dev")],
			[GPU]: [terminal(REM1, "remote-dev")],
		};
		const { fake, proc } = multiHostSetup({ blocks });
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([
			persistedPane(LIVE, { label: "dev" }),
			persistedPane("block:01a2-dead99"),
			remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" }),
			remotePane(REM2, GPU, GPU_SESSION),
			remotePane(FAR1, "far-host", "session:f1"),
		]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const calls = argsOf(proc);
		expect(calls).toContainEqual(["-S", GPU, "block", "ls", "-s", GPU_SESSION, "--json", "--short=false"]);
		expect(calls).toContainEqual(["-S", "far-host", "block", "ls", "-s", "session:f1", "--json", "--short=false"]);
		expect(calls).toContainEqual(["-S", GPU, "block", "call", "-b", REM1, "process"]);
		expect(calls.some((c) => c.includes(FAR1) && c.includes("call"))).toBe(false);

		// One snapshot, holding every pane that was not definitively gone.
		expect(fake.appended).toHaveLength(1);
		const snapshot = snapshotOf(fake.appended[0]);
		expect(idsOf(snapshot)).toEqual([LIVE, REM1, FAR1].sort());
		expect(snapshot.panes.find((p) => p.blockId === REM1)).toMatchObject({ host: GPU, sessionId: GPU_SESSION });
		expect(snapshot.panes.find((p) => p.blockId === FAR1)).toMatchObject({
			host: "far-host",
			sessionId: "session:f1",
		});
		expect(snapshot.panes.find((p) => p.blockId === LIVE)).not.toHaveProperty("host");
		expect(ui.notes).toContainEqual({
			level: "warning",
			msg: "Rex host far-host did not answer; keeping 1 tracked pane on it.",
		});

		const listed = (await fake.tools.get("rex_pane")!.execute("l1", { action: "list" })).content[0].text;
		expect(listed).toContain("remote-dev [rem001]");
		expect(listed).toContain("host=gpu-box");
		expect(listed).toContain("[far001]");
		expect(listed).toContain("host=far-host");
		expect(listed).toContain("dev [live01]");
		expect(listed).not.toContain("dead99");
		expect(listed).not.toContain("rem002");

		const streams = proc.eventStreams.map((s) => s.args.join(" "));
		expect(streams).toContain("events -s session:s1 --json");
		expect(streams).toContain(`-S ${GPU} events -s ${GPU_SESSION} --json`);
		expect(streams).toContain("-S far-host events -s session:f1 --json");

		// far-host answers again and no longer has its pane: that listing is definitive.
		blocks["far-host"] = [];
		const next = createUiCtx();
		next.ctx.sessionManager = { getBranch: () => [{ type: "custom", customType: PANES_ENTRY_TYPE, data: snapshot }] };
		await fake.handlers.get("session_start")?.({}, next.ctx);
		expect(next.notes).toEqual([]);
		expect(fake.appended).toHaveLength(2);
		expect(idsOf(snapshotOf(fake.appended[1]))).toEqual([LIVE, REM1].sort());
		const after = (await fake.tools.get("rex_pane")!.execute("l2", { action: "list" })).content[0].text;
		expect(after).not.toContain("far001");
		expect(after).toContain("remote-dev [rem001]");
	});

	test("a snapshot taken while a remote host is still being asked keeps its persisted panes", async () => {
		const gpu = holdGpuListing();
		const { fake } = multiHostSetup({
			blocks: { "": [terminal(SELF, "omp")], [GPU]: [terminal(REM1, "remote-dev")] },
			before: gpu.before,
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" })]);
		const started = fake.handlers.get("session_start")?.({}, ui.ctx);
		await gpu.held;

		// A tool call lands while the host has not answered yet: its snapshot must still carry the remote pane.
		const tool = fake.tools.get("rex_pane")!;
		await tool.execute("sp1", { action: "spawn", command: ["bun", "dev"], label: "dev" }, undefined, undefined, {
			cwd: "/repo",
		});
		const during = snapshotOf(fake.appended.at(-1));
		expect(idsOf(during)).toEqual([REM1, "block:01a2-new001"].sort());
		expect(during.panes.find((p) => p.blockId === REM1)).toMatchObject({ host: GPU, sessionId: GPU_SESSION });

		gpu.release();
		await started;
		expect((await tool.execute("l1", { action: "list" })).content[0].text).toContain("remote-dev [rem001]");
		await tool.execute("sp2", { action: "spawn", command: ["bun", "test"], label: "api" }, undefined, undefined, {
			cwd: "/repo",
		});
		// Now tracked in the registry, the remote pane is persisted once, not twice.
		expect(idsOf(snapshotOf(fake.appended.at(-1)))).toEqual(
			[REM1, "block:01a2-new001", "block:01a2-new002"].sort(),
		);
	});

	test("a superseded reconcile never restores its remote panes into the newer session", async () => {
		const gpu = holdGpuListing();
		const { fake } = multiHostSetup({
			blocks: {
				"": [terminal(SELF, "omp"), terminal("block:01a2-sib200", "logs")],
				[GPU]: [terminal(REM1, "remote-dev")],
			},
			before: gpu.before,
		});
		const first = createUiCtx();
		first.ctx.sessionManager = sessionWithPanes([remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" })]);
		const started = fake.handlers.get("session_start")?.({}, first.ctx);
		await gpu.held;

		await fake.handlers.get("session_switch")?.({}, createUiCtx().ctx);
		gpu.release();
		await started;

		const tool = fake.tools.get("rex_pane")!;
		expect((await tool.execute("l1", { action: "list" })).content[0].text).toContain("No tracked Rex panes.");
		// Neither the registry nor later snapshots carry the superseded session's remote pane.
		await fake.commands.get("rex")!.handler("watch sib200", createUiCtx().ctx);
		expect(idsOf(snapshotOf(fake.appended.at(-1)))).toEqual(["block:01a2-sib200"]);
	});
});

describe("omp-rex when the local block listing fails during reconciliation", () => {
	test("keeps the persisted local panes, still reconciles the remote hosts, and says so once", async () => {
		const { fake, proc } = multiHostSetup({ blocks: { [GPU]: [terminal(REM1, "remote-dev")] } });
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([
			persistedPane(LIVE, { label: "dev" }),
			remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" }),
			remotePane(REM2, GPU, GPU_SESSION),
		]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const listed = (await fake.tools.get("rex_pane")!.execute("l1", { action: "list" })).content[0].text;
		expect(listed).toContain("dev [live01]");
		expect(listed).toContain("remote-dev [rem001]");
		expect(listed).not.toContain("rem002");
		expect(argsOf(proc)).toContainEqual(["-S", GPU, "block", "ls", "-s", GPU_SESSION, "--json", "--short=false"]);

		// The snapshot keeps the local pane the listing could not vouch for, and drops only what gpu-box said is gone.
		expect(idsOf(snapshotOf(fake.appended.at(-1)))).toEqual([LIVE, REM1].sort());
		expect(ui.notes.filter((note) => note.level === "warning")).toEqual([
			{ level: "warning", msg: "Could not list local Rex blocks; keeping tracked local panes until reconnect." },
		]);
	});

	test("local panes kept without a listing are checked when the local event stream opens", async () => {
		const verifying = Promise.withResolvers<void>();
		const verifyGate = Promise.withResolvers<void>();
		let localListings = 0;
		const { fake } = multiHostSetup({
			before: async ({ server, args }) => {
				if (server === undefined && args[0] === "block" && args[1] === "ls" && ++localListings === 2) {
					verifying.resolve();
					await verifyGate.promise;
				}
			},
			reply: ({ server, args }) => {
				if (server !== undefined || args[0] !== "block" || args[1] !== "ls") return undefined;
				return localListings === 1
					? { ok: false, error: "rex_server_unavailable" }
					: { ok: true, stdout: JSON.stringify({ blocks: [terminal(SELF, "omp")] }) };
			},
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([persistedPane(LIVE, { label: "dev" })]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await verifying.promise;

		const tool = fake.tools.get("rex_pane")!;
		expect((await tool.execute("l1", { action: "list" })).content[0].text).toContain("dev [live01]");

		// The listing the stream's first reconcile asks for no longer has the pane.
		verifyGate.resolve();
		await flushAsync();
		expect((await tool.execute("l2", { action: "list" })).content[0].text).toContain("No tracked Rex panes.");
		expect(snapshotOf(fake.appended.at(-1)).panes).toEqual([]);
		expect(localListings).toBe(2);
	});

	test("a remote host's panes kept because it did not answer are checked when its stream opens", async () => {
		let gpuListings = 0;
		const { fake } = multiHostSetup({
			blocks: { "": [terminal(SELF, "omp")] },
			reply: ({ server, args }) => {
				if (server !== GPU || args[0] !== "block" || args[1] !== "ls") return undefined;
				return gpuListings++ === 0
					? { ok: false, error: "rex_server_unavailable" }
					: { ok: true, stdout: JSON.stringify({ blocks: [] }) };
			},
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" })]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await flushAsync();

		expect(ui.notes).toContainEqual({
			level: "warning",
			msg: "Rex host gpu-box did not answer; keeping 1 tracked pane on it.",
		});
		// The stream's first reconcile found the pane gone, so it left the registry and the snapshot.
		expect(gpuListings).toBe(2);
		expect((await fake.tools.get("rex_pane")!.execute("l1", { action: "list" })).content[0].text).toContain(
			"No tracked Rex panes.",
		);
		expect(snapshotOf(fake.appended.at(-1)).panes).toEqual([]);
	});
});

describe("omp-rex reconciliation while a remote host is slow", () => {
	test("local panes are live as soon as they are reconciled, before the remote host answers", async () => {
		const gpu = holdGpuListing();
		const { fake, proc } = multiHostSetup({
			blocks: { "": [terminal(SELF, "omp"), terminal(LIVE, "dev")], [GPU]: [terminal(REM1, "remote-dev")] },
			before: gpu.before,
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([
			persistedPane(LIVE, { label: "dev" }),
			remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" }),
		]);
		const started = fake.handlers.get("session_start")?.({}, ui.ctx);
		await gpu.held;
		await flushAsync();

		expect(proc.eventStreams.map((stream) => stream.args.join(" "))).toEqual(["events -s session:s1 --json"]);
		expect(ui.lastStatus()).toContain("rex: 1 pane");

		gpu.release();
		await started;
		expect(proc.eventStreams.map((stream) => stream.args.join(" "))).toContain(
			`-S ${GPU} events -s ${GPU_SESSION} --json`,
		);
		expect(ui.lastStatus()).toContain("rex: 2 panes");
	});

	test("persisted panes of one host spelled in different cases are asked about once", async () => {
		const { fake, proc } = multiHostSetup({
			blocks: { "": [terminal(SELF, "omp")], [GPU]: [terminal(REM1, "first"), terminal(REM2, "second")] },
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([
			remotePane(REM1, "gpu-box", GPU_SESSION, { label: "first" }),
			remotePane(REM2, "GPU-BOX", GPU_SESSION, { label: "second" }),
		]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const remoteListings = argsOf(proc).filter((args) => args[0] === "-S" && args.includes("block") && args.includes("ls"));
		expect(remoteListings).toEqual([["-S", GPU, "block", "ls", "-s", GPU_SESSION, "--json", "--short=false"]]);
		const listed = (await fake.tools.get("rex_pane")!.execute("l1", { action: "list" })).content[0].text;
		expect(listed).toContain("first [rem001]");
		expect(listed).toContain("second [rem002]");
		expect(ui.notes).toEqual([]);
	});
});

describe("omp-rex when a pane on another Rex host shares a local pane's block ID, through reconciliation", () => {
	const SHARED = "block:01a2-dup777";
	const sharedBlocks = {
		"": [terminal(SELF, "omp"), terminal(SHARED, "local-logs")],
		[GPU]: [terminal(SHARED, "train")],
	};
	const sharedPanes = () =>
		sessionWithPanes([
			persistedPane(SHARED, { label: "local-logs" }),
			remotePane(SHARED, GPU, GPU_SESSION, { label: "train" }),
		]);

	test("a snapshot taken while the remote host is still being asked keeps its pane beside the local one", async () => {
		const gpu = holdGpuListing();
		const { fake } = multiHostSetup({ blocks: sharedBlocks, before: gpu.before });
		const ui = createUiCtx();
		ui.ctx.sessionManager = sharedPanes();
		const started = fake.handlers.get("session_start")?.({}, ui.ctx);
		await gpu.held;

		await fake.tools.get("rex_pane")!.execute("sp1", { action: "spawn", command: ["bun", "dev"], label: "dev" }, undefined, undefined, {
			cwd: "/repo",
		});
		const where = (snapshot: PersistedSnapshot) => snapshot.panes.map((p) => `${p.host ?? "local"}:${p.blockId}`).sort();
		expect(where(snapshotOf(fake.appended.at(-1)))).toEqual([`${GPU}:${SHARED}`, `local:${SHARED}`, "local:block:01a2-new001"]);

		gpu.release();
		await started;
		const listed = (await fake.tools.get("rex_pane")!.execute("l1", { action: "list" })).content[0].text;
		expect(listed).toContain("local-logs [dup777]");
		expect(listed).toContain("train [dup777]");
	});

	test("a status a wait probes on the remote pane lands on that pane, not on the local pane with its block ID", async () => {
		const { fake } = multiHostSetup({
			blocks: sharedBlocks,
			reply: ({ server, args }) =>
				server === GPU && args[0] === "api" && args[1] === "call"
					? { ok: true, stdout: JSON.stringify({ records: [{ id: "", state: "error", title: "boom" }] }) }
					: undefined,
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sharedPanes();
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const tool = fake.tools.get("rex_pane")!;
		const waited = await tool.execute("w1", { action: "wait", target: "train", waitFor: "status", timeoutSeconds: 5 });
		expect(waited.details).toMatchObject({ outcome: "status_error", label: "train" });

		const lines = (await tool.execute("l1", { action: "list" })).content[0].text.split("\n");
		expect(lines.find((line) => line.includes("train [dup777]"))).toContain("status=error");
		expect(lines.find((line) => line.includes("local-logs [dup777]"))).not.toContain("status=");
	});
});

describe("omp-rex tools bring the watcher and the status bar up to date", () => {
	test("after every rex_pane and rex_remote call, whether it succeeds or is refused", async () => {
		const { fake } = multiHostSetup({ blocks: { "": [terminal(SELF, "omp"), terminal(LIVE, "dev")] } });
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([persistedPane(LIVE, { label: "dev" })]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const calls: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
			["rex_pane list", () => fake.tools.get("rex_pane")!.execute("c", { action: "list" })],
			["rex_pane unknown action", () => fake.tools.get("rex_pane")!.execute("c", { action: "explode" } as never)],
			["rex_remote hosts", () => fake.remoteTools.get("rex_remote")!.execute("c", { action: "hosts" })],
			["rex_remote unknown action", () => fake.remoteTools.get("rex_remote")!.execute("c", { action: "explode" } as never)],
		];
		for (const [name, call] of calls) {
			const before = ui.statuses.length;
			await call();
			expect({ name, repainted: ui.statuses.length > before }).toEqual({ name, repainted: true });
		}
	});
});

describe("omp-rex shutdown cleanup of forwards and host-grouped panes", () => {
	const shutdownBlocks = {
		"": [terminal(SELF, "omp"), terminal(LIVE, "dev")],
		[GPU]: [terminal(REM1, "remote-dev")],
	};

	/** The remote server reports a forward only once the `forward open` process has been started. */
	function forwardAppearsOnGpu(forwardListings: { count: number }) {
		return ({ server, args }: HostCall): ProcessExecResult | undefined => {
			if (server !== GPU || args[0] !== "forward" || args[1] !== "ls") return undefined;
			forwardListings.count++;
			const forwards = forwardListings.count === 1 ? [] : [{ block_id: "fwd-srv-1", state: "active" }];
			return { ok: true, stdout: JSON.stringify({ forwards }) };
		};
	}

	test("closes managed forwards on shutdown whatever closeOwnedOnExit says, and owned panes host by host only when asked", async () => {
		for (const closeOwnedOnExit of [false, true]) {
			const { fake, proc } = multiHostSetup({
				config: { closeOwnedOnExit },
				blocks: shutdownBlocks,
				reply: forwardAppearsOnGpu({ count: 0 }),
			});
			const ui = createUiCtx();
			ui.ctx.sessionManager = sessionWithPanes([
				persistedPane(LIVE, { label: "dev" }),
				remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" }),
			]);
			await fake.handlers.get("session_start")?.({}, ui.ctx);
			const stream = await startGpuForward(fake.remoteTools.get("rex_remote")!, proc);
			const before = proc.calls.length;

			await fake.handlers.get("session_shutdown")?.({}, ui.ctx);

			expect(stream.killed).toBe(true);
			const after = proc.calls.slice(before);
			expect(after.map((c) => [...c.args])).toContainEqual(["-S", GPU, "forward", "close", "--", "fwd-srv-1"]);
			const closes = after.filter((c) => c.args.includes("block") && c.args.includes("close"));
			if (closeOwnedOnExit) {
				expect(closes.map((c) => [...c.args])).toEqual([
					["block", "close", LIVE],
					["-S", GPU, "block", "close", REM1],
				]);
				expect(closes.every((c) => c.timeoutMs === 1500)).toBe(true);
			} else {
				expect(closes).toEqual([]);
			}
			expect(proc.eventStreams.every((s) => s.killed)).toBe(true);
		}
	});

	test("a forward whose server cleanup hangs delays shutdown by no more than the close timeout and never blocks pane cleanup", async () => {
		const { fake, proc } = multiHostSetup({
			config: { closeOwnedOnExit: true },
			blocks: shutdownBlocks,
			reply: forwardAppearsOnGpu({ count: 0 }),
			before: ({ args, signal }) =>
				args[0] === "forward" && args[1] === "close" ? pendingUntilAborted(signal) : undefined,
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([
			persistedPane(LIVE, { label: "dev" }),
			remotePane(REM1, GPU, GPU_SESSION, { label: "remote-dev" }),
		]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		const stream = await startGpuForward(fake.remoteTools.get("rex_remote")!, proc);

		const startedAt = performance.now();
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
		expect(performance.now() - startedAt).toBeLessThan(4000);
		expect(stream.killed).toBe(true);
		expect(argsOf(proc)).toContainEqual(["block", "close", LIVE]);
		expect(argsOf(proc)).toContainEqual(["-S", GPU, "block", "close", REM1]);
	});
});

describe("omp-rex /rex forward commands share the tools' forward manager", () => {
	test("/rex open forwards a pane port; the tool, status, completions, and /rex clean all see that forward", async () => {
		const { fake, proc } = multiHostSetup({
			blocks: { "": [terminal(SELF, "omp"), terminal(LIVE, "dev")] },
			reply: ({ server, args }) =>
				server === undefined && args[0] === "block" && args[1] === "call" && args[4] === "ports"
					? {
							ok: true,
							stdout: JSON.stringify({
								status: "ok",
								ports: [{ address: "127.0.0.1", port: 3000, protocol: "tcp" }],
							}),
						}
					: undefined,
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([persistedPane(LIVE, { label: "dev" })]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		const rexCmd = fake.commands.get("rex")!;

		const opening = rexCmd.handler("open dev", ui.ctx);
		await flushAsync();
		const stream = proc.eventStreams.find((s) => s.args.includes("forward"));
		if (!stream) throw new Error("no forward process was spawned");
		expect(stream.args).toEqual(["forward", "open", "-s", "session:s1", "--", "http://127.0.0.1:3000"]);
		stream.emitLine("http://127.0.0.1:54000");
		await opening;
		expect(ui.notes.at(-1)?.level).toBe("info");
		expect(ui.notes.at(-1)?.msg).toContain(
			"Started port forward fwd-1 [open] http://127.0.0.1:3000 -> http://127.0.0.1:54000 (session: session:s1, pane: block:01a2-live01)",
		);

		const listed = await fake.remoteTools.get("rex_remote")!.execute("fl", { action: "forward", op: "list" });
		expect(listed.content[0].text).toContain("Managed forwards (1):");
		await rexCmd.handler("status", ui.ctx);
		expect(ui.notes.at(-1)?.msg).toContain("Managed forwards: 1");
		expect(rexCmd.getArgumentCompletions?.("forward close ")?.map((c) => c.value)).toEqual([
			"forward close --all",
			"forward close --orphaned",
			"forward close fwd-1",
		]);

		await rexCmd.handler("clean", ui.ctx);
		expect(ui.notes.at(-1)?.msg).toContain("Closed 1 owned companion pane and 1 managed port forward");
		expect(stream.killed).toBe(true);
		await rexCmd.handler("forward", ui.ctx);
		expect(ui.notes.at(-1)?.msg).toContain("No managed forwards.");
		expect(rexCmd.getArgumentCompletions?.("forward close ")?.map((c) => c.value)).toEqual([
			"forward close --all",
			"forward close --orphaned",
		]);
	});
});

describe("omp-rex when a pane on another Rex host shares a local sibling's block ID", () => {
	// Block IDs are only unique within one Rex server, so `train` on gpu-box can carry the ID of `local-logs` here.
	const SHARED = "block:01a2-dup777";

	test("neither hides the sibling from the context nor prunes it when the remote pane is closed at shutdown", async () => {
		const { fake, proc } = multiHostSetup({
			config: { closeOwnedOnExit: true },
			blocks: { "": [terminal(SELF, "omp"), terminal(SHARED, "local-logs")], [GPU]: [terminal(SHARED, "train")] },
		});
		const ui = createUiCtx();
		ui.ctx.sessionManager = sessionWithPanes([remotePane(SHARED, GPU, GPU_SESSION, { label: "train" })]);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const siblingLine = "Other panes in session (attach via /rex watch <id>): local-logs [dup777]";
		const prompt = () =>
			(fake.handlers.get("before_agent_start")?.({ systemPrompt: "Base" }, ui.ctx) as { systemPrompt?: string })
				.systemPrompt;
		expect(prompt()).toContain("- train [dup777] (owned, rw, running, host=gpu-box)");
		expect(prompt()?.split("\n")).toContain(siblingLine);

		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
		expect(argsOf(proc)).toContainEqual(["-S", GPU, "block", "close", SHARED]);
		expect(prompt()?.split("\n")).toContain(siblingLine);
	});
});

describe("omp-rex client awareness and live terminal events", () => {
	interface ClientFixture {
		readonly client_id: string;
		readonly connection_state: "connected" | "lost";
		readonly session_ids: readonly string[];
		readonly info: { readonly kind: string; readonly platform: string; readonly label?: string };
	}
	const appClient = (id: string, platform: string, label?: string): ClientFixture => ({
		client_id: id,
		connection_state: "connected",
		session_ids: ["session:s1"],
		info: { kind: "app", platform, ...(label ? { label } : {}) },
	});
	const cliClient: ClientFixture = {
		client_id: "cli1",
		connection_state: "connected",
		session_ids: ["session:s1"],
		info: { kind: "cli", platform: "linux" },
	};

	/** A session whose `rex client ls` answers from `state.clients` (null: the call fails). */
	function setup(initial: readonly ClientFixture[] | null, config: Partial<OmpRexConfig> = {}) {
		const state: { clients: readonly ClientFixture[] | null; lookups: number } = { clients: initial, lookups: 0 };
		const base = createSessionProc({ capture: "ok\n", waitExitCode: 0 });
		const proc = createMemoryRexProcessAdapter({
			exec: (bin, args, ...rest) => {
				if (args[0] === "client" && args[1] === "ls") {
					state.lookups++;
					return state.clients
						? { ok: true, stdout: JSON.stringify({ clients: state.clients }) }
						: { ok: false, error: "rex_server_unreachable" };
				}
				return (base as unknown as { exec: (...a: unknown[]) => Promise<ProcessExecResult> }).exec(
					bin,
					args,
					...rest,
				);
			},
		});
		const fake = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off", closeOwnedOnExit: false, ...config },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const ui = createUiCtx();
		const prompt = () =>
			(fake.handlers.get("before_agent_start")?.({ systemPrompt: "Base" }, ui.ctx) as { systemPrompt?: string })
				?.systemPrompt ?? "";
		const clientLines = () => prompt().split("\n").filter((line) => line.startsWith("Attached Rex clients:"));
		const spawnCalls = () => proc.calls.map((c) => c.args).filter((a) => a[0] === "split" || a[0] === "run");
		const tool = () => fake.tools.get("rex_pane")!;
		return { fake, proc, ui, state, prompt, clientLines, spawnCalls, tool };
	}

	test("session start fetches the attached clients once and shows them in the context", async () => {
		const h = setup([appClient("a1", "macos", "Ada"), cliClient]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);

		expect(h.state.lookups).toBe(1);
		expect(h.proc.calls.map((c) => c.args).filter((a) => a[0] === "client")).toEqual([
			["client", "ls", "-s", "session:s1", "--json"],
		]);
		expect(h.clientLines()).toEqual(['Attached Rex clients: macos ("Ada")']);
		// Reading the context uses the cache, never another lookup.
		expect(h.state.lookups).toBe(1);
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("a detached session says so in the context, and an unreachable client list adds no line", async () => {
		const detached = setup([cliClient]);
		await detached.fake.handlers.get("session_start")?.({}, detached.ui.ctx);
		expect(detached.clientLines()).toEqual(["Attached Rex clients: none (detached)"]);
		await detached.fake.handlers.get("session_shutdown")?.({}, detached.ui.ctx);

		const unknown = setup(null);
		await unknown.fake.handlers.get("session_start")?.({}, unknown.ui.ctx);
		expect(unknown.clientLines()).toEqual([]);
		expect(unknown.prompt()).toContain(REX_CONTEXT_MARKER);
		await unknown.fake.handlers.get("session_shutdown")?.({}, unknown.ui.ctx);
	});

	test("a reconcile drops what it knew: a client list that then fails leaves no stale line", async () => {
		const h = setup([appClient("a1", "macos")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		expect(h.clientLines()).toEqual(["Attached Rex clients: macos"]);

		h.state.clients = null;
		await h.fake.handlers.get("session_switch")?.({}, h.ui.ctx);
		expect(h.clientLines()).toEqual([]);
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("a mobile-only session opens omitted-placement panes in a window; an explicit placement still wins", async () => {
		const h = setup([appClient("a1", "ios")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);

		const spawned = await h.tool().execute("s1", { action: "spawn", command: ["bun", "dev"], label: "dev" }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(spawned.details).toMatchObject({ placement: "window" });
		expect(h.spawnCalls()[0]?.slice(0, 3)).toEqual(["run", "-s", "session:s1"]);

		await h.tool().execute("s2", { action: "spawn", command: ["bun", "test"], label: "tests", placement: "split-below" }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(h.spawnCalls()[1]).toContain("--split=below");
		// The cached answer served both, so spawning never queried again.
		expect(h.state.lookups).toBe(1);
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("a desktop app keeps the configured placement", async () => {
		const h = setup([appClient("a1", "macos"), appClient("a2", "ios")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);

		const spawned = await h.tool().execute("s1", { action: "spawn", command: ["bun", "dev"], label: "dev" }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(spawned.details).toMatchObject({ placement: DEFAULT_CONFIG.defaultPlacement });
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("handoff in a detached session fails before opening a pane, and allowDetached opens it anyway", async () => {
		const h = setup([cliClient]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		const lookupsBefore = h.state.lookups;

		const blocked = await h.tool().execute("h1", { action: "handoff", command: ["git", "rebase", "-i"] }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(blocked.isError).toBe(true);
		expect(blocked.details).toEqual({ error: "no_interactive_client" });
		expect(h.spawnCalls()).toEqual([]);
		// The guard always asks Rex afresh, however recent the cache is.
		expect(h.state.lookups).toBe(lookupsBefore + 1);

		const allowed = await h.tool().execute(
			"h2",
			{ action: "handoff", command: ["git", "rebase", "-i"], allowDetached: true },
			undefined,
			undefined,
			{ cwd: "/repo" },
		);
		expect(allowed.isError).toBeFalsy();
		expect(allowed.details).toMatchObject({ action: "handoff", outcome: "exited", exitCode: 0 });
		expect(h.spawnCalls()).toHaveLength(1);
		expect(h.state.lookups).toBe(lookupsBefore + 1);
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("the handoff guard sees an app that attached after the cache was filled", async () => {
		const h = setup([cliClient]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		expect(h.clientLines()).toEqual(["Attached Rex clients: none (detached)"]);

		h.state.clients = [cliClient, appClient("a1", "macos")];
		const res = await h.tool().execute("h1", { action: "handoff", command: ["vim"] }, undefined, undefined, { cwd: "/repo" });
		expect(res.isError).toBeFalsy();
		expect(h.spawnCalls()).toHaveLength(1);
		// The forced lookup refreshed the cache the context reads.
		expect(h.clientLines()).toEqual(["Attached Rex clients: macos"]);
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("a client lifecycle event on the stream refreshes the cache, and the next spawn adapts", async () => {
		const h = setup([appClient("a1", "macos")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		await h.fake.commands.get("rex")!.handler("watch sib200", h.ui.ctx);
		const stream = h.proc.eventStreams.at(-1)!;
		expect(h.clientLines()).toEqual(["Attached Rex clients: macos"]);
		const lookups = h.state.lookups;

		h.state.clients = [appClient("a2", "ios", "Pocket")];
		stream.emitLine(JSON.stringify({ type: "client_detached" }));
		await flushAsync();

		expect(h.state.lookups).toBe(lookups + 1);
		expect(h.clientLines()).toEqual(['Attached Rex clients: ios ("Pocket")']);
		const spawned = await h.tool().execute("s1", { action: "spawn", command: ["bun", "dev"], label: "dev" }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(spawned.details).toMatchObject({ placement: "window" });
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("a lifecycle event nested in a session event refreshes too, and none refreshes after shutdown", async () => {
		const h = setup([appClient("a1", "macos")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		await h.fake.commands.get("rex")!.handler("watch sib200", h.ui.ctx);
		const stream = h.proc.eventStreams.at(-1)!;
		const lookups = h.state.lookups;

		stream.emitLine(sessionEventLine({ type: "client_attached" }));
		await flushAsync();
		expect(h.state.lookups).toBe(lookups + 1);

		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
		stream.emitLine(JSON.stringify({ type: "client_attached" }));
		await flushAsync();
		expect(h.state.lookups).toBe(lookups + 1);
	});

	test("/rex status shows the attached clients from a fresh lookup", async () => {
		const h = setup([appClient("a1", "macos", "Ada")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		h.state.clients = [appClient("a1", "macos", "Ada"), appClient("a2", "ios")];
		const lookups = h.state.lookups;

		await h.fake.commands.get("rex")!.handler("status", h.ui.ctx);

		expect(h.state.lookups).toBe(lookups + 1);
		expect(h.ui.notes.at(-1)?.msg).toContain('  Attached clients: macos ("Ada"), ios');
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("terminal events flow through the watcher into the status bar, the pane summary, and the unread events", async () => {
		const h = setup([appClient("a1", "macos")]);
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		await h.fake.commands.get("rex")!.handler("watch sib200", h.ui.ctx);
		const stream = h.proc.eventStreams.at(-1)!;
		const sib = "block:01a2-sib200";
		expect(h.ui.lastStatus()).toBe("<dim>rex: 1 pane</dim>");

		stream.emitLine(blockEventLine(sib, "progress_report", { state: "set", progress: 42 }));
		await flushAsync();
		expect(h.ui.lastStatus()).toBe("<accent>rex: 1 pane · 42%</accent>");

		stream.emitLine(blockEventLine(sib, "progress_report", { state: "error", progress: 80 }));
		await flushAsync();
		expect(h.ui.lastStatus()).toBe("<error>rex: 1 pane · 1 error</error>");

		stream.emitLine(blockEventLine(sib, "progress_report", { state: "remove" }));
		stream.emitLine(blockEventLine(sib, "title_changed", { title: "vim main.ts" }));
		stream.emitLine(blockEventLine(sib, "progress_report", { state: "indeterminate" }));
		await flushAsync();
		expect(h.ui.lastStatus()).toBe("<accent>rex: 1 pane · 1 busy</accent>");

		stream.emitLine(blockEventLine(sib, "bell", {}));
		stream.emitLine(blockEventLine(sib, "desktop_notification", { title: "Build", body: "done" }));
		await flushAsync();
		expect(h.ui.notes.some((n) => n.level === "info" && n.msg.includes("Build — done"))).toBe(true);

		const prompt = h.prompt();
		expect(prompt).toContain('title="vim main.ts"');
		expect(prompt).toContain("progress=busy");
		expect(prompt).toContain("Recent Rex pane events:");
		expect(prompt).toContain("rang bell");
		expect(prompt).toContain("Attached Rex clients: macos");
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});
});

// -- /rex layout: project presets launched through the extension --

describe("omp-rex /rex layout wiring", () => {
	const API = "block:01a2-lay001";
	const LOGS = "block:01a2-lay002";
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function projectWithPresets(presets: unknown): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-layout-"));
		dirs.push(dir);
		fs.mkdirSync(path.join(dir, ".omp"));
		fs.writeFileSync(path.join(dir, ".omp", "omp-rex.json"), JSON.stringify({ version: 1, presets }));
		return dir;
	}

	const pane = (label: string, extra: Record<string, unknown> = {}) => ({ pane: { label, ...extra } });
	const DEV = {
		description: "API and logs",
		windowLabel: "Dev Stack",
		layout: {
			split: {
				direction: "horizontal",
				before: pane("api", { command: ["bun", "run", "api"], ready: { port: 3000 } }),
				after: pane("logs"),
			},
		},
	};
	const SOLO = { layout: pane("solo") };

	function setup(
		options: {
			apiPort?: boolean;
			capture?: string;
			blockIds?: string[];
			/** Holds Rex's reply to the window creation until this settles. */
			newWindowGate?: Promise<void>;
			/** The api pane has already exited with this status when its ready check looks. */
			apiExit?: { exitCode: number; error?: string };
		} = {},
	) {
		const created: unknown[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: async (_bin, args) => {
				if (args[0] === "api" && args[1] === "call" && args[2] === "session.new_window") {
					created.push(JSON.parse(args[3]));
					await options.newWindowGate;
					return { ok: true, stdout: JSON.stringify({ window_id: "window:w1", block_ids: options.blockIds ?? [API, LOGS] }) };
				}
				if (args[0] === "block" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", block: terminal(SELF, "omp") }) };
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "work", windows: [{}] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [terminal(SELF, "omp"), terminal(API, "api"), terminal(LOGS, "logs")],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					if (options.apiExit && args[3] === API) {
						const { exitCode, error } = options.apiExit;
						return {
							ok: true,
							stdout: JSON.stringify({
								foreground: null,
								last_exit: { exit_code: exitCode, ...(error ? { error } : {}) },
							}),
						};
					}
					return { ok: true, stdout: JSON.stringify({ foreground: { pid: 9, name: "bun" } }) };
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
					const listening = options.apiPort !== false && args[3] === API;
					return {
						ok: true,
						stdout: JSON.stringify({
							status: "ok",
							ports: listening ? [{ address: "127.0.0.1", port: 3000, protocol: "tcp" }] : [],
						}),
					};
				}
				if (args[0] === "capture") return { ok: true, stdout: options.capture ?? "" };
				return { ok: true, stdout: "" };
			},
		});
		const fake = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		return { fake, proc, created, rexCmd: fake.commands.get("rex")! };
	}

	function ctxIn(dir: string, overrides: Partial<NonNullable<OmpExtensionContext["ui"]>> = {}) {
		const ui = createUiCtx(overrides);
		ui.ctx.cwd = dir;
		return ui;
	}

	test("launches a preset into one new Rex window, tracks its panes, and reports the ready check", async () => {
		const dir = projectWithPresets({ dev: DEV, solo: SOLO });
		const { fake, created, rexCmd } = setup();
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		await rexCmd.handler("layout dev", ui.ctx);

		expect(created).toHaveLength(1);
		expect(created[0]).toMatchObject({
			session_id: "session:s1",
			window_label: "Dev Stack",
			layout: { split: { before: { block: { label: "api" } }, after: { block: { label: "logs" } } } },
		});
		const note = ui.notes.at(-1)!;
		expect(note.level).toBe("info");
		expect(note.msg).toContain('Launched layout preset "dev" in Rex window "Dev Stack" (window:w1) with 2 panes:');
		expect(note.msg).toContain("ready (port 3000 is listening)");

		// The panes are tracked, persisted for the session, and shown in the status bar.
		await rexCmd.handler("panes", ui.ctx);
		expect(ui.notes.at(-1)!.msg).toContain("Tracked panes (2):");
		const persisted = fake.appended.filter((entry) => entry.customType === PANES_ENTRY_TYPE).at(-1)!.data as {
			panes: Array<{ blockId: string }>;
		};
		expect(persisted.panes.map((p) => p.blockId)).toEqual([API, LOGS]);
		expect(ui.lastStatus()).toBeDefined();
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("a pattern ready check reads the pane's output", async () => {
		const dir = projectWithPresets({
			web: { layout: pane("web", { ready: { pattern: "compiled", timeoutSeconds: 30 } }) },
		});
		const { fake, rexCmd } = setup({ capture: "compiling\ncompiled successfully in 3s", blockIds: [API] });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await rexCmd.handler("layout web", ui.ctx);
		expect(ui.notes.at(-1)!.level).toBe("info");
		expect(ui.notes.at(-1)!.msg).toContain('ready (matched /compiled/: "compiled successfully in 3s")');
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("without a picker /rex layout lists the presets from the context's directory; with one it launches the choice", async () => {
		const dir = projectWithPresets({ dev: DEV, solo: SOLO });
		const { fake, created, rexCmd } = setup();
		const plain = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, plain.ctx);
		await rexCmd.handler("layout", plain.ctx);
		expect(plain.notes.at(-1)!.msg).toContain("- dev (2 panes: api, logs; 1 ready check) — API and logs");
		expect(plain.notes.at(-1)!.msg).toContain("- solo (1 pane: solo)");
		expect(created).toEqual([]);

		const titles: string[] = [];
		const picking = ctxIn(dir, {
			select: async (title, options) => {
				titles.push(title);
				return options.find((option) => option.startsWith("dev"));
			},
		});
		await rexCmd.handler("layout", picking.ctx);
		expect(titles).toEqual(["Launch layout preset"]);
		expect(created).toHaveLength(1);
		expect(picking.notes.at(-1)!.msg).toContain('Launched layout preset "dev"');
		await fake.handlers.get("session_shutdown")?.({}, plain.ctx);
	});

	test("a ready check that never succeeds still leaves the panes tracked and warns", async () => {
		const dir = projectWithPresets({ dev: { ...DEV, layout: { ...DEV.layout, split: { ...DEV.layout.split, before: pane("api", { ready: { port: 3000, timeoutSeconds: 1 } }) } } } });
		const { fake, rexCmd } = setup({ apiPort: false });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		await rexCmd.handler("layout dev", ui.ctx);
		expect(ui.notes.at(-1)!.level).toBe("warning");
		expect(ui.notes.at(-1)!.msg).toContain("timed_out (not ready after 1s: nothing listening on port 3000)");
		await rexCmd.handler("panes", ui.ctx);
		expect(ui.notes.at(-1)!.msg).toContain("Tracked panes (2):");
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("completions follow the working directory the extension last saw", async () => {
		const dir = projectWithPresets({ dev: DEV, solo: SOLO });
		const { fake, rexCmd } = setup();
		// Nothing seen yet: only built-in `list` and `save` are known.
		expect(rexCmd.getArgumentCompletions?.("layout ")).toEqual([
			{ value: "layout list", label: "list" },
			{ value: "layout save", label: "save" },
		]);

		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);
		expect(rexCmd.getArgumentCompletions?.("layout ")?.map((c) => c.label)).toEqual([
			"list",
			"save",
			"dev",
			"solo",
		]);
		expect(rexCmd.getArgumentCompletions?.("layout s")?.map((c) => c.value)).toEqual([
			"layout save",
			"layout solo",
		]);
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);

		// A command run in another directory moves the completions with it.
		const other = projectWithPresets({ other: SOLO });
		const { rexCmd: second } = setup();
		await second.handler("layout list", ctxIn(other).ctx);
		expect(second.getArgumentCompletions?.("layout ")?.map((c) => c.label)).toEqual([
			"list",
			"save",
			"other",
		]);
	});

	test("outside a Rex pane a preset is listed but never launched", async () => {
		const dir = projectWithPresets({ dev: DEV });
		const proc = setup().proc;
		const fake = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off" },
			env: {},
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const rexCmd = fake.commands.get("rex")!;
		const ui = ctxIn(dir);
		await rexCmd.handler("layout list", ui.ctx);
		expect(ui.notes.at(-1)!.level).toBe("info");
		await rexCmd.handler("layout dev", ui.ctx);
		expect(ui.notes.at(-1)).toEqual({ level: "warning", msg: "Not running inside a Rex pane (REX_BLOCK unset)." });
		expect(proc.calls.some((call) => call.args[2] === "session.new_window")).toBe(false);
	});

	test("a pane that exits during its ready check repaints the status bar", async () => {
		const dir = projectWithPresets({ dev: DEV });
		const { fake, rexCmd } = setup({ apiPort: false, apiExit: { exitCode: 3, error: "boom" } });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		await rexCmd.handler("layout dev", ui.ctx);

		expect(ui.notes.at(-1)!.level).toBe("warning");
		expect(ui.notes.at(-1)!.msg).toContain("exited (exited with code 3 (boom) before it was ready)");
		// The launch drew two running panes; the exit its check recorded is drawn as well, with no stream event.
		expect(ui.lastStatus()).toBe("<error>rex: 2 panes · 1 error</error>");
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("session_shutdown ends a layout launch that is still waiting for a ready check", async () => {
		const dir = projectWithPresets({ dev: DEV });
		const { fake, created, rexCmd } = setup({ apiPort: false });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const pending = rexCmd.handler("layout dev", ui.ctx);
		await flushAsync();
		expect(created).toHaveLength(1);

		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
		await pending;

		expect(ui.notes.at(-1)!.level).toBe("warning");
		expect(ui.notes.at(-1)!.msg).toContain('"api" [lay001]: aborted');
	});

	test("session_switch ends a launch's ready check and the new session starts with no panes from it", async () => {
		const dir = projectWithPresets({ dev: DEV });
		const { fake, created, rexCmd } = setup({ apiPort: false });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const pending = rexCmd.handler("layout dev", ui.ctx);
		await flushAsync();
		expect(created).toHaveLength(1);

		await fake.handlers.get("session_switch")?.({}, ui.ctx);
		await pending;

		await rexCmd.handler("panes", ui.ctx);
		expect(ui.notes.at(-1)!.msg).toContain("Tracked panes: none");
		expect(ui.lastStatus()).toBeUndefined();
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("a launch whose window Rex finishes creating after a session_switch tracks nothing in the new session", async () => {
		const dir = projectWithPresets({ dev: DEV });
		const gate = Promise.withResolvers<void>();
		const { fake, created, rexCmd } = setup({ newWindowGate: gate.promise });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const pending = rexCmd.handler("layout dev", ui.ctx);
		await flushAsync();
		expect(created).toHaveLength(1);

		await fake.handlers.get("session_switch")?.({}, ui.ctx);
		gate.resolve();
		await pending;

		expect(ui.notes.at(-1)).toEqual({ level: "warning", msg: "Layout launch cancelled." });
		await rexCmd.handler("panes", ui.ctx);
		expect(ui.notes.at(-1)!.msg).toContain("Tracked panes: none");
		const snapshots = fake.appended.filter((entry) => entry.customType === PANES_ENTRY_TYPE);
		expect(snapshots.every((entry) => snapshotOf(entry).panes.length === 0)).toBe(true);
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
	});

	test("a launch whose window Rex finishes creating after session_shutdown tracks nothing", async () => {
		const dir = projectWithPresets({ dev: DEV });
		const gate = Promise.withResolvers<void>();
		const { fake, rexCmd } = setup({ newWindowGate: gate.promise });
		const ui = ctxIn(dir);
		await fake.handlers.get("session_start")?.({}, ui.ctx);

		const pending = rexCmd.handler("layout dev", ui.ctx);
		await flushAsync();
		await fake.handlers.get("session_shutdown")?.({}, ui.ctx);
		gate.resolve();
		await pending;

		expect(ui.notes.at(-1)).toEqual({ level: "warning", msg: "Layout launch cancelled." });
		expect(fake.appended.filter((entry) => entry.customType === PANES_ENTRY_TYPE)).toEqual([]);
	});

});

// -- rex_pane layout: parking panes and listing project presets through the extension --

describe("omp-rex rex_pane layout wiring", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function project(presets?: unknown): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-pane-layout-"));
		dirs.push(dir);
		if (presets !== undefined) {
			fs.mkdirSync(path.join(dir, ".omp"));
			fs.writeFileSync(path.join(dir, ".omp", "omp-rex.json"), JSON.stringify({ version: 1, presets }));
		}
		return dir;
	}

	function setup() {
		const base = createSessionProc();
		const proc = createMemoryRexProcessAdapter({
			exec: (bin, args, timeoutMs, signal, execOptions) =>
				args[0] === "api" && args[1] === "call"
					? { ok: true, stdout: JSON.stringify(args[2] === "session.float_block" ? { layer_id: "layer:1" } : {}) }
					: base.exec(bin, args, timeoutMs, signal, execOptions),
		});
		const fake = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "off", closeOwnedOnExit: false },
			env: { REX_BLOCK: SELF },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);
		const ui = createUiCtx();
		const tool = fake.tools.get("rex_pane")!;
		const layout = (params: Record<string, unknown>, cwd = "/repo") =>
			tool.execute("layout", { action: "layout", ...params }, undefined, undefined, { cwd });
		/** The tracked-pane line for `dev` in the context injected before an agent turn. */
		const devLine = () => {
			const injected = fake.handlers.get("before_agent_start")?.({ systemPrompt: "Base" }, ui.ctx) as
				| { systemPrompt?: string }
				| undefined;
			return injected?.systemPrompt?.split("\n").find((line) => line.includes("dev [own100]"));
		};
		return { fake, proc, ui, tool, layout, devLine };
	}

	async function spawnDev(h: ReturnType<typeof setup>): Promise<void> {
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);
		await h.tool.execute("spawn", { action: "spawn", command: ["bun", "run", "dev"], label: "dev" }, undefined, undefined, {
			cwd: "/repo",
		});
		expect(h.devLine()).toBeDefined();
	}

	test("park marks a pane as parked in the next turn's context, and dock clears the mark", async () => {
		const h = setup();
		await spawnDev(h);
		expect(h.devLine()).not.toContain(", parked");

		const parked = await h.layout({ op: "park", target: "dev" });
		expect(parked.isError).toBeFalsy();
		expect(h.proc.calls.some((call) => call.args[2] === "session.detach_block")).toBe(true);
		expect(h.devLine()).toContain(", parked");

		const docked = await h.layout({ op: "dock", target: "dev" });
		expect(docked.isError).toBeFalsy();
		expect(h.proc.calls.some((call) => call.args[2] === "session.move_block")).toBe(true);
		expect(h.devLine()).not.toContain(", parked");
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("float also clears the parked mark", async () => {
		const h = setup();
		await spawnDev(h);
		await h.layout({ op: "park", target: "dev" });
		expect(h.devLine()).toContain(", parked");

		const floated = await h.layout({ op: "float", target: "dev" });
		expect(floated.isError).toBeFalsy();
		expect(h.devLine()).not.toContain(", parked");
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("dock and move report the ratio as a percentage, as resize does", async () => {
		const h = setup();
		await spawnDev(h);
		const docked = await h.layout({ op: "dock", target: "dev", ratio: 30 });
		expect(docked.details).toMatchObject({ op: "dock", ratio: 30 });
		const moved = await h.layout({ op: "move", target: "dev", anchor: "self", ratio: 65 });
		expect(moved.details).toMatchObject({ op: "move", ratio: 65 });
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("presets lists the project's .omp/omp-rex.json from the tool's working directory, and launches nothing", async () => {
		const dir = project({
			dev: {
				description: "API and logs",
				layout: {
					split: {
						direction: "horizontal",
						before: { pane: { label: "api", ready: { port: 3000 } } },
						after: { pane: { label: "logs" } },
					},
				},
			},
		});
		const h = setup();
		await h.fake.handlers.get("session_start")?.({}, h.ui.ctx);

		const res = await h.layout({ op: "presets" }, dir);

		expect(res.isError).toBeFalsy();
		expect(res.content[0]!.text).toContain(`Layout presets in ${path.join(dir, ".omp", "omp-rex.json")}:`);
		expect(res.content[0]!.text).toContain("- dev (2 panes: api, logs; 1 ready check) — API and logs");
		expect(res.details).toMatchObject({
			action: "layout",
			op: "presets",
			found: true,
			presets: [{ name: "dev", paneCount: 2, paneLabels: ["api", "logs"], readyCount: 1 }],
		});
		expect(h.proc.calls.some((call) => call.args[2] === "session.new_window")).toBe(false);
		await h.fake.handlers.get("session_shutdown")?.({}, h.ui.ctx);
	});

	test("presets in a project without a presets file says where they belong", async () => {
		const dir = project();
		const h = setup();
		const res = await h.layout({ op: "presets" }, dir);
		expect(res.isError).toBeFalsy();
		expect(res.content[0]!.text).toBe(`No project layout presets found at ${path.join(dir, ".omp", "omp-rex.json")}.`);
		expect(res.details).toMatchObject({ op: "presets", found: false, presets: [] });
	});

	test("presets never shows what a symlinked presets file points at", async () => {
		const dir = project();
		const secretDir = project();
		const secret = path.join(secretDir, "secret.txt");
		fs.writeFileSync(secret, "TOPSECRET-hunter2");
		fs.mkdirSync(path.join(dir, ".omp"));
		fs.symlinkSync(secret, path.join(dir, ".omp", "omp-rex.json"));
		const h = setup();

		const res = await h.layout({ op: "presets" }, dir);

		expect(res.isError).toBe(true);
		expect(res.content[0]!.text).toContain("not a symlink");
		expect(JSON.stringify(res)).not.toContain("TOPSECRET");
	});
});

describe("omp-rex Phase 6 lifecycle bridges and ambient radar", () => {
	test("isolates subagent contexts (ctx.agent.kind === 'sub') from main-session side effects", async () => {
		const fake = createFakePi();
		const renames: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: { block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
						}),
					};
				}
				if (args[0] === "block" && args[1] === "rename") {
					renames.push(args[3] ?? "");
					return { ok: true, stdout: "{}" };
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "main", window_count: 1 }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "block" },
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const mainStatuses: Array<string | undefined> = [];
		const mainCtx: OmpExtensionContext = {
			hasUI: true,
			agent: { kind: "main" },
			sessionManager: { getSessionName: () => "Main Session" },
			ui: { setStatus: (_k, t) => mainStatuses.push(t), notify: () => {} },
		};

		await fake.handlers.get("session_start")?.({}, mainCtx);
		expect(renames).toEqual(["Main Session"]);

		const subCtx: OmpExtensionContext = {
			hasUI: true,
			agent: { kind: "sub" },
			sessionManager: { getSessionName: () => "Subagent Session" },
			ui: { setStatus: () => { throw new Error("subagent must not receive status updates"); } },
		};

		await fake.handlers.get("session_start")?.({}, subCtx);
		await fake.handlers.get("agent_end")?.({}, subCtx);
		fake.handlers.get("goal_updated")?.({ goal: { objective: "Sub goal" }, state: { enabled: true } }, subCtx);
		const subBefore = fake.handlers.get("before_agent_start")?.({ systemPrompt: "hi" }, subCtx);
		expect(subBefore).toBeUndefined();
		await fake.handlers.get("session_shutdown")?.({}, subCtx);
		await flushAsync();

		// Subagent never renamed the parent pane and never shut down the main session
		expect(renames).toEqual(["Main Session"]);
		await fake.handlers.get("agent_end")?.({}, mainCtx);
		await fake.handlers.get("session_shutdown")?.({}, mainCtx);
	});

	test("goal_updated renames Rex pane to 'goal: <objective>' and restores session name when cleared", async () => {
		const fake = createFakePi();
		const renames: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: { block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
						}),
					};
				}
				if (args[0] === "block" && args[1] === "rename") {
					renames.push(args[3] ?? "");
					return { ok: true, stdout: "{}" };
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "main", window_count: 1 }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "block" },
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const ctx: OmpExtensionContext = {
			hasUI: true,
			sessionManager: { getSessionName: () => "Feature Work" },
			ui: { setStatus: () => {}, notify: () => {} },
		};

		await fake.handlers.get("session_start")?.({}, ctx);
		expect(renames).toEqual(["Feature Work"]);

		fake.handlers.get("goal_updated")?.(
			{ type: "goal_updated", goal: { objective: "Ship Phase 6" }, state: { enabled: true } },
			ctx,
		);
		await flushAsync();
		expect(renames).toEqual(["Feature Work", "goal: Ship Phase 6"]);

		fake.handlers.get("goal_updated")?.(
			{ type: "goal_updated", goal: null, state: { enabled: false } },
			ctx,
		);
		await flushAsync();
		expect(renames).toEqual(["Feature Work", "goal: Ship Phase 6", "Feature Work"]);

		await fake.handlers.get("session_shutdown")?.({}, ctx);
	});

	test("before_subagent_spawn returns non-blocking note only when a tracked pane is blocked", async () => {
		const fake = createFakePi();
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: { block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "main", window_count: 1 }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{ block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
								{ block_id: "block:01a2-agent1", label: "worker", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
							],
						}),
					};
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				if (args[0] === "api" && args[2] === "com.superlogical.terminal.program_status") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [{ state: "blocked", kind: "permission", title: "Approve" }],
						}),
					};
				}
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const ctx: OmpExtensionContext = {
			hasUI: true,
			ui: { setStatus: () => {}, notify: () => {} },
		};
		await fake.handlers.get("session_start")?.({}, ctx);

		// No tracked panes -> undefined (zero noise)
		expect(fake.handlers.get("before_subagent_spawn")?.({ type: "before_subagent_spawn", agent: "explore" }, ctx)).toBeUndefined();

		// Watch the sibling pane, then transition it to blocked via OSC 7501 event
		await fake.commands.get("rex")!.handler("watch worker", ctx);
		const stream = proc.eventStreams.at(-1)!;
		stream.emitLine(
			blockEventLine("block:01a2-agent1", "program_status_changed", {
				id: "",
				record: { state: "blocked", kind: "permission", msg: "Approve edit?" },
			}),
		);
		await flushAsync();

		const spawnRes = fake.handlers.get("before_subagent_spawn")?.(
			{ type: "before_subagent_spawn", agent: "explore" },
			ctx,
		) as { note?: string; block?: boolean } | undefined;
		expect(spawnRes?.block).toBeUndefined();
		expect(spawnRes?.note).toContain("1 tracked Rex pane is currently blocked");
		expect(spawnRes?.note).toContain("/rex focus agent1");

		// Once the pane clears back to working, before_subagent_spawn returns undefined again
		stream.emitLine(
			blockEventLine("block:01a2-agent1", "program_status_changed", {
				id: "",
				record: { state: "working", msg: "Running" },
			}),
		);
		await flushAsync();
		expect(
			fake.handlers.get("before_subagent_spawn")?.(
				{ type: "before_subagent_spawn", agent: "explore" },
				ctx,
			),
		).toBeUndefined();

		await fake.handlers.get("session_shutdown")?.({}, ctx);
	});

	test("ambientRadar polls untracked sibling panes, updates status bar, fires deduplicated toast, and stops on shutdown", async () => {
		const fake = createFakePi();
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: { block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "main", window_count: 1 }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{ block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
								{ block_id: "block:01a2-sib999", label: "claude-api", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
							],
						}),
					};
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				if (args[0] === "api" && args[2] === "com.superlogical.terminal.program_status") {
					const body = JSON.parse(args[3] ?? "{}") as { block_id?: string };
					if (body.block_id === "block:01a2-sib999") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [{ state: "blocked", app: "claude", title: "Confirm deploy", updated_at: "2026-12-06T01:00:00Z" }],
							}),
						};
					}
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const timers: Array<{ fn: () => void; cleared: boolean }> = [];
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, ambientRadar: "session", ambientRadarIntervalMs: 10_000 },
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
			setAmbientTimer: (fn) => {
				const handle = { fn, cleared: false };
				timers.push(handle);
				return handle as unknown as ReturnType<typeof setTimeout>;
			},
			clearAmbientTimer: (handle) => {
				(handle as unknown as { cleared: boolean }).cleared = true;
			},
		})(fake.pi);

		const statuses: Array<string | undefined> = [];
		const toasts: Array<{ message: string; level: string }> = [];
		const ctx: OmpExtensionContext = {
			hasUI: true,
			ui: {
				setStatus: (_k, text) => statuses.push(text),
				notify: (message, level) => toasts.push({ message, level }),
			},
		};

		await fake.handlers.get("session_start")?.({}, ctx);
		await flushAsync();

		expect(statuses[statuses.length - 1]).toBe("rex: 1 other blocked!");
		expect(toasts).toHaveLength(1);
		expect(toasts[0]!.level).toBe("warning");
		expect(toasts[0]!.message).toContain("claude");
		expect(toasts[0]!.message).toContain("/rex focus sib999");

		// Event-driven mode opens rex events -s session:s1 --json with zero polling timers
		expect(timers).toHaveLength(0);
		const ambientStream = proc.eventStreams.find(
			(s) => s.args.includes("events") && s.args.includes("session:s1"),
		);
		expect(ambientStream).toBeDefined();

		// Duplicate blocked event on live stream -> deduplicated, no second toast
		ambientStream!.emitLine(
			blockEventLine("block:01a2-sib999", "program_status_changed", {
				id: "",
				record: {
					state: "blocked",
					app: "claude",
					title: "Confirm deploy",
					updated_at: "2026-12-06T01:00:00Z",
				},
			}),
		);
		await flushAsync();
		expect(toasts).toHaveLength(1);

		// Watching the sibling pane immediately removes it from ambient otherBlocked via syncTracked
		await fake.commands.get("rex")!.handler("watch sib999", ctx);
		await flushAsync();
		expect(statuses[statuses.length - 1]).not.toContain("other blocked");

		// /rex status reports ambientRadar=session (events)
		await fake.commands.get("rex")!.handler("status", ctx);
		expect(toasts.at(-1)?.message).toContain("ambientRadar=session (events)");

		await fake.handlers.get("session_shutdown")?.({}, ctx);
		expect(ambientStream!.killed).toBe(true);
		expect(statuses[statuses.length - 1]).toBeUndefined();
	});

	test("goal_updated in autoRename='session' mode updates session label and workspace topology context, then restores on clear", async () => {
		const fake = createFakePi();
		const sessionRenames: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: { block_id: "block:main", label: "main", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
						}),
					};
				}
				if (args[0] === "session" && args[1] === "rename") {
					sessionRenames.push(args[3] ?? "");
					return { ok: true, stdout: "{}" };
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "Original", window_count: 1 }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, autoRename: "session" },
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const ctx: OmpExtensionContext = {
			hasUI: true,
			sessionManager: { getSessionName: () => "Repo Work" },
			ui: { setStatus: () => {}, notify: () => {} },
		};

		await fake.handlers.get("session_start")?.({}, ctx);
		expect(sessionRenames).toEqual(["Repo Work"]);

		fake.handlers.get("goal_updated")?.(
			{ type: "goal_updated", goal: { objective: "Audit security" }, state: { enabled: true } },
			ctx,
		);
		await flushAsync();
		expect(sessionRenames).toEqual(["Repo Work", "goal: Audit security"]);
		const duringGoal = fake.handlers.get("before_agent_start")?.({ systemPrompt: "base" }, ctx) as {
			systemPrompt?: string;
		};
		expect(duringGoal?.systemPrompt).toContain('session="goal: Audit security"');

		fake.handlers.get("goal_updated")?.(
			{ type: "goal_updated", goal: null, state: { enabled: false } },
			ctx,
		);
		await flushAsync();
		expect(sessionRenames).toEqual(["Repo Work", "goal: Audit security", "Repo Work"]);
		const afterGoal = fake.handlers.get("before_agent_start")?.({ systemPrompt: "base" }, ctx) as {
			systemPrompt?: string;
		};
		expect(afterGoal?.systemPrompt).toContain('session="Repo Work"');

		await fake.handlers.get("session_shutdown")?.({}, ctx);
	});
});

describe("omp-rex Phase 8 remote /rex watch integration", () => {
	test("/rex watch --host attaches remote block, persists host+sessionId, starts lazy remote watcher stream, and supports rex_pane read and /rex unwatch", async () => {
		const fake = createFakePi();
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "-S" && args[1] === "studio") {
					const rest = args.slice(2);
					if (rest[0] === "ls") {
						return {
							ok: true,
							stdout: JSON.stringify({
								sessions: [{ session_id: "session:rs1", label: "train" }],
							}),
						};
					}
					if (rest[0] === "block" && rest[1] === "ls") {
						return {
							ok: true,
							stdout: JSON.stringify({
								blocks: [
									{
										block_id: "block:01a2-rem100",
										label: "trainer",
										creator_name: "com.superlogical.terminal",
										flavor: "terminal",
										placement: "placed",
									},
								],
							}),
						};
					}
					if (rest[0] === "block" && rest[1] === "call" && rest[4] === "process") {
						return {
							ok: true,
							stdout: JSON.stringify({ foreground: { pid: 901, name: "python3" } }),
						};
					}
					if (rest[0] === "block" && rest[1] === "call" && rest[4] === "ports") {
						return { ok: true, stdout: JSON.stringify({ ports: [] }) };
					}
					if (rest[0] === "capture") {
						return { ok: true, stdout: "epoch 1 loss=0.42\n" };
					}
					return { ok: true, stdout: "{}" };
				}
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:local",
							block: {
								block_id: "block:main",
								label: "main",
								creator_name: "com.superlogical.terminal",
								flavor: "terminal",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:local", label: "main", window_count: 1 }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(fake.pi);

		const notices: Array<{ message: string; level?: string }> = [];
		const ctx: OmpExtensionContext = {
			hasUI: true,
			ui: {
				setStatus: () => {},
				notify: (message, level) => notices.push({ message, level }),
			},
		};

		await fake.handlers.get("session_start")?.({}, ctx);
		await fake.commands.get("rex")!.handler("watch --host studio trainer --wake", ctx);
		await flushAsync();

		expect(notices.at(-1)?.message).toContain('Watching "trainer" [rem100] on studio (ro, wake=true).');

		// Persisted snapshot includes host and sessionId
		const persisted = fake.appended.filter((e) => e.customType === PANES_ENTRY_TYPE).at(-1);
		expect(persisted?.data).toMatchObject({
			panes: [
				expect.objectContaining({
					blockId: "block:01a2-rem100",
					label: "trainer",
					role: "watched",
					host: "studio",
					sessionId: "session:rs1",
					wakeOnFail: true,
				}),
			],
		});

		// Lazy remote watcher stream spawned for -S studio -s session:rs1
		expect(
			proc.eventStreams.some(
				(s) =>
					s.args.includes("-S") &&
					s.args.includes("studio") &&
					s.args.includes("events") &&
					s.args.includes("session:rs1"),
			),
		).toBe(true);

		// rex_pane read reads from the watched remote pane
		const paneTool = fake.tools.get("rex_pane")!;
		const readRes = await paneTool.execute("tc-1", { action: "read", target: "rem100" });
		expect(readRes.content[0]?.text).toContain("epoch 1 loss=0.42");

		// /rex unwatch stops tracking the remote pane
		await fake.commands.get("rex")!.handler("unwatch rem100", ctx);
		expect(notices.at(-1)?.message).toContain("Stopped watching");

		await fake.handlers.get("session_shutdown")?.({}, ctx);
	});
});

describe("omp-rex Phase 9 server-wide event-driven ambient radar", () => {
	test("ambientRadar='server' streams rex events --all --json, clears on session_destroyed, and falls back to polling on unknown flag", async () => {
		const fake = createFakePi();
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:local",
							block: {
								block_id: "block:main",
								label: "main",
								creator_name: "com.superlogical.terminal",
								flavor: "terminal",
								placement: "placed",
							},
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:local", label: "main", window_count: 1 }) };
				}
				if (args[0] === "ls") {
					return { ok: true, stdout: JSON.stringify({ sessions: [] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				if (args[0] === "client" && args[1] === "list") {
					return { ok: true, stdout: JSON.stringify({ clients: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, ambientRadar: "server", ambientRadarIntervalMs: 12_000 },
			env: { REX_BLOCK: "block:main" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
			setAmbientTimer: (fn, ms) => {
				const handle = { fn, ms, cleared: false };
				timers.push(handle);
				return handle as unknown as ReturnType<typeof setTimeout>;
			},
			clearAmbientTimer: (handle) => {
				(handle as unknown as { cleared: boolean }).cleared = true;
			},
		})(fake.pi);

		const statuses: Array<string | undefined> = [];
		const toasts: Array<{ message: string; level?: string }> = [];
		const ctx: OmpExtensionContext = {
			hasUI: true,
			ui: {
				setStatus: (_k, text) => statuses.push(text),
				notify: (message, level) => toasts.push({ message, level }),
			},
		};

		await fake.handlers.get("session_start")?.({}, ctx);
		await flushAsync();

		const serverStream = proc.eventStreams.find(
			(s) => s.args[0] === "events" && s.args.includes("--all"),
		);
		expect(serverStream).toBeDefined();
		expect(timers).toHaveLength(0);

		// Cross-session blocked event arrives live
		serverStream!.emitLine(
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: "session:other",
					event: {
						type: "block_event",
						payload: {
							block_id: "block:01a2-srv1",
							creator_name: "com.superlogical.terminal",
							name: "program_status_changed",
							payload: {
								id: "",
								record: {
									state: "blocked",
									app: "codex",
									title: "Approve migration",
									updated_at: "2026-12-12T12:00:00Z",
								},
							},
						},
					},
				},
			}),
		);
		await flushAsync();
		expect(statuses.at(-1)).toBe("rex: 1 other blocked!");
		expect(toasts.some((t) => t.message.includes("Approve migration"))).toBe(true);

		// Destroying that session clears the status immediately
		serverStream!.emitLine(
			JSON.stringify({ type: "session_destroyed", payload: { session_id: "session:other" } }),
		);
		await flushAsync();
		expect(statuses.at(-1)).toBeUndefined();

		// If --all fails as unsupported, falls back cleanly to polling at ambientRadarIntervalMs
		serverStream!.emitClose(2, "Error: unknown flag: --all");
		await flushAsync();
		expect(timers.at(-1)?.ms).toBe(12_000);

		await fake.commands.get("rex")!.handler("status", ctx);
		expect(toasts.at(-1)?.message).toContain("ambientRadar=server (polling)");

		await fake.handlers.get("session_shutdown")?.({}, ctx);
		expect(timers.at(-1)?.cleared).toBe(true);
	});

	test("preserves renderCall and renderResult on registered tools and registers configurable shortcuts inside Rex", async () => {
		const focused: string[] = [];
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
								flavor: "terminal",
								placement: "tiled",
							},
						}),
					};
				}
				if (args[0] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							sessions: [{ session_id: "session:s1", label: "main" }],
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
									flavor: "terminal",
									placement: "tiled",
								},
								{
									block_id: "block:01a2-blk001",
									label: "worker-1",
									creator_name: "com.superlogical.terminal",
									flavor: "terminal",
									placement: "tiled",
								},
							],
						}),
					};
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "com.superlogical.terminal.program_status") {
					if (args.some((a) => a.includes("block:01a2-blk001"))) {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [{ state: "blocked", app: "omp", title: "Approve edit" }],
							}),
						};
					}
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "block" && args[1] === "focus" && args[2]) {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		// Outside Rex: no shortcuts registered
		const outside = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: {},
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(outside.pi);
		expect(outside.shortcuts.size).toBe(0);

		// Inside Rex with default config: both tools keep renderCall/renderResult and both shortcuts register
		const inside = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(inside.pi);
		expect(typeof inside.tools.get("rex_pane")?.renderCall).toBe("function");
		expect(typeof inside.tools.get("rex_pane")?.renderResult).toBe("function");
		expect(typeof inside.remoteTools.get("rex_remote")?.renderCall).toBe("function");
		expect(typeof inside.remoteTools.get("rex_remote")?.renderResult).toBe("function");
		expect(inside.shortcuts.has("ctrl+alt+r")).toBe(true);
		expect(inside.shortcuts.has("ctrl+alt+b")).toBe(true);

		// Subagent context: shortcut handler is a no-op
		const subNotes: string[] = [];
		await inside.shortcuts.get("ctrl+alt+b")!.handler({
			hasUI: true,
			agent: { kind: "sub" },
			ui: { notify: (m) => subNotes.push(m) },
		});
		expect(focused).toEqual([]);
		expect(subNotes).toEqual([]);

		// Main UI context with 1 blocked agent: focuses immediately without picker
		const notes: string[] = [];
		await inside.shortcuts.get("ctrl+alt+b")!.handler({
			hasUI: true,
			ui: { notify: (m) => notes.push(m) },
		});
		expect(focused).toEqual(["block:01a2-blk001"]);
		expect(notes.some((n) => n.includes("worker-1"))).toBe(true);

		// Focus shortcut invokes /rex focus picker and focuses chosen sibling
		const focusNotes: string[] = [];
		let focusPickerOptions: string[] = [];
		await inside.shortcuts.get("ctrl+alt+r")!.handler({
			hasUI: true,
			ui: {
				notify: (m) => focusNotes.push(m),
				select: async (_title, opts) => {
					focusPickerOptions = opts;
					return opts[0];
				},
			},
		});
		expect(focusPickerOptions.length).toBeGreaterThan(0);
		expect(focused.at(-1)).toBe("block:01a2-blk001");
		expect(focusNotes.some((n) => n.includes("worker-1"))).toBe(true);

		// Blocked shortcut with 0 blocked agents notifies cleanly
		const emptyProc = createMemoryRexProcessAdapter({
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
								flavor: "terminal",
								placement: "tiled",
							},
						}),
					};
				}
				if (args[0] === "ls") {
					return { ok: true, stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "main" }] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const emptyPi = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: emptyProc,
		})(emptyPi.pi);
		const emptyNotes: string[] = [];
		await emptyPi.shortcuts.get("ctrl+alt+b")!.handler({
			hasUI: true,
			ui: { notify: (m) => emptyNotes.push(m) },
		});
		expect(emptyNotes).toContain("No blocked agents across Rex sessions.");

		// Blocked shortcut warns when scan had incomplete coverage (failed status probes)
		const partialProc = createMemoryRexProcessAdapter({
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
								flavor: "terminal",
								placement: "tiled",
							},
						}),
					};
				}
				if (args[0] === "ls") {
					return { ok: true, stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "main" }] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{ block_id: "block:01a2-unk001", label: "flaky", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
							],
						}),
					};
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "com.superlogical.terminal.program_status") {
					return { ok: false, error: "probe timed out" };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const partialPi = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: partialProc,
		})(partialPi.pi);
		const partialNotes: Array<{ msg: string; level: string }> = [];
		await partialPi.shortcuts.get("ctrl+alt+b")!.handler({
			hasUI: true,
			ui: { notify: (msg, level) => partialNotes.push({ msg, level }) },
		});
		expect(partialNotes).toEqual([
			{
				msg: "No blocked agents found in checked panes (scan incomplete; run /rex agents --all for details).",
				level: "warning",
			},
		]);

		// Blocked shortcut catches select errors cleanly instead of unhandled rejections
		const multiProc = createMemoryRexProcessAdapter({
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
								flavor: "terminal",
								placement: "tiled",
							},
						}),
					};
				}
				if (args[0] === "ls") {
					return { ok: true, stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "main" }] }) };
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{ block_id: "block:01a2-blk001", label: "worker-1", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
								{ block_id: "block:01a2-blk002", label: "worker-2", creator_name: "com.superlogical.terminal", flavor: "terminal", placement: "tiled" },
							],
						}),
					};
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "com.superlogical.terminal.program_status") {
					return { ok: true, stdout: JSON.stringify({ records: [{ state: "blocked", app: "omp", title: "Need input" }] }) };
				}
				if (args[0] === "block" && args[1] === "focus" && args[2]) {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const multiPi = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: multiProc,
		})(multiPi.pi);
		const multiNotes: string[] = [];
		await multiPi.shortcuts.get("ctrl+alt+b")!.handler({
			hasUI: true,
			ui: {
				notify: (m) => multiNotes.push(m),
				select: async (_title, opts) => opts[1],
			},
		});
		expect(focused.at(-1)).toBe("block:01a2-blk002");

		const errNotes: string[] = [];
		await multiPi.shortcuts.get("ctrl+alt+b")!.handler({
			hasUI: true,
			ui: {
				notify: (m) => errNotes.push(m),
				select: async () => {
					throw new Error("picker boom");
				},
			},
		});
		expect(errNotes.some((n) => n.includes("picker boom"))).toBe(true);

		// Disabled shortcuts config: skips disabled keys
		const custom = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, shortcuts: { focus: false, blocked: "alt+b", widget: false } },
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(custom.pi);
		expect(custom.shortcuts.has("ctrl+alt+r")).toBe(false);
		expect(custom.shortcuts.has("alt+b")).toBe(true);
		expect(custom.shortcuts.size).toBe(1);
	});

	test("mounts live pane widget via setWidget, toggles via shortcut and /rex widget, enforces outside-Rex/subagent isolation, and wires /rex peek custom overlay", async () => {
		const focused: string[] = [];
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
								flavor: "terminal",
								placement: "tiled",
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
									flavor: "terminal",
									placement: "tiled",
								},
							],
						}),
					};
				}
				if (args[0] === "split") {
					return {
						ok: true,
						stdout: JSON.stringify({
							block_ids: ["block:01a2-dev999"],
						}),
					};
				}
				if (args[0] === "capture" && args[1] === "-b") {
					return { ok: true, stdout: "listening on :3000\nready\n" };
				}
				if (args[0] === "block" && args[1] === "focus" && args[2]) {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		// Outside Rex: 0 shortcuts registered and setWidget never mounted with content
		const outside = createFakePi();
		createOmpRexExtension({
			config: { ...DEFAULT_CONFIG, paneWidget: "always" },
			env: {},
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(outside.pi);
		expect(outside.shortcuts.size).toBe(0);
		const outsideWidgets: Array<{ key: string; content: unknown }> = [];
		await outside.handlers.get("session_start")?.({}, {
			hasUI: true,
			ui: {
				setWidget: (key, content) => outsideWidgets.push({ key, content }),
			},
		});
		expect(outsideWidgets.every((w) => w.content === undefined)).toBe(true);

		// Inside Rex with default config: 3 shortcuts (focus, blocked, widget)
		const inside = createFakePi();
		createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:01a2-self00" },
			argv: ["omp", "cli.ts"],
			rexProcess: proc,
		})(inside.pi);
		expect(inside.shortcuts.size).toBe(3);
		expect(inside.shortcuts.has("ctrl+alt+r")).toBe(true);
		expect(inside.shortcuts.has("ctrl+alt+b")).toBe(true);
		expect(inside.shortcuts.has("ctrl+alt+w")).toBe(true);

		// Contract-faithful OMP setWidget mock: accepts undefined, string[], or (ui, theme) => rows factory.
		const fakeHost = { requestRender: () => {}, size: () => ({ columns: 100, rows: 30 }) };
		const fakeTheme = { fg: (_color: string, text: string) => text };
		const widgetUpdates: Array<{
			key: string;
			lines: string[] | undefined;
			placement: string | undefined;
		}> = [];
		const notes: Array<{ msg: string; level: string }> = [];
		const mainCtx = {
			hasUI: true,
			ui: {
				notify: (msg: string, level: "info" | "warning" | "error") => notes.push({ msg, level }),
				setWidget: (
					key: string,
					content:
						| readonly string[]
						| ((ui: typeof fakeHost, theme: typeof fakeTheme) => { render(width: number): string[] })
						| undefined,
					opts?: { readonly placement?: "aboveEditor" | "belowEditor" },
				) => {
					if (content === undefined) {
						widgetUpdates.push({ key, lines: undefined, placement: opts?.placement });
						return;
					}
					if (Array.isArray(content)) {
						widgetUpdates.push({ key, lines: [...content], placement: opts?.placement });
						return;
					}
					if (typeof content !== "function") {
						throw new TypeError("factory is not a function");
					}
					const rendered = content(fakeHost, fakeTheme).render(100);
					widgetUpdates.push({ key, lines: rendered, placement: opts?.placement });
				},
			},
		};

		// 0 tracked panes in auto mode -> widget hidden (undefined)
		await inside.handlers.get("session_start")?.({}, mainCtx);
		expect(widgetUpdates.at(-1)?.key).toBe("omp-rex:panes");
		expect(widgetUpdates.at(-1)?.lines).toBeUndefined();
		expect(widgetUpdates.at(-1)?.placement).toBe("aboveEditor");

		// Spawning a companion pane mounts the aboveEditor widget factory containing the pane label
		const paneTool = inside.tools.get("rex_pane")!;
		await paneTool.execute("call-spawn", {
			action: "spawn",
			label: "api-server",
			command: ["bun", "run", "dev"],
		});
		const mounted = widgetUpdates.at(-1);
		expect(mounted?.key).toBe("omp-rex:panes");
		expect(mounted?.placement).toBe("aboveEditor");
		expect(mounted?.lines).toBeDefined();
		expect(mounted!.lines!.join("\n")).toContain("api-server");

		// ctrl+alt+w shortcut hides widget, pressing again restores it
		await inside.shortcuts.get("ctrl+alt+w")!.handler(mainCtx);
		expect(widgetUpdates.at(-1)?.lines).toBeUndefined();
		expect(notes.at(-1)?.msg).toContain("off");

		await inside.shortcuts.get("ctrl+alt+w")!.handler(mainCtx);
		expect(widgetUpdates.at(-1)?.lines).toBeDefined();
		expect(widgetUpdates.at(-1)!.lines!.join("\n")).toContain("api-server");

		// Subagent context: shortcut, hooks, and /rex commands never mutate main UI or call setWidget/custom
		const subWidgets: unknown[] = [];
		const subNotes: string[] = [];
		let subCustomCalled = false;
		const subCtx = {
			hasUI: true,
			agent: { kind: "sub" as const },
			ui: {
				notify: (m: string) => subNotes.push(m),
				setWidget: (_k: string, content: unknown) => subWidgets.push(content),
				custom: async () => {
					subCustomCalled = true;
					return undefined;
				},
			},
		};
		const widgetCountBeforeSub = widgetUpdates.length;
		await inside.shortcuts.get("ctrl+alt+w")!.handler(subCtx);
		await inside.handlers.get("session_start")?.({}, subCtx);
		await inside.commands.get("rex")!.handler("widget off", subCtx);
		await inside.commands.get("rex")!.handler("peek api-server", subCtx);
		expect(subWidgets).toEqual([]);
		expect(subNotes).toEqual([]);
		expect(subCustomCalled).toBe(false);
		expect(widgetUpdates.length).toBe(widgetCountBeforeSub);

		// /rex peek invokes ctx.ui.custom with { overlay: true, signal } and focuses on 'f'
		const rexCmd = inside.commands.get("rex")!;
		const customCalls: Array<{ overlay?: boolean; hasSignal: boolean }> = [];
		let peekRendered = "";
		await rexCmd.handler("peek api-server", {
			...mainCtx,
			ui: {
				...mainCtx.ui,
				custom: async (factory, opts) => {
					customCalls.push({ overlay: opts?.overlay, hasSignal: opts?.signal instanceof AbortSignal });
					let resolved: unknown;
					const host = { requestRender: () => {}, size: () => ({ columns: 80, rows: 24 }) };
					const comp = await factory(host, { fg: (_c, t) => t }, {}, (r) => {
						resolved = r;
					});
					peekRendered = comp.render(80).join("\n");
					comp.handleInput("f");
					comp.dispose();
					return resolved as never;
				},
			},
		});
		expect(customCalls).toEqual([{ overlay: true, hasSignal: true }]);
		expect(peekRendered).toContain("listening on :3000");
		expect(focused).toEqual(["block:01a2-dev999"]);

		// /rex peek closing with 'q' does not focus again
		await rexCmd.handler("peek api-server", {
			...mainCtx,
			ui: {
				...mainCtx.ui,
				custom: async (factory) => {
					let resolved: unknown;
					const host = { requestRender: () => {}, size: () => ({ columns: 80, rows: 24 }) };
					const comp = await factory(host, { fg: (_c, t) => t }, {}, (r) => {
						resolved = r;
					});
					comp.handleInput("q");
					comp.dispose();
					return resolved as never;
				},
			},
		});
		expect(focused).toEqual(["block:01a2-dev999"]);

		// Unsupported host whose custom() returns undefined without mounting falls back to notification text
		const rpcNotes: Array<{ msg: string; level: string }> = [];
		await rexCmd.handler("peek api-server", {
			...mainCtx,
			ui: {
				...mainCtx.ui,
				notify: (msg, level) => rpcNotes.push({ msg, level }),
				custom: async () => undefined,
			},
		});
		expect(rpcNotes.at(-1)?.level).toBe("info");
		expect(rpcNotes.at(-1)?.msg).toContain("listening on :3000");
		expect(rpcNotes.at(-1)?.msg).not.toContain("Closed peek");

		// session_tree preserves widgetModeOverride within the same session; session_switch resets it
		await rexCmd.handler("widget on", mainCtx);
		expect(widgetUpdates.at(-1)?.lines).toBeDefined();
		await inside.handlers.get("session_tree")?.({}, mainCtx);
		expect(widgetUpdates.at(-1)?.lines).toBeDefined();
		await inside.handlers.get("session_switch")?.({}, mainCtx);
		// With 0 panes in new session and override reset to "auto", widget clears to undefined
		expect(widgetUpdates.at(-1)?.lines).toBeUndefined();
		const statusNotes: string[] = [];
		await rexCmd.handler("status", {
			...mainCtx,
			ui: { ...mainCtx.ui, notify: (m) => statusNotes.push(m) },
		});
		expect(statusNotes.at(-1)).toContain("paneWidget=auto");
		expect(statusNotes.at(-1)).not.toContain("(configured:");

		// session_shutdown clears omp-rex:panes with undefined and blocks post-shutdown shortcut notifications
		await inside.handlers.get("session_shutdown")?.({}, mainCtx);
		expect(widgetUpdates.at(-1)?.key).toBe("omp-rex:panes");
		expect(widgetUpdates.at(-1)?.lines).toBeUndefined();
		const noteCountAtShutdown = notes.length;
		await inside.shortcuts.get("ctrl+alt+w")!.handler(mainCtx);
		expect(notes.length).toBe(noteCountAtShutdown);
	});

	test("wires /rex agents and /rex layout overlays through ctx.ui.custom and saves current window layout via /rex layout save", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-p2-"));
		try {
			const focused: string[] = [];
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
									flavor: "shell",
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
								label: "main",
								active_window_id: "window:w1",
								windows: [
									{
										window_id: "window:w1",
										label: "Workspace",
										focused_block_id: "block:01a2-self00",
										layers: [
											{
												layer_id: "layer:t1",
												kind: "tiled",
												layout: {
													split: {
														direction: "horizontal",
														ratio: 0.5,
														before: { block_id: "block:01a2-self00" },
														after: { block_id: "block:01a2-agt111" },
													},
												},
												blocks: [
													{
														block_id: "block:01a2-self00",
														label: "omp",
														creator_name: "com.superlogical.terminal",
														flavor: "shell",
													},
													{
														block_id: "block:01a2-agt111",
														label: "worker-1",
														creator_name: "com.superlogical.terminal",
														flavor: "shell",
													},
												],
											},
										],
									},
								],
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
										flavor: "shell",
										placement: "placed",
									},
									{
										block_id: "block:01a2-agt111",
										label: "worker-1",
										creator_name: "com.superlogical.terminal",
										flavor: "shell",
										placement: "placed",
									},
								],
							}),
						};
					}
					if (args[0] === "api" && args[1] === "call" && args[2] === "com.superlogical.terminal.program_status") {
						const payload = JSON.parse(args[3] ?? "{}");
						if (payload.block_id === "block:01a2-agt111") {
							return {
								ok: true,
								stdout: JSON.stringify({
									records: [{ state: "blocked", app: "omp", title: "Need approval" }],
								}),
							};
						}
						return { ok: true, stdout: JSON.stringify({ records: [] }) };
					}
					if (args[0] === "block" && args[1] === "focus" && args[2]) {
						focused.push(args[2]);
						return { ok: true, stdout: "" };
					}
					if (args[0] === "api" && args[1] === "call" && args[2] === "session.new_window") {
						return {
							ok: true,
							stdout: JSON.stringify({
								window_id: "window:w2",
								block_ids: ["block:01a2-new001", "block:01a2-new002"],
							}),
						};
					}
					return { ok: true, stdout: "{}" };
				},
			});

			const fake = createFakePi();
			createOmpRexExtension({
				config: DEFAULT_CONFIG,
				env: { REX_BLOCK: "block:01a2-self00" },
				argv: ["omp", "cli.ts"],
				rexProcess: proc,
			})(fake.pi);
			const rexCmd = fake.commands.get("rex")!;
			const notes: Array<{ msg: string; level: string }> = [];

			// 1. /rex agents opens custom overlay via ctx.ui.custom and focuses selected agent on Enter
			await rexCmd.handler("agents", {
				hasUI: true,
				cwd: tmpDir,
				ui: {
					notify: (msg, level) => notes.push({ msg, level }),
					custom: async (factory, opts) => {
						expect(opts?.overlay).toBe(true);
						let resolved: unknown;
						const host = { requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) };
						const comp = await factory(host, { fg: (_c, t) => t }, {}, (r) => {
							resolved = r;
						});
						expect(comp.render(90).join("\n")).toContain("worker-1");
						comp.handleInput("\r");
						comp.dispose();
						return resolved as never;
					},
				},
			});
			expect(focused).toEqual(["block:01a2-agt111"]);

			// 2. /rex layout save writes .omp/omp-rex.json, then /rex layout opens preview overlay and launches
			await rexCmd.handler("layout save saved-dev", {
				hasUI: true,
				cwd: tmpDir,
				ui: { notify: (msg, level) => notes.push({ msg, level }) },
			});
			expect(notes.at(-1)?.msg).toContain('Saved layout preset "saved-dev"');

			let previewRendered = "";
			await rexCmd.handler("layout", {
				hasUI: true,
				cwd: tmpDir,
				ui: {
					notify: (msg, level) => notes.push({ msg, level }),
					custom: async (factory) => {
						let resolved: unknown;
						const host = { requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) };
						const comp = await factory(host, { fg: (_c, t) => t }, {}, (r) => {
							resolved = r;
						});
						previewRendered = comp.render(90).join("\n");
						comp.handleInput("l");
						comp.dispose();
						return resolved as never;
					},
				},
			});
			expect(previewRendered).toContain("saved-dev");
			expect(previewRendered).toContain("split horizontal (50% / 50%)");
			expect(notes.at(-1)?.level).toBe("info");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("spawns isolated worker worktree via rex_pane worker and manages it via /rex worktrees", async () => {
		const { execFileSync } = await import("node:child_process");
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-wt-repo-"));
		const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-wt-home-"));
		try {
			execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
			fs.writeFileSync(path.join(repo, "README.md"), "# ext\n");
			execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

			let spawnedCwd = "";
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
									flavor: "shell",
									placement: "placed",
								},
							}),
						};
					}
					if (args[0] === "split") {
						const cwdArg = args.find((a) => a.startsWith("--cwd="));
						spawnedCwd = cwdArg ? cwdArg.slice("--cwd=".length) : "";
						return { ok: true, stdout: JSON.stringify({ block_ids: ["block:01a2-wt0001"] }) };
					}
					if (args[0] === "block" && args[1] === "close") {
						return { ok: true, stdout: "" };
					}
					return { ok: true, stdout: "{}" };
				},
			});

			const fake = createFakePi();
			createOmpRexExtension({
				config: DEFAULT_CONFIG,
				env: { REX_BLOCK: "block:01a2-self00" },
				homeDir,
				argv: ["omp", "cli.ts"],
				rexProcess: proc,
			})(fake.pi);

			const paneTool = fake.tools.get("rex_pane")!;
			const spawned = await paneTool.execute(
				"call-wt",
				{
					action: "worker",
					prompt: "Implement feature",
					label: "feat-worker",
					worktree: "feat-x",
				},
				undefined,
				undefined,
				{ cwd: repo },
			);
			expect(spawned.isError).not.toBe(true);
			expect(spawnedCwd).toContain("feat-x");
			expect(fs.existsSync(spawnedCwd)).toBe(true);

			// Closing worker pane preserves its worktree on disk
			await paneTool.execute("call-close", { action: "close", target: "feat-worker" });
			expect(fs.existsSync(spawnedCwd)).toBe(true);

			// /rex worktrees prune cleanly removes the now-inactive clean worktree
			const rexCmd = fake.commands.get("rex")!;
			const notes: Array<{ msg: string; level: string }> = [];
			await rexCmd.handler("worktrees prune", {
				hasUI: true,
				cwd: repo,
				ui: { notify: (msg, level) => notes.push({ msg, level }) },
			});
			expect(notes.at(-1)?.level).toBe("info");
			expect(notes.at(-1)?.msg).toContain("Removed 1 clean managed worktree: feat-x");
			expect(fs.existsSync(spawnedCwd)).toBe(false);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(homeDir, { recursive: true, force: true });
		}
	});
});
