import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createPaneRegistry } from "../src/pane-registry.ts";
import { getRexArgumentCompletions, runRexCommand } from "../src/rex-commands.ts";
import { createRexClient } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

describe("/rex commands", () => {
	test("watch, panes, unwatch, and clean manage registry and watcher cleanly", async () => {
		let changed = 0;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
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
									block_id: "block:01a2-sib111",
									label: "tests",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return { ok: true, stdout: JSON.stringify({ foreground: { pid: 9, name: "bun" } }) };
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
					return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc, execPath: "/Users/u/.local/bin/omp" });
		const registry = createPaneRegistry("block:self");
		const deps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {
				changed++;
			},
		};

		const watchRes = await runRexCommand("watch sib111 --writable --wake", deps);
		expect(watchRes.level).toBe("info");
		expect(registry.get("block:01a2-sib111")?.writable).toBe(true);
		expect(registry.get("block:01a2-sib111")?.wakeOnFail).toBe(true);
		expect(changed).toBe(1);

		// Omitted flags preserve current settings; --readonly flips writable back to false
		await runRexCommand("watch sib111 --readonly", deps);
		expect(registry.get("block:01a2-sib111")?.writable).toBe(false);
		expect(registry.get("block:01a2-sib111")?.wakeOnFail).toBe(true);

		const panesRes = await runRexCommand("panes", deps);
		expect(panesRes.message).toContain("tests");
		expect(panesRes.message).toContain("ro");
		expect(panesRes.message).toContain("wake");

		// Add an owned pane and verify /rex clean closes only owned panes
		registry.addOwned({
			blockId: "block:01a2-own222",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		const cleanRes = await runRexCommand("clean", deps);
		expect(cleanRes.level).toBe("info");
		expect(cleanRes.message).toContain("1");
		expect(registry.has("block:01a2-own222")).toBe(false);
		expect(registry.has("block:01a2-sib111")).toBe(true);

		const unwatchRes = await runRexCommand("unwatch tests", deps);
		expect(unwatchRes.level).toBe("info");
		expect(registry.has("block:01a2-sib111")).toBe(false);
	});

	test("status shows watcher state, tracked counts, rule drift, and live server record", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "config") {
					return {
						ok: true,
						stdout: JSON.stringify({
							resume_rules: [
								{ name: "omp", rule: { command: ["omp", "--resume", { match: "uuid" }] } },
							],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [
								{ owner: { pid: 42 }, trusted: false, chosen: true, untrusted_reason: "no_rule" },
							],
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc, execPath: "/Users/u/.local/bin/omp" });
		const res = await runRexCommand("status", {
			rex,
			registry: createPaneRegistry("block:self"),
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "running",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});
		expect(res.message).toContain("Watcher: running");
		expect(res.message).toContain("Rule drift:");
		expect(res.message).toContain("UNTRUSTED (no_rule)");
	});

	test("provides subcommand and multi-token completions preserving leading prefix", () => {
		const reg = createPaneRegistry("block:self");
		reg.upsertWatched({ blockId: "block:01a2-sib111", label: "tests", createdAt: 1 });

		const subs = getRexArgumentCompletions("wa");
		expect(subs?.map((s) => s.value)).toContain("watch");

		const flags = getRexArgumentCompletions("watch abc --w");
		expect(flags?.map((f) => f.value)).toEqual(["watch abc --writable", "watch abc --wake"]);
		expect(flags?.map((f) => f.label)).toEqual(["--writable", "--wake"]);

		const unwatch = getRexArgumentCompletions("unwatch te", reg);
		expect(unwatch?.map((u) => u.value)).toEqual(["unwatch sib111"]);

		const rule = getRexArgumentCompletions("rule full --w");
		expect(rule?.map((r) => r.value)).toEqual(["rule full --write"]);
	});

	test("fails closed on unknown/conflicting watch flags and preserves concurrently spawned panes during /rex clean", async () => {
		let resolveClose!: (v: { ok: true; stdout: string }) => void;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:01a2-own111",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "close") {
					return new Promise((resolve) => {
						resolveClose = resolve;
					});
				}
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-own111",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		const deps = {
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		};

		const unknownFlag = await runRexCommand("watch own111 --writeable", deps);
		expect(unknownFlag.level).toBe("warning");
		expect(unknownFlag.message).toContain("--writeable");

		const conflictFlag = await runRexCommand("watch own111 --writable --readonly", deps);
		expect(conflictFlag.level).toBe("warning");

		const readonlyOwned = await runRexCommand("watch own111 --readonly", deps);
		expect(readonlyOwned.level).toBe("warning");
		expect(readonlyOwned.message).toContain("owned");

		// Concurrent spawn during /rex clean must not be removed
		const cleanPromise = runRexCommand("clean", deps);
		await Promise.resolve();
		registry.addOwned({
			blockId: "block:01a2-new222",
			label: "fresh",
			placement: "split-below",
			createdAt: 2,
		});
		resolveClose({ ok: true, stdout: "" });
		const cleanRes = await cleanPromise;
		expect(cleanRes.level).toBe("info");
		expect(registry.has("block:01a2-own111")).toBe(false);
		expect(registry.has("block:01a2-new222")).toBe(true);
	});
});
