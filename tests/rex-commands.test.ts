import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createPaneRegistry, type PaneRegistry } from "../src/pane-registry.ts";
import { getRexArgumentCompletions, runRexCommand, type RexCommandResult } from "../src/rex-commands.ts";
import type { BlockEventListener, BlockStreamEvent } from "../src/pane-watcher.ts";
import { formatPresetsList, loadProjectPresets, type LayoutPreset } from "../src/rex-layout.ts";
import type { ForwardManager, ManagedForward, StartForwardOpenOptions } from "../src/rex-forwards.ts";
import { writeOmpLuaFile } from "../src/rex-lua.ts";
import { createRexClient, type ProcessExecResult } from "../src/rex.ts";
import { createMemoryRexProcessAdapter, type MemoryRexProcessAdapter } from "./adapters.ts";
import { flushAsync } from "./helpers.ts";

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

		// The <target> slot is not completed, but a leading flag is (targetless watch)
		expect(getRexArgumentCompletions("watch -")?.map((f) => f.label)).toEqual([
			"--writable",
			"--readonly",
			"--wake",
			"--no-wake",
			"--host",
		]);
		expect(getRexArgumentCompletions("watch ")).toBeNull();

		const flags = getRexArgumentCompletions("watch abc --w");
		expect(flags?.map((f) => f.value)).toEqual(["watch abc --writable", "watch abc --wake"]);
		expect(flags?.map((f) => f.label)).toEqual(["--writable", "--wake"]);

		// Mutually exclusive flags are suppressed
		const afterWritable = getRexArgumentCompletions("watch abc --writable ");
		expect(afterWritable?.map((f) => f.label)).toEqual(["--wake", "--no-wake", "--host"]);
		const afterWake = getRexArgumentCompletions("watch abc --wake ");
		expect(afterWake?.map((f) => f.label)).toEqual(["--writable", "--readonly", "--host"]);
		// Targetless: already-typed flags and their conflicts are not re-offered
		expect(getRexArgumentCompletions("watch --writable ")?.map((f) => f.label)).toEqual([
			"--wake",
			"--no-wake",
			"--host",
		]);
		expect(getRexArgumentCompletions("watch --wake --w")?.map((f) => f.label)).toEqual([
			"--writable",
		]);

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

	test("/rex status shows the attached clients right after the server line, and omits it when unknown or without a hook", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "server" && args[1] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({ rex_version: "0.1.0-preview.27", api_revision: 30 }),
					};
				}
				return { ok: true, stdout: JSON.stringify({ records: [] }) };
			},
		});
		const rex = createRexClient({ processPort: proc, execPath: "/Users/u/.local/bin/omp" });
		const asked: string[] = [];
		const base = {
			rex,
			registry: createPaneRegistry("block:self"),
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		};

		const withClients = await runRexCommand("status", {
			...base,
			getSessionClients: async (sessionId: string) => {
				asked.push(sessionId);
				return {
					interactiveApps: [],
					hasInteractiveApp: false,
					isMobileOnly: false,
					platforms: [],
					display: "none (detached)\n\u001b[31m",
				};
			},
		});
		const lines = withClients.message.split("\n");
		const serverIdx = lines.findIndex((line) => line.startsWith("  Rex server:"));
		expect(serverIdx).toBeGreaterThan(0);
		expect(lines[serverIdx + 1]).toBe("  Attached clients: none (detached)");
		expect(asked).toEqual(["session:s1"]);

		const unknown = await runRexCommand("status", { ...base, getSessionClients: async () => null });
		expect(unknown.message).not.toContain("Attached clients");
		const noHook = await runRexCommand("status", base);
		expect(noHook.message).not.toContain("Attached clients");
		const noSession = await runRexCommand("status", {
			...base,
			resolveSessionId: async () => null,
			getSessionClients: async () => {
				throw new Error("must not be asked without a session");
			},
		});
		expect(noSession.message).not.toContain("Attached clients");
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

	test("provides completions for agents flags and focus tracked panes (owned and watched)", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:01a2-own111",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		reg.upsertWatched({ blockId: "block:01a2-sib111", label: "tests", createdAt: 2 });

		const allSubs = getRexArgumentCompletions("");
		expect(allSubs?.map((s) => s.value)).toEqual([
			"status",
			"panes",
			"agents",
			"focus",
			"peek",
			"widget",
			"watch",
			"unwatch",
			"clean",
			"rule",
			"lua",
			"hosts",
			"open",
			"forward",
			"layout",
			"worktrees",
			"doctor",
			"setup",
		]);

		const agentsFlags = getRexArgumentCompletions("agents ");
		expect(agentsFlags).toEqual([
			{ value: "agents --all", label: "--all" },
			{ value: "agents --blocked", label: "--blocked" },
			{ value: "agents --self", label: "--self" },
			{ value: "agents --host", label: "--host" },
		]);

		const agentsAfterAll = getRexArgumentCompletions("agents --all ");
		expect(agentsAfterAll).toEqual([
			{ value: "agents --all --blocked", label: "--blocked" },
			{ value: "agents --all --self", label: "--self" },
			{ value: "agents --all --host", label: "--host" },
		]);

		const agentsPartial = getRexArgumentCompletions("agents --all --b");
		expect(agentsPartial).toEqual([{ value: "agents --all --blocked", label: "--blocked" }]);

		expect(getRexArgumentCompletions("agents --all --blocked --self ")).toBeNull();

		const focusAll = getRexArgumentCompletions("focus ", reg);
		expect(focusAll).toEqual([
			{ value: "focus --all", label: "--all" },
			{ value: "focus own111", label: "dev [own111]" },
			{ value: "focus sib111", label: "tests [sib111]" },
		]);

		const focusByLabel = getRexArgumentCompletions("focus de", reg);
		expect(focusByLabel).toEqual([{ value: "focus own111", label: "dev [own111]" }]);

		const focusByShortId = getRexArgumentCompletions("focus sib", reg);
		expect(focusByShortId).toEqual([{ value: "focus sib111", label: "tests [sib111]" }]);

		expect(getRexArgumentCompletions("focus own111 ", reg)).toBeNull();
		expect(getRexArgumentCompletions("focus --all ", reg)).toBeNull();
		expect(getRexArgumentCompletions("focus --a", reg)).toEqual([
			{ value: "focus --all", label: "--all" },
		]);
		expect(getRexArgumentCompletions("focus ")).toEqual([{ value: "focus --all", label: "--all" }]);
		expect(getRexArgumentCompletions("focus x")).toBeNull();
	});

	test("/rex agents supports session/server scopes, --blocked, --self, alert levels, and option validation", async () => {
		let failScan = false;
		const statusByBlock: Record<string, Record<string, unknown>> = {
			"block:self": {
				app: "omp",
				state: "working",
				title: "Coordinator",
				updated_at: "2026-12-02T15:59:50Z",
			},
			"block:01a2-wrk111": {
				app: "omp",
				state: "working",
				title: "Running tests",
				updated_at: "2026-12-02T15:59:55Z",
			},
			"block:01a2-blk222": {
				app: "claude",
				state: "blocked",
				kind: "approval",
				message: "Approve rm?",
				updated_at: "2026-12-02T15:59:40Z",
			},
			"block:01a2-err333": {
				app: "codex",
				state: "error",
				message: "API 500",
				updated_at: "2026-12-02T15:59:30Z",
			},
		};
		let includeAlertInS1 = false;
		let includeErrorInS1 = false;

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (failScan) {
					return { ok: false, error: "rex_server_unavailable" };
				}
				if (args[0] === "ls" && args[1] === "--json") {
					return {
						ok: true,
						stdout: JSON.stringify({
							sessions: [
								{ session_id: "session:s1", label: "main-repo" },
								{ session_id: "session:s2", label: "other-repo" },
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
							label: sid === "session:s1" ? "main-repo" : "other-repo",
							windows: [{ window_id: "window:w1" }],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					const sid = args[3];
					if (sid === "session:s1") {
						const blocks = [
							{
								block_id: "block:self",
								label: "omp",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
							{
								block_id: "block:01a2-wrk111",
								label: "worker-a",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							},
						];
						if (includeAlertInS1) {
							blocks.push({
								block_id: "block:01a2-blk222",
								label: "reviewer",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							});
						}
						if (includeErrorInS1) {
							blocks.push({
								block_id: "block:01a2-err333",
								label: "fixer",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
							});
						}
						return { ok: true, stdout: JSON.stringify({ blocks }) };
					}
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:01a2-blk222",
									label: "reviewer",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				if (
					args[0] === "api" &&
					args[1] === "call" &&
					args[2] === "com.superlogical.terminal.program_status"
				) {
					const payload = JSON.parse(args[3]) as { block_id?: string };
					const status = payload.block_id ? statusByBlock[payload.block_id] : undefined;
					return {
						ok: true,
						stdout: JSON.stringify({
							records: status ? [status] : [],
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-wrk111",
			label: "worker-a",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		const rex = createRexClient({ processPort: proc });
		const fixedNow = Date.parse("2026-12-02T16:00:00Z");
		const baseDeps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			nowMs: () => fixedNow,
		};

		// Unknown flag or positional arg is rejected with exact error format
		const badFlag = await runRexCommand("agents --bogus", baseDeps);
		expect(badFlag).toEqual({
			level: "error",
			message:
				'Unknown /rex agents option "--bogus". Usage: /rex agents [--all] [--blocked] [--self] [--host <host> [--session <session>]]',
		});
		const badPositional = await runRexCommand("agents extra", baseDeps);
		expect(badPositional).toEqual({
			level: "error",
			message:
				'Unknown /rex agents option "extra". Usage: /rex agents [--all] [--blocked] [--self] [--host <host> [--session <session>]]',
		});
		// Default session scope: working only -> level "info", excludes self
		const sessionRes = await runRexCommand("agents", baseDeps);
		expect(sessionRes.level).toBe("info");
		expect(sessionRes.message).toContain("worker-a");
		expect(sessionRes.message).toContain("worker:interactive");
		expect(sessionRes.message).not.toContain("Coordinator");

		// --self includes self block
		const withSelf = await runRexCommand("agents --self", baseDeps);
		expect(withSelf.level).toBe("info");
		expect(withSelf.message).toContain("Coordinator");
		expect(withSelf.message).toContain("self");

		// Blocked agent elevates level to "warning"
		includeAlertInS1 = true;
		const withBlocked = await runRexCommand("agents", baseDeps);
		expect(withBlocked.level).toBe("warning");
		expect(withBlocked.message).toContain("BLOCKED(approval)");
		expect(withBlocked.message).toContain("reviewer");

		// --blocked filters to blocked agents only
		const blockedOnly = await runRexCommand("agents --blocked", baseDeps);
		expect(blockedOnly.level).toBe("warning");
		expect(blockedOnly.message).toContain("reviewer");
		expect(blockedOnly.message).not.toContain("worker-a");

		// Error agent also elevates level to "warning"
		includeAlertInS1 = false;
		includeErrorInS1 = true;
		const withError = await runRexCommand("agents", baseDeps);
		expect(withError.level).toBe("warning");
		expect(withError.message).toContain("ERROR");
		expect(withError.message).toContain("fixer");
		includeErrorInS1 = false;

		// --all server scope works outside Rex (rexBlock=null) and when resolveSessionId returns null
		const outsideAll = await runRexCommand("agents --all", {
			...baseDeps,
			rexBlock: null,
			resolveSessionId: async () => null,
		});
		expect(outsideAll.level).toBe("warning");
		expect(outsideAll.message).toContain("server scope");
		expect(outsideAll.message).toContain("session=other-repo");
		expect(outsideAll.message).toContain("reviewer");

		const nullSessionAll = await runRexCommand("agents --all", {
			...baseDeps,
			resolveSessionId: async () => null,
		});
		expect(nullSessionAll.level).toBe("warning");
		expect(nullSessionAll.message).toContain("server scope");

		// Without --all outside Rex returns warning matching /rex panes convention
		const outsideSession = await runRexCommand("agents", {
			...baseDeps,
			rexBlock: null,
		});
		expect(outsideSession.level).toBe("warning");
		expect(outsideSession.message).toContain("REX_BLOCK unset");

		// Without --all when session resolution fails returns error
		const noSession = await runRexCommand("agents", {
			...baseDeps,
			resolveSessionId: async () => null,
		});
		expect(noSession.level).toBe("error");

		// Scan errors propagate clearly
		failScan = true;
		const failedScan = await runRexCommand("agents --all", baseDeps);
		expect(failedScan.level).toBe("error");
		expect(failedScan.message).toContain("Failed to scan Rex agents:");
		expect(failedScan.message).toContain("rex_server_unavailable");
	});

	test("/rex focus resolves tracked panes, current-session siblings, ambiguity, cross-session block IDs, and errors", async () => {
		const focusedCalls: string[] = [];
		const listedCallbacks: number[] = [];
		let focusError: string | null = null;
		const sessionBlocks = [
			{
				block_id: "block:self",
				label: "omp",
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
				block_id: "block:01a2-dup333",
				label: "dup",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:01a2-dup444",
				label: "dup",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
		];

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: sessionBlocks }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					focusedCalls.push(args[2]);
					if (focusError) {
						return { ok: false, error: focusError };
					}
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "" };
			},
		});

		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 1 });
		const deps = {
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			onSessionBlocksListed: (blocks: readonly unknown[]) => {
				listedCallbacks.push(blocks.length);
			},
		};

		// Missing or extra args
		expect(await runRexCommand("focus", deps)).toEqual({
			level: "error",
			message: "Usage: /rex focus <target>",
		});
		expect(await runRexCommand("focus a b", deps)).toEqual({
			level: "error",
			message: "Usage: /rex focus <target>",
		});

		// Tracked pane resolved by label without calling listBlocks
		const trackedRes = await runRexCommand("focus tests", deps);
		expect(trackedRes).toEqual({
			level: "info",
			message: 'Focused Rex pane "tests" [trk111].',
		});
		expect(focusedCalls).toEqual(["block:01a2-trk111"]);
		expect(listedCallbacks).toEqual([]);

		// Untracked current-session sibling by label
		const sibLabelRes = await runRexCommand("focus logs", deps);
		expect(sibLabelRes).toEqual({
			level: "info",
			message: 'Focused Rex pane "logs" [sib222].',
		});
		expect(focusedCalls).toEqual(["block:01a2-trk111", "block:01a2-sib222"]);
		expect(listedCallbacks).toEqual([4]);

		// Untracked current-session sibling by short ID suffix
		const sibSuffixRes = await runRexCommand("focus sib222", deps);
		expect(sibSuffixRes).toEqual({
			level: "info",
			message: 'Focused Rex pane "logs" [sib222].',
		});

		// Ambiguous sibling target returns error cleanly without calling focusBlock
		const beforeAmbiguousCount = focusedCalls.length;
		const ambigRes = await runRexCommand("focus dup", deps);
		expect(ambigRes.level).toBe("error");
		expect(ambigRes.message).toContain("ambiguous");
		expect(ambigRes.message).toContain("dup333");
		expect(ambigRes.message).toContain("dup444");
		expect(focusedCalls.length).toBe(beforeAmbiguousCount);

		// Ambiguous tracked pane target returns error cleanly without falling through
		registry.addOwned({
			blockId: "block:01a2-amb555",
			label: "shared",
			placement: "split-right",
			createdAt: 2,
		});
		registry.addOwned({
			blockId: "block:01a2-amb666",
			label: "shared",
			placement: "split-below",
			createdAt: 3,
		});
		const ambigTrackedRes = await runRexCommand("focus shared", deps);
		expect(ambigTrackedRes.level).toBe("error");
		expect(ambigTrackedRes.message).toContain("ambiguous");
		expect(focusedCalls.length).toBe(beforeAmbiguousCount);

		// Direct cross-session block:... ID fallback (inside Rex and outside Rex)
		const crossRes = await runRexCommand("focus block:01a2-ext999", deps);
		expect(crossRes).toEqual({
			level: "info",
			message: "Focused Rex pane block:01a2-ext999.",
		});
		expect(focusedCalls[focusedCalls.length - 1]).toBe("block:01a2-ext999");

		const outsideCrossRes = await runRexCommand("focus block:01a2-ext888", {
			...deps,
			rexBlock: null,
		});
		expect(outsideCrossRes).toEqual({
			level: "info",
			message: "Focused Rex pane block:01a2-ext888.",
		});
		expect(focusedCalls[focusedCalls.length - 1]).toBe("block:01a2-ext888");

		// Unknown non-block target returns clear error without calling focusBlock
		const beforeMissingCount = focusedCalls.length;
		const missingRes = await runRexCommand("focus nonexistent", deps);
		expect(missingRes.level).toBe("error");
		expect(missingRes.message).toContain("nonexistent");
		expect(focusedCalls.length).toBe(beforeMissingCount);

		// Invalid block:... ID is rejected without calling focusBlock
		const invalidBlockRes = await runRexCommand("focus block:../bad", deps);
		expect(invalidBlockRes.level).toBe("error");
		expect(focusedCalls.length).toBe(beforeMissingCount);

		// focusBlock failure propagates clearly
		focusError = "block_not_found";
		const focusFailRes = await runRexCommand("focus trk111", deps);
		expect(focusFailRes).toEqual({
			level: "error",
			message: 'Failed to focus Rex pane "tests" [trk111]: block_not_found',
		});
		focusError = null;

		// Unknown subcommand usage string mentions agents and focus
		const unknownSub = await runRexCommand("bogus", deps);
		expect(unknownSub.level).toBe("warning");
		expect(unknownSub.message).toContain("agents");
		expect(unknownSub.message).toContain("focus");
	});

	test("/rex focus resolves short IDs and labels that /rex agents --all lists from other sessions", async () => {
		const focusedCalls: string[] = [];
		const blocksBySession: Record<string, Array<Record<string, string>>> = {
			"session:s1": [{ block_id: "block:self", label: "omp" }],
			"session:s2": [
				{ block_id: "block:01a2-far777", label: "far-agent" },
				{ block_id: "block:01a2-dup111", label: "twin" },
			],
			"session:s3": [{ block_id: "block:01a2-dup222", label: "twin" }],
		};
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							sessions: Object.keys(blocksBySession).map((session_id) => ({ session_id, label: session_id })),
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					const blocks = (blocksBySession[args[3]] ?? []).map((b) => ({
						...b,
						creator_name: "com.superlogical.terminal",
						flavor: "com.superlogical.terminal.shell",
						placement: "placed",
					}));
					return { ok: true, stdout: JSON.stringify({ blocks }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					focusedCalls.push(args[2]);
				}
				return { ok: true, stdout: "" };
			},
		});
		const deps = {
			rex: createRexClient({ processPort: proc }),
			registry: createPaneRegistry("block:self"),
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		};

		expect(await runRexCommand("focus far777", deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "far-agent" [far777].',
		});
		expect(await runRexCommand("focus far-agent", { ...deps, rexBlock: null })).toEqual({
			level: "info",
			message: 'Focused Rex pane "far-agent" [far777].',
		});
		expect(focusedCalls).toEqual(["block:01a2-far777", "block:01a2-far777"]);

		const ambiguous = await runRexCommand("focus twin", deps);
		expect(ambiguous.level).toBe("error");
		expect(ambiguous.message).toContain("ambiguous");
		expect(focusedCalls).toHaveLength(2);

		expect(await runRexCommand("focus nowhere", deps)).toEqual({
			level: "error",
			message: 'No Rex pane matching "nowhere".',
		});
	});
});

const TERMINAL_FIELDS = {
	creator_name: "com.superlogical.terminal",
	flavor: "com.superlogical.terminal.shell",
	placement: "placed",
};

function terminalBlock(id: string, label: string) {
	return { block_id: id, label, ...TERMINAL_FIELDS };
}

function baseDeps(rex: ReturnType<typeof createRexClient>, registry = createPaneRegistry("block:self")) {
	return {
		rex,
		registry,
		config: DEFAULT_CONFIG,
		rexBlock: "block:self",
		ownerPid: 42,
		watcherStatus: () => "idle" as const,
		resolveSessionId: async () => "session:s1",
		onRegistryChanged: () => {},
	};
}

function recordingSelect(choose: (options: string[]) => string | undefined) {
	const calls: Array<{ title: string; options: string[] }> = [];
	const select = async (title: string, options: string[]) => {
		calls.push({ title, options });
		return choose(options);
	};
	return { calls, select };
}

