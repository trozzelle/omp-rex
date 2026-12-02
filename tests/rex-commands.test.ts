import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

	test("provides subcommand and multi-token completions preserving leading prefix and excluding conflicts", () => {
		const reg = createPaneRegistry("block:self");
		reg.upsertWatched({ blockId: "block:01a2-sib111", label: "tests", createdAt: 1 });

		const subs = getRexArgumentCompletions("wa");
		expect(subs?.map((s) => s.value)).toContain("watch");

		// Must NOT suggest flags in the <target> slot
		expect(getRexArgumentCompletions("watch -")).toBeNull();
		expect(getRexArgumentCompletions("watch ")).toBeNull();

		const flags = getRexArgumentCompletions("watch abc --w");
		expect(flags?.map((f) => f.value)).toEqual(["watch abc --writable", "watch abc --wake"]);
		expect(flags?.map((f) => f.label)).toEqual(["--writable", "--wake"]);

		// Mutually exclusive flags are suppressed
		const afterWritable = getRexArgumentCompletions("watch abc --writable ");
		expect(afterWritable?.map((f) => f.label)).toEqual(["--wake", "--no-wake"]);
		const afterWake = getRexArgumentCompletions("watch abc --wake ");
		expect(afterWake?.map((f) => f.label)).toEqual(["--writable", "--readonly"]);

		const unwatch = getRexArgumentCompletions("unwatch te", reg);
		expect(unwatch?.map((u) => u.value)).toEqual(["unwatch sib111"]);

		const rule = getRexArgumentCompletions("rule full --w");
		expect(rule?.map((r) => r.value)).toEqual(["rule full --write"]);
		const ruleAfterFull = getRexArgumentCompletions("rule full ");
		expect(ruleAfterFull?.map((r) => r.label)).toEqual(["--write", "--env", "--no-env"]);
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

	test("covers /rex rule, watch refusals/owned wake toggles, unwatch owned refusal, clean failure, and panes untracked siblings", async () => {
		let closeShouldFail = false;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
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
									block_id: "block:01a2-own111",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-sib222",
									label: "logs",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-web333",
									label: "docs",
									creator_name: "com.superlogical.browser",
									flavor: "browser",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return { ok: true, stdout: JSON.stringify({ foreground: null, last_exit: null }) };
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
					return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
				}
				if (args[0] === "block" && args[1] === "close" && closeShouldFail) {
					return { ok: false, error: "server_down" };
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
		const rex = createRexClient({
			processPort: proc,
			execPath: "/Users/u/.local/bin/omp",
			homeDir: "/tmp/omp-rex-nonexistent-home-dir",
		});
		const deps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		};

		// /rex rule variants and validation
		const ruleFull = await runRexCommand("rule", deps);
		expect(ruleFull.level).toBe("info");
		expect(ruleFull.message).toContain("flags = {");
		const ruleMin = await runRexCommand("rule minimal", deps);
		expect(ruleMin.level).toBe("info");
		expect(ruleMin.message).not.toContain("flags = {");
		const ruleBoth = await runRexCommand("rule full minimal", deps);
		expect(ruleBoth.level).toBe("warning");
		const ruleUnknown = await runRexCommand("rule bogus", deps);
		expect(ruleUnknown.level).toBe("warning");

		// /rex panes lists untracked sibling terminal (excluding non-terminal browser block)
		const panesRes = await runRexCommand("panes", deps);
		expect(panesRes.message).toContain("sib222");
		expect(panesRes.message).not.toContain("web333");

		// /rex watch toggles wake on owned pane and refuses self / non-terminal / conflicting wake flags
		const wakeOn = await runRexCommand("watch own111 --wake", deps);
		expect(wakeOn.level).toBe("info");
		expect(registry.get("block:01a2-own111")?.wakeOnFail).toBe(true);
		const wakeOff = await runRexCommand("watch own111 --no-wake", deps);
		expect(wakeOff.level).toBe("info");
		expect(registry.get("block:01a2-own111")?.wakeOnFail).toBe(false);

		expect((await runRexCommand("watch block:self", deps)).level).toBe("warning");
		expect((await runRexCommand("watch web333", deps)).level).toBe("warning");
		expect((await runRexCommand("watch sib222 --wake --no-wake", deps)).level).toBe("warning");

		// /rex unwatch refuses owned panes with standardized pane ref
		const unwatchOwned = await runRexCommand("unwatch own111", deps);
		expect(unwatchOwned.level).toBe("warning");
		expect(unwatchOwned.message).toContain('"dev" [own111]');

		// /rex clean failure preserves owned panes in registry
		closeShouldFail = true;
		const cleanFail = await runRexCommand("clean", deps);
		expect(cleanFail.level).toBe("error");
		expect(registry.has("block:01a2-own111")).toBe(true);
	});

	test("/rex rule auto-detects preview.27+ env support and supports --env / --no-env overrides", async () => {
		let serverVersion = "0.1.0-preview.25";
		let apiRevision = 24;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "server" && args[1] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({ rex_version: serverVersion, api_revision: apiRevision }),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc, execPath: "/Users/u/.local/bin/omp" });
		const deps = {
			rex,
			registry: createPaneRegistry("block:self"),
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		};

		const r25 = await runRexCommand("rule minimal", deps);
		expect(r25.message).not.toContain('\nrex.set("resume.trust.omp.env.');

		const forcedEnv = await runRexCommand("rule minimal --env", deps);
		expect(forcedEnv.message).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');

		serverVersion = "0.1.0-preview.27";
		apiRevision = 30;
		const r27 = await runRexCommand("rule minimal", deps);
		expect(r27.message).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');

		const forcedNoEnv = await runRexCommand("rule minimal --no-env", deps);
		expect(forcedNoEnv.message).not.toContain('\nrex.set("resume.trust.omp.env.');

		const conflict = await runRexCommand("rule --env --no-env", deps);
		expect(conflict.level).toBe("warning");

		const ruleComps = getRexArgumentCompletions("rule --");
		expect(ruleComps?.map((c) => c.label)).toEqual(["--write", "--env", "--no-env"]);
	});

	test("/rex status shows Rex server version, autoRename, keptEnv, and env drift on preview.27+", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "server" && args[1] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({ rex_version: "0.1.0-preview.27", api_revision: 30 }),
					};
				}
				if (args[0] === "config") {
					return {
						ok: true,
						stdout: JSON.stringify({
							resume_rules: [
								{
									name: "omp",
									kept_env: ["PI_CODING_AGENT_DIR"],
									rule: {
										command: [
											"/Users/u/.local/bin/omp",
											"--restore",
											{ match: "under", dir: "~/.omp/agent/sessions" },
										],
									},
								},
							],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call") {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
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
			watcherStatus: () => "idle",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		});
		expect(res.message).toContain("Rex server: 0.1.0-preview.27 (api rev 30)");
		expect(res.message).toContain("autoRename=block");
		expect(res.message).toContain("Kept env: PI_CODING_AGENT_DIR");
		expect(res.message).toContain("missing env keep for OMP_PROFILE");
	});

	test("/rex rule --write --env and --no-env write expected env rules to disk", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-rule-cmd-"));
		try {
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "server" && args[1] === "status") {
						return {
							ok: true,
							stdout: JSON.stringify({ rex_version: "0.1.0-preview.27", api_revision: 30 }),
						};
					}
					return { ok: true, stdout: "" };
				},
			});
			const rex = createRexClient({
				processPort: proc,
				execPath: "/Users/u/.local/bin/omp",
				env: { XDG_CONFIG_HOME: tmpDir },
			});
			const deps = {
				rex,
				registry: createPaneRegistry("block:self"),
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				ownerPid: 42,
				watcherStatus: () => "idle" as const,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			};

			const rulePath = path.join(tmpDir, "rex", "omp-resume.lua");
			const wroteEnv = await runRexCommand("rule minimal --write --env", deps);
			expect(wroteEnv.level).toBe("info");
			const withEnvContent = fs.readFileSync(rulePath, "utf8");
			expect(withEnvContent).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');
			expect(withEnvContent).toContain('rex.set("resume.trust.omp.env.OMP_PROFILE", "keep")');

			const wroteNoEnv = await runRexCommand("rule minimal --write --no-env", deps);
			expect(wroteNoEnv.level).toBe("info");
			const withoutEnvContent = fs.readFileSync(rulePath, "utf8");
			expect(withoutEnvContent).not.toContain('\nrex.set("resume.trust.omp.env.');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
