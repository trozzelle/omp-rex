import { describe, expect, test } from "bun:test";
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
});