describe("/rex lua", () => {
	const serverStatus = (version: string, api: number) =>
		createMemoryRexProcessAdapter({
			exec: (_bin, args) =>
				args[0] === "server" && args[1] === "status"
					? { ok: true, stdout: JSON.stringify({ rex_version: version, api_revision: api }) }
					: { ok: true, stdout: "" },
		});

	test("renders the combined omp.lua with actions, honors --no-actions/--env/--no-env, and auto-detects env support", async () => {
		const old = baseDeps(
			createRexClient({ processPort: serverStatus("0.1.0-preview.25", 24), execPath: "/Users/u/.local/bin/omp" }),
		);
		const full = await runRexCommand("lua", old);
		expect(full.level).toBe("info");
		expect(full.message).toContain('rex.set("resume.trust.omp"');
		expect(full.message).toContain("omp_agents");
		expect(full.message).toContain('require("omp")');
		expect(full.message).not.toContain('\nrex.set("resume.trust.omp.env.');

		const noActions = await runRexCommand("lua minimal --no-actions", old);
		expect(noActions.level).toBe("info");
		expect(noActions.message).toContain('rex.set("resume.trust.omp"');
		expect(noActions.message).not.toContain("omp_agents");

		const forced = await runRexCommand("lua minimal --env", old);
		expect(forced.message).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');

		const modern = baseDeps(
			createRexClient({ processPort: serverStatus("0.1.0-preview.27", 30), execPath: "/Users/u/.local/bin/omp" }),
		);
		const auto = await runRexCommand("lua minimal", modern);
		expect(auto.message).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');
		const noEnv = await runRexCommand("lua minimal --no-env", modern);
		expect(noEnv.message).not.toContain('\nrex.set("resume.trust.omp.env.');
	});

	test("passes parsed options to the injected renderer", async () => {
		const seen: unknown[] = [];
		const deps = {
			...baseDeps(createRexClient({ processPort: serverStatus("0.1.0-preview.27", 30) })),
			renderOmpLua: (opts: unknown) => {
				seen.push(opts);
				return { lua: "-- stub\n", initLuaHint: "hint" };
			},
		};
		const res = await runRexCommand("lua minimal --no-env --no-actions", deps);
		expect(res).toEqual({ level: "info", message: "-- stub\n\nhint" });
		expect(seen).toEqual([{ variant: "minimal", includeEnvRules: false, includeActions: false }]);
		await runRexCommand("lua --env", deps);
		expect(seen[1]).toEqual({ variant: "full", includeEnvRules: true, includeActions: true });
	});

	test("rejects unknown arguments and conflicts without rendering or writing", async () => {
		let touched = 0;
		const deps = {
			...baseDeps(createRexClient({ processPort: serverStatus("0.1.0-preview.27", 30) })),
			renderOmpLua: () => {
				touched++;
				return { lua: "", initLuaHint: "" };
			},
			writeOmpLua: () => {
				touched++;
				return { path: "", initLuaPath: "" };
			},
		};
		const unknown = await runRexCommand("lua --bogus extra --write", deps);
		expect(unknown.level).toBe("warning");
		expect(unknown.message).toBe(
			"Unknown /rex lua argument(s): --bogus, extra. Usage: /rex lua [full|minimal] [--write] [--env|--no-env] [--no-actions]",
		);
		expect((await runRexCommand("lua full minimal", deps)).message).toContain("not both");
		expect((await runRexCommand("lua --env --no-env --write", deps)).message).toContain(
			"cannot pass both --env and --no-env",
		);
		expect(touched).toBe(0);
	});

	test("--write persists omp.lua with mode 0600 and prints require(\"omp\") instructions; write failures are errors", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-lua-cmd-"));
		try {
			const deps = {
				...baseDeps(
					createRexClient({ processPort: serverStatus("0.1.0-preview.27", 30), execPath: "/Users/u/.local/bin/omp" }),
				),
				writeOmpLua: (opts: Parameters<typeof writeOmpLuaFile>[0]) =>
					writeOmpLuaFile({ ...opts, env: { XDG_CONFIG_HOME: tmpDir } }),
			};
			const res = await runRexCommand("lua --write", deps);
			expect(res.level).toBe("info");
			const luaPath = path.join(tmpDir, "rex", "omp.lua");
			expect(res.message).toContain(luaPath);
			expect(res.message).toContain("Command Palette actions");
			expect(res.message).toContain("with env keep rules");
			expect(res.message).toContain('require("omp")');
			expect(res.message).toContain(path.join(tmpDir, "rex", "init.lua"));
			expect(res.message).toContain("rex config check && rex config reload");
			const content = fs.readFileSync(luaPath, "utf8");
			expect(content).toContain("omp_agents");
			expect(content).toContain('rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep")');
			expect(fs.statSync(luaPath).mode & 0o777).toBe(0o600);

			const rule = await runRexCommand("lua minimal --write --no-actions --no-env", deps);
			expect(rule.message).not.toContain("Command Palette actions");
			expect(rule.message).not.toContain("with env keep rules");
			const ruleOnly = fs.readFileSync(luaPath, "utf8");
			expect(ruleOnly).not.toContain("omp_agents");

			const failing = await runRexCommand("lua --write", {
				...deps,
				writeOmpLua: () => {
					throw new Error("disk full");
				},
			});
			expect(failing).toEqual({ level: "error", message: "Failed to write Rex omp.lua: disk full" });
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("completes lua flags while suppressing used and conflicting options", () => {
		expect(getRexArgumentCompletions("lu")?.map((c) => c.value)).toEqual(["lua"]);
		expect(getRexArgumentCompletions("lua ")?.map((c) => c.label)).toEqual([
			"full",
			"minimal",
			"--write",
			"--env",
			"--no-env",
			"--no-actions",
		]);
		expect(getRexArgumentCompletions("lua full --env ")?.map((c) => c.label)).toEqual([
			"--write",
			"--no-actions",
		]);
		expect(getRexArgumentCompletions("lua --no-")?.map((c) => c.value)).toEqual([
			"lua --no-env",
			"lua --no-actions",
		]);
		expect(getRexArgumentCompletions("lua minimal --write --no-env --no-actions ")).toBeNull();
	});
});

describe("/rex status actions and statusBar", () => {
	function statusDeps(actionsExec: () => ProcessExecResult, config = DEFAULT_CONFIG) {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => (args[0] === "actions" ? actionsExec() : { ok: true, stdout: "" }),
		});
		return { ...baseDeps(createRexClient({ processPort: proc })), config };
	}

	test("reports loaded OMP actions, ignores unrelated actions, and shows statusBar", async () => {
		const res = await runRexCommand(
			"status",
			statusDeps(() => ({
				ok: true,
				stdout: JSON.stringify({
					actions: [{ name: "omp_send_tail" }, { name: "other_action" }, { name: "omp_agents" }],
				}),
			})),
		);
		expect(res.message).toContain("Rex actions: loaded (omp_agents, omp_send_tail)");
		expect(res.message).not.toContain("other_action");
		expect(res.message).toContain("statusBar=true");
		const off = await runRexCommand(
			"status",
			statusDeps(() => ({ ok: true, stdout: JSON.stringify({ actions: [] }) }), {
				...DEFAULT_CONFIG,
				statusBar: false,
			}),
		);
		expect(off.message).toContain("statusBar=false");
	});

	test("suggests /rex lua --write when no OMP actions are loaded and reports query failures", async () => {
		const none = await runRexCommand(
			"status",
			statusDeps(() => ({ ok: true, stdout: JSON.stringify({ actions: [{ name: "other_action" }] }) })),
		);
		expect(none.message).toContain("Rex actions: none loaded (run /rex lua --write)");

		const failed = await runRexCommand(
			"status",
			statusDeps(() => ({ ok: false, error: "rex_server_unavailable" })),
		);
		expect(failed.level).toBe("info");
		expect(failed.message).toContain("Rex actions: unavailable (rex_server_unavailable)");
	});

	test("omits the actions line when the client cannot query actions", async () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const { queryServerActions: _omit, ...rex } = createRexClient({ processPort: proc });
		const res = await runRexCommand("status", baseDeps(rex as ReturnType<typeof createRexClient>));
		expect(res.message).not.toContain("Rex actions:");
	});
});

describe("interactive /rex pickers", () => {
	function sessionRex(blocks: unknown[], opts: { focused?: string[]; extra?: (args: readonly string[]) => unknown } = {}) {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				const extra = opts.extra?.(args);
				if (extra) return extra as { ok: true; stdout: string };
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					opts.focused?.push(args[2]);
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
		return { proc, rex: createRexClient({ processPort: proc }) };
	}

	const sessionBlocks = [
		terminalBlock("block:self", "omp"),
		terminalBlock("block:01a2-trk111", "tests"),
		terminalBlock("block:01a2-sib222", "logs"),
	];

	test("/rex focus without a target picks among tracked and sibling panes, and handles cancel and missing UI", async () => {
		const focused: string[] = [];
		const { rex } = sessionRex(sessionBlocks, { focused });
		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 1 });
		const deps = baseDeps(rex, registry);

		const picker = recordingSelect((options) => options.find((o) => o.includes("logs")));
		const res = await runRexCommand("focus", { ...deps, select: picker.select });
		expect(res).toEqual({ level: "info", message: 'Focused Rex pane "logs" [sib222].' });
		expect(focused).toEqual(["block:01a2-sib222"]);
		expect(picker.calls).toHaveLength(1);
		expect(picker.calls[0].title).toBe("Focus Rex pane");
		expect(picker.calls[0].options).toHaveLength(2);
		expect(picker.calls[0].options.some((o) => o.includes("tests"))).toBe(true);
		expect(picker.calls[0].options.some((o) => o.includes("omp"))).toBe(false);

		const tracked = recordingSelect((options) => options.find((o) => o.includes("tests")));
		expect(await runRexCommand("focus", { ...deps, select: tracked.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "tests" [trk111].',
		});
		expect(focused).toEqual(["block:01a2-sib222", "block:01a2-trk111"]);

		const cancelled = recordingSelect(() => undefined);
		expect(await runRexCommand("focus", { ...deps, select: cancelled.select })).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		const unknownLabel = recordingSelect(() => "not an offered label");
		expect((await runRexCommand("focus", { ...deps, select: unknownLabel.select })).message).toBe(
			"Cancelled.",
		);
		expect(focused).toHaveLength(2);

		expect(await runRexCommand("focus", deps)).toEqual({
			level: "error",
			message: "Usage: /rex focus <target>",
		});
	});

	test("/rex focus picker still lists tracked panes when sibling listing fails and reports when nothing is available", async () => {
		const failing = sessionRex([], {
			extra: (args) => (args[0] === "block" && args[1] === "ls" ? { ok: false, error: "boom" } : undefined),
		});
		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 1 });
		const picker = recordingSelect((options) => options[0]);
		const res = await runRexCommand("focus", { ...baseDeps(failing.rex, registry), select: picker.select });
		expect(res.message).toBe('Focused Rex pane "tests" [trk111].');

		const empty = sessionRex([terminalBlock("block:self", "omp")]);
		const none = recordingSelect(() => "never");
		expect(await runRexCommand("focus", { ...baseDeps(empty.rex), select: none.select })).toEqual({
			level: "info",
			message: "No Rex panes to focus.",
		});
		expect(none.calls).toHaveLength(0);
	});

	test("/rex focus --all validates arguments, requires UI, and focuses a pane chosen across sessions", async () => {
		const focused: string[] = [];
		const statusByBlock: Record<string, Record<string, unknown>> = {
			"block:01a2-wrk111": { app: "omp", state: "working", title: "Running tests" },
			"block:01a2-far777": { app: "claude", state: "blocked", kind: "approval", message: "Approve rm?" },
		};
		const { rex } = sessionRex([], {
			focused,
			extra: (args) => {
				if (args[0] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							sessions: [
								{ session_id: "session:s1", label: "main" },
								{ session_id: "session:s2", label: "other" },
							],
						}),
					};
				}
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({ session_id: args[2], label: args[2], windows: [{}] }),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					const blocks =
						args[3] === "session:s1"
							? [terminalBlock("block:self", "omp"), terminalBlock("block:01a2-wrk111", "worker-a")]
							: [terminalBlock("block:01a2-far777", "far-agent")];
					return { ok: true, stdout: JSON.stringify({ blocks }) };
				}
				if (args[0] === "api" && args[1] === "call") {
					const payload = JSON.parse(args[3]) as { block_id: string };
					const status = statusByBlock[payload.block_id];
					return { ok: true, stdout: JSON.stringify({ records: status ? [status] : [] }) };
				}
				return undefined;
			},
		});
		const registry = createPaneRegistry("block:self");
		const deps = baseDeps(rex, registry);

		const unknown = await runRexCommand("focus --bogus", deps);
		expect(unknown.level).toBe("error");
		expect(unknown.message).toBe(
			'Unknown /rex focus option "--bogus". Usage: /rex focus <target> | /rex focus [--all]',
		);
		const withTarget = await runRexCommand("focus --all tests", deps);
		expect(withTarget).toEqual({
			level: "error",
			message: "Usage: /rex focus <target> | /rex focus [--all]",
		});
		const targetFirst = await runRexCommand("focus tests --all", deps);
		expect(targetFirst.message).toBe("Usage: /rex focus <target> | /rex focus [--all]");

		const noUi = await runRexCommand("focus --all", deps);
		expect(noUi).toEqual({
			level: "warning",
			message:
				"Interactive picker requires OMP UI; use /rex agents --all to list panes or /rex focus <id> directly.",
		});

		const picker = recordingSelect((options) => options.find((o) => o.includes("far-agent")));
		const res = await runRexCommand("focus --all", { ...deps, select: picker.select });
		expect(res).toEqual({ level: "info", message: 'Focused Rex pane "far-agent" [far777].' });
		expect(focused).toEqual(["block:01a2-far777"]);
		expect(picker.calls[0].title).toBe("Focus Rex agent / pane (all sessions)");
		expect(picker.calls[0].options.some((o) => o.includes("worker-a"))).toBe(true);
		expect(picker.calls[0].options.some((o) => o.includes("session other"))).toBe(true);

		const cancelled = recordingSelect(() => undefined);
		expect(await runRexCommand("focus --all", { ...deps, select: cancelled.select })).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		expect(focused).toHaveLength(1);

		// An explicit target never opens the picker, even with UI available.
		const spy = recordingSelect(() => undefined);
		await runRexCommand("focus far777", { ...deps, select: spy.select });
		expect(spy.calls).toHaveLength(0);
	});

	test("/rex focus --all surfaces scan failures", async () => {
		const { rex } = sessionRex([], {
			extra: (args) => (args[0] === "ls" ? { ok: false, error: "rex_server_unavailable" } : undefined),
		});
		const picker = recordingSelect(() => "x");
		const res = await runRexCommand("focus --all", { ...baseDeps(rex), select: picker.select });
		expect(res.level).toBe("error");
		expect(res.message).toContain("Failed to scan Rex agents:");
		expect(picker.calls).toHaveLength(0);
	});

	test("/rex focus --all falls back to tracked panes when the agent scan fails", async () => {
		const focused: string[] = [];
		const { rex } = sessionRex([], {
			focused,
			extra: (args) => (args[0] === "ls" ? { ok: false, error: "rex_server_unavailable" } : undefined),
		});
		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 1 });
		const picker = recordingSelect((options) => options[0]);
		const res = await runRexCommand("focus --all", { ...baseDeps(rex, registry), select: picker.select });
		expect(res).toEqual({ level: "info", message: 'Focused Rex pane "tests" [trk111].' });
		expect(focused).toEqual(["block:01a2-trk111"]);
		expect(picker.calls[0].options).toHaveLength(1);
	});

	test("a rejecting or throwing picker yields a clean error result for every interactive command", async () => {
		const { rex } = sessionRex(sessionBlocks, {
			extra: (args) =>
				args[0] === "ls"
					? { ok: true, stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "main" }] }) }
					: undefined,
		});
		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 1 });
		const rejecting = async () => {
			throw new Error("ui closed");
		};
		const throwing = (() => {
			throw "sync boom";
		}) as unknown as (title: string, options: string[]) => Promise<string | undefined>;
		for (const select of [rejecting, throwing]) {
			const deps = { ...baseDeps(rex, registry), select };
			for (const cmd of ["focus", "focus --all", "watch", "unwatch"]) {
				const res = await runRexCommand(cmd, deps);
				expect(res.level, cmd).toBe("error");
				expect(res.message, cmd).toStartWith("Interactive picker failed: ");
			}
		}
		expect((await runRexCommand("focus", { ...baseDeps(rex, registry), select: rejecting })).message).toBe(
			"Interactive picker failed: ui closed",
		);
		expect(registry.has("block:01a2-trk111")).toBe(true);
		expect(registry.has("block:01a2-sib222")).toBe(false);
	});

	test("/rex watch without a target picks an untracked sibling and applies flags, falling back to watched panes", async () => {
		const { rex } = sessionRex(sessionBlocks);
		const registry = createPaneRegistry("block:self");
		let changed = 0;
		const deps = { ...baseDeps(rex, registry), onRegistryChanged: () => void changed++ };

		const picker = recordingSelect((options) => options.find((o) => o.includes("tests")));
		const res = await runRexCommand("watch --writable --wake", { ...deps, select: picker.select });
		expect(res).toEqual({
			level: "info",
			message: 'Watching "tests" [trk111] (rw, wake=true).',
		});
		expect(picker.calls[0].title).toBe("Watch Rex pane");
		expect(picker.calls[0].options).toHaveLength(2);
		expect(registry.get("block:01a2-trk111")?.writable).toBe(true);
		expect(changed).toBe(1);

		// Remaining untracked sibling is offered next; tracked pane is not.
		const second = recordingSelect((options) => options[0]);
		await runRexCommand("watch", { ...deps, select: second.select });
		expect(second.calls[0].options).toHaveLength(1);
		expect(second.calls[0].options[0]).toContain("logs");
		expect(registry.has("block:01a2-sib222")).toBe(true);

		// Nothing untracked left: watched panes are offered so flags can be updated.
		const third = recordingSelect((options) => options.find((o) => o.includes("tests")));
		const updated = await runRexCommand("watch --readonly --no-wake", { ...deps, select: third.select });
		expect(updated.message).toBe('Watching "tests" [trk111] (ro, wake=false).');
		expect(third.calls[0].options).toHaveLength(2);
		expect(registry.get("block:01a2-trk111")?.writable).toBe(false);

		const cancelled = recordingSelect(() => undefined);
		const before = changed;
		expect(await runRexCommand("watch", { ...deps, select: cancelled.select })).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		expect(changed).toBe(before);
	});

	test("/rex watch without a target never offers a pane watched on another host", async () => {
		const withLocalWatched = sessionRex([terminalBlock("block:self", "omp"), terminalBlock("block:01a2-trk111", "tests")]);
		const registry = createPaneRegistry("block:self");
		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 1 });
		registry.upsertWatched({
			blockId: "block:01a2-far222",
			label: "far",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});

		const picker = recordingSelect(() => undefined);
		await runRexCommand("watch", { ...baseDeps(withLocalWatched.rex, registry), select: picker.select });
		expect(picker.calls[0].options).toEqual(["tests [trk111] (watched, ro)"]);

		// Only another host's watched pane is left: nothing here can be watched, and no picker opens.
		const onlyRemoteWatched = sessionRex([terminalBlock("block:self", "omp")]);
		const remoteOnly = createPaneRegistry("block:self");
		remoteOnly.upsertWatched({
			blockId: "block:01a2-far222",
			label: "far",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});
		const none = recordingSelect(() => "never");
		expect(
			await runRexCommand("watch", { ...baseDeps(onlyRemoteWatched.rex, remoteOnly), select: none.select }),
		).toEqual({ level: "info", message: "No Rex panes available to watch." });
		expect(none.calls).toHaveLength(0);
	});

	test("/rex watch validates flags before opening the picker and keeps usage hints without UI", async () => {
		const { rex } = sessionRex(sessionBlocks);
		const deps = baseDeps(rex);
		const picker = recordingSelect(() => undefined);
		const conflict = await runRexCommand("watch --writable --readonly", { ...deps, select: picker.select });
		expect(conflict.message).toContain("cannot pass both --writable and --readonly");
		const unknown = await runRexCommand("watch --bogus", { ...deps, select: picker.select });
		expect(unknown.message).toContain("Unknown /rex watch flag(s): --bogus");
		expect(picker.calls).toHaveLength(0);

		const usage: RexCommandResult = {
			level: "warning",
			message:
				"Usage: /rex watch [--host <host> [--session <session>]] <target> [--writable|--readonly] [--wake|--no-wake]",
		};
		expect(await runRexCommand("watch", deps)).toEqual(usage);
		expect(await runRexCommand("watch --writable", deps)).toEqual(usage);

		const onlySelf = sessionRex([terminalBlock("block:self", "omp")]);
		const none = recordingSelect(() => "never");
		expect(
			await runRexCommand("watch", { ...baseDeps(onlySelf.rex), select: none.select }),
		).toEqual({ level: "info", message: "No Rex panes available to watch." });
		expect(none.calls).toHaveLength(0);
	});

	test("/rex unwatch without a target picks a watched pane, excludes owned panes, and handles empty/cancel/no UI", async () => {
		const { rex } = sessionRex(sessionBlocks);
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:01a2-own999", label: "dev", placement: "split-right", createdAt: 1 });
		const deps = baseDeps(rex, registry);

		expect(await runRexCommand("unwatch", deps)).toEqual({
			level: "warning",
			message: "Usage: /rex unwatch <target>",
		});
		const none = recordingSelect(() => "never");
		expect(await runRexCommand("unwatch", { ...deps, select: none.select })).toEqual({
			level: "info",
			message: "No watched panes.",
		});
		expect(none.calls).toHaveLength(0);

		registry.upsertWatched({ blockId: "block:01a2-trk111", label: "tests", createdAt: 2 });
		registry.upsertWatched({ blockId: "block:01a2-sib222", label: "logs", createdAt: 3 });
		const cancelled = recordingSelect(() => undefined);
		expect(await runRexCommand("unwatch", { ...deps, select: cancelled.select })).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		expect(registry.has("block:01a2-trk111")).toBe(true);

		const picker = recordingSelect((options) => options.find((o) => o.includes("tests")));
		const res = await runRexCommand("unwatch", { ...deps, select: picker.select });
		expect(res).toEqual({
			level: "info",
			message: 'Stopped watching "tests" [trk111] (pane left open).',
		});
		expect(picker.calls[0].title).toBe("Unwatch Rex pane");
		expect(picker.calls[0].options).toHaveLength(2);
		expect(picker.calls[0].options.some((o) => o.includes("dev"))).toBe(false);
		expect(registry.has("block:01a2-trk111")).toBe(false);
		expect(registry.has("block:01a2-sib222")).toBe(true);
		expect(registry.has("block:01a2-own999")).toBe(true);
	});

	describe("with a watched pane on another host that shares a local watched pane's block ID", () => {
		const SHARED = "block:01a2-dup333";

		function setup() {
			const { rex } = sessionRex(sessionBlocks);
			const registry = createPaneRegistry("block:self");
			registry.upsertWatched({ blockId: SHARED, label: "logs", createdAt: 1 });
			registry.upsertWatched({
				blockId: SHARED,
				label: "far-logs",
				host: "gpu-box",
				sessionId: "session:r1",
				createdAt: 2,
			});
			return { registry, deps: baseDeps(rex, registry) };
		}

		test("/rex unwatch stops watching the pane it named, not the one that shares its block ID", async () => {
			const { registry, deps } = setup();

			expect(await runRexCommand("unwatch far-logs", deps)).toEqual({
				level: "info",
				message: 'Stopped watching "far-logs" [dup333] (pane left open).',
			});
			expect(registry.list().map((e) => ({ label: e.label, host: e.host }))).toEqual([{ label: "logs", host: undefined }]);
		});

		test("the /rex unwatch picker lists both under their hosts and removes the one picked", async () => {
			const { registry, deps } = setup();
			const picker = recordingSelect((options) => options.find((o) => o.includes("host: gpu-box")));

			const res = await runRexCommand("unwatch", { ...deps, select: picker.select });

			expect(picker.calls[0].options).toEqual([
				"logs [dup333] (watched, ro)",
				"far-logs [dup333] (watched, ro, host: gpu-box)",
			]);
			expect(res).toEqual({ level: "info", message: 'Stopped watching "far-logs" [dup333] (pane left open).' });
			expect(registry.list().map((e) => e.label)).toEqual(["logs"]);

			const vanishing = recordingSelect((options) => {
				registry.remove(SHARED, { host: undefined });
				return options.find((o) => o.startsWith("logs"));
			});
			expect(await runRexCommand("unwatch", { ...deps, select: vanishing.select })).toEqual({
				level: "warning",
				message: "That pane is no longer tracked.",
			});
		});
	});
});

