import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOmpRexTestHandle, type OmpExtensionApi } from "../extensions/index.ts";
import { DEFAULT_CONFIG, type OmpRexConfig } from "../src/config.ts";
import { createProcessLedger, type ProcessLedger } from "../src/process-ledger.ts";
import type { ProcessExecResult } from "../src/rex.ts";
import {
	createMemoryHostAdapter,
	createMemoryRexProcessAdapter,
	createMemoryTerminalAdapter,
} from "./adapters.ts";

const SESSION_A = "01a165a8-7467-71cb-b28d-0704b3a35a64";
const SESSION_B = "01a165a8-7467-71cb-b28d-0704b3a35a65";
const DEFAULT_FILE = "/home/u/.omp/agent/sessions/s.jsonl";

function makeHarness(
	overrides: {
		ledger?: ProcessLedger;
		token?: string;
		launchEnv?: NodeJS.ProcessEnv;
		argv?: string[];
		config?: Partial<OmpRexConfig>;
		configWarning?: string;
		fileExists?: (p: string) => boolean;
		existingFiles?: Iterable<string>;
		tty?: boolean;
		allowWrite?: boolean;
		rexBlock?: string;
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		uid?: number;
		execRex?: (
			bin: string,
			args: readonly string[],
			timeoutMs: number,
		) => Promise<ProcessExecResult> | ProcessExecResult;
	} = {},
) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, any>();
	const notifications: Array<{ msg: string; level?: string }> = [];

	const pi: OmpExtensionApi = {
		on(event, fn) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
	};

	const launchEnv: NodeJS.ProcessEnv = { ...overrides.launchEnv };
	if (overrides.token !== undefined) launchEnv.OSC7577_TOKEN = overrides.token;
	const ledger =
		overrides.ledger ??
		createProcessLedger({
			env: launchEnv,
			cwd: "/work/repo",
			execPath: "/usr/local/bin/omp",
			argv: ["bun", "/$bunfs/root/omp-darwin-arm64", ...(overrides.argv ?? [])],
		});

	const hostEnv: NodeJS.ProcessEnv = { ...overrides.env };
	if (overrides.rexBlock !== undefined) hostEnv.REX_BLOCK = overrides.rexBlock;

	const host = createMemoryHostAdapter({
		platform: overrides.platform ?? "darwin",
		pid: 4242,
		uid: overrides.uid ?? 501,
		nowMs: 1_795_543_200_000,
		env: hostEnv,
		existingFiles: overrides.existingFiles ?? [DEFAULT_FILE],
		fileExists: overrides.fileExists,
	});
	const terminal = createMemoryTerminalAdapter({
		tty: overrides.tty ?? true,
		allowWrite: overrides.allowWrite ?? true,
	});
	const rexProcess = createMemoryRexProcessAdapter({
		exec:
			overrides.execRex ??
			((_bin, args) => {
				if (args[0] === "config") {
					return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				}
				return { ok: true, stdout: JSON.stringify({ records: [] }) };
			}),
	});

	const handle = createOmpRexTestHandle({
		ledger,
		config: { ...DEFAULT_CONFIG, ...overrides.config },
		configWarning: overrides.configWarning,
		host,
		terminal,
		rexProcess,
	});
	handle.extension(pi);

	const makeCtx = (
		opts: { hasUI?: boolean; cwd?: string; sessionId?: string; sessionFile?: string } = {},
	) => ({
		hasUI: opts.hasUI ?? true,
		cwd: opts.cwd ?? "/work/repo",
		sessionManager: {
			getSessionId: () => (opts.sessionId !== undefined ? opts.sessionId : SESSION_A),
			getSessionFile: () => (opts.sessionFile !== undefined ? opts.sessionFile : DEFAULT_FILE),
		},
		ui: {
			notify(msg: string, level?: string) {
				notifications.push({ msg, level });
			},
		},
	});

	async function emit(event: string, payload: any, ctx: any) {
		const list = handlers.get(event) ?? [];
		let last: any;
		for (const fn of list) last = await fn(payload, ctx);
		return last;
	}

	async function runRex(rawArgs: string, ctx = makeCtx()) {
		await commands.get("rex").handler(rawArgs, ctx);
		return notifications.at(-1)!;
	}

	return {
		handle,
		settle: handle.settle,
		host,
		terminal,
		rexProcess,
		writes: terminal.writes,
		notifications,
		commands,
		emit,
		runRex,
		makeCtx,
		handlers,
	};
}

