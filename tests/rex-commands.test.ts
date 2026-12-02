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
			"watch",
			"unwatch",
			"clean",
			"rule",
		]);

		const agentsFlags = getRexArgumentCompletions("agents ");
		expect(agentsFlags).toEqual([
			{ value: "agents --all", label: "--all" },
			{ value: "agents --blocked", label: "--blocked" },
			{ value: "agents --self", label: "--self" },
		]);

		const agentsAfterAll = getRexArgumentCompletions("agents --all ");
		expect(agentsAfterAll).toEqual([
			{ value: "agents --all --blocked", label: "--blocked" },
			{ value: "agents --all --self", label: "--self" },
		]);

		const agentsPartial = getRexArgumentCompletions("agents --all --b");
		expect(agentsPartial).toEqual([{ value: "agents --all --blocked", label: "--blocked" }]);

		expect(getRexArgumentCompletions("agents --all --blocked --self ")).toBeNull();

		const focusAll = getRexArgumentCompletions("focus ", reg);
		expect(focusAll).toEqual([
			{ value: "focus own111", label: "dev [own111]" },
			{ value: "focus sib111", label: "tests [sib111]" },
		]);

		const focusByLabel = getRexArgumentCompletions("focus de", reg);
		expect(focusByLabel).toEqual([{ value: "focus own111", label: "dev [own111]" }]);

		const focusByShortId = getRexArgumentCompletions("focus sib", reg);
		expect(focusByShortId).toEqual([{ value: "focus sib111", label: "tests [sib111]" }]);

		expect(getRexArgumentCompletions("focus own111 ", reg)).toBeNull();
		expect(getRexArgumentCompletions("focus ")).toBeNull();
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
				'Unknown /rex agents option "--bogus". Usage: /rex agents [--all] [--blocked] [--self]',
		});
		const badPositional = await runRexCommand("agents extra", baseDeps);
		expect(badPositional).toEqual({
			level: "error",
			message:
				'Unknown /rex agents option "extra". Usage: /rex agents [--all] [--blocked] [--self]',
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