// -- Rex hosts, client open, port forwards, and multi-host pane commands --

type Answer = (args: readonly string[], server: string | undefined) => ProcessExecResult | undefined;

/** A fake `rex` process: `answer` sees the arguments without a leading `-S <host>`, and that host. */
function hostProc(answer: Answer = () => undefined): MemoryRexProcessAdapter {
	return createMemoryRexProcessAdapter({
		exec: (_bin, args) => {
			const server = args[0] === "-S" ? args[1] : undefined;
			return answer(server === undefined ? args : args.slice(2), server) ?? { ok: true, stdout: "" };
		},
	});
}

const okJson = (value: unknown): ProcessExecResult => ({ ok: true, stdout: JSON.stringify(value) });

const LOCAL_PANE = "block:01a2-own111";
const REMOTE_PANE = "block:01a2-rem777";
const callsOf = (proc: MemoryRexProcessAdapter) => proc.calls.map((call) => [...call.args]);

/** Answers `block call -b <id> ports` from `byBlock`; a block it does not know fails. */
function portsAnswer(
	byBlock: Readonly<Record<string, ReadonlyArray<{ address: string; port: number }>>>,
): Answer {
	return (args) => {
		if (args[0] !== "block" || args[1] !== "call" || args[4] !== "ports") return undefined;
		const ports = byBlock[args[3]];
		return ports
			? okJson({ status: "ok", ports: ports.map((p) => ({ ...p, protocol: "tcp" })) })
			: { ok: false, error: "no_such_block" };
	};
}

function forwardFixture(id: string, overrides: Partial<ManagedForward> = {}): ManagedForward {
	const serverForwardIds =
		overrides.serverForwardIds ?? (overrides.serverForwardId !== undefined ? [overrides.serverForwardId] : []);
	return { id, kind: "open", target: "http://127.0.0.1:3000", createdAt: 1, ...overrides, serverForwardIds };
}

interface FakeForwards {
	readonly manager: ForwardManager;
	readonly started: StartForwardOpenOptions[];
	readonly closedIds: string[];
	closeAllCalls: number;
	closeAllWarnings: string[];
	startError?: string;
	closeError?: string;
	closeWarning?: string;
}

/** A ForwardManager that records what the commands ask of it (the real one has its own suite). */
function fakeForwards(initial: readonly ManagedForward[] = []): FakeForwards {
	const live = [...initial];
	const fake: FakeForwards = {
		started: [],
		closedIds: [],
		closeAllCalls: 0,
		closeAllWarnings: [],
		manager: {
			async startOpen(opts) {
				fake.started.push(opts);
				if (fake.startError !== undefined) return { ok: false, error: fake.startError };
				const forward = forwardFixture(`fwd-${live.length + 1}`, {
					target: opts.target,
					url: "http://127.0.0.1:54321",
					...(opts.host !== undefined ? { host: opts.host } : {}),
					...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
					...(opts.paneBlockId !== undefined ? { paneBlockId: opts.paneBlockId } : {}),
				});
				live.push(forward);
				return { ok: true, forward };
			},
			async startTunnel() {
				return { ok: false, error: "unused" };
			},
			list: () => [...live],
			async close(id) {
				const index = live.findIndex((fwd) => fwd.id === id);
				if (index < 0) return { ok: false, error: `unknown managed forward: ${id}` };
				if (fake.closeError !== undefined) return { ok: false, error: fake.closeError };
				const [closed] = live.splice(index, 1);
				fake.closedIds.push(id);
				return { ok: true, closed, ...(fake.closeWarning ? { warning: fake.closeWarning } : {}) };
			},
			async closeAll() {
				fake.closeAllCalls++;
				const closedCount = live.length;
				live.length = 0;
				return { closedCount, warnings: fake.closeAllWarnings };
			},
		},
	};
	return fake;
}

describe("/rex hosts", () => {
	const hostsReply = (warnings: unknown[] = []) =>
		okJson({
			home: { label: "home", endpoint: "tcp://h:1", this_machine: false, reached: true },
			hosts: [
				{ host: { id: "h1", label: "studio", endpoints: ["tcp://s:2"], source: "cfg" } },
				{ label: "box", endpoint: "tcp://b:1" },
			],
			warnings,
		});
	const checkReply = okJson({
		hosts: [
			{ label: "studio", endpoint: "tcp://s:2", status: "reachable" },
			{ label: "box", status: "down", detail: "not rex" },
		],
	});

	function hostsSetup(replies: { list?: ProcessExecResult; check?: ProcessExecResult } = {}) {
		const proc = hostProc((args) => {
			if (args[0] !== "hosts") return undefined;
			return args[1] === "check" ? (replies.check ?? checkReply) : (replies.list ?? hostsReply());
		});
		return { proc, deps: baseDeps(createRexClient({ processPort: proc })) };
	}

	test("lists the home server and configured hosts without probing them", async () => {
		const { proc, deps } = hostsSetup();
		expect(await runRexCommand("hosts", deps)).toEqual({
			level: "info",
			message: [
				"Rex hosts",
				"  Home: home (tcp://h:1) [another machine, reached]",
				"  Configured hosts (2):",
				"    - studio (tcp://s:2)  source: cfg",
				"    - box (tcp://b:1)",
				"  Run /rex hosts --check to test reachability.",
			].join("\n"),
		});
		expect(callsOf(proc)).toEqual([["hosts", "--json"]]);
	});

	test("--check adds each host's reachability", async () => {
		const { proc, deps } = hostsSetup();
		expect(await runRexCommand("hosts --check", deps)).toEqual({
			level: "info",
			message: [
				"Rex hosts",
				"  Home: home (tcp://h:1) [another machine, reached]",
				"  Configured hosts (2):",
				"    - studio (tcp://s:2)  source: cfg  status: reachable",
				"    - box (tcp://b:1)  status: down (not rex)",
			].join("\n"),
		});
		expect(callsOf(proc)).toEqual([
			["hosts", "--json"],
			["hosts", "check", "--json"],
		]);
	});

	test("a failed host check keeps the host list and warns; a failed listing is an error", async () => {
		const checked = await runRexCommand(
			"hosts --check",
			hostsSetup({ check: { ok: false, error: "rex_exit_1" } }).deps,
		);
		expect(checked.level).toBe("warning");
		expect(checked.message).toContain("- studio (tcp://s:2)");
		expect(checked.message).toContain("warning: host check failed: rex_exit_1");
		expect(checked.message).not.toContain("status:");

		const failing = hostsSetup({ list: { ok: false, error: "rex_server_unavailable" } });
		expect(await runRexCommand("hosts", failing.deps)).toEqual({
			level: "error",
			message: "Failed to list Rex hosts: rex_server_unavailable",
		});
	});

	test("reports list warnings and an empty host list", async () => {
		const warned = await runRexCommand(
			"hosts",
			hostsSetup({ list: hostsReply([{ server: "studio", message: "stale" }]) }).deps,
		);
		expect(warned.level).toBe("warning");
		expect(warned.message).toContain("  warning: studio: stale");

		const none = await runRexCommand("hosts", hostsSetup({ list: okJson({ hosts: [] }) }).deps);
		expect(none).toEqual({
			level: "info",
			message: ["Rex hosts", "  No configured hosts (add one with `rex hosts add`)."].join("\n"),
		});
	});

	test("rejects unknown arguments without running rex and strips terminal control text from hosts", async () => {
		const { proc, deps } = hostsSetup();
		expect(await runRexCommand("hosts --bogus extra", deps)).toEqual({
			level: "warning",
			message: "Unknown /rex hosts argument(s): --bogus, extra. Usage: /rex hosts [--check]",
		});
		expect(proc.calls).toHaveLength(0);

		const hostile = hostsSetup({
			list: okJson({ hosts: [{ label: "evil\u001b[31m\nhost", endpoint: "tcp://e:1\u0007" }] }),
		});
		const res = await runRexCommand("hosts", hostile.deps);
		expect(res.message).not.toMatch(/[\u001b\u0007]/);
		expect(res.message).toContain("- evil host (tcp://e:1)");
	});
});

describe("/rex open", () => {
	const portsByBlock = {
		[LOCAL_PANE]: [
			{ address: "127.0.0.1", port: 3000 },
			{ address: "::", port: 5173 },
		],
		[REMOTE_PANE]: [{ address: "::1", port: 8000 }],
	};

	function openSetup(opts: { answer?: Answer; noForwards?: boolean } = {}) {
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: LOCAL_PANE, label: "dev", placement: "split-right", createdAt: 1 });
		registry.addOwned({
			blockId: REMOTE_PANE,
			label: "build",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});
		const proc = hostProc((args, server) => opts.answer?.(args, server) ?? portsAnswer(portsByBlock)(args, server));
		const forwards = fakeForwards();
		const deps = {
			...baseDeps(createRexClient({ processPort: proc }), registry),
			...(opts.noForwards ? {} : { forwards: forwards.manager }),
		};
		return { proc, registry, forwards, deps };
	}

	test("forwards a tracked local pane's first listening port after refreshing its ports", async () => {
		const { proc, registry, forwards, deps } = openSetup();
		const res = await runRexCommand("open dev", deps);
		expect(forwards.started).toEqual([
			{ sessionId: "session:s1", target: "http://127.0.0.1:3000", paneBlockId: LOCAL_PANE },
		]);
		expect(res.level).toBe("info");
		expect(res.message).toContain('Forwarding "dev" [own111] port 3000.');
		expect(res.message).toContain("Also listening: 5173.");
		expect(res.message).toContain("Rex opens the URL unless --url-only is set.");
		expect(res.message).toContain("/rex forward close fwd-1");
		expect(registry.get(LOCAL_PANE)?.ports.map((p) => p.port)).toEqual([3000, 5173]);
		expect(callsOf(proc)).toEqual([["block", "call", "-b", LOCAL_PANE, "ports"]]);
	});

	test("--url-only is passed to the forward and drops the opens-the-URL note", async () => {
		const { forwards, deps } = openSetup();
		const res = await runRexCommand("open dev --url-only", deps);
		expect(forwards.started[0]).toMatchObject({ urlOnly: true, paneBlockId: LOCAL_PANE });
		expect(res.message).not.toContain("Rex opens the URL");
		await runRexCommand("open --url-only dev", deps);
		expect(forwards.started[1]).toMatchObject({ urlOnly: true });
	});

	test("a remote pane is probed and forwarded on its own host, in its own session", async () => {
		const { proc, forwards, deps } = openSetup();
		const res = await runRexCommand("open rem777", deps);
		expect(forwards.started).toEqual([
			{
				host: "gpu-box",
				sessionId: "session:r1",
				target: "http://[::1]:8000",
				paneBlockId: REMOTE_PANE,
			},
		]);
		expect(callsOf(proc)).toEqual([["-S", "gpu-box", "block", "call", "-b", REMOTE_PANE, "ports"]]);
		expect(res.message).toContain("(host: gpu-box, session: session:r1, pane: block:01a2-rem777)");
	});

	test("a wildcard listener is forwarded through loopback", async () => {
		const { forwards, deps } = openSetup({
			answer: portsAnswer({ [LOCAL_PANE]: [{ address: "0.0.0.0", port: 9000 }] }),
		});
		await runRexCommand("open dev", deps);
		expect(forwards.started[0]?.target).toBe("http://127.0.0.1:9000");
	});

	test("falls back to the last known ports when the refresh fails, and says so when there are none", async () => {
		const { registry, forwards, deps } = openSetup({
			answer: () => ({ ok: false, error: "rex_server_unavailable" }),
		});
		registry.recordPorts(LOCAL_PANE, [{ address: "127.0.0.1", port: 4000, protocol: "tcp" }]);
		const res = await runRexCommand("open dev", deps);
		expect(forwards.started[0]?.target).toBe("http://127.0.0.1:4000");
		expect(res.message).toContain(
			"Could not refresh listening ports (rex_server_unavailable); used the last known ports.",
		);

		const none = await runRexCommand("open build", deps);
		expect(none.level).toBe("warning");
		expect(none.message).toContain('Pane "build" [rem777] has no listening ports yet; start its server first.');
		expect(forwards.started).toHaveLength(1);
	});

	test("reports a failed forward and a missing forward manager", async () => {
		const failing = openSetup();
		failing.forwards.startError = "invalid_forward_target";
		expect(await runRexCommand("open dev", failing.deps)).toEqual({
			level: "error",
			message: 'Failed to forward "dev" [own111] port 3000: invalid_forward_target',
		});

		const bare = openSetup({ noForwards: true });
		expect(await runRexCommand("open dev", bare.deps)).toEqual({
			level: "error",
			message: "Port forwarding is not available in this session.",
		});
	});

	test("an ambiguous pane name is an error, never a path handed to the Rex client", async () => {
		const { proc, registry, forwards, deps } = openSetup();
		registry.addOwned({ blockId: "block:01a2-dup888", label: "dev", placement: "split-below", createdAt: 3 });
		const res = await runRexCommand("open dev", deps);
		expect(res.level).toBe("error");
		expect(res.message).toContain("ambiguous");
		expect(proc.calls).toHaveLength(0);
		expect(forwards.started).toEqual([]);
	});

	test("opens a URL or path on the Rex client when the target is not a tracked pane", async () => {
		const { proc, forwards, deps } = openSetup();
		expect(await runRexCommand("open https://example.com/docs", deps)).toEqual({
			level: "info",
			message: "Asked the Rex client to open https://example.com/docs.",
		});
		await runRexCommand("open ./notes/todo.md", deps);
		expect(callsOf(proc)).toEqual([
			["open", "--", "https://example.com/docs"],
			["open", "--", "./notes/todo.md"],
		]);
		expect(forwards.started).toEqual([]);
	});

	test("explains an unsupported Rex CLI, surfaces open failures, and validates arguments", async () => {
		const unsupported = openSetup({
			answer: (args) => (args[0] === "open" ? { ok: false, error: 'unknown command "open"' } : undefined),
		});
		const upgrade = await runRexCommand("open https://example.com", unsupported.deps);
		expect(upgrade.level).toBe("error");
		expect(upgrade.message).toContain("upgrade Rex CLI to >= 0.1.0-preview.27");

		const failing = openSetup({
			answer: (args) => (args[0] === "open" ? { ok: false, error: "no_client" } : undefined),
		});
		const failed = await runRexCommand("open ./missing.txt", failing.deps);
		expect(failed.level).toBe("error");
		expect(failed.message).toContain("Failed to open ./missing.txt: no_client");
		expect(failed.message).toContain("/rex panes");

		const { proc, deps } = openSetup();
		const urlOnly = await runRexCommand("open https://example.com --url-only", deps);
		expect(urlOnly.level).toBe("warning");
		expect(urlOnly.message).toContain("--url-only only applies when forwarding a pane port");
		expect(await runRexCommand("open dev --bogus", deps)).toEqual({
			level: "warning",
			message: 'Unknown /rex open option "--bogus". Usage: /rex open [<target|url|path>] [--url-only]',
		});
		expect(await runRexCommand("open dev build", deps)).toEqual({
			level: "warning",
			message: "Usage: /rex open [<target|url|path>] [--url-only]",
		});
		expect(proc.calls).toHaveLength(0);
	});

	test("without a target it offers tracked panes with listening ports first and forwards the pick", async () => {
		const { registry, forwards, deps } = openSetup();
		registry.recordPorts(REMOTE_PANE, [{ address: "::1", port: 8000, protocol: "tcp" }]);
		registry.upsertWatched({ blockId: "block:01a2-wat333", label: "logs", createdAt: 3 });
		registry.addOwned({ blockId: "block:01a2-ext444", label: "old", placement: "split-right", createdAt: 4 });
		registry.recordExit("block:01a2-ext444", { exitCode: 2, at: 5 });

		const picker = recordingSelect((options) => options.find((o) => o.startsWith("dev")));
		const res = await runRexCommand("open --url-only", { ...deps, select: picker.select });
		expect(picker.calls[0].title).toBe("Open Rex pane port");
		expect(picker.calls[0].options).toEqual([
			"build [rem777] (owned, running, ports: 8000, host: gpu-box)",
			"dev [own111] (owned, running, no ports yet)",
			"logs [wat333] (watched, running, no ports yet)",
			"old [ext444] (owned, exited(2), no ports yet)",
		]);
		expect(res.level).toBe("info");
		expect(forwards.started).toEqual([
			{ sessionId: "session:s1", target: "http://127.0.0.1:3000", urlOnly: true, paneBlockId: LOCAL_PANE },
		]);
	});

	test("the picker handles no tracked panes, cancellation, failure, a vanished pane, and a missing UI", async () => {
		const empty = openSetup();
		empty.registry.clear();
		const never = recordingSelect(() => "never");
		expect(await runRexCommand("open", { ...empty.deps, select: never.select })).toEqual({
			level: "info",
			message: "No tracked panes to open. Pass a URL, file path, or pane target.",
		});
		expect(never.calls).toHaveLength(0);

		const { registry, forwards, deps } = openSetup();
		const cancelled = recordingSelect(() => undefined);
		expect(await runRexCommand("open", { ...deps, select: cancelled.select })).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		const rejecting = async () => {
			throw new Error("ui closed");
		};
		expect(await runRexCommand("open", { ...deps, select: rejecting })).toEqual({
			level: "error",
			message: "Interactive picker failed: ui closed",
		});
		const vanishing = recordingSelect((options) => {
			registry.remove(LOCAL_PANE);
			return options.find((o) => o.startsWith("dev"));
		});
		expect(await runRexCommand("open", { ...deps, select: vanishing.select })).toEqual({
			level: "warning",
			message: "That pane is no longer tracked.",
		});
		expect(await runRexCommand("open --url-only", deps)).toEqual({
			level: "warning",
			message: "Usage: /rex open [<target|url|path>] [--url-only]",
		});
		expect(forwards.started).toEqual([]);
	});

	test("a listener bound to an IPv4-mapped wildcard is forwarded through loopback", async () => {
		const { forwards, deps } = openSetup({
			answer: portsAnswer({ [LOCAL_PANE]: [{ address: "::ffff:0.0.0.0", port: 9000 }] }),
		});
		await runRexCommand("open dev", deps);
		expect(forwards.started[0]?.target).toBe("http://127.0.0.1:9000");
	});

	describe("with a pane on another host that shares a local pane's block ID", () => {
		function setupTwins() {
			const setup = openSetup();
			setup.registry.addOwned({
				blockId: LOCAL_PANE,
				label: "dev-far",
				placement: "window",
				host: "far-box",
				sessionId: "session:f1",
				createdAt: 9,
			});
			return setup;
		}

		test("the picker forwards the pane it listed, each under its own host", async () => {
			const { forwards, deps } = setupTwins();

			const far = recordingSelect((options) => options.find((o) => o.startsWith("dev-far")));
			const res = await runRexCommand("open", { ...deps, select: far.select });
			expect(far.calls[0].options).toContain("dev-far [own111] (owned, running, no ports yet, host: far-box)");
			expect(res.level).toBe("info");
			expect(forwards.started).toEqual([
				{ host: "far-box", sessionId: "session:f1", target: "http://127.0.0.1:3000", paneBlockId: LOCAL_PANE },
			]);

			forwards.started.length = 0;
			const local = recordingSelect((options) => options.find((o) => o.startsWith("dev [own111]")));
			await runRexCommand("open", { ...deps, select: local.select });
			expect(forwards.started).toEqual([
				{ sessionId: "session:s1", target: "http://127.0.0.1:3000", paneBlockId: LOCAL_PANE },
			]);
		});

		test("the ports a refresh finds are recorded on the pane that was probed", async () => {
			const { registry, deps } = setupTwins();

			await runRexCommand("open dev-far", deps);

			expect(registry.get(LOCAL_PANE, { host: "far-box" })?.ports.map((p) => p.port)).toEqual([3000, 5173]);
			expect(registry.get(LOCAL_PANE, { host: undefined })?.ports).toEqual([]);
		});
	});
});