describe("omp-rex extension lifecycle", () => {
	test("defers OSC 7577 report until session file exists on disk, then emits on agent_end", async () => {
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			existingFiles: [],
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", { type: "session_start" }, ctx);
		expect(h.writes).toHaveLength(0);
		expect((await h.runRex("status", ctx)).msg).toContain(
			"Last report: none (deferred_until_session_on_disk)",
		);

		h.host.addFile(DEFAULT_FILE);
		await h.emit("agent_end", { type: "agent_end" }, ctx);
		expect(h.writes).toHaveLength(1);
		expect(h.writes[0]).toStartWith("\x1b]7577;pid=4242:time=1795543200:argv=");
		expect((await h.runRex("status", ctx)).msg).toContain(`Last report: omp --resume ${SESSION_A}`);
	});

	test("never registers session_shutdown handler and never clears on shutdown", () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234" });
		expect(h.handlers.has("session_shutdown")).toBe(false);
	});

	test("emits clear=1 when switching from a reported session to an ephemeral or invalid session", async () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234" });
		await h.emit("session_start", { type: "session_start" }, h.makeCtx());
		expect(h.writes).toHaveLength(1);

		await h.emit("session_switch", { type: "session_switch" }, h.makeCtx({ sessionFile: "" }));
		expect(h.writes).toHaveLength(2);
		expect(h.writes[1]).toContain(":clear=1:");
		expect((await h.runRex("status")).msg).toContain("Last report: none (ephemeral_session)");

		// Re-report then transition to invalid UUID -> clears again.
		await h.emit("session_switch", { type: "session_switch" }, h.makeCtx());
		expect(h.writes).toHaveLength(3);
		await h.emit(
			"session_switch",
			{ type: "session_switch" },
			h.makeCtx({ sessionId: "not-a-uuid" }),
		);
		expect(h.writes).toHaveLength(4);
		expect(h.writes[3]).toContain(":clear=1:");
		expect((await h.runRex("status")).msg).toContain("Last report: none (invalid_session_id)");
	});

	test("preserves live report state across module re-evaluation so clear=1 still fires while config refreshes", async () => {
		const sharedLedger = createProcessLedger({
			env: { OSC7577_TOKEN: "dummy-token-replace-me-1234" },
			cwd: "/work/repo",
			execPath: "/usr/local/bin/omp",
			argv: ["bun", "/$bunfs/root/omp-darwin-arm64"],
		});

		const beforeReEval = makeHarness({ ledger: sharedLedger, config: { resumeMode: "resume" } });
		await beforeReEval.emit("session_start", {}, beforeReEval.makeCtx());
		expect(beforeReEval.writes).toHaveLength(1);

		// Simulate module re-evaluation with updated config sharing the same Process Ledger.
		const afterReEval = makeHarness({ ledger: sharedLedger, config: { resumeMode: "restore" } });
		expect((await afterReEval.runRex("status")).msg).toContain("resumeMode=restore");
		expect((await afterReEval.runRex("status")).msg).toContain(
			`Last report: omp --resume ${SESSION_A}`,
		);

		// Switching to an ephemeral session after module re-evaluation still emits clear=1.
		await afterReEval.emit("session_switch", {}, afterReEval.makeCtx({ sessionFile: "" }));
		expect(afterReEval.writes).toHaveLength(1);
		expect(afterReEval.writes[0]).toContain(":clear=1:");
	});

	test("binds both a UI and a non-UI session to the same extension instance without cross-contamination", async () => {
		let resolveRule!: (val: ProcessExecResult) => void;
		const rulePromise = new Promise<ProcessExecResult>((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			rexBlock: "blk_shared",
			execRex: (_bin, args) =>
				args[0] === "config" ? rulePromise : { ok: true, stdout: '{"records":[]}' },
		});

		// Bind a second OmpExtensionApi (representing a subagent / non-UI session) to the same extension function.
		const subHandlers = new Map<string, Array<(...args: any[]) => any>>();
		const subPi: OmpExtensionApi = {
			on(event, fn) {
				const list = subHandlers.get(event) ?? [];
				list.push(fn);
				subHandlers.set(event, list);
			},
			registerCommand() {},
		};
		h.handle.extension(subPi);

		async function emitSub(event: string, payload: any, ctx: any) {
			const list = subHandlers.get(event) ?? [];
			let last: any;
			for (const fn of list) last = await fn(payload, ctx);
			return last;
		}

		const uiCtx = h.makeCtx({ hasUI: true, sessionId: SESSION_A });
		const subCtx = h.makeCtx({ hasUI: false, sessionId: SESSION_B, sessionFile: "" });

		// Start UI session report (in-flight awaiting Rex rule query), then fire non-UI session events.
		const uiStart = h.emit("session_start", {}, uiCtx);
		await emitSub("session_start", {}, subCtx);
		await emitSub("session_switch", {}, subCtx);
		await emitSub("agent_end", {}, subCtx);
		expect(await emitSub("before_agent_start", { systemPrompt: ["sub"] }, subCtx)).toBeUndefined();

		// Completing the rule query must still emit the UI session's report.
		resolveRule({ ok: true, stdout: JSON.stringify({ resume_rules: [] }) });
		await uiStart;
		expect(h.writes).toHaveLength(1);
		expect((await h.runRex("status", uiCtx)).msg).toContain(`Last report: omp --resume ${SESSION_A}`);

		// Subsequent non-UI session events must not emit clear=1 or clobber UI report state.
		await emitSub("session_switch", {}, subCtx);
		await emitSub("agent_start", {}, subCtx);
		expect(h.writes).toHaveLength(1);
		const status = (await h.runRex("status", uiCtx)).msg;
		expect(status).toContain(`Last report: omp --resume ${SESSION_A}`);
		expect(status).not.toContain("Last skip:");

		// UI session still receives Rex Session Context while non-UI session does not.
		const uiPrompt = await h.emit("before_agent_start", { systemPrompt: ["ui"] }, uiCtx);
		expect(uiPrompt.systemPrompt).toHaveLength(2);
		expect(uiPrompt.systemPrompt[1]).toContain("REX_BLOCK=blk_shared");
		expect(await emitSub("before_agent_start", { systemPrompt: ["sub"] }, subCtx)).toBeUndefined();
	});

	test("ignores subagent / non-UI sessions completely and respects sessionContext=false", async () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234", rexBlock: "blk_1" });
		const ctx = h.makeCtx({ hasUI: false });
		await h.emit("session_start", { type: "session_start" }, ctx);
		const res = await h.emit("before_agent_start", { systemPrompt: ["base"] }, ctx);
		expect(h.writes).toHaveLength(0);
		expect(res).toBeUndefined();

		const noCtxH = makeHarness({ rexBlock: "blk_1", config: { sessionContext: false } });
		expect(
			await noCtxH.emit("before_agent_start", { systemPrompt: ["base"] }, noCtxH.makeCtx()),
		).toBeUndefined();
	});

	test("gates Rex context injection using arity-aware --no-tools detection (fixes --model --no-tools)", async () => {
		const noToolsH = makeHarness({ argv: ["--no-tools"], rexBlock: "blk_1" });
		expect(
			await noToolsH.emit("before_agent_start", { systemPrompt: ["base"] }, noToolsH.makeCtx()),
		).toBeUndefined();

		// --no-tools consumed as value of --model must NOT suppress Rex Session Context.
		const modelValH = makeHarness({ argv: ["--model", "--no-tools"], rexBlock: "blk_1" });
		const injected = await modelValH.emit(
			"before_agent_start",
			{ systemPrompt: ["base"] },
			modelValH.makeCtx(),
		);
		expect(injected.systemPrompt).toHaveLength(2);
		expect(injected.systemPrompt[1]).toContain("REX_BLOCK=blk_1");
	});

	test("shows one-time untrusted warning deterministically via settle() without setTimeout", async () => {
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			rexBlock: "blk_1",
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				}
				return {
					ok: true,
					stdout: JSON.stringify({
						records: [
							{ owner: { pid: 4242 }, chosen: true, trusted: false, untrusted_reason: "no_rule" },
						],
					}),
				};
			},
		});
		const ctx = h.makeCtx();
		await h.emit("session_start", { type: "session_start" }, ctx);
		await h.settle();
		expect(h.notifications.some((n) => n.msg.includes("no_rule"))).toBe(true);
	});

	test("retries trust verification after empty query, error, thrown rejection, or missing notify and latches once delivered", async () => {
		let recordCalls = 0;
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			rexBlock: "blk_1",
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				}
				recordCalls++;
				if (recordCalls === 1) return { ok: true, stdout: JSON.stringify({ records: [] }) };
				if (recordCalls === 2) return { ok: false, error: "rex_timeout" };
				if (recordCalls === 3) return Promise.reject(new Error("transient_ipc_failure"));
				return {
					ok: true,
					stdout: JSON.stringify({
						records: [
							{ owner: { pid: 4242 }, chosen: false, trusted: true, rule: "other" },
							{ owner: { pid: 4242 }, chosen: true, trusted: false, untrusted_reason: "no_rule" },
						],
					}),
				};
			},
		});
		const ctx = h.makeCtx();
		const ctxWithoutNotify = { ...h.makeCtx(), ui: undefined };

		// 1: empty records -> retries.
		await h.emit("session_start", {}, ctx);
		await h.settle();
		expect(h.notifications).toHaveLength(0);

		// 2: rex error result -> retries.
		await h.emit("session_switch", {}, ctx);
		await h.settle();
		expect(h.notifications).toHaveLength(0);

		// 3: thrown rejection caught by .catch() -> retries.
		await h.emit("session_switch", {}, ctx);
		await h.settle();
		expect(h.notifications).toHaveLength(0);

		// 4: untrusted record with no notify callback -> does not latch, retries later.
		await h.emit("session_switch", {}, ctxWithoutNotify);
		await h.settle();
		expect(h.notifications).toHaveLength(0);

		// 5: untrusted record with notify callback -> delivers warning and latches.
		await h.emit("session_switch", {}, ctx);
		await h.settle();
		expect(h.notifications).toHaveLength(1);
		expect(h.notifications[0].msg).toContain("no_rule");

		// Once latched, subsequent reports do not re-query.
		await h.emit("session_switch", {}, ctx);
		await h.settle();
		expect(recordCalls).toBe(5);
	});

	test("latches trust verification when Rex reports a trusted record so it is not re-queried", async () => {
		let recordCalls = 0;
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			rexBlock: "blk_1",
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				}
				recordCalls++;
				return {
					ok: true,
					stdout: JSON.stringify({
						records: [{ owner: { pid: 4242 }, chosen: true, trusted: true, rule: "omp" }],
					}),
				};
			},
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", {}, ctx);
		await h.settle();
		expect(recordCalls).toBe(1);
		expect(h.notifications).toHaveLength(0);

		await h.emit("session_switch", {}, ctx);
		await h.settle();
		expect(recordCalls).toBe(1);
		expect(h.notifications).toHaveLength(0);
	});

	test("emits clear=1 when a refreshed rule now refuses a previously reported launch flag", async () => {
		let refuseYolo = false;
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			argv: ["--yolo"],
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					return {
						ok: true,
						stdout: JSON.stringify({
							resume_rules: [
								{
									name: "omp",
									rule: {
										command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
										flags: { "--yolo": refuseYolo ? "refuse" : "keep" },
									},
								},
							],
						}),
					};
				}
				return { ok: true, stdout: '{"records":[]}' };
			},
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", {}, ctx);
		expect(h.writes).toHaveLength(1);
		expect(h.writes[0]).not.toContain(":clear=1:");

		refuseYolo = true;
		expect(await h.runRex("report", ctx)).toEqual({
			msg: "Skipped: rex_rule_refuses_flag:--yolo",
			level: "warning",
		});
		expect(h.writes).toHaveLength(2);
		expect(h.writes[1]).toContain(":clear=1:");
		expect((await h.runRex("status", ctx)).msg).toContain(
			"Last report: none (rex_rule_refuses_flag:--yolo)",
		);
	});

	test("leaves hasReported true when clear=1 write fails so a later clear still fires", async () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234" });
		await h.emit("session_start", {}, h.makeCtx());
		expect(h.writes).toHaveLength(1);

		// Simulate terminal write failure during clear attempt on switch to ephemeral session.
		h.terminal.setAllowWrite(false);
		await h.emit("session_switch", {}, h.makeCtx({ sessionFile: "" }));
		expect(h.writes).toHaveLength(1);
		const statusAfterFailedClear = (await h.runRex("status")).msg;
		expect(statusAfterFailedClear).toContain(`Last report: omp --resume ${SESSION_A}`);
		expect(statusAfterFailedClear).toContain("Last skip: ephemeral_session");

		// Once terminal writes recover, switching to ephemeral emits clear=1 because hasReported stayed true.
		h.terminal.setAllowWrite(true);
		await h.emit("session_switch", {}, h.makeCtx({ sessionFile: "" }));
		expect(h.writes).toHaveLength(2);
		expect(h.writes[1]).toContain(":clear=1:");
		expect((await h.runRex("status")).msg).toContain("Last report: none (ephemeral_session)");
	});

	test("renders 'Skipped: superseded' when /rex report is superseded by a newer session switch", async () => {
		let resolveManualRule!: (val: ProcessExecResult) => void;
		const manualRulePromise = new Promise<ProcessExecResult>((r) => {
			resolveManualRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			execRex: (_bin, args) =>
				args[0] === "config" ? manualRulePromise : { ok: true, stdout: '{"records":[]}' },
		});

		const manualReport = h.runRex("report", h.makeCtx({ sessionId: SESSION_A }));
		const newerSwitch = h.emit("session_switch", {}, h.makeCtx({ sessionId: SESSION_B }));
		resolveManualRule({ ok: true, stdout: JSON.stringify({ resume_rules: [] }) });

		const manualNotification = await manualReport;
		await newerSwitch;
		expect(manualNotification).toEqual({ msg: "Skipped: superseded", level: "warning" });
		expect(h.writes).toHaveLength(1);
		expect((await h.runRex("status")).msg).toContain(`Last report: omp --resume ${SESSION_B}`);
	});

	test("drops stale session_start report when session_switch to ephemeral occurs during async rule fetch", async () => {
		let resolveRule!: (val: ProcessExecResult) => void;
		const rulePromise = new Promise<ProcessExecResult>((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			execRex: (_bin, args) =>
				args[0] === "config" ? rulePromise : { ok: true, stdout: '{"records":[]}' },
		});

		const startPromise = h.emit("session_start", {}, h.makeCtx());
		await h.emit("session_switch", {}, h.makeCtx({ sessionFile: "" }));
		resolveRule({ ok: true, stdout: JSON.stringify({ resume_rules: [] }) });
		await startPromise;

		expect(h.writes).toHaveLength(0);
		expect((await h.runRex("status")).msg).toContain("Last report: none (ephemeral_session)");
	});

	test("deduplicates concurrent rule fetch and only writes latest session on overlapping session_start + session_switch", async () => {
		let ruleCalls = 0;
		let resolveRule!: (val: ProcessExecResult) => void;
		const rulePromise = new Promise<ProcessExecResult>((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					ruleCalls++;
					return rulePromise;
				}
				return { ok: true, stdout: '{"records":[]}' };
			},
		});

		const pA = h.emit("session_start", {}, h.makeCtx({ sessionId: SESSION_A }));
		const pB = h.emit("session_switch", {}, h.makeCtx({ sessionId: SESSION_B }));
		resolveRule({ ok: true, stdout: JSON.stringify({ resume_rules: [] }) });
		await Promise.all([pA, pB]);

		expect(ruleCalls).toBe(1);
		expect(h.writes).toHaveLength(1);
		expect((await h.runRex("status")).msg).toContain(`Last report: omp --resume ${SESSION_B}`);
	});

	test("deduplicates concurrent agent_start + agent_end deferred flushes on fast turns", async () => {
		let ruleCalls = 0;
		let resolveRule!: (val: ProcessExecResult) => void;
		const rulePromise = new Promise<ProcessExecResult>((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			existingFiles: [],
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					ruleCalls++;
					return rulePromise;
				}
				return { ok: true, stdout: '{"records":[]}' };
			},
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", {}, ctx);
		h.host.addFile(DEFAULT_FILE);

		const pStart = h.emit("agent_start", {}, ctx);
		const pEnd = h.emit("agent_end", {}, ctx);
		resolveRule({ ok: true, stdout: JSON.stringify({ resume_rules: [] }) });
		await Promise.all([pStart, pEnd]);

		expect(ruleCalls).toBe(1);
		expect(h.writes).toHaveLength(1);
	});

	test("emits clear=1 when switching from reported Session A to unpersisted Session B", async () => {
		const fileA = "/home/u/.omp/agent/sessions/a.jsonl";
		const fileB = "/home/u/.omp/agent/sessions/b.jsonl";
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			existingFiles: [fileA],
		});

		await h.emit("session_start", {}, h.makeCtx({ sessionId: SESSION_A, sessionFile: fileA }));
		expect(h.writes).toHaveLength(1);

		const ctxB = h.makeCtx({ sessionId: SESSION_B, sessionFile: fileB });
		await h.emit("session_switch", {}, ctxB);
		expect(h.writes).toHaveLength(2);
		expect(h.writes[1]).toContain(":clear=1:");

		expect((await h.runRex("status", ctxB)).msg).toContain(
			"Last report: none (deferred_until_session_on_disk)",
		);
	});

	test("emits clear=1 when sequence exceeds 2048B after an earlier report", async () => {
		const sharedLedger = createProcessLedger({
			env: { OSC7577_TOKEN: "dummy-token-replace-me-1234" },
			cwd: "/work/repo",
			execPath: "/usr/local/bin/omp",
			argv: ["bun", "/$bunfs/root/omp-darwin-arm64", "--system-prompt", "x".repeat(1600)],
		});
		// Seed a prior report into the Process Ledger so we verify clear=1 on >2048B overflow.
		sharedLedger.record({
			kind: "reported",
			report: {
				argv: ["omp", "--resume", SESSION_A],
				cwd: "/work/repo",
				timestamp: 1_795_543_100,
				sessionId: SESSION_A,
				sequenceBytes: 120,
			},
		});
		const h = makeHarness({ ledger: sharedLedger });
		await h.emit("session_start", {}, h.makeCtx());
		expect(h.writes).toHaveLength(1);
		expect(h.writes[0]).toContain(":clear=1:");
		expect((await h.runRex("status")).msg).toContain(
			"Last report: none (sequence_exceeds_2048_bytes)",
		);
	});

	test("/rex report reports current call outcome on defer, skip, and terminal write failure", async () => {
		const fileA = "/home/u/.omp/agent/sessions/a.jsonl";
		const fileB = "/home/u/.omp/agent/sessions/b.jsonl";
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			existingFiles: [fileA],
		});
		const ctxA = h.makeCtx({ sessionId: SESSION_A, sessionFile: fileA });
		const ctxB = h.makeCtx({ sessionId: SESSION_B, sessionFile: fileB });

		h.terminal.setAllowWrite(false);
		expect(await h.runRex("report", ctxA)).toEqual({
			msg: "Skipped: terminal_write_failed",
			level: "warning",
		});

		h.terminal.setAllowWrite(true);
		const okRes = await h.runRex("report", ctxA);
		expect(okRes.level).toBe("info");
		expect(okRes.msg).toStartWith("Reported: omp --resume ");

		// Subsequent write failure surfaces Last skip alongside Last report in /rex status.
		h.terminal.setAllowWrite(false);
		expect(await h.runRex("report", ctxA)).toEqual({
			msg: "Skipped: terminal_write_failed",
			level: "warning",
		});
		const statusWithSkip = (await h.runRex("", ctxA)).msg;
		expect(statusWithSkip).toContain("Last report: omp --resume ");
		expect(statusWithSkip).toContain("Last skip: terminal_write_failed");

		h.terminal.setAllowWrite(true);
		h.terminal.setTty(false);
		expect(await h.runRex("report", ctxA)).toEqual({
			msg: "Skipped: no_tty",
			level: "warning",
		});

		h.terminal.setTty(true);
		expect(await h.runRex("report", ctxB)).toEqual({
			msg: "Skipped: deferred_until_session_on_disk",
			level: "warning",
		});
		expect(h.writes.at(-1)).toContain(":clear=1:");
	});

	test("does not permanently cache transient rex rule errors and renders all /rex status branches", async () => {
		let configCalls = 0;
		let recordMode: "none" | "trusted" | "untrusted" | "error" = "none";
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			launchEnv: { TMUX: "/tmp/tmux-1000/default,1,0" },
			argv: ["--system-prompt", "inline text"],
			configWarning: "invalid resumeMode",
			rexBlock: "blk_1",
			execRex: (_bin, args) => {
				if (args[0] === "config") {
					configCalls++;
					if (configCalls === 1) return { ok: false, error: "rex_timeout" };
					if (configCalls === 2) return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
					if (configCalls === 3) return { ok: false, error: "broken_init_lua" };
					// Full rule with drift (missing many flags)
					return {
						ok: true,
						stdout: JSON.stringify({
							resume_rules: [
								{
									name: "omp",
									rule: {
										command: ["omp", ["--resume", "--restore"], { match: "uuid" }],
										flags: { "--model": { "1": "keep", values: 1 } },
									},
								},
							],
						}),
					};
				}
				if (recordMode === "none") return { ok: true, stdout: JSON.stringify({ records: [] }) };
				if (recordMode === "trusted") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [
								{
									owner: { pid: 4242 },
									chosen: true,
									trusted: true,
									rule: "omp",
									reported_command: ["omp", "--resume", SESSION_A, "--yolo"],
								},
							],
						}),
					};
				}
				if (recordMode === "untrusted") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [
								{
									owner: { pid: 4242 },
									chosen: true,
									source: "detected",
									trusted: false,
									untrusted_reason: "dir_not_allowed",
								},
							],
						}),
					};
				}
				return { ok: false, error: "rex_timeout" };
			},
		});
		const ctx = h.makeCtx();

		// First report hits transient error; second retries.
		await h.emit("session_start", {}, ctx);
		expect(configCalls).toBe(1);
		await h.emit("session_switch", {}, ctx);
		expect(configCalls).toBe(2);

		// Status with unavailable rule + none for PID + warnings.
		const s1 = (await h.runRex("status", ctx)).msg;
		expect(s1).toContain("OSC7577_TOKEN: captured (JS env scrubbed; C environ scrub unavailable)");
		expect(s1).toContain("Config warning: invalid resumeMode");
		expect(s1).toContain("Warning: nested terminal (tmux)");
		expect(s1).toContain("Warning: inline --system-prompt/--append-system-prompt");
		expect(s1).toContain("Rex rule: unavailable (broken_init_lua)");
		expect(s1).toContain("Rex server record: none for this PID");

		// Status with drifted full rule + trusted record with reported_command rewrite note.
		recordMode = "trusted";
		const s2 = (await h.runRex("status", ctx)).msg;
		expect(s2).toContain("Rex rule: full (1 flags)");
		expect(s2).toContain("Rule drift:");
		expect(s2).toContain("Rex server record: trusted (rule=omp)");
		expect(s2).toContain("Note: Rex rewrote reported_command");

		// Status with UNTRUSTED detected record.
		recordMode = "untrusted";
		const s3 = (await h.runRex("status", ctx)).msg;
		expect(s3).toContain("Rex server record: UNTRUSTED (dir_not_allowed, source=detected)");

		// Status with unavailable server check.
		recordMode = "error";
		const s4 = (await h.runRex("status", ctx)).msg;
		expect(s4).toContain("Rex server check: unavailable (rex_timeout)");
	});

	test("handles absent/invalid token, win32, uid=0, restore verb check, real /rex rule --write, and never leaks token", async () => {
		const secret = "super-secret-osc7577-token-9999";

		const noTokH = makeHarness({});
		await noTokH.emit("session_start", {}, noTokH.makeCtx());
		expect((await noTokH.runRex("status")).msg).toContain("OSC7577_TOKEN: absent");
		expect((await noTokH.runRex("status")).msg).toContain("Last report: none (no_osc7577_token)");

		const badTokH = makeHarness({ token: "short" });
		await badTokH.emit("session_start", {}, badTokH.makeCtx());
		expect((await badTokH.runRex("status")).msg).toContain("OSC7577_TOKEN: invalid format");
		expect((await badTokH.runRex("status")).msg).toContain(
			"Last report: none (invalid_osc7577_token)",
		);

		const winH = makeHarness({ token: secret, platform: "win32" });
		await winH.emit("session_start", {}, winH.makeCtx());
		expect((await winH.runRex("status")).msg).toContain(
			"Last report: none (unsupported_platform_win32)",
		);

		const rootH = makeHarness({ token: secret, uid: 0 });
		await rootH.emit("session_start", {}, rootH.makeCtx());
		expect((await rootH.runRex("status")).msg).toContain(
			"Last report: none (unsupported_root_user)",
		);

		const verbDeniedH = makeHarness({
			token: secret,
			config: { resumeMode: "restore" },
			execRex: (_bin, args) =>
				args[0] === "config"
					? {
							ok: true,
							stdout: JSON.stringify({
								resume_rules: [
									{ name: "omp", rule: { command: ["omp", "--resume", { match: "uuid" }] } },
								],
							}),
						}
					: { ok: true, stdout: '{"records":[]}' },
		});
		await verbDeniedH.emit("session_start", {}, verbDeniedH.makeCtx());
		expect(verbDeniedH.writes).toHaveLength(0);
		expect((await verbDeniedH.runRex("status")).msg).toContain(
			"Last report: none (resume_verb_not_in_rex_rule:--restore)",
		);

		// Local-substitutable /rex rule --write into a real temp XDG dir + symlink refusal.
		const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-ext-"));
		try {
			const restoreH = makeHarness({
				token: secret,
				config: { resumeMode: "restore" },
				env: { XDG_CONFIG_HOME: tmpXdg },
			});
			const ctx = restoreH.makeCtx({ cwd: "" });

			const rep = await restoreH.runRex("report", ctx);
			expect(rep.msg).toContain("Reported: omp --restore ");
			expect(rep.msg).not.toContain(secret);

			const rulePrint = await restoreH.runRex("rule minimal", ctx);
			expect(rulePrint.msg).toContain('rex.set("resume.trust.omp"');
			expect(rulePrint.msg).toContain(path.join(tmpXdg, "rex", "init.lua"));
			expect(rulePrint.msg).not.toContain(secret);

			const writeOk = await restoreH.runRex("rule --write", ctx);
			expect(writeOk.level).toBe("info");
			expect(writeOk.msg).toContain(path.join(tmpXdg, "rex", "init.lua"));
			expect(writeOk.msg).not.toContain(secret);
			const ruleDest = path.join(tmpXdg, "rex", "omp-resume.lua");
			expect(fs.statSync(ruleDest).mode & 0o777).toBe(0o600);

			// Replace destination with a symlink -> /rex rule --write surfaces error.
			fs.unlinkSync(ruleDest);
			const victim = path.join(tmpXdg, "victim.txt");
			fs.writeFileSync(victim, "untouched");
			fs.symlinkSync(victim, ruleDest);
			const writeErr = await restoreH.runRex("rule --write", ctx);
			expect(writeErr.level).toBe("error");
			expect(writeErr.msg).toMatch(/symlink/i);

			const bogus = await restoreH.runRex("bogus", ctx);
			expect(bogus.level).toBe("warning");
			expect(bogus.msg).toContain('Unknown /rex subcommand "bogus"');
		} finally {
			fs.rmSync(tmpXdg, { recursive: true, force: true });
		}
	});
});