describe("/rex forward", () => {
	const FORWARD_USAGE = "Usage: /rex forward [ls | close [<id> | --all | --orphaned]]";
	const CLOSE_USAGE = "Usage: /rex forward close <id> | --all | --orphaned";

	function forwardSetup(opts: { initial?: ManagedForward[]; answer?: Answer; rexBlock?: string | null } = {}) {
		const forwards = fakeForwards(opts.initial ?? []);
		const proc = hostProc(opts.answer);
		const deps = {
			...baseDeps(createRexClient({ processPort: proc })),
			forwards: forwards.manager,
			...(opts.rexBlock !== undefined ? { rexBlock: opts.rexBlock } : {}),
		};
		return { proc, forwards, deps };
	}
	const onForwardCommand = (reply: ProcessExecResult): Answer => (args) => (args[0] === "forward" ? reply : undefined);

	test("ls lists managed forwards and the local server's forwards, linking the two by server ID", async () => {
		const { proc, deps } = forwardSetup({
			initial: [
				forwardFixture("fwd-1", { kind: "tunnel", target: "-L 8080:localhost:80", serverForwardId: "srv-1" }),
				forwardFixture("fwd-2", { host: "gpu-box", sessionId: "session:r1", serverForwardId: "srv-2" }),
			],
			answer: onForwardCommand(
				okJson({
					forwards: [
						{
							block_id: "srv-1",
							session_id: "session:s1",
							state: "active",
							direction: "client -> server",
							listen: "127.0.0.1:8080",
							connect: "localhost:80",
						},
						{ block_id: "srv-2", state: "orphaned" },
					],
				}),
			),
		});
		const res = await runRexCommand("forward", deps);
		expect(res).toEqual({
			level: "info",
			message: [
				"Managed forwards (2):",
				"  - fwd-1 [tunnel] -L 8080:localhost:80 (server id: srv-1)",
				"  - fwd-2 [open] http://127.0.0.1:3000 (host: gpu-box, session: session:r1, server id: srv-2)",
				"Forwards on the local Rex server (2):",
				"  - srv-1 [active] client -> server 127.0.0.1:8080 -> localhost:80 (session: session:s1, managed as fwd-1)",
				"  - srv-2 [orphaned]",
			].join("\n"),
		});
		expect(callsOf(proc)).toEqual([["forward", "ls", "-A", "--json", "--short=false"]]);
		expect(await runRexCommand("forward ls", deps)).toEqual(res);
	});

	test("ls links every server forward of a multi-spec tunnel to its managed forward, and only on the local server", async () => {
		const { deps } = forwardSetup({
			initial: [
				forwardFixture("fwd-1", {
					kind: "tunnel",
					target: "-L 8080:localhost:80 -L 9090:localhost:90",
					serverForwardId: "srv-1",
					serverForwardIds: ["srv-1", "srv-2"],
				}),
				forwardFixture("fwd-2", {
					kind: "tunnel",
					host: "gpu-box",
					sessionId: "session:r1",
					target: "-R 7000:localhost:70 -R 7001:localhost:71",
					serverForwardId: "srv-3",
					serverForwardIds: ["srv-3", "srv-4"],
				}),
			],
			answer: onForwardCommand(
				okJson({
					forwards: ["srv-1", "srv-2", "srv-3", "srv-4"].map((block_id) => ({ block_id, state: "active" })),
				}),
			),
		});
		expect((await runRexCommand("forward ls", deps)).message).toBe(
			[
				"Managed forwards (2):",
				"  - fwd-1 [tunnel] -L 8080:localhost:80 -L 9090:localhost:90 (server ids: srv-1, srv-2)",
				"  - fwd-2 [tunnel] -R 7000:localhost:70 -R 7001:localhost:71 (host: gpu-box, session: session:r1, server ids: srv-3, srv-4)",
				"Forwards on the local Rex server (4):",
				"  - srv-1 [active] (managed as fwd-1)",
				"  - srv-2 [active] (managed as fwd-1)",
				"  - srv-3 [active]",
				"  - srv-4 [active]",
			].join("\n"),
		);
	});

	test("ls reports when nothing is forwarded and when the server listing fails", async () => {
		const empty = forwardSetup({ answer: onForwardCommand(okJson({ forwards: [] })) });
		expect(await runRexCommand("forward ls", empty.deps)).toEqual({
			level: "info",
			message: ["No managed forwards.", "No forwards on the local Rex server."].join("\n"),
		});

		const failing = forwardSetup({
			initial: [forwardFixture("fwd-1")],
			answer: onForwardCommand({ ok: false, error: "rex_server_unavailable" }),
		});
		const res = await runRexCommand("forward", failing.deps);
		expect(res.level).toBe("warning");
		expect(res.message).toContain("Managed forwards (1):");
		expect(res.message).toContain("Could not list the local Rex server's forwards: rex_server_unavailable");
	});

	test("rejects stray arguments and unknown subcommands without running rex", async () => {
		const { proc, deps } = forwardSetup();
		expect(await runRexCommand("forward ls now", deps)).toEqual({ level: "warning", message: FORWARD_USAGE });
		expect(await runRexCommand("forward bogus", deps)).toEqual({
			level: "warning",
			message: `Unknown /rex forward subcommand "bogus". ${FORWARD_USAGE}`,
		});
		expect(proc.calls).toHaveLength(0);
	});

	test("close <id> closes a managed forward by its own ID or its local server forward ID", async () => {
		const { proc, forwards, deps } = forwardSetup({
			initial: [forwardFixture("fwd-1", { serverForwardId: "srv-1" }), forwardFixture("fwd-2")],
		});
		expect(await runRexCommand("forward close fwd-2", deps)).toEqual({
			level: "info",
			message: "Closed managed forward fwd-2 [open] http://127.0.0.1:3000.",
		});
		const byServerId = await runRexCommand("forward close srv-1", deps);
		expect(byServerId.message).toBe(
			"Closed managed forward fwd-1 [open] http://127.0.0.1:3000 (server id: srv-1).",
		);
		expect(forwards.closedIds).toEqual(["fwd-2", "fwd-1"]);
		expect(proc.calls).toHaveLength(0);
	});

	test("close <id> surfaces a managed forward's cleanup warning and close failure", async () => {
		const warned = forwardSetup({ initial: [forwardFixture("fwd-1")] });
		warned.forwards.closeWarning = "Server forward cleanup failed: boom";
		const res = await runRexCommand("forward close fwd-1", warned.deps);
		expect(res.level).toBe("warning");
		expect(res.message).toContain("warning: Server forward cleanup failed: boom");

		const failing = forwardSetup({ initial: [forwardFixture("fwd-1")] });
		failing.forwards.closeError = "already gone";
		expect(await runRexCommand("forward close fwd-1", failing.deps)).toEqual({
			level: "error",
			message: "Failed to close managed forward fwd-1: already gone",
		});
	});

	test("close <id> falls back to a server forward, never to another host's managed forward", async () => {
		const { proc, forwards, deps } = forwardSetup({
			initial: [forwardFixture("fwd-1", { host: "gpu-box", serverForwardId: "srv-9" })],
		});
		expect(await runRexCommand("forward close srv-9", deps)).toEqual({
			level: "info",
			message: "Closed forward srv-9 on the local Rex server.",
		});
		expect(callsOf(proc)).toEqual([["forward", "close", "--", "srv-9"]]);
		expect(forwards.closedIds).toEqual([]);

		const failing = forwardSetup({ answer: onForwardCommand({ ok: false, error: "not_found" }) });
		expect(await runRexCommand("forward close srv-404", failing.deps)).toEqual({
			level: "error",
			message: "Failed to close forward srv-404: not_found",
		});
		const invalid = await runRexCommand("forward close bad/id", forwardSetup().deps);
		expect(invalid).toEqual({ level: "error", message: "Failed to close forward bad/id: invalid_forward_id" });
	});

	test("close <id> closes a multi-spec tunnel by any of its local server forward IDs, never by another host's", async () => {
		const { proc, forwards, deps } = forwardSetup({
			initial: [
				forwardFixture("fwd-1", { kind: "tunnel", serverForwardId: "srv-1", serverForwardIds: ["srv-1", "srv-2"] }),
				forwardFixture("fwd-2", {
					kind: "tunnel",
					host: "gpu-box",
					serverForwardId: "srv-3",
					serverForwardIds: ["srv-3", "srv-4"],
				}),
			],
		});
		expect((await runRexCommand("forward close srv-2", deps)).message).toBe(
			"Closed managed forward fwd-1 [tunnel] http://127.0.0.1:3000 (server ids: srv-1, srv-2).",
		);
		expect(forwards.closedIds).toEqual(["fwd-1"]);
		expect(proc.calls).toHaveLength(0);

		// Another host's server forward ID is only a plain forward of the local server here.
		expect(await runRexCommand("forward close srv-4", deps)).toEqual({
			level: "info",
			message: "Closed forward srv-4 on the local Rex server.",
		});
		expect(callsOf(proc)).toEqual([["forward", "close", "--", "srv-4"]]);
		expect(forwards.closedIds).toEqual(["fwd-1"]);
	});

	test("close --all closes every managed forward and sweeps the local session's forwards", async () => {
		const { proc, forwards, deps } = forwardSetup({
			initial: [forwardFixture("fwd-1"), forwardFixture("fwd-2", { host: "gpu-box" })],
		});
		expect(await runRexCommand("forward close --all", deps)).toEqual({
			level: "info",
			message: ["Closed 2 managed forwards.", "Closed every forward in this Rex session on the server."].join("\n"),
		});
		expect(forwards.closeAllCalls).toBe(1);
		expect(callsOf(proc)).toEqual([["forward", "close", "-s", "session:s1", "--all"]]);
	});

	test("close --all outside Rex only closes managed forwards; warnings and a failed sweep are reported", async () => {
		const outside = forwardSetup({ initial: [forwardFixture("fwd-1")], rexBlock: null });
		expect(await runRexCommand("forward close --all", outside.deps)).toEqual({
			level: "info",
			message: "Closed 1 managed forward.",
		});
		expect(outside.proc.calls).toHaveLength(0);

		const warned = forwardSetup({ initial: [forwardFixture("fwd-1")] });
		warned.forwards.closeAllWarnings = ["fwd-1: Server forward cleanup failed: x"];
		const res = await runRexCommand("forward close --all", warned.deps);
		expect(res.level).toBe("warning");
		expect(res.message).toContain("warning: fwd-1: Server forward cleanup failed: x");

		const sweep = forwardSetup({
			initial: [forwardFixture("fwd-1")],
			answer: onForwardCommand({ ok: false, error: "rex_down" }),
		});
		const failed = await runRexCommand("forward close --all", sweep.deps);
		expect(failed.level).toBe("error");
		expect(failed.message).toContain("Closed 1 managed forward.");
		expect(failed.message).toContain("Closing every forward in this Rex session failed: rex_down");
	});

	test("close --orphaned asks the server to close this session's orphaned forwards and leaves managed ones alone", async () => {
		const { proc, forwards, deps } = forwardSetup({ initial: [forwardFixture("fwd-1")] });
		expect(await runRexCommand("forward close --orphaned", deps)).toEqual({
			level: "info",
			message: "Closed orphaned forwards in this Rex session.",
		});
		expect(callsOf(proc)).toEqual([["forward", "close", "-s", "session:s1", "--orphaned"]]);
		expect(forwards.closeAllCalls).toBe(0);
		expect(forwards.closedIds).toEqual([]);

		const outside = forwardSetup({ rexBlock: null });
		expect((await runRexCommand("forward close --orphaned", outside.deps)).message).toBe(
			"Closed orphaned forwards on the local Rex server.",
		);
		expect(callsOf(outside.proc)).toEqual([["forward", "close", "--orphaned"]]);

		const failing = forwardSetup({ answer: onForwardCommand({ ok: false, error: "rex_down" }) });
		expect(await runRexCommand("forward close --orphaned", failing.deps)).toEqual({
			level: "error",
			message: "Failed to close orphaned forwards: rex_down",
		});
	});

	test("close validates its selector before touching anything", async () => {
		const { proc, forwards, deps } = forwardSetup({ initial: [forwardFixture("fwd-1")] });
		expect(await runRexCommand("forward close", deps)).toEqual({ level: "warning", message: CLOSE_USAGE });
		for (const args of ["fwd-1 --all", "--all --orphaned", "fwd-1 fwd-2"]) {
			const res = await runRexCommand(`forward close ${args}`, deps);
			expect(res.level, args).toBe("warning");
			expect(res.message, args).toBe(`Pass only one of <id>, --all, or --orphaned. ${CLOSE_USAGE}`);
		}
		expect(await runRexCommand("forward close --bogus", deps)).toEqual({
			level: "warning",
			message: `Unknown /rex forward close option "--bogus". ${CLOSE_USAGE}`,
		});
		expect(proc.calls).toHaveLength(0);
		expect(forwards.closedIds).toEqual([]);
		expect(forwards.closeAllCalls).toBe(0);
	});
});

describe("multi-host /rex clean, focus, and status", () => {
	function trackedPanes(registry: PaneRegistry) {
		registry.addOwned({ blockId: LOCAL_PANE, label: "dev", placement: "split-right", createdAt: 1 });
		registry.addOwned({
			blockId: "block:01a2-own112",
			label: "api",
			placement: "split-below",
			createdAt: 2,
		});
		registry.addOwned({
			blockId: REMOTE_PANE,
			label: "build",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 3,
		});
		registry.upsertWatched({ blockId: "block:01a2-wat333", label: "logs", createdAt: 4 });
		registry.upsertWatched({
			blockId: "block:01a2-wat444",
			label: "far",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 5,
		});
	}

	function cleanSetup(answer?: Answer, forwardsOn = true) {
		const registry = createPaneRegistry("block:self");
		trackedPanes(registry);
		const proc = hostProc(answer);
		const forwards = fakeForwards([forwardFixture("fwd-1"), forwardFixture("fwd-2", { host: "gpu-box" })]);
		const closedBlocks: string[][] = [];
		const state = { changed: 0 };
		const deps = {
			...baseDeps(createRexClient({ processPort: proc }), registry),
			...(forwardsOn ? { forwards: forwards.manager } : {}),
			onBlocksClosed: (ids: readonly string[]) => void closedBlocks.push([...ids]),
			onRegistryChanged: () => void state.changed++,
		};
		return { proc, registry, forwards, closedBlocks, state, deps };
	}

	test("/rex clean closes owned panes host by host, leaves watched panes, and closes managed forwards", async () => {
		const { proc, registry, forwards, closedBlocks, state, deps } = cleanSetup();
		expect(await runRexCommand("clean", deps)).toEqual({
			level: "info",
			message: "Closed 3 owned companion panes and 2 managed port forwards (watched panes untouched).",
		});
		expect(callsOf(proc)).toEqual([
			["block", "close", LOCAL_PANE, "block:01a2-own112"],
			["-S", "gpu-box", "block", "close", REMOTE_PANE],
		]);
		expect(registry.list().map((e) => e.blockId)).toEqual(["block:01a2-wat333", "block:01a2-wat444"]);
		expect(forwards.closeAllCalls).toBe(1);
		// Only the local closes are reported for sibling pruning: the remote pane's ID is not a block of this session.
		expect(closedBlocks).toEqual([[LOCAL_PANE, "block:01a2-own112"]]);
		expect(state.changed).toBe(1);
	});

	test("/rex clean keeps the panes of a host that fails to close, reports it, and still closes forwards", async () => {
		const failingHost: Answer = (args, server) =>
			args[0] === "block" && args[1] === "close" && server === "gpu-box"
				? { ok: false, error: "host_unreachable" }
				: undefined;
		const { registry, forwards, state, deps } = cleanSetup(failingHost);
		const res = await runRexCommand("clean", deps);
		expect(res).toEqual({
			level: "error",
			message: [
				"Closed 2 owned companion panes and 2 managed port forwards (watched panes untouched).",
				"Failed to close owned panes on gpu-box: host_unreachable",
			].join("\n"),
		});
		expect(registry.has(LOCAL_PANE)).toBe(false);
		expect(registry.has("block:01a2-own112")).toBe(false);
		expect(registry.has(REMOTE_PANE)).toBe(true);
		expect(forwards.closeAllCalls).toBe(1);
		expect(state.changed).toBe(1);

		const allFail = cleanSetup((args) =>
			args[0] === "block" && args[1] === "close" ? { ok: false, error: "server_down" } : undefined,
		);
		const failed = await runRexCommand("clean", { ...allFail.deps, forwards: undefined });
		expect(failed.level).toBe("error");
		expect(failed.message).toBe(
			["Failed to close owned panes: server_down", "Failed to close owned panes on gpu-box: server_down"].join("\n"),
		);
		expect(allFail.state.changed).toBe(0);
		expect(allFail.registry.has(LOCAL_PANE)).toBe(true);
	});

	test("/rex clean reports forwards alone, nothing to close, forward cleanup warnings, and clients without forwards", async () => {
		const watchedOnly = cleanSetup();
		for (const entry of watchedOnly.registry.list()) {
			if (entry.role === "owned") watchedOnly.registry.remove(entry.blockId);
		}
		expect(await runRexCommand("clean", watchedOnly.deps)).toEqual({
			level: "info",
			message: "Closed 2 managed port forwards (watched panes untouched).",
		});
		expect(watchedOnly.state.changed).toBe(0);

		// Closing forwards is also how a start still in flight is cancelled, so it runs even with none registered.
		expect(await runRexCommand("clean", watchedOnly.deps)).toEqual({
			level: "info",
			message: "No owned companion panes or managed port forwards to close.",
		});
		expect(watchedOnly.forwards.closeAllCalls).toBe(2);

		const warned = cleanSetup();
		warned.forwards.closeAllWarnings = ["fwd-2: Server forward cleanup failed: x"];
		const res = await runRexCommand("clean", warned.deps);
		expect(res.level).toBe("warning");
		expect(res.message.split("\n").at(-1)).toBe("warning: fwd-2: Server forward cleanup failed: x");

		const bare = cleanSetup(undefined, false);
		expect((await runRexCommand("clean", bare.deps)).message).toBe(
			"Closed 3 owned companion panes (watched panes untouched).",
		);
	});

	test("/rex clean mutes watcher close events for every owned pane until all closes finish", async () => {
		const events: string[] = [];
		const { deps } = cleanSetup((args) => {
			if (args[0] === "block" && args[1] === "close") events.push("close");
			return undefined;
		});
		await runRexCommand("clean", {
			...deps,
			suppressBlockEvents: (id: string) => {
				events.push(`mute ${id}`);
				return () => {
					events.push(`release ${id}`);
				};
			},
		});
		expect(events).toEqual([
			`mute ${LOCAL_PANE}`,
			"mute block:01a2-own112",
			`mute ${REMOTE_PANE}`,
			"close",
			"close",
			`release ${LOCAL_PANE}`,
			"release block:01a2-own112",
			`release ${REMOTE_PANE}`,
		]);
	});

	test("/rex clean mutes each pane's watcher events on the host the pane runs on", async () => {
		const muted: Array<{ readonly id: string; readonly host: string | undefined }> = [];
		const { deps } = cleanSetup();
		await runRexCommand("clean", {
			...deps,
			suppressBlockEvents: (id, options) => {
				muted.push({ id, host: options?.host });
				return () => {};
			},
		});
		expect(muted).toEqual([
			{ id: LOCAL_PANE, host: undefined },
			{ id: "block:01a2-own112", host: undefined },
			{ id: REMOTE_PANE, host: "gpu-box" },
		]);
	});

	test("/rex clean closes the panes of one host in one call whatever case the host is spelled in, and drops only the panes each close covered", async () => {
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: LOCAL_PANE, label: "dev", placement: "split-right", createdAt: 1 });
		registry.addOwned({
			blockId: LOCAL_PANE,
			label: "dev-far",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});
		registry.addOwned({
			blockId: REMOTE_PANE,
			label: "build",
			placement: "window",
			host: "GPU-BOX",
			sessionId: "session:r1",
			createdAt: 3,
		});
		const proc = hostProc((args, server) =>
			args[0] === "block" && args[1] === "close" && server === undefined ? { ok: false, error: "local_down" } : undefined,
		);

		const res = await runRexCommand("clean", baseDeps(createRexClient({ processPort: proc }), registry));

		expect(callsOf(proc)).toEqual([
			["block", "close", LOCAL_PANE],
			["-S", "gpu-box", "block", "close", LOCAL_PANE, REMOTE_PANE],
		]);
		// The local close failed, so only the local pane stays tracked; the remote panes sharing its ID are gone.
		expect(registry.list().map((e) => `${e.host ?? "local"}:${e.blockId}`)).toEqual([`local:${LOCAL_PANE}`]);
		expect(res).toEqual({
			level: "error",
			message: [
				"Closed 2 owned companion panes (watched panes untouched).",
				"Failed to close owned panes: local_down",
			].join("\n"),
		});
	});

	test("/rex focus focuses a tracked remote pane on its own host and names the host", async () => {
		const focused: string[][] = [];
		let unreachable = false;
		const proc = hostProc((args, server) => {
			if (args[0] !== "block" || args[1] !== "focus") return undefined;
			focused.push([server ?? "local", args[2]]);
			return unreachable && server === "gpu-box" ? { ok: false, error: "host_unreachable" } : undefined;
		});
		const registry = createPaneRegistry("block:self");
		trackedPanes(registry);
		const deps = baseDeps(createRexClient({ processPort: proc }), registry);

		expect(await runRexCommand("focus build", deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "build" [rem777] on gpu-box.',
		});
		expect(await runRexCommand("focus dev", deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "dev" [own111].',
		});
		expect(focused).toEqual([
			["gpu-box", REMOTE_PANE],
			["local", LOCAL_PANE],
		]);

		const picker = recordingSelect((options) => options.find((o) => o.startsWith("build")));
		await runRexCommand("focus", { ...deps, select: picker.select });
		expect(focused.at(-1)).toEqual(["gpu-box", REMOTE_PANE]);

		unreachable = true;
		expect(await runRexCommand("focus build", deps)).toEqual({
			level: "error",
			message: 'Failed to focus Rex pane "build" [rem777] on gpu-box: host_unreachable',
		});
	});

	test("/rex status counts remote panes per host and managed forwards, and omits both when there are none", async () => {
		const registry = createPaneRegistry("block:self");
		trackedPanes(registry);
		registry.addOwned({
			blockId: "block:01a2-bld555",
			label: "ci",
			placement: "window",
			host: "build-1",
			sessionId: "session:b1",
			createdAt: 6,
		});
		const forwards = fakeForwards([forwardFixture("fwd-1"), forwardFixture("fwd-2")]);
		const rex = createRexClient({ processPort: hostProc() });
		const both = await runRexCommand("status", { ...baseDeps(rex, registry), forwards: forwards.manager });
		expect(both.message).toContain(
			"  Tracked panes: 4 owned, 2 watched\n  Remote panes: gpu-box (2), build-1 (1)\n  Managed forwards: 2\n  Config:",
		);

		const plain = await runRexCommand("status", baseDeps(rex));
		expect(plain.message).not.toContain("Remote panes:");
		expect(plain.message).not.toContain("Managed forwards:");
	});
});

describe("/rex focus keeps each block on the server it was found on", () => {
	// Block IDs are only unique within one Rex server, so a block of the local server can carry the ID
	// of a pane tracked on gpu-box: where a target was found, not its ID, says where to focus it.
	const SHARED = "block:01a2-dup777";
	const GPU_ONLY = "block:01a2-gpu888";

	interface FocusCall {
		readonly server: string | undefined;
		readonly blockId: string;
	}

	/** The local Rex server's sessions with their blocks and reported program statuses, plus two panes tracked on gpu-box. */
	function focusWorld(
		sessions: Readonly<Record<string, readonly unknown[]>>,
		statuses: Readonly<Record<string, Record<string, unknown>>> = {},
	) {
		const focused: FocusCall[] = [];
		const proc = hostProc((args, server) => {
			if (args[0] === "block" && args[1] === "focus") {
				focused.push({ server, blockId: args[2] });
				return undefined;
			}
			// gpu-box is never asked anything else: its panes are known only through the registry.
			if (server !== undefined) return undefined;
			if (args[0] === "ls") {
				return okJson({ sessions: Object.keys(sessions).map((id) => ({ session_id: id, label: id })) });
			}
			if (args[0] === "block" && args[1] === "ls") return okJson({ blocks: sessions[args[3]] ?? [] });
			if (args[0] === "api" && args[1] === "call") {
				const { block_id: blockId } = JSON.parse(args[3]) as { block_id: string };
				const status = statuses[blockId];
				return okJson({ records: status ? [status] : [] });
			}
			return undefined;
		});
		const registry = createPaneRegistry("block:self");
		for (const [blockId, label] of [
			[SHARED, "build"],
			[GPU_ONLY, "gpu-only"],
		] as const) {
			registry.addOwned({
				blockId,
				label,
				placement: "window",
				host: "gpu-box",
				sessionId: "session:r1",
				createdAt: 1,
			});
		}
		return { focused, registry, deps: baseDeps(createRexClient({ processPort: proc }), registry) };
	}

	test("a typed target is focused where it was found, though its block ID is a tracked remote pane's", async () => {
		// The local session's `logs` block has the ID of the pane tracked as `build` on gpu-box.
		const sibling = focusWorld({
			"session:s1": [terminalBlock("block:self", "omp"), terminalBlock(SHARED, "logs")],
		});
		expect(await runRexCommand("focus logs", sibling.deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "logs" [dup777].',
		});
		expect(await runRexCommand("focus build", sibling.deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "build" [dup777] on gpu-box.',
		});
		expect(sibling.focused).toEqual([
			{ server: undefined, blockId: SHARED },
			{ server: "gpu-box", blockId: SHARED },
		]);

		// So is a block of another session of the local server...
		const other = focusWorld({
			"session:s1": [terminalBlock("block:self", "omp")],
			"session:s2": [terminalBlock(SHARED, "far-agent")],
		});
		expect(await runRexCommand("focus far-agent", other.deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "far-agent" [dup777].',
		});
		expect(other.focused).toEqual([{ server: undefined, blockId: SHARED }]);

		// ...and a full block ID that only the local server is assumed to know.
		expect(await runRexCommand("focus block:01a2-ext999", other.deps)).toEqual({
			level: "info",
			message: "Focused Rex pane block:01a2-ext999.",
		});
		expect(other.focused.at(-1)).toEqual({ server: undefined, blockId: "block:01a2-ext999" });
	});

	test("the /rex focus picker focuses each pick on the server it was listed from, even if its pane stops being tracked first", async () => {
		const world = focusWorld({
			"session:s1": [terminalBlock("block:self", "omp"), terminalBlock("block:01a2-sib200", "logs")],
		});
		const picking = (name: string) => recordingSelect((options) => options.find((o) => o.startsWith(name)));

		expect(await runRexCommand("focus", { ...world.deps, select: picking("logs").select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "logs" [sib200].',
		});
		expect(await runRexCommand("focus", { ...world.deps, select: picking("build").select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "build" [dup777] on gpu-box.',
		});

		// A pane that drops out of the registry while the picker is open is still on its host.
		const vanishing = recordingSelect((options) => {
			world.registry.remove(SHARED);
			return options.find((o) => o.startsWith("build"));
		});
		expect(await runRexCommand("focus", { ...world.deps, select: vanishing.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "build" [dup777] on gpu-box.',
		});
		expect(world.focused).toEqual([
			{ server: undefined, blockId: "block:01a2-sib200" },
			{ server: "gpu-box", blockId: SHARED },
			{ server: "gpu-box", blockId: SHARED },
		]);
	});

	test("/rex focus --all focuses a scanned agent on the local server and the tracked pane that shares its ID on its own host", async () => {
		const world = focusWorld(
			{ "session:s1": [terminalBlock("block:self", "omp"), terminalBlock(SHARED, "agent-a")] },
			{ [SHARED]: { app: "claude", state: "working", title: "Refactoring" } },
		);

		const agent = recordingSelect((options) => options.find((o) => o.startsWith("agent-a")));
		expect(await runRexCommand("focus --all", { ...world.deps, select: agent.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "agent-a" [dup777].',
		});
		// The tracked pane that shares the agent's ID lives on another host, so it is a different pane and is offered too.
		expect(agent.calls[0].options).toHaveLength(3);

		const shared = recordingSelect((options) => options.find((o) => o.startsWith("build")));
		expect(await runRexCommand("focus --all", { ...world.deps, select: shared.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "build" [dup777] on gpu-box.',
		});

		const remote = recordingSelect((options) => options.find((o) => o.startsWith("gpu-only")));
		expect(await runRexCommand("focus --all", { ...world.deps, select: remote.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "gpu-only" [gpu888] on gpu-box.',
		});
		expect(await runRexCommand("focus build", world.deps)).toEqual({
			level: "info",
			message: 'Focused Rex pane "build" [dup777] on gpu-box.',
		});
		expect(world.focused).toEqual([
			{ server: undefined, blockId: SHARED },
			{ server: "gpu-box", blockId: SHARED },
			{ server: "gpu-box", blockId: GPU_ONLY },
			{ server: "gpu-box", blockId: SHARED },
		]);
	});
});

describe("completions for hosts, open, and forward", () => {
	const registry = createPaneRegistry("block:self");
	registry.addOwned({ blockId: LOCAL_PANE, label: "dev", placement: "split-right", createdAt: 1 });
	registry.upsertWatched({
		blockId: REMOTE_PANE,
		label: "build",
		host: "gpu-box",
		sessionId: "session:r1",
		createdAt: 2,
	});
	const forwards = fakeForwards([
		forwardFixture("fwd-1", { target: "http://127.0.0.1:3000" }),
		forwardFixture("fwd-2", { kind: "tunnel", target: "-L 8080:localhost:80" }),
	]).manager;

	test("completes the new subcommand names", () => {
		expect(getRexArgumentCompletions("ho")?.map((c) => c.value)).toEqual(["hosts"]);
		expect(getRexArgumentCompletions("o")?.map((c) => c.value)).toEqual(["open"]);
		expect(getRexArgumentCompletions("f")?.map((c) => c.value)).toEqual(["focus", "forward"]);
	});

	test("hosts completes --check once", () => {
		expect(getRexArgumentCompletions("hosts ")).toEqual([{ value: "hosts --check", label: "--check" }]);
		expect(getRexArgumentCompletions("hosts --c")).toEqual([{ value: "hosts --check", label: "--check" }]);
		expect(getRexArgumentCompletions("hosts --check ")).toBeNull();
	});

	test("open completes --url-only and tracked panes, one target at most", () => {
		expect(getRexArgumentCompletions("open ", registry)).toEqual([
			{ value: "open --url-only", label: "--url-only" },
			{ value: "open own111", label: "dev [own111]" },
			{ value: "open rem777", label: "build [rem777] @gpu-box" },
		]);
		expect(getRexArgumentCompletions("open --url-only ", registry)).toEqual([
			{ value: "open --url-only own111", label: "dev [own111]" },
			{ value: "open --url-only rem777", label: "build [rem777] @gpu-box" },
		]);
		expect(getRexArgumentCompletions("open de", registry)).toEqual([
			{ value: "open own111", label: "dev [own111]" },
		]);
		expect(getRexArgumentCompletions("open dev ", registry)).toEqual([
			{ value: "open dev --url-only", label: "--url-only" },
		]);
		expect(getRexArgumentCompletions("open -", registry)).toEqual([
			{ value: "open --url-only", label: "--url-only" },
		]);
		expect(getRexArgumentCompletions("open dev --url-only ", registry)).toBeNull();
		expect(getRexArgumentCompletions("open nothing", registry)).toBeNull();
		expect(getRexArgumentCompletions("open ")).toEqual([{ value: "open --url-only", label: "--url-only" }]);
	});

	test("forward completes ls and close, then close's flags and active managed forward IDs", () => {
		expect(getRexArgumentCompletions("forward ")).toEqual([
			{ value: "forward ls", label: "ls" },
			{ value: "forward close", label: "close" },
		]);
		expect(getRexArgumentCompletions("forward c")).toEqual([{ value: "forward close", label: "close" }]);
		expect(getRexArgumentCompletions("forward ls ")).toBeNull();
		expect(getRexArgumentCompletions("forward close ", registry, forwards)).toEqual([
			{ value: "forward close --all", label: "--all" },
			{ value: "forward close --orphaned", label: "--orphaned" },
			{ value: "forward close fwd-1", label: "fwd-1 [open] http://127.0.0.1:3000" },
			{ value: "forward close fwd-2", label: "fwd-2 [tunnel] -L 8080:localhost:80" },
		]);
		expect(getRexArgumentCompletions("forward close --o", registry, forwards)).toEqual([
			{ value: "forward close --orphaned", label: "--orphaned" },
		]);
		expect(getRexArgumentCompletions("forward close fwd-2", registry, forwards)).toEqual([
			{ value: "forward close fwd-2", label: "fwd-2 [tunnel] -L 8080:localhost:80" },
		]);
		expect(getRexArgumentCompletions("forward close ")?.map((c) => c.label)).toEqual(["--all", "--orphaned"]);
		expect(getRexArgumentCompletions("forward close fwd-1 ", registry, forwards)).toBeNull();
		expect(getRexArgumentCompletions("forward close --all ", registry, forwards)).toBeNull();
		expect(getRexArgumentCompletions("forward close zzz", registry, forwards)).toBeNull();
	});
});

describe("/rex commands when a block ID is shared across Rex hosts", () => {
	// Block IDs are only unique within one Rex server: a pane tracked on gpu-box can share its ID with a block of this session.
	const SHARED = "block:01a2-dup777";
	const LOCAL_OWNED = "block:01a2-own111";
	const HOST = "gpu-box";

	function setup(options: { readonly localOwned?: boolean } = {}) {
		const focused: Array<{ readonly block: string; readonly server: string | undefined }> = [];
		const proc = hostProc((args, server) => {
			if (args[0] === "block" && args[1] === "focus") {
				focused.push({ block: args[2], server });
				return undefined;
			}
			if (server !== undefined) return undefined;
			if (args[0] === "block" && args[1] === "ls") {
				return okJson({
					blocks: [terminalBlock("block:self", "omp"), terminalBlock(SHARED, "local-logs"), terminalBlock(LOCAL_OWNED, "dev")],
				});
			}
			return undefined;
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: SHARED,
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: "session:r1",
			createdAt: 1,
		});
		if (options.localOwned !== false) {
			registry.addOwned({ blockId: LOCAL_OWNED, label: "dev", placement: "split-right", createdAt: 2 });
		}
		return { proc, registry, focused, deps: baseDeps(createRexClient({ processPort: proc }), registry) };
	}

	test("/rex watch refuses the local block, offers it in the picker, and leaves the remote pane untouched", async () => {
		const h = setup();
		let changed = 0;
		const deps = { ...h.deps, onRegistryChanged: () => void changed++ };

		for (const target of [SHARED, "local-logs"]) {
			const res = await runRexCommand(`watch ${target} --writable --wake`, deps);
			expect({ target, level: res.level }).toEqual({ target, level: "warning" });
			expect(res.message).toContain('"train" [dup777]');
			expect(res.message).toContain(HOST);
		}
		const picker = recordingSelect((options) => options.find((o) => o.includes("local-logs")));
		const viaPicker = await runRexCommand("watch", { ...deps, select: picker.select });
		expect(picker.calls[0].options).toHaveLength(1);
		expect(viaPicker.level).toBe("warning");
		expect(viaPicker.message).toContain(HOST);

		expect(h.registry.get(SHARED)).toMatchObject({
			role: "owned",
			label: "train",
			host: HOST,
			sessionId: "session:r1",
			wakeOnFail: false,
		});
		expect(changed).toBe(0);
		expect(h.proc.calls.filter((call) => call.args.includes("call"))).toEqual([]);
	});

	test("/rex panes lists the local sibling that shares its ID with a tracked remote pane", async () => {
		const res = await runRexCommand("panes", setup().deps);
		expect(res.message).toContain("Untracked sibling terminal blocks (1):");
		expect(res.message).toContain(`  - local-logs [dup777] (${SHARED})`);
	});

	test("/rex focus picks the pane an entry stands for, not the one that shares its block ID", async () => {
		const h = setup();
		const local = recordingSelect((options) => options.find((o) => o.includes("local-logs")));
		expect(await runRexCommand("focus", { ...h.deps, select: local.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "local-logs" [dup777].',
		});
		expect(local.calls[0].options).toHaveLength(3);

		const remote = recordingSelect((options) => options.find((o) => o.includes("train")));
		expect(await runRexCommand("focus", { ...h.deps, select: remote.select })).toEqual({
			level: "info",
			message: 'Focused Rex pane "train" [dup777] on gpu-box.',
		});
		expect(h.focused).toEqual([
			{ block: SHARED, server: undefined },
			{ block: SHARED, server: HOST },
		]);
	});

	test("/rex clean reports only the local panes it closed, so a remote close never prunes a local sibling", async () => {
		const mixed = setup();
		const closed: string[][] = [];
		let changed = 0;
		const res = await runRexCommand("clean", {
			...mixed.deps,
			onBlocksClosed: (ids) => closed.push([...ids]),
			onRegistryChanged: () => void changed++,
		});
		expect(res.message).toContain("Closed 2 owned companion panes");
		expect(closed).toEqual([[LOCAL_OWNED]]);
		expect(changed).toBe(1);
		expect(mixed.registry.list()).toEqual([]);

		const remoteOnly = setup({ localOwned: false });
		const none: string[][] = [];
		changed = 0;
		const remoteRes = await runRexCommand("clean", {
			...remoteOnly.deps,
			onBlocksClosed: (ids) => none.push([...ids]),
			onRegistryChanged: () => void changed++,
		});
		expect(remoteRes.message).toContain("Closed 1 owned companion pane");
		expect(none).toEqual([]);
		expect(changed).toBe(1);
	});
});

describe("/rex layout", () => {
	const SESSION = "session:s1";
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	/** A project directory; `content` is written to `.omp/omp-rex.json` verbatim (objects are stringified). */
	function project(content?: unknown): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-layout-cmd-"));
		dirs.push(dir);
		if (content !== undefined) {
			fs.mkdirSync(path.join(dir, ".omp"));
			fs.writeFileSync(
				path.join(dir, ".omp", "omp-rex.json"),
				typeof content === "string" ? content : JSON.stringify(content),
			);
		}
		return dir;
	}

	const pane = (label: string, extra: Record<string, unknown> = {}) => ({ pane: { label, ...extra } });
	const split = (before: unknown, after: unknown) => ({ split: { direction: "horizontal", before, after } });

	const DEV_FILE = {
		version: 1,
		presets: {
			dev: {
				description: "API server and logs",
				windowLabel: "Dev Stack",
				layout: split(pane("api", { command: ["bun", "run", "api"], ready: { port: 3000, timeoutSeconds: 45 } }), pane("logs")),
			},
			shell: { layout: pane("shell") },
		},
	};

	const RUNNING = { ok: true, foreground: { pid: 1, name: "node" }, lastExit: null };

	interface FakeTimer {
		readonly fn: () => void;
		readonly delayMs: number;
		cleared: boolean;
	}

	function setup(
		options: {
			readonly create?: unknown;
			/** Holds Rex's reply to the window creation until this settles. */
			readonly createGate?: Promise<void>;
			readonly ports?: (blockId: string) => ReadonlyArray<{ address: string; port: number; protocol: string }>;
			readonly capture?: (blockId: string) => string;
			readonly blockIds?: readonly string[];
		} = {},
	) {
		const created: Array<{
			sessionId: string;
			opts: { windowLabel?: string; focus?: boolean; layout: unknown };
			signal?: AbortSignal;
		}> = [];
		const timers: FakeTimer[] = [];
		const suppressed: string[] = [];
		const subscribed: string[] = [];
		const listeners = new Map<string, BlockEventListener>();
		const closedBlocks: string[][] = [];
		const registry = createPaneRegistry("block:self");
		let registryChanges = 0;
		const base = createRexClient({ processPort: createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) }) });
		const rex = {
			...base,
			createWindowLayout: async (
				sessionId: string,
				opts: { windowLabel?: string; focus?: boolean; layout: unknown },
				signal?: AbortSignal,
			) => {
				created.push({ sessionId, opts, signal });
				if (options.createGate) await options.createGate;
				return options.create ?? { ok: true, windowId: "window:w1", blockIds: options.blockIds ?? ["block:b1", "block:b2"] };
			},
			queryBlockPorts: async (blockId: string) => ({ ok: true, ports: options.ports?.(blockId) ?? [] }),
			captureBlock: async (blockId: string) => ({ ok: true, text: options.capture?.(blockId) ?? "" }),
			queryBlockProcess: async () => RUNNING,
			waitBlock: async () => ({ ok: true, outcome: "timed_out" }),
			queryBlockProgramStatus: async () => ({ ok: true, root: null }),
		} as unknown as ReturnType<typeof createRexClient>;
		const deps = {
			...baseDeps(rex, registry),
			onRegistryChanged: () => {
				registryChanges++;
			},
			onBlocksClosed: (blockIds: readonly string[]) => {
				closedBlocks.push([...blockIds]);
			},
			setTimer: (fn: () => void, delayMs: number) => {
				timers.push({ fn, delayMs, cleared: false });
				return timers.length - 1;
			},
			clearTimer: (handle: unknown) => {
				const timer = timers[handle as number];
				if (timer) timer.cleared = true;
			},
			suppressBlockEvents: (blockId: string) => {
				suppressed.push(blockId);
				return () => {};
			},
			subscribeBlockEvents: (blockId: string, listener: BlockEventListener) => {
				subscribed.push(blockId);
				listeners.set(blockId, listener);
				return () => {
					listeners.delete(blockId);
				};
			},
		};
		return {
			deps,
			registry,
			created,
			timers,
			suppressed,
			subscribed,
			closedBlocks,
			registryChanges: () => registryChanges,
			emit(blockId: string, event: BlockStreamEvent) {
				listeners.get(blockId)?.(event);
			},
			fire(delayMs: number) {
				const timer = timers.find((t) => !t.cleared && t.delayMs === delayMs);
				if (!timer) throw new Error(`no pending ${delayMs}ms timer`);
				timer.cleared = true;
				timer.fn();
			},
		};
	}

	test("lists presets for `list` and, without a picker, for a bare /rex layout", async () => {
		const dir = project(DEV_FILE);
		const { deps } = setup();
		const file = path.join(dir, ".omp", "omp-rex.json");
		const expected = formatPresetsList((loadProjectPresets(dir) as { presets: readonly LayoutPreset[] }).presets, file);
		expect(expected).toContain("- dev (2 panes: api, logs; 1 ready check) — API server and logs");

		expect(await runRexCommand("layout list", { ...deps, cwd: dir })).toEqual({ level: "info", message: expected });
		expect(await runRexCommand("layout LIST", { ...deps, cwd: dir })).toEqual({ level: "info", message: expected });
		expect(await runRexCommand("layout", { ...deps, cwd: dir })).toEqual({ level: "info", message: expected });
	});

	test("lists even outside a Rex pane and launches nothing", async () => {
		const dir = project(DEV_FILE);
		const { deps, created } = setup();
		const res = await runRexCommand("layout list", { ...deps, cwd: dir, rexBlock: null });
		expect(res.level).toBe("info");
		expect(created).toEqual([]);
	});

	test("more than one argument gets the usage line", async () => {
		const dir = project(DEV_FILE);
		const { deps, created } = setup();
		expect(await runRexCommand("layout dev shell", { ...deps, cwd: dir })).toEqual({
			level: "warning",
			message: "Usage: /rex layout [list | save <name> [--force] [--description <text>] | <preset>]",
		});
		expect(created).toEqual([]);
	});

	test("a missing presets file, and a file with no presets, say where presets belong", async () => {
		const empty = project();
		const { deps } = setup();
		const missing = await runRexCommand("layout dev", { ...deps, cwd: empty });
		expect(missing).toEqual({
			level: "info",
			message: `No project layout presets found at ${path.join(empty, ".omp", "omp-rex.json")}.`,
		});
		expect(await runRexCommand("layout list", { ...deps, cwd: empty })).toEqual(missing);

		const none = project({ version: 1, presets: {} });
		expect(await runRexCommand("layout", { ...deps, cwd: none })).toEqual({
			level: "info",
			message: `No project layout presets found at ${path.join(none, ".omp", "omp-rex.json")}.`,
		});
	});

	test("an invalid presets file is an error naming the file and the broken rule", async () => {
		const bad = project("{ not json");
		const { deps, created } = setup();
		const res = await runRexCommand("layout dev", { ...deps, cwd: bad });
		expect(res.level).toBe("error");
		expect(res.message).toStartWith(`Failed to load ${path.join(bad, ".omp", "omp-rex.json")}: `);
		expect(res.message).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);

		const badRule = project({ version: 1, presets: { dev: { layout: pane("api", { shell: "none" }) } } });
		const second = await runRexCommand("layout list", { ...deps, cwd: badRule });
		expect(second.level).toBe("error");
		expect(second.message).toContain("dev");
		expect(created).toEqual([]);
	});

	test("an unknown preset lists the available names and launches nothing", async () => {
		const dir = project(DEV_FILE);
		const { deps, created } = setup();
		const res = await runRexCommand("layout nope", { ...deps, cwd: dir });
		expect(res.level).toBe("warning");
		expect(res.message).toContain('No layout preset named "nope"');
		expect(res.message).toContain("dev, shell");
		expect(created).toEqual([]);
	});

	test("a preset name matches exactly first, then without case when that is unambiguous", async () => {
		const dir = project({
			version: 1,
			presets: { Dev: { layout: pane("upper") }, dev: { layout: pane("lower") }, Solo: { layout: pane("solo") } },
		});
		const { deps, created } = setup({ blockIds: ["block:b1"] });
		await runRexCommand("layout dev", { ...deps, cwd: dir });
		await runRexCommand("layout Dev", { ...deps, cwd: dir });
		await runRexCommand("layout solo", { ...deps, cwd: dir });
		const labels = created.map((c) => (c.opts.layout as { block: { label: string } }).block.label);
		expect(labels).toEqual(["lower", "upper", "solo"]);

		const ambiguous = await runRexCommand("layout DEV", { ...deps, cwd: dir });
		expect(ambiguous.level).toBe("warning");
		expect(ambiguous.message).toContain("Dev, dev, Solo");
		expect(created).toHaveLength(3);
	});

	test("launching a preset creates the window, tracks its panes, and reports a ready pane", async () => {
		const dir = project(DEV_FILE);
		const h = setup({ ports: (id) => (id === "block:b1" ? [{ address: "127.0.0.1", port: 3000, protocol: "tcp" }] : []) });
		const res = await runRexCommand("layout dev", { ...h.deps, cwd: dir });

		expect(res.level).toBe("info");
		expect(res.message).toContain('Launched layout preset "dev" in Rex window "Dev Stack" (window:w1) with 2 panes:');
		expect(res.message).toContain("ready (port 3000 is listening)");
		expect(h.created).toHaveLength(1);
		expect(h.created[0]!.sessionId).toBe(SESSION);
		expect(h.created[0]!.opts).toMatchObject({ windowLabel: "Dev Stack", focus: false });
		expect(h.registry.list().map((p) => [p.blockId, p.label, p.role, p.placement])).toEqual([
			["block:b1", "api", "owned", "window"],
			["block:b2", "logs", "owned", "window"],
		]);
		expect(h.registryChanges()).toBeGreaterThan(0);
		// Only the pane with a ready check is watched while it waits, through the command's own watcher hooks.
		expect(h.suppressed).toEqual(["block:b1"]);
		expect(h.subscribed).toContain("block:b1");
		expect(h.subscribed).not.toContain("block:b2");
	});

	test("a ready check that times out makes the result a warning but keeps the panes", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const pending = runRexCommand("layout dev", { ...h.deps, cwd: dir });
		await flushAsync();
		h.fire(45_000);
		const res = await pending;

		expect(res.level).toBe("warning");
		expect(res.message).toContain("\"api\" [b1]: timed_out (not ready after 45s: nothing listening on port 3000)");
		expect(h.registry.list()).toHaveLength(2);
		expect(h.timers.filter((t) => !t.cleared)).toEqual([]);
	});

	test("a pattern ready check reads the pane output through the injected Rex client", async () => {
		const dir = project({
			version: 1,
			presets: { web: { layout: pane("web", { ready: { pattern: "compiled", timeoutSeconds: 30 } }) } },
		});
		const h = setup({ blockIds: ["block:w1"], capture: () => "starting\ncompiled successfully in 3s" });
		const res = await runRexCommand("layout web", { ...h.deps, cwd: dir });
		expect(res.level).toBe("info");
		expect(res.message).toContain('ready (matched /compiled/: "compiled successfully in 3s")');
	});

	test("a failed window creation is an error and tracks nothing", async () => {
		const dir = project(DEV_FILE);
		const h = setup({ create: { ok: false, error: "session\u001b[31m is gone" } });
		const res = await runRexCommand("layout dev", { ...h.deps, cwd: dir });
		expect(res.level).toBe("error");
		expect(res.message).toStartWith("Failed to launch layout preset dev: ");
		expect(res.message).toContain("session");
		expect(res.message).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
		expect(h.registry.list()).toEqual([]);
	});

	test("launching needs a Rex pane, a resolvable session, and a client that can lay out windows", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		expect(await runRexCommand("layout dev", { ...h.deps, cwd: dir, rexBlock: null })).toEqual({
			level: "warning",
			message: "Not running inside a Rex pane (REX_BLOCK unset).",
		});
		expect(await runRexCommand("layout dev", { ...h.deps, cwd: dir, resolveSessionId: async () => null })).toEqual({
			level: "error",
			message: "Could not resolve current Rex session.",
		});
		const { createWindowLayout: _unused, ...withoutLayout } = h.deps.rex as unknown as Record<string, unknown>;
		expect(
			await runRexCommand("layout dev", {
				...h.deps,
				cwd: dir,
				rex: withoutLayout as unknown as typeof h.deps.rex,
			}),
		).toEqual({ level: "error", message: "Rex layout creation is unavailable." });
		expect(h.created).toEqual([]);
	});

	test("a bare /rex layout offers a picker of presets and launches the chosen one", async () => {
		const dir = project(DEV_FILE);
		const h = setup({ blockIds: ["block:b1"] });
		const picker = recordingSelect((options) => options.find((o) => o.startsWith("shell")));
		const res = await runRexCommand("layout", { ...h.deps, cwd: dir, select: picker.select });

		expect(picker.calls).toHaveLength(1);
		expect(picker.calls[0]!.title).toBe("Launch layout preset");
		expect(picker.calls[0]!.options).toEqual([
			"dev (2 panes: api, logs) — API server and logs",
			"shell (1 pane: shell)",
		]);
		expect(res.level).toBe("info");
		expect(res.message).toContain('Launched layout preset "shell"');
		expect(h.created).toHaveLength(1);
	});

	test("cancelling the picker, or answering with an unknown label, launches nothing", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const cancelled = recordingSelect(() => undefined);
		expect(await runRexCommand("layout", { ...h.deps, cwd: dir, select: cancelled.select })).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		const unknown = recordingSelect(() => "not an offered label");
		expect((await runRexCommand("layout", { ...h.deps, cwd: dir, select: unknown.select })).message).toBe("Cancelled.");
		const failing = async () => {
			throw new Error("ui closed");
		};
		expect(await runRexCommand("layout", { ...h.deps, cwd: dir, select: failing })).toEqual({
			level: "error",
			message: "Interactive picker failed: ui closed",
		});
		expect(h.created).toEqual([]);
	});

	test("an explicit preset skips the picker, and `list` never opens it", async () => {
		const dir = project(DEV_FILE);
		const h = setup({ blockIds: ["block:b1"] });
		const picker = recordingSelect(() => undefined);
		await runRexCommand("layout shell", { ...h.deps, cwd: dir, select: picker.select });
		const listed = await runRexCommand("layout list", { ...h.deps, cwd: dir, select: picker.select });
		expect(listed.message).toContain("Layout presets in");
		expect(picker.calls).toEqual([]);
		expect(h.created).toHaveLength(1);
	});

	test("the working directory defaults to the process's", async () => {
		const { deps } = setup();
		const res = await runRexCommand("layout list", deps);
		const expected = path.join(process.cwd(), ".omp", "omp-rex.json");
		expect(res.message).toContain(expected);
	});

	test("completions offer the subcommand, `list`, and the project's preset names", () => {
		const dir = project(DEV_FILE);
		expect(getRexArgumentCompletions("la")?.map((c) => c.value)).toEqual(["layout"]);
		expect(getRexArgumentCompletions("layout ", undefined, undefined, dir)).toEqual([
			{ value: "layout list", label: "list" },
			{ value: "layout save", label: "save" },
			{ value: "layout dev", label: "dev" },
			{ value: "layout shell", label: "shell" },
		]);
		expect(getRexArgumentCompletions("layout d", undefined, undefined, dir)).toEqual([
			{ value: "layout dev", label: "dev" },
		]);
		expect(getRexArgumentCompletions("layout L", undefined, undefined, dir)?.map((c) => c.label)).toEqual(["list"]);
		expect(getRexArgumentCompletions("layout save ", undefined, undefined, dir)).toEqual([
			{ value: "layout save dev", label: "dev" },
			{ value: "layout save shell", label: "shell" },
		]);
		expect(getRexArgumentCompletions("layout save dev ", undefined, undefined, dir)).toEqual([
			{ value: "layout save dev --force", label: "--force" },
			{ value: "layout save dev --description", label: "--description" },
		]);
		expect(getRexArgumentCompletions("layout save dev --force ", undefined, undefined, dir)).toEqual([
			{ value: "layout save dev --force --description", label: "--description" },
		]);
		expect(getRexArgumentCompletions("layout save dev --description ", undefined, undefined, dir)).toBeNull();
		expect(getRexArgumentCompletions("layout zzz", undefined, undefined, dir)).toBeNull();
		expect(getRexArgumentCompletions("layout dev ", undefined, undefined, dir)).toBeNull();
	});

	test("completions still offer `list` and `save` without a project directory, or when the presets file is missing or broken", () => {
		const builtins = [
			{ value: "layout list", label: "list" },
			{ value: "layout save", label: "save" },
		];
		expect(getRexArgumentCompletions("layout ")).toEqual(builtins);
		expect(getRexArgumentCompletions("layout ", undefined, undefined, project())).toEqual(builtins);
		expect(getRexArgumentCompletions("layout ", undefined, undefined, project("{ nope"))).toEqual(builtins);
	});

	test("/rex help names the layout subcommand", async () => {
		const { deps } = setup();
		const res = await runRexCommand("bogus", deps);
		expect(res.message).toContain("layout [list | save <name> [--force] [--description <text>] | <preset>]");
	});

	test("a bare /rex layout outside a Rex pane says so without ever opening the picker", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const picker = recordingSelect((options) => options[0]);
		expect(await runRexCommand("layout", { ...h.deps, cwd: dir, rexBlock: null, select: picker.select })).toEqual({
			level: "warning",
			message: "Not running inside a Rex pane (REX_BLOCK unset).",
		});
		expect(picker.calls).toEqual([]);
		expect(h.created).toEqual([]);

		// Listing needs no Rex pane, with or without a picker.
		const listed = await runRexCommand("layout list", { ...h.deps, cwd: dir, rexBlock: null, select: picker.select });
		expect(listed.message).toContain("Layout presets in");
		expect(picker.calls).toEqual([]);
	});

	test("the session's abort signal reaches the Rex window creation", async () => {
		const dir = project(DEV_FILE);
		const h = setup({ blockIds: ["block:b1"] });
		const controller = new AbortController();
		await runRexCommand("layout shell", { ...h.deps, cwd: dir, signal: controller.signal });
		expect(h.created).toHaveLength(1);
		expect(h.created[0]!.signal).toBe(controller.signal);
	});

	test("a launch whose session already ended creates nothing", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const controller = new AbortController();
		controller.abort();
		expect(await runRexCommand("layout dev", { ...h.deps, cwd: dir, signal: controller.signal })).toEqual({
			level: "warning",
			message: "Layout launch cancelled.",
		});
		expect(h.created).toEqual([]);
		expect(h.registry.list()).toEqual([]);
	});

	test("a session that ends while the picker is open launches nothing", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const controller = new AbortController();
		const picker = recordingSelect((options) => {
			controller.abort();
			return options.find((o) => o.startsWith("shell"));
		});
		let lookups = 0;
		const resolveSessionId = async () => {
			lookups++;
			return "session:s1";
		};
		const res = await runRexCommand("layout", {
			...h.deps,
			cwd: dir,
			select: picker.select,
			resolveSessionId,
			signal: controller.signal,
		});
		expect(res).toEqual({ level: "warning", message: "Layout launch cancelled." });
		expect(picker.calls).toHaveLength(1);
		// The Rex session is not even looked up for a launch that is already over.
		expect(lookups).toBe(0);
		expect(h.created).toEqual([]);
	});

	test("a session that ends while the Rex session is being resolved launches nothing, and is not reported as a missing session", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const controller = new AbortController();
		const resolveSessionId = async () => {
			controller.abort();
			return null;
		};
		const res = await runRexCommand("layout dev", {
			...h.deps,
			cwd: dir,
			resolveSessionId,
			signal: controller.signal,
		});
		expect(res).toEqual({ level: "warning", message: "Layout launch cancelled." });
		expect(h.created).toEqual([]);
	});

	test("a session that ends while Rex creates the window tracks none of its panes", async () => {
		const dir = project(DEV_FILE);
		const gate = Promise.withResolvers<void>();
		const h = setup({ createGate: gate.promise });
		const controller = new AbortController();
		const pending = runRexCommand("layout dev", { ...h.deps, cwd: dir, signal: controller.signal });
		await flushAsync();
		expect(h.created).toHaveLength(1);

		controller.abort();
		gate.resolve();
		expect(await pending).toEqual({ level: "warning", message: "Layout launch cancelled." });
		expect(h.registry.list()).toEqual([]);
		expect(h.registryChanges()).toBe(0);
	});

	test("a session that ends during a ready check ends the wait at once and clears its timer", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const controller = new AbortController();
		const pending = runRexCommand("layout dev", { ...h.deps, cwd: dir, signal: controller.signal });
		await flushAsync();
		expect(h.timers.some((t) => !t.cleared && t.delayMs === 45_000)).toBe(true);

		controller.abort();
		const res = await pending;
		expect(res.level).toBe("warning");
		expect(res.message).toContain('"api" [b1]: aborted');
		expect(h.timers.filter((t) => !t.cleared)).toEqual([]);
		expect(h.subscribed.length).toBeGreaterThan(0);
	});

	test("a pane that closes during its ready check is reported to the caller as a closed block", async () => {
		const dir = project(DEV_FILE);
		const h = setup();
		const pending = runRexCommand("layout dev", { ...h.deps, cwd: dir });
		await flushAsync();
		h.emit("block:b1", { kind: "block_closed", blockId: "block:b1" });
		const res = await pending;

		expect(res.level).toBe("warning");
		expect(res.message).toContain('"api" [b1]: closed (pane closed before it was ready)');
		expect(h.closedBlocks).toEqual([["block:b1"]]);
		expect(h.registry.list().map((p) => p.blockId)).toEqual(["block:b2"]);
	});
});

describe("/rex doctor and /rex setup", () => {
	const tmpDirs: string[] = [];
	function mkTmpDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cmd-setup-"));
		tmpDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		while (tmpDirs.length > 0) {
			fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
		}
	});

	test("completes /rex setup flags mutually exclusively", () => {
		expect(getRexArgumentCompletions("setup ")).toEqual([
			{ value: "setup --dry-run", label: "--dry-run" },
			{ value: "setup --apply", label: "--apply" },
		]);
		expect(getRexArgumentCompletions("setup --dry-run ")).toBeNull();
		expect(getRexArgumentCompletions("setup --apply ")).toBeNull();
		expect(getRexArgumentCompletions("setup --d")).toEqual([
			{ value: "setup --dry-run", label: "--dry-run" },
		]);
	});

	test("/rex doctor reports checks and rejects unexpected arguments", async () => {
		const home = mkTmpDir();
		const rexDir = path.join(home, ".config", "rex");
		fs.mkdirSync(rexDir, { recursive: true });
		fs.writeFileSync(path.join(rexDir, "omp.lua"), "-- omp\n");
		fs.writeFileSync(path.join(rexDir, "init.lua"), 'require("omp")\n');

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({ rex_version: "0.1.0-preview.31", api_revision: 30, pid: 1 }),
					};
				}
				if (args[0] === "config" && args[1] === "check") {
					return { ok: true, stdout: "ok\n" };
				}
				if (args[0] === "terminfo" && args[1] === "status") {
					return { ok: true, stdout: "term: xterm-rex\nReady.\n" };
				}
				if (args[0] === "actions") {
					return {
						ok: true,
						stdout: JSON.stringify({
							actions: [
								{ name: "omp_agents" },
								{ name: "omp_launch" },
								{ name: "omp_send_tail" },
							],
						}),
					};
				}
				if (args[0] === "api" && args[2] === "config.get") {
					return {
						ok: true,
						stdout: JSON.stringify({ resume_rules: [] }),
					};
				}
				if (args[0] === "api" && args[2] === "block.resume.list") {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const rex = createRexClient({ processPort: proc, homeDir: home, env: {} });
		const deps = {
			rex,
			registry: createPaneRegistry(),
			config: DEFAULT_CONFIG,
			rexBlock: "block:b1",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			env: {},
			homeDir: home,
		};

		const bad = await runRexCommand("doctor --verbose", deps);
		expect(bad.level).toBe("warning");
		expect(bad.message).toContain("Usage: /rex doctor");

		const res = await runRexCommand("doctor", deps);
		expect(res.message).toContain("omp-rex doctor");
		expect(res.message).toContain("[PASS] Rex config syntax");
		expect(res.message).toContain("[PASS] Rex terminfo");

		const status = await runRexCommand("status", deps);
		expect(status.message).toContain("ambientRadar=off");
	});

	test("/rex setup validates flags, previews with --dry-run, and applies with --apply", async () => {
		const home = mkTmpDir();
		let reloaded = false;
		let terminfoRan = false;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({ rex_version: "0.1.0-preview.31", api_revision: 30, pid: 1 }),
					};
				}
				if (args[0] === "config" && args[1] === "check") return { ok: true, stdout: "ok\n" };
				if (args[0] === "config" && args[1] === "reload") {
					reloaded = true;
					return { ok: true, stdout: "reloaded\n" };
				}
				if (args[0] === "terminfo" && args[1] === "status") {
					return { ok: true, stdout: "Not ready: xterm-rex is not installed\n" };
				}
				if (args[0] === "terminfo" && args[1] === "setup") {
					terminfoRan = true;
					return { ok: true, stdout: "installed\n" };
				}
				if (args[0] === "actions") return { ok: true, stdout: JSON.stringify({ actions: [] }) };
				if (args[0] === "api" && args[2] === "config.get") {
					return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				}
				if (args[0] === "api" && args[2] === "block.resume.list") {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				return { ok: true, stdout: "{}" };
			},
		});

		const deps = {
			rex: createRexClient({ processPort: proc, homeDir: home, env: {} }),
			registry: createPaneRegistry(),
			config: DEFAULT_CONFIG,
			rexBlock: "block:b1",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			env: {},
			homeDir: home,
		};

		const conflict = await runRexCommand("setup --dry-run --apply", deps);
		expect(conflict.level).toBe("warning");
		expect(conflict.message).toContain("Cannot combine");

		const unknown = await runRexCommand("setup --nope", deps);
		expect(unknown.level).toBe("warning");
		expect(unknown.message).toContain("Unknown /rex setup option");

		const dry = await runRexCommand("setup --dry-run", deps);
		expect(dry.level).toBe("info");
		expect(dry.message).toContain("dry-run");
		expect(reloaded).toBe(false);
		expect(terminfoRan).toBe(false);

		const applied = await runRexCommand("setup --apply", deps);
		expect(applied.level).toBe("info");
		expect(applied.message).toContain("[DONE]");
		expect(reloaded).toBe(true);
		expect(terminfoRan).toBe(true);
		expect(fs.readFileSync(path.join(home, ".config", "rex", "init.lua"), "utf8")).toBe(
			'require("omp")\n',
		);
	});
});

describe("/rex remote --host and --session commands", () => {
	function remoteFixtures() {
		const calls: Array<{ bin: string; args: readonly string[] }> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (bin, args) => {
				calls.push({ bin, args: [...args] });
				if (args[0] === "-S" && args[1] === "studio") {
					const rest = args.slice(2);
					if (rest[0] === "ls") {
						return {
							ok: true,
							stdout: JSON.stringify({
								sessions: [
									{ session_id: "session:rs1", label: "train", window_count: 1 },
									{ session_id: "session:rs2", label: "serve", window_count: 1 },
								],
							}),
						};
					}
					if (rest[0] === "block" && rest[1] === "ls") {
						const sid = rest[3];
						if (sid === "session:rs1") {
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
										{
											block_id: "block:01a2-dup001",
											label: "shell",
											creator_name: "com.superlogical.terminal",
											flavor: "terminal",
											placement: "placed",
										},
										{
											block_id: "block:01a2-nont1",
											label: "notes",
											creator_name: "com.superlogical.browser",
											flavor: "browser",
											placement: "placed",
										},
									],
								}),
							};
						}
						if (sid === "session:rs2") {
							return {
								ok: true,
								stdout: JSON.stringify({
									blocks: [
										{
											block_id: "block:01a2-rem200",
											label: "api",
											creator_name: "com.superlogical.terminal",
											flavor: "terminal",
											placement: "placed",
										},
										{
											block_id: "block:01a2-dup002",
											label: "shell",
											creator_name: "com.superlogical.terminal",
											flavor: "terminal",
											placement: "placed",
										},
									],
								}),
							};
						}
					}
					if (rest[0] === "block" && rest[1] === "call" && rest[4] === "process") {
						return {
							ok: true,
							stdout: JSON.stringify({
								foreground: { pid: 901, name: "python3", command: "python3 train.py" },
							}),
						};
					}
					if (rest[0] === "block" && rest[1] === "call" && rest[4] === "ports") {
						return {
							ok: true,
							stdout: JSON.stringify({
								ports: [{ port: 8080, protocol: "tcp", address: "127.0.0.1" }],
							}),
						};
					}
					if (rest[0] === "api" && rest[2] === "com.superlogical.terminal.program_status") {
						const body = JSON.parse(rest[3] ?? "{}") as { block_id?: string };
						if (body.block_id === "block:01a2-rem100") {
							return {
								ok: true,
								stdout: JSON.stringify({
									records: [
										{
											state: "blocked",
											kind: "approval",
											title: "Approve checkpoint overwrite",
											updated_at: "2026-12-12T10:00:00Z",
										},
									],
								}),
							};
						}
						if (body.block_id === "block:01a2-rem200") {
							return {
								ok: true,
								stdout: JSON.stringify({
									records: [
										{
											state: "working",
											title: "Serving traffic",
											updated_at: "2026-12-12T10:00:00Z",
										},
									],
								}),
							};
						}
						return { ok: true, stdout: JSON.stringify({ records: [] }) };
					}
				}
				return { ok: true, stdout: "{}" };
			},
		});
		return { rex: createRexClient({ processPort: proc }), calls };
	}

	test("completes --host and --session across panes, agents, and watch while pausing on flag values", () => {
		expect(getRexArgumentCompletions("panes ")?.map((c) => c.value)).toEqual(["panes --host"]);
		expect(getRexArgumentCompletions("panes --host ")).toBeNull();
		expect(getRexArgumentCompletions("panes --host studio ")?.map((c) => c.value)).toEqual([
			"panes --host studio --session",
		]);
		expect(getRexArgumentCompletions("panes --host studio --session ")).toBeNull();
		expect(getRexArgumentCompletions("panes --host studio --session train ")).toBeNull();

		expect(getRexArgumentCompletions("agents --host ")).toBeNull();
		expect(getRexArgumentCompletions("agents --host studio ")?.map((c) => c.label)).toEqual([
			"--all",
			"--blocked",
			"--session",
		]);
		expect(
			getRexArgumentCompletions("agents --host studio --session train ")?.map((c) => c.label),
		).toEqual(["--blocked"]);
		expect(getRexArgumentCompletions("agents --host studio --all ")?.map((c) => c.label)).toEqual([
			"--blocked",
		]);
		expect(getRexArgumentCompletions("agents --self ")?.map((c) => c.label)).toEqual([
			"--all",
			"--blocked",
		]);

		expect(getRexArgumentCompletions("watch --host ")).toBeNull();
		expect(getRexArgumentCompletions("watch --host studio ")?.map((c) => c.label)).toEqual([
			"--writable",
			"--readonly",
			"--wake",
			"--no-wake",
			"--session",
		]);
		expect(getRexArgumentCompletions("watch --host studio --session ")).toBeNull();
	});

	test("/rex panes --host works outside REX_BLOCK, lists tracked and untracked remote blocks, and honors --session", async () => {
		const { rex } = remoteFixtures();
		const registry = createPaneRegistry();
		registry.upsertWatched({
			blockId: "block:01a2-rem200",
			label: "api",
			host: "studio",
			sessionId: "session:rs2",
			createdAt: 1,
		});
		const deps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: null,
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => null,
			onRegistryChanged: () => {},
		};

		const allHost = await runRexCommand("panes --host studio", deps);
		expect(allHost.level).toBe("info");
		expect(allHost.message).toContain("Tracked panes on studio (1):");
		expect(allHost.message).toContain("api [rem200]");
		expect(allHost.message).toContain("Untracked terminal blocks on studio (3):");
		expect(allHost.message).toContain("trainer [rem100]");
		expect(allHost.message).toContain("[session train]");
		expect(allHost.message).toContain("[session serve]");
		expect(allHost.message).not.toContain("notes [nont1]");
		expect(allHost.message).toContain("/rex watch --host studio <id>");

		const scoped = await runRexCommand("panes --host studio --session train", deps);
		expect(scoped.level).toBe("info");
		expect(scoped.message).toContain("Tracked panes on studio: none");
		expect(scoped.message).toContain("trainer [rem100]");
		expect(scoped.message).not.toContain("api [rem200]");
		expect(scoped.message).not.toContain("[session train]");

		const badExtra = await runRexCommand("panes --host studio extra", deps);
		expect(badExtra.level).toBe("warning");
		expect(badExtra.message).toContain("Unknown /rex panes argument(s)");

		const missingHost = await runRexCommand("panes --session train", deps);
		expect(missingHost.level).toBe("warning");
		expect(missingHost.message).toContain("--session requires --host");
	});

	test("/rex agents --host works outside REX_BLOCK, scans server or session scope, and rejects invalid combinations", async () => {
		const { rex } = remoteFixtures();
		const registry = createPaneRegistry();
		const fixedNow = Date.parse("2026-12-12T10:01:00Z");
		const deps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: null,
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => null,
			onRegistryChanged: () => {},
			nowMs: () => fixedNow,
		};

		const badSelf = await runRexCommand("agents --host studio --self", deps);
		expect(badSelf.level).toBe("error");
		expect(badSelf.message).toContain("Cannot use --self with --host");

		const badAllSession = await runRexCommand("agents --host studio --all --session train", deps);
		expect(badAllSession.level).toBe("error");
		expect(badAllSession.message).toContain("Cannot combine --all and --session");

		const serverScan = await runRexCommand("agents --host studio", deps);
		expect(serverScan.level).toBe("warning");
		expect(serverScan.message).toContain("Rex host: studio");
		expect(serverScan.message).toContain("trainer");
		expect(serverScan.message).toContain("api");

		const blockedOnly = await runRexCommand("agents --host studio --blocked", deps);
		expect(blockedOnly.level).toBe("warning");
		expect(blockedOnly.message).toContain("trainer");
		expect(blockedOnly.message).not.toContain("api");

		const sessionScan = await runRexCommand("agents --host studio --session serve", deps);
		expect(sessionScan.level).toBe("info");
		expect(sessionScan.message).toContain("Rex host: studio");
		expect(sessionScan.message).toContain("api");
		expect(sessionScan.message).not.toContain("trainer");
	});

	test("/rex watch --host attaches remote terminal blocks with host+sessionId, isolates local collisions, and supports picker/ambiguity/guards", async () => {
		const { rex, calls } = remoteFixtures();
		const registry = createPaneRegistry("block:self");
		// Local pane with the exact same blockId as a remote block must remain untouched.
		registry.addOwned({
			blockId: "block:01a2-rem100",
			label: "local-pane",
			placement: "split-right",
			createdAt: 1,
		});
		let changed = 0;
		const deps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:local",
			onRegistryChanged: () => {
				changed++;
			},
			nowMs: () => 5000,
		};

		// Explicit attach on remote host does not collide with local block:01a2-rem100
		const attached = await runRexCommand("watch --host studio trainer --writable --wake", deps);
		expect(attached.level).toBe("info");
		expect(attached.message).toContain('Watching "trainer" [rem100] on studio (rw, wake=true).');
		expect(changed).toBe(1);

		const localEntry = registry.get("block:01a2-rem100", { host: undefined });
		const remoteEntry = registry.get("block:01a2-rem100", { host: "studio" });
		expect(localEntry?.label).toBe("local-pane");
		expect(localEntry?.role).toBe("owned");
		expect(remoteEntry).toMatchObject({
			blockId: "block:01a2-rem100",
			label: "trainer",
			role: "watched",
			host: "studio",
			sessionId: "session:rs1",
			writable: true,
			wakeOnFail: true,
			foreground: { pid: 901, name: "python3" },
			ports: [{ port: 8080, protocol: "tcp", address: "127.0.0.1" }],
		});
		expect(
			calls.some(
				(c) =>
					c.args[0] === "-S" &&
					c.args[1] === "studio" &&
					c.args[2] === "block" &&
					c.args[3] === "call" &&
					c.args[6] === "process",
			),
		).toBe(true);

		// Ambiguous label across remote sessions suggests --session
		const ambig = await runRexCommand("watch --host studio shell", deps);
		expect(ambig.level).toBe("warning");
		expect(ambig.message).toContain("Pass --session <session> to narrow the host.");

		// Narrowing with --session resolves cleanly
		const narrowed = await runRexCommand("watch --host studio --session serve shell", deps);
		expect(narrowed.level).toBe("info");
		expect(narrowed.message).toContain('Watching "shell" [dup002] on studio');
		expect(registry.get("block:01a2-dup002", { host: "studio" })?.sessionId).toBe("session:rs2");

		// Non-terminal remote block is rejected
		const nonTerm = await runRexCommand("watch --host studio notes", deps);
		expect(nonTerm.level).toBe("warning");
		expect(nonTerm.message).toContain("is not a terminal block");

		// Owned remote pane cannot be downgraded to --readonly
		registry.addOwned({
			blockId: "block:01a2-rem200",
			label: "api",
			host: "studio",
			sessionId: "session:rs2",
			placement: "split-right",
			createdAt: 2,
		});
		const roOwned = await runRexCommand("watch --host studio api --readonly", deps);
		expect(roOwned.level).toBe("warning");
		expect(roOwned.message).toContain("is an owned companion pane and cannot be set --readonly");

		// Targetless watch opens interactive picker scoped to the remote host
		const seenPicker: Array<{ title: string; options: string[] }> = [];
		const picked = await runRexCommand("watch --host studio --wake", {
			...deps,
			select: async (title, options) => {
				seenPicker.push({ title, options });
				return options.find((opt) => opt.includes("dup001"));
			},
		});
		expect(seenPicker).toHaveLength(1);
		expect(seenPicker[0]!.title).toBe("Watch Rex pane on studio");
		expect(
			seenPicker[0]!.options.some(
				(opt) => opt.includes("dup001") && opt.includes("session train") && opt.includes("host: studio"),
			),
		).toBe(true);
		expect(picked.level).toBe("info");
		expect(picked.message).toContain('Watching "shell" [dup001] on studio (ro, wake=true).');
		expect(registry.get("block:01a2-dup001", { host: "studio" })?.sessionId).toBe("session:rs1");
	});

	test("/rex watch --host surfaces partial session warnings on not_found and honors abort after metadata refresh", async () => {
		const controller = new AbortController();
		let changed = 0;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "-S" && args[1] === "studio") {
					const rest = args.slice(2);
					if (rest[0] === "ls") {
						return {
							ok: true,
							stdout: JSON.stringify({
								sessions: [
									{ session_id: "session:ok", label: "ok" },
									{ session_id: "session:bad", label: "bad" },
								],
							}),
						};
					}
					if (rest[0] === "block" && rest[1] === "ls") {
						if (rest[3] === "session:bad") return { ok: false, error: "timeout" };
						return {
							ok: true,
							stdout: JSON.stringify({
								blocks: [
									{
										block_id: "block:01a2-ok1",
										label: "worker",
										creator_name: "com.superlogical.terminal",
										flavor: "terminal",
										placement: "placed",
									},
								],
							}),
						};
					}
					if (rest[0] === "block" && rest[1] === "call" && rest[4] === "process") {
						controller.abort();
						return { ok: true, stdout: JSON.stringify({}) };
					}
					if (rest[0] === "block" && rest[1] === "call" && rest[4] === "ports") {
						return { ok: true, stdout: JSON.stringify({ ports: [] }) };
					}
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const deps = {
			rex: createRexClient({ processPort: proc }),
			registry: createPaneRegistry("block:self"),
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:local",
			onRegistryChanged: () => {
				changed++;
			},
			signal: controller.signal,
		};

		const missing = await runRexCommand("watch --host studio ghost", deps);
		expect(missing.level).toBe("warning");
		expect(missing.message).toContain("partial session failures");
		expect(missing.message).toContain("timeout");

		const abortedWatch = await runRexCommand("watch --host studio worker", deps);
		expect(abortedWatch).toEqual({ level: "info", message: "Cancelled." });
		expect(changed).toBe(0);

		// Already-aborted signal returns Cancelled for panes --host and agents --host too
		expect(await runRexCommand("panes --host studio", deps)).toEqual({
			level: "info",
			message: "Cancelled.",
		});
		expect(await runRexCommand("agents --host studio", deps)).toEqual({
			level: "info",
			message: "Cancelled.",
		});
	});

	test("/rex widget switches modes, toggles cleanly, and guards outside Rex", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: "{}" }),
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const state: { mode: "auto" | "always" | "off" } = { mode: "auto" };
		const setCalls: Array<"auto" | "always" | "off" | null> = [];
		const baseDeps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:local",
			onRegistryChanged: () => {},
			getWidgetMode: () => state.mode,
			setWidgetMode: (mode: "auto" | "always" | "off" | null) => {
				setCalls.push(mode);
				state.mode = mode ?? DEFAULT_CONFIG.paneWidget;
				return state.mode;
			},
		};

		// Explicit modes
		const onRes = await runRexCommand("widget on", baseDeps);
		expect(onRes.level).toBe("info");
		expect(onRes.message).toContain("always");
		expect(state.mode).toBe("always");

		const offRes = await runRexCommand("widget off", baseDeps);
		expect(offRes.level).toBe("info");
		expect(offRes.message).toContain("off");
		expect(state.mode).toBe("off");

		const autoRes = await runRexCommand("widget auto", baseDeps);
		expect(autoRes.level).toBe("info");
		expect(autoRes.message).toContain("auto");
		expect(state.mode).toBe("auto");

		// Bare /rex widget toggles off -> restores configured mode ("auto")
		const toggleOff = await runRexCommand("widget", baseDeps);
		expect(toggleOff.level).toBe("info");
		expect(state.mode).toBe("off");

		const toggleOn = await runRexCommand("widget", baseDeps);
		expect(toggleOn.level).toBe("info");
		expect(toggleOn.message).toContain("auto");
		expect(state.mode).toBe("auto");

		// When configured paneWidget is "off", bare toggle enables "auto"
		const offConfigState: { mode: "auto" | "always" | "off" } = { mode: "off" };
		const offConfigRes = await runRexCommand("widget", {
			...baseDeps,
			config: { ...DEFAULT_CONFIG, paneWidget: "off" },
			getWidgetMode: () => offConfigState.mode,
			setWidgetMode: (mode) => {
				offConfigState.mode = mode ?? "off";
				return offConfigState.mode;
			},
		});
		expect(offConfigRes.level).toBe("info");
		expect(offConfigState.mode).toBe("auto");

		// Invalid args
		const badArg = await runRexCommand("widget sidebar", baseDeps);
		expect(badArg.level).toBe("warning");
		expect(badArg.message).toContain("/rex widget [on|off|auto]");

		const extraArg = await runRexCommand("widget on extra", baseDeps);
		expect(extraArg.level).toBe("warning");
		expect(extraArg.message).toContain("/rex widget [on|off|auto]");

		// Outside Rex
		const outside = await runRexCommand("widget on", { ...baseDeps, rexBlock: null });
		expect(outside.level).toBe("warning");
		expect(outside.message).toContain("REX_BLOCK unset");

		expect(setCalls).toEqual(["always", "off", "auto", "off", "auto"]);
	});

	test("/rex peek opens overlay without advancing read cursor, supports refresh/focus, remote hosts, siblings, picker, and headless fallback", async () => {
		const calls: string[][] = [];
		let captureCount = 0;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				calls.push([...args]);
				if (args[0] === "-S" && args[1] === "gpu") {
					const rest = args.slice(2);
					if (rest[0] === "capture" && rest[1] === "-b") {
						return { ok: true, stdout: "gpu line 1\ngpu line 2\n" };
					}
					if (rest[0] === "block" && rest[1] === "focus") {
						return { ok: true, stdout: "" };
					}
				}
				if (args[0] === "capture" && args[1] === "-b") {
					captureCount++;
					if (args[2] === "block:01a2-sib999") {
						return { ok: true, stdout: "sibling stdout\n" };
					}
					return {
						ok: true,
						stdout:
							captureCount === 1
								? "line 1\nline 2\n\x1b[31merror line 3\x1b[0m\n"
								: "line 1\nline 2\nline 3\nline 4\n",
					};
				}
				if (args[0] === "block" && args[1] === "focus") {
					return { ok: true, stdout: "" };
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
									flavor: "shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-sib999",
									label: "scratch",
									creator_name: "com.superlogical.terminal",
									flavor: "shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-dev111",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		const initialCursor = { tailAnchor: ["prev"], totalLines: 10, truncated: false };
		registry.recordReadCursor("block:01a2-dev111", initialCursor);
		registry.upsertWatched({
			blockId: "block:01a2-gpu222",
			label: "train",
			host: "gpu",
			sessionId: "session:remote1",
			writable: false,
			wakeOnFail: false,
			createdAt: 2,
		});

		const baseDeps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:local",
			onRegistryChanged: () => {},
		};

		// 1. Overlay open + refresh + close (no focusBlock called, readCursor untouched)
		let renderedBeforeRefresh = "";
		let renderedAfterRefresh = "";
		const closeRes = await runRexCommand("peek dev --lines 2", {
			...baseDeps,
			openCustomOverlay: async (factory, options) => {
				expect(options?.overlay).toBe(true);
				let result: unknown;
				const host = { requestRender: () => {}, size: () => ({ columns: 80, rows: 24 }) };
				const comp = factory(host, undefined, (r) => {
					result = r;
				});
				renderedBeforeRefresh = comp.render(80).join("\n");
				comp.handleInput("r");
				await flushAsync();
				renderedAfterRefresh = comp.render(80).join("\n");
				comp.handleInput("q");
				comp.dispose();
				return result as never;
			},
		});
		expect(closeRes.level).toBe("info");
		expect(closeRes.message).toContain("Closed peek");
		expect(renderedBeforeRefresh).toContain("line 2");
		expect(renderedBeforeRefresh).toContain("error line 3");
		expect(renderedBeforeRefresh).not.toContain("line 1");
		expect(renderedBeforeRefresh).not.toContain("\x1b[31m");
		expect(renderedAfterRefresh).toContain("line 4");
		expect(registry.get("block:01a2-dev111")?.readCursor).toEqual(initialCursor);
		expect(calls.some((c) => c[0] === "block" && c[1] === "focus")).toBe(false);

		// 2. Overlay focus action on remote tracked pane routes capture & focus to --host gpu
		const remoteFocusRes = await runRexCommand("peek train", {
			...baseDeps,
			openCustomOverlay: async (factory) => {
				let result: unknown;
				const host = { requestRender: () => {}, size: () => ({ columns: 80, rows: 24 }) };
				const comp = factory(host, undefined, (r) => {
					result = r;
				});
				const view = comp.render(80).join("\n");
				expect(view).toContain("gpu line 1");
				expect(view).toContain("@gpu");
				comp.handleInput("f");
				comp.dispose();
				return result as never;
			},
		});
		expect(remoteFocusRes.level).toBe("info");
		expect(remoteFocusRes.message).toContain("Focused Rex pane");
		expect(remoteFocusRes.message).toContain("on gpu");
		expect(
			calls.some((c) => c[0] === "-S" && c[1] === "gpu" && c[2] === "block" && c[3] === "focus"),
		).toBe(true);

		// 3. Untracked sibling resolution without mutating registry (headless fallback)
		const siblingRes = await runRexCommand("peek scratch --lines=10", baseDeps);
		expect(siblingRes.level).toBe("info");
		expect(siblingRes.message).toContain("sibling stdout");
		expect(registry.has("block:01a2-sib999")).toBe(false);

		// 4. Omitted target with picker selects pane; without picker returns usage warning
		const noPicker = await runRexCommand("peek", baseDeps);
		expect(noPicker.level).toBe("warning");
		expect(noPicker.message).toContain("/rex peek [<target>] [--lines N]");

		const pickedRes = await runRexCommand("peek --lines 5", {
			...baseDeps,
			select: async (title, options) => {
				expect(title).toBe("Peek Rex pane");
				return options.find((opt) => opt.includes("scratch"));
			},
		});
		expect(pickedRes.level).toBe("info");
		expect(pickedRes.message).toContain("sibling stdout");

		// 5. Invalid --lines arguments return usage warnings
		for (const bad of ["peek dev --lines 0", "peek dev --lines -3", "peek dev --lines abc", "peek dev --lines", "peek dev --unknown"]) {
			const res = await runRexCommand(bad, baseDeps);
			expect(res.level).toBe("warning");
			expect(res.message).toContain("/rex peek [<target>] [--lines N]");
		}
	});

	test("completions and /rex status include widget, peek, paneWidget, and shortcuts.widget", async () => {
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-dev111",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});

		const rootMatches = getRexArgumentCompletions("w", registry) ?? [];
		expect(rootMatches.map((m) => m.value)).toContain("widget");
		const peekRoot = getRexArgumentCompletions("p", registry) ?? [];
		expect(peekRoot.map((m) => m.value)).toContain("peek");

		const widgetOpts = getRexArgumentCompletions("widget ", registry) ?? [];
		expect(widgetOpts.map((m) => m.label)).toEqual(["on", "off", "auto"]);
		expect(getRexArgumentCompletions("widget a", registry)?.map((m) => m.value)).toEqual(["widget auto"]);
		expect(getRexArgumentCompletions("widget on ", registry)).toBeNull();

		const peekOpts = getRexArgumentCompletions("peek ", registry) ?? [];
		expect(peekOpts.map((m) => m.label)).toContain("--lines");
		expect(peekOpts.some((m) => m.label.includes("dev"))).toBe(true);
		expect(getRexArgumentCompletions("peek --lines ", registry)).toBeNull();
		const peekAfterLines = getRexArgumentCompletions("peek --lines 50 ", registry) ?? [];
		expect(peekAfterLines.map((m) => m.label)).not.toContain("--lines");
		expect(peekAfterLines.some((m) => m.label.includes("dev"))).toBe(true);

		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "{}" }) });
		const statusRes = await runRexCommand("status", {
			rex: createRexClient({ processPort: proc }),
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle",
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			getWidgetMode: () => "always",
		});
		expect(statusRes.message).toContain("paneWidget=always (configured: auto)");
		expect(statusRes.message).toContain("widget=ctrl+alt+w");
	});

	test("/rex peek sanitizes adversarial metadata/errors, falls back when custom() does not mount, threads abort signal, and handles remote completions", async () => {
		const capturedSignals: Array<AbortSignal | undefined> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args, _timeoutMs, signal) => {
				capturedSignals.push(signal);
				if (args[0] === "capture" && args[1] === "-b") {
					const many = Array.from({ length: 60 }, (_, i) => `row-${i + 1}`).join("\n");
					return { ok: true, stdout: `${many}\n` };
				}
				if (args[0] === "block" && args[1] === "focus") {
					return { ok: false, error: "\x1b[31mfocus boom\nsecond line" };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		// Adversarial label with ANSI, newline, and bidi override
		registry.addOwned({
			blockId: "block:01a2-bad001",
			label: "evil\x1b[31m\n\u202elabel",
			placement: "split-right",
			createdAt: 1,
		});
		// Two tracked panes on different hosts sharing the same blockId suffix
		registry.upsertWatched({
			blockId: "block:01a2-shared",
			label: "local-pane",
			createdAt: 2,
		});
		registry.upsertWatched({
			blockId: "block:01a2-shared",
			label: "gpu-pane",
			host: "gpu-1",
			sessionId: "session:r1",
			createdAt: 3,
		});

		const baseDeps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:self",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:local",
			onRegistryChanged: () => {},
		};

		// H2: close notification and focus failure sanitize adversarial label & error
		const closeRes = await runRexCommand("peek bad001", {
			...baseDeps,
			openCustomOverlay: async (factory) => {
				let res: unknown;
				const comp = factory(
					{ requestRender: () => {}, size: () => ({ columns: 80, rows: 24 }) },
					undefined,
					(r) => {
						res = r;
					},
				);
				comp.handleInput("q");
				comp.dispose();
				return res as never;
			},
		});
		expect(closeRes.message).not.toContain("\x1b[");
		expect(closeRes.message).not.toContain("\n");
		expect(closeRes.message).not.toContain("\u202e");

		const focusFailRes = await runRexCommand("peek bad001", {
			...baseDeps,
			openCustomOverlay: async (factory) => {
				let res: unknown;
				const comp = factory(
					{ requestRender: () => {}, size: () => ({ columns: 80, rows: 24 }) },
					undefined,
					(r) => {
						res = r;
					},
				);
				comp.handleInput("f");
				comp.dispose();
				return res as never;
			},
		});
		expect(focusFailRes.level).toBe("error");
		expect(focusFailRes.message).not.toContain("\x1b[");
		expect(focusFailRes.message).not.toContain("\n");
		expect(focusFailRes.message).not.toContain("\u202e");

		// M4: openCustomOverlay returning undefined without calling factory falls back to bounded 40-line text
		const unmountedRes = await runRexCommand("peek bad001", {
			...baseDeps,
			openCustomOverlay: async () => undefined,
		});
		expect(unmountedRes.level).toBe("info");
		expect(unmountedRes.message).toContain("40 lines (truncated)");
		expect(unmountedRes.message).toContain("row-60");
		expect(unmountedRes.message).not.toContain("row-1\n");
		expect(unmountedRes.message.split("\n")[0]).not.toContain("\x1b[");
		expect(unmountedRes.message.split("\n")[0]).not.toContain("\u202e");

		// M3: signal is passed to select dialog options and abort cancels cleanly
		const controller = new AbortController();
		let sawSelectSignal = false;
		const abortedPick = await runRexCommand("peek", {
			...baseDeps,
			signal: controller.signal,
			select: async (_title, _opts, dialogOpts) => {
				sawSelectSignal = dialogOpts?.signal === controller.signal;
				controller.abort();
				return undefined;
			},
		});
		expect(sawSelectSignal).toBe(true);
		expect(abortedPick).toEqual({ level: "info", message: "Cancelled." });

		// L2 & H2: completions sanitize labels, include @host, and pick unambiguous label when shortId collides
		const completions = getRexArgumentCompletions("peek ", registry) ?? [];
		const evilComp = completions.find((c) => c.value === "peek bad001");
		expect(evilComp).toBeDefined();
		expect(evilComp!.label).not.toContain("\x1b[");
		expect(evilComp!.label).not.toContain("\n");
		expect(evilComp!.label).not.toContain("\u202e");

		const remoteComp = completions.find((c) => c.label.includes("@gpu-1"));
		expect(remoteComp).toBeDefined();
		expect(remoteComp!.value).toBe("peek gpu-pane");
		const localComp = completions.find((c) => c.label.includes("local-pane"));
		expect(localComp?.value).toBe("peek local-pane");

		// Round 2 M1 & L1: rejects control/bidi/surrogate labels as completion values and avoids cross-colliding tokens
		const trickyReg = createPaneRegistry("block:self");
		trickyReg.addOwned({
			blockId: "block:01a2-dup001",
			label: "bad\x1b[31m\u202e\uD800lbl",
			placement: "split-right",
			createdAt: 1,
		});
		trickyReg.upsertWatched({
			blockId: "block:01a2-dup001",
			label: "clean-remote",
			host: "gpu-2",
			sessionId: "session:r2",
			createdAt: 2,
		});
		// Cross-collision: pane A's shortId ("worker") equals pane B's label ("worker")
		trickyReg.addOwned({
			blockId: "block:01a2-worker",
			label: "api-svc",
			placement: "split-right",
			createdAt: 3,
		});
		trickyReg.addOwned({
			blockId: "block:01a2-other9",
			label: "worker",
			placement: "split-right",
			createdAt: 4,
		});
		const trickyComps = getRexArgumentCompletions("peek ", trickyReg) ?? [];
		// Evil label with colliding shortId & blockId cannot produce a safe unambiguous token -> omitted safely
		expect(trickyComps.every((c) => !c.value.includes("\x1b") && !c.value.includes("\u202e") && !/[\uD800-\uDFFF]/.test(c.value))).toBe(true);
		expect(trickyComps.find((c) => c.label.includes("@gpu-2"))?.value).toBe("peek clean-remote");
		// Cross-colliding shortId "worker" falls back to unambiguous label "api-svc"
		expect(trickyComps.find((c) => c.label.includes("api-svc"))?.value).toBe("peek api-svc");
		expect(trickyComps.find((c) => c.label.includes("other9"))?.value).toBe("peek other9");

		// Round 3 L2: /rex unwatch validates completion candidates against ALL tracked panes (including owned)
		const unwatchReg = createPaneRegistry("block:self");
		unwatchReg.addOwned({
			blockId: "block:01a2-own888",
			label: "watch1",
			placement: "split-right",
			createdAt: 1,
		});
		unwatchReg.upsertWatched({
			blockId: "block:01a2-watch1",
			label: "logs-watcher",
			createdAt: 2,
		});
		const unwatchComps = getRexArgumentCompletions("unwatch ", unwatchReg) ?? [];
		expect(unwatchComps).toEqual([
			{ value: "unwatch logs-watcher", label: "logs-watcher [watch1]" },
		]);

		// Round 3 L1: surrogate-safe truncation in fallback output never leaves unpaired surrogates
		const emojiProc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture" && args[1] === "-b") {
					return { ok: true, stdout: `${"a".repeat(239)}🚀tail\n` };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const emojiRes = await runRexCommand("peek api-svc", {
			...baseDeps,
			rex: createRexClient({ processPort: emojiProc }),
			registry: trickyReg,
		});
		expect(/[\uD800-\uDFFF]/.test(emojiRes.message.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))).toBe(false);
	});

	test("/rex agents opens interactive overlay supporting focus, inline peek, refresh, blocked filter, and unmounted RPC fallback", async () => {
		const focused: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({ session_id: "session:s1", label: "main", windows: [{}] }),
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
									block_id: "block:01a2-blk111",
									label: "reviewer",
									creator_name: "com.superlogical.terminal",
									flavor: "shell",
									placement: "placed",
								},
								{
									block_id: "block:01a2-wrk222",
									label: "builder",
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
					if (payload.block_id === "block:01a2-blk111") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [{ state: "blocked", app: "omp", title: "Approve edit" }],
							}),
						};
					}
					if (payload.block_id === "block:01a2-wrk222") {
						return {
							ok: true,
							stdout: JSON.stringify({
								records: [{ state: "working", app: "omp", title: "Running tests" }],
							}),
						};
					}
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (args[0] === "capture" && args[1] === "-b") {
					return { ok: true, stdout: "peeked output from reviewer\n" };
				}
				if (args[0] === "block" && args[1] === "focus" && args[2]) {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
				return { ok: true, stdout: "{}" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:01a2-self00");
		const baseDeps = {
			rex,
			registry,
			config: DEFAULT_CONFIG,
			rexBlock: "block:01a2-self00",
			ownerPid: 42,
			watcherStatus: () => "idle" as const,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
		};

		// 1. Focus action from overlay focuses selected agent
		const focusRes = await runRexCommand("agents", {
			...baseDeps,
			openCustomOverlay: async (factory) => {
				let resolved: unknown;
				const comp = factory(
					{ requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) },
					undefined,
					(r) => {
						resolved = r;
					},
				);
				const view = comp.render(90).join("\n");
				expect(view).toContain("reviewer");
				expect(view).toContain("builder");
				comp.handleInput("\r");
				comp.dispose();
				return resolved as never;
			},
		});
		expect(focusRes.level).toBe("info");
		expect(focusRes.message).toContain("Focused Rex pane");
		expect(focused).toEqual(["block:01a2-blk111"]);

		// 2. Peek action ('p') chains into inline peek overlay without stealing focus
		let overlayStep = 0;
		let peekView = "";
		const peekRes = await runRexCommand("agents --blocked", {
			...baseDeps,
			openCustomOverlay: async (factory) => {
				overlayStep++;
				let resolved: unknown;
				const comp = factory(
					{ requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) },
					undefined,
					(r) => {
						resolved = r;
					},
				);
				if (overlayStep === 1) {
					// Started in --blocked mode: only reviewer visible; press 'p' to peek
					const view = comp.render(90).join("\n");
					expect(view).toContain("reviewer");
					expect(view).not.toContain("builder");
					comp.handleInput("p");
				} else {
					peekView = comp.render(90).join("\n");
					comp.handleInput("q");
				}
				comp.dispose();
				return resolved as never;
			},
		});
		expect(overlayStep).toBe(2);
		expect(peekView).toContain("peeked output from reviewer");
		expect(peekRes.level).toBe("info");
		expect(peekRes.message).toContain("Closed peek");
		expect(focused).toEqual(["block:01a2-blk111"]);

		// 3. Unmounted custom() (RPC stub) falls back to formatted Agent Radar text respecting --blocked
		const rpcRes = await runRexCommand("agents --blocked", {
			...baseDeps,
			openCustomOverlay: async () => undefined,
		});
		expect(rpcRes.level).toBe("warning");
		expect(rpcRes.message).toContain("reviewer");
		expect(rpcRes.message).not.toContain("builder");

		// 4. Round 3 M3: unmounted fallback surfaces failedProbes warning when probes fail
		const failProbeProc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "session" && args[1] === "inspect") {
					return { ok: true, stdout: JSON.stringify({ session_id: "session:s1", label: "main", windows: [{}] }) };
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
									block_id: "block:01a2-flk999",
									label: "flaky",
									creator_name: "com.superlogical.terminal",
									flavor: "shell",
									placement: "placed",
								},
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
		const failProbeRes = await runRexCommand("agents", {
			...baseDeps,
			rex: createRexClient({ processPort: failProbeProc }),
			openCustomOverlay: async () => undefined,
		});
		expect(failProbeRes.level).toBe("warning");
		expect(failProbeRes.message).toContain("1 pane probe failed.");
	});

	test("/rex layout browse overlay previews split trees, launches selection, falls back on unmounted custom(), and /rex layout save snapshots current window", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-layout-save-"));
		const subApi = path.join(dir, "services", "api");
		fs.mkdirSync(subApi, { recursive: true });
		try {
			const launchedLayouts: unknown[] = [];
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "session" && args[1] === "inspect") {
						return {
							ok: true,
							stdout: JSON.stringify({
								session_id: "session:s1",
								label: "work",
								active_window_id: "window:w1",
								windows: [
									{
										window_id: "window:w1",
										label: "Dev Stack",
										focused_block_id: "block:01a2-self00",
										layers: [
											{
												layer_id: "layer:t1",
												kind: "tiled",
												layout: {
													split: {
														direction: "horizontal",
														ratio: 0.4,
														before: { block_id: "block:01a2-self00" },
														after: {
															split: {
																direction: "vertical",
																ratio: 0.5,
																before: { block_id: "block:01a2-api111" },
																after: { block_id: "block:01a2-web222" },
															},
														},
													},
												},
												blocks: [
													{
														block_id: "block:01a2-self00",
														label: "omp",
														creator_name: "com.superlogical.terminal",
														flavor: "com.superlogical.terminal.shell",
													},
													{
														block_id: "block:01a2-api111",
														label: "api",
														creator_name: "com.superlogical.terminal",
														flavor: "com.superlogical.terminal.shell",
													},
													{
														block_id: "block:01a2-web222",
														label: "docs",
														creator_name: "com.superlogical.browser",
														flavor: "browser",
													},
												],
											},
										],
									},
								],
							}),
						};
					}
					if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
						if (args[3] === "block:01a2-api111") {
							return { ok: true, stdout: JSON.stringify({ foreground: { pid: 10, name: "bun", cwd: subApi } }) };
						}
						return { ok: true, stdout: JSON.stringify({ foreground: { pid: 11, name: "omp", cwd: dir } }) };
					}
					if (args[0] === "api" && args[1] === "call" && args[2] === "session.new_window") {
						launchedLayouts.push(JSON.parse(args[3] ?? "{}"));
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
			const rex = createRexClient({ processPort: proc });
			const registry = createPaneRegistry("block:01a2-self00");
			const baseDeps = {
				rex,
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:01a2-self00",
				ownerPid: 42,
				cwd: dir,
				watcherStatus: () => "idle" as const,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			};

			// 1. /rex layout save creates .omp/omp-rex.json, prunes non-terminal browser with warning, normalizes relative cwd
			const saveRes = await runRexCommand('layout save dev --description "Dev stack layout"', baseDeps);
			expect(saveRes.level).toBe("warning");
			expect(saveRes.message).toContain('Saved layout preset "dev" (2 panes)');
			expect(saveRes.message).toContain("services/api");
			expect(saveRes.message).toContain("Skipped 1 non-terminal block");

			const loaded = loadProjectPresets(dir);
			expect(loaded.ok && loaded.found).toBe(true);
			if (loaded.ok) {
				expect(loaded.presets).toHaveLength(1);
				expect(loaded.presets[0]?.description).toBe("Dev stack layout");
				expect(loaded.presets[0]?.windowLabel).toBe("Dev Stack");
			}

			// 2. Duplicate save without --force warns; with --force updates
			const dupRes = await runRexCommand("layout save dev", baseDeps);
			expect(dupRes.level).toBe("warning");
			expect(dupRes.message).toContain("--force");

			const forceRes = await runRexCommand("layout save dev --force", baseDeps);
			expect(forceRes.message).toContain('Updated layout preset "dev"');

			// 3. Bare /rex layout opens interactive overlay with split-tree preview and launches on Enter
			let layoutOverlayText = "";
			const launchRes = await runRexCommand("layout", {
				...baseDeps,
				openCustomOverlay: async (factory) => {
					let resolved: unknown;
					const comp = factory(
						{ requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) },
						undefined,
						(r) => {
							resolved = r;
						},
					);
					layoutOverlayText = comp.render(90).join("\n");
					comp.handleInput("\r");
					comp.dispose();
					return resolved as never;
				},
			});
			expect(layoutOverlayText).toContain("split horizontal (40% / 60%)");
			expect(layoutOverlayText).toContain("services/api");
			expect(launchRes.level).toBe("info");
			expect(launchedLayouts).toHaveLength(1);

			// 4. Unmounted custom() without select falls back to formatted preset list
			const rpcLayout = await runRexCommand("layout", {
				...baseDeps,
				openCustomOverlay: async () => undefined,
			});
			expect(rpcLayout.level).toBe("info");
			expect(rpcLayout.message).toContain("dev");

			// 5. Outside Rex rejects /rex layout save
			const outsideSave = await runRexCommand("layout save other", { ...baseDeps, rexBlock: null });
			expect(outsideSave.level).toBe("warning");
			expect(outsideSave.message).toContain("REX_BLOCK unset");

			// 6. M3: remote pane with colliding blockId never leaks its cwd into local snapshot, and live cwd wins over stale tracked cwd
			const freshSub = path.join(dir, "fresh-dir");
			fs.mkdirSync(freshSub, { recursive: true });
			const collisionReg = createPaneRegistry("block:01a2-self00");
			collisionReg.upsertWatched({
				blockId: "block:01a2-api111",
				label: "remote-api",
				host: "gpu-remote",
				sessionId: "session:remote",
				cwd: "/remote/secret/path",
				createdAt: 1,
			});
			const liveProc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "session" && args[1] === "inspect") {
						return {
							ok: true,
							stdout: JSON.stringify({
								session_id: "session:s1",
								label: "work",
								windows: [
									{
										window_id: "window:w1",
										label: "Window 123456",
										layers: [
											{
												kind: "tiled",
												layout: {
													split: {
														direction: "horizontal",
														ratio: 0.5,
														before: { block_id: "block:01a2-self00" },
														after: { block_id: "block:01a2-api111" },
													},
												},
												blocks: [
													{
														block_id: "block:01a2-self00",
														label: "omp",
														creator_name: "com.superlogical.terminal",
														flavor: "com.superlogical.terminal.shell",
													},
													{
														block_id: "block:01a2-api111",
														label: "api",
														creator_name: "com.superlogical.terminal",
														flavor: "com.superlogical.terminal.shell",
													},
												],
											},
										],
									},
								],
							}),
						};
					}
					if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
						if (args[3] === "block:01a2-api111") {
							return { ok: true, stdout: JSON.stringify({ foreground: { pid: 10, name: "bun", cwd: freshSub } }) };
						}
						return { ok: false, error: "probe_failed" };
					}
					return { ok: true, stdout: "{}" };
				},
			});
			const liveRes = await runRexCommand("layout save scoped", {
				...baseDeps,
				rex: createRexClient({ processPort: liveProc }),
				registry: collisionReg,
			});
			expect(liveRes.level).toBe("info");
			expect(liveRes.message).toContain("fresh-dir");
			expect(liveRes.message).not.toContain("/remote/secret/path");

			// 7. M4: refuses to snapshot when current rexBlock is not in any window of inspected session
			const unrelatedRes = await runRexCommand("layout save wrong", {
				...baseDeps,
				rexBlock: "block:01a2-other9",
			});
			expect(unrelatedRes.level).toBe("error");
			expect(unrelatedRes.message).toContain("refusing to snapshot an unrelated window");

			// 8. M5: rejects oversized (>16 panes) window BEFORE probing any block process
			let probesOnOversized = 0;
			const bigBlocks = Array.from({ length: 18 }, (_, i) => ({
				block_id: `block:01a2-big${String(i).padStart(3, "0")}`,
				label: `p${i}`,
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
			}));
			// Build balanced binary tree of 18 leaves (depth 6 <= 8, panes 18 > 16)
			const buildTree = (items: typeof bigBlocks): unknown => {
				if (items.length === 1) return { block_id: items[0]!.block_id };
				const mid = Math.floor(items.length / 2);
				return {
					split: {
						direction: "horizontal",
						ratio: 0.5,
						before: buildTree(items.slice(0, mid)),
						after: buildTree(items.slice(mid)),
					},
				};
			};
			const bigProc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "session" && args[1] === "inspect") {
						return {
							ok: true,
							stdout: JSON.stringify({
								session_id: "session:s1",
								label: "big",
								windows: [
									{
										window_id: "window:w1",
										label: "Big",
										layers: [{ kind: "tiled", layout: buildTree(bigBlocks), blocks: bigBlocks }],
									},
								],
							}),
						};
					}
					if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
						probesOnOversized++;
					}
					return { ok: true, stdout: "{}" };
				},
			});
			const bigRes = await runRexCommand("layout save too-big", {
				...baseDeps,
				rex: createRexClient({ processPort: bigProc }),
				rexBlock: bigBlocks[0]!.block_id,
			});
			expect(bigRes.level).toBe("error");
			expect(bigRes.message).toContain("16 panes");
			expect(probesOnOversized).toBe(0);

			// 9. M8, L1, L2: literal quotes in preset names round-trip; missing/empty/unquoted flag-like descriptions rejected; quote-aware completions
			const quotedNameRes = await runRexCommand('layout save a"b"', baseDeps);
			expect(quotedNameRes.message).toContain('Saved layout preset "a\\"b\\""');
			expect(getRexArgumentCompletions("layout save a", undefined, undefined, dir)).toEqual([
				{ value: 'layout save a"b"', label: 'a"b"' },
			]);

			const missingDesc = await runRexCommand("layout save dev --description --force", baseDeps);
			expect(missingDesc.level).toBe("warning");
			expect(missingDesc.message).toContain("Missing value for --description");

			const emptyDesc = await runRexCommand("layout save dev --description=", baseDeps);
			expect(emptyDesc.level).toBe("warning");
			expect(emptyDesc.message).toContain("Empty value for --description");

			// Quote-aware completions: inside quoted description -> null; after quoted description -> preset names!
			expect(getRexArgumentCompletions('layout save --description "Dev stack', undefined, undefined, dir)).toBeNull();
			expect(
				getRexArgumentCompletions('layout save --description "Dev stack" ', undefined, undefined, dir)?.map(
					(c) => c.label,
				),
			).toContain("dev");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("/rex worktrees supports interactive overlay, unmounted fallback, protected rm/--force, prune, and completions", async () => {
		const { execFileSync } = await import("node:child_process");
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cmd-wt-repo-"));
		const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cmd-wt-home-"));
		try {
			execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
			fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
			execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

			const { createDefaultGitProcessPort, createWorkerWorktree } = await import("../src/rex-worktrees.ts");
			const git = createDefaultGitProcessPort();
			const env: NodeJS.ProcessEnv = {};

			const wtClean = await createWorkerWorktree(git, { sourceCwd: repo, worktree: "clean-one", homeDir, env });
			expect(wtClean.ok).toBe(true);
			const wtDirty = await createWorkerWorktree(git, { sourceCwd: repo, worktree: "dirty-one", homeDir, env });
			expect(wtDirty.ok).toBe(true);
			if (!wtClean.ok || !wtDirty.ok) return;
			fs.writeFileSync(path.join(wtDirty.worktree.path, "wip.txt"), "changes\n");

			const focused: string[] = [];
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					if (args[0] === "block" && args[1] === "focus" && args[2]) {
						focused.push(args[2]);
						return { ok: true, stdout: "" };
					}
					return { ok: true, stdout: "{}" };
				},
			});
			const rex = createRexClient({ processPort: proc });
			const registry = createPaneRegistry("block:self");
			registry.addOwned({
				blockId: "block:01a2-wtpane",
				label: "dirty-worker",
				placement: "split-right",
				workerMode: "interactive",
				cwd: wtDirty.worktree.path,
				worktree: {
					path: wtDirty.worktree.path,
					branch: wtDirty.worktree.branch,
					repoRoot: wtDirty.worktree.repoRoot,
				},
				createdAt: 1,
			});

			// Completions offer ls/rm/prune and tracked worktree slug + --force
			expect(getRexArgumentCompletions("worktrees ", registry)?.map((c) => c.label)).toEqual([
				"ls",
				"rm",
				"prune",
			]);
			const rmComps = getRexArgumentCompletions("worktrees rm ", registry) ?? [];
			expect(rmComps.map((c) => c.value)).toContain("worktrees rm --force");
			expect(rmComps.map((c) => c.value)).toContain("worktrees rm dirty-one");

			const baseDeps = {
				rex,
				registry,
				config: DEFAULT_CONFIG,
				rexBlock: "block:self",
				ownerPid: 42,
				cwd: repo,
				git,
				env,
				homeDir,
				watcherStatus: () => "idle" as const,
				resolveSessionId: async () => "session:s1",
				onRegistryChanged: () => {},
			};

			// 1. Unmounted custom() falls back to formatted list
			const rpcList = await runRexCommand("worktrees", {
				...baseDeps,
				openCustomOverlay: async () => undefined,
			});
			expect(rpcList.level).toBe("info");
			expect(rpcList.message).toContain("clean-one");
			expect(rpcList.message).toContain("dirty-one");

			// 2. Interactive overlay: press 'x' on clean-one removes it safely
			const overlayRm = await runRexCommand("worktrees ls", {
				...baseDeps,
				openCustomOverlay: async (factory) => {
					let resolved: unknown;
					const comp = factory(
						{ requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) },
						undefined,
						(r) => {
							resolved = r;
						},
					);
					const view = comp.render(90).join("\n");
					expect(view).toContain("clean-one");
					// Navigate to clean-one if not first
					if (!comp.render(90).some((l) => l.includes("▸") && l.includes("clean-one"))) {
						comp.handleInput("j");
					}
					comp.handleInput("x");
					comp.dispose();
					return resolved as never;
				},
			});
			expect(overlayRm.level).toBe("info");
			expect(overlayRm.message).toContain("Removed managed worktree clean-one");
			expect(fs.existsSync(wtClean.worktree.path)).toBe(false);

			// 3. Interactive overlay: Enter focuses active pane in dirty-one
			const overlayFocus = await runRexCommand("worktrees", {
				...baseDeps,
				openCustomOverlay: async (factory) => {
					let resolved: unknown;
					const comp = factory(
						{ requestRender: () => {}, size: () => ({ columns: 90, rows: 20 }) },
						undefined,
						(r) => {
							resolved = r;
						},
					);
					comp.handleInput("\r");
					comp.dispose();
					return resolved as never;
				},
			});
			expect(overlayFocus.level).toBe("info");
			expect(focused).toEqual(["block:01a2-wtpane"]);

			// 4. /rex worktrees rm requires exact match (rejects prefix) and refuses protected dirty-one without --force
			const prefixMiss = await runRexCommand("worktrees rm dirty", baseDeps);
			expect(prefixMiss.level).toBe("error");
			expect(prefixMiss.message).toContain("exact name");

			const refused = await runRexCommand("worktrees rm dirty-one", baseDeps);
			expect(refused.level).toBe("warning");
			expect(refused.message).toContain("--force");

			// 5. /rex worktrees prune keeps dirty-one protected
			const pruned = await runRexCommand("worktrees prune", baseDeps);
			expect(pruned.level).toBe("info");
			expect(pruned.message).toContain("Kept 1 protected worktree");
			expect(pruned.message).toContain("dirty-one");

			const forced = await runRexCommand("worktrees rm dirty-one --force", baseDeps);
			expect(forced.level).toBe("info");
			expect(forced.message).toContain("Removed managed worktree dirty-one");
			expect(fs.existsSync(wtDirty.worktree.path)).toBe(false);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(homeDir, { recursive: true, force: true });
		}
	});
});
