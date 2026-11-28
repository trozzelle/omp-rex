import { describe, expect, test } from "bun:test";
import { createOmpRexExtension } from "../extensions/index.ts";
import { captureAndScrubState } from "../src/state.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

function makeHarness(
	overrides: {
		token?: string;
		argv?: string[];
		config?: Partial<typeof DEFAULT_CONFIG>;
		fileExists?: (p: string) => boolean;
		sink?: (seq: string) => boolean;
		hasTty?: () => boolean;
		rexBlock?: string;
		queryRecords?: (block: string, pid: number) => Promise<any>;
		queryActiveRule?: () => Promise<any>;
		queryActiveRuleDetailed?: () => Promise<any>;
		writeRuleFile?: (variant: "full" | "minimal") => string;
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		getUid?: () => number;
	} = {},
) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, any>();
	const notifications: Array<{ msg: string; level?: string }> = [];
	const writes: string[] = [];

	const pi = {
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
	};

	const env: NodeJS.ProcessEnv = {};
	if (overrides.token !== undefined) env.OSC7577_TOKEN = overrides.token;
	const state = captureAndScrubState(env, "/work/repo", "/usr/local/bin/omp", [
		"bun",
		"/$bunfs/root/omp-darwin-arm64",
		...(overrides.argv ?? []),
	]);

	const ext = createOmpRexExtension({
		state,
		config: { ...DEFAULT_CONFIG, ...overrides.config },
		sink: overrides.sink ?? ((seq) => (writes.push(seq), true)),
		hasTty: overrides.hasTty ?? (() => true),
		fileExists: overrides.fileExists ?? (() => true),
		platform: overrides.platform ?? "darwin",
		getUid: overrides.getUid ?? (() => 501),
		pid: 4242,
		nowMs: () => 1_795_543_200_000,
		rexBlock: overrides.rexBlock,
		env: overrides.env,
		queryActiveRule: overrides.queryActiveRule ?? (async () => null),
		queryActiveRuleDetailed: overrides.queryActiveRuleDetailed,
		queryRecords: overrides.queryRecords ?? (async () => ({ ok: true, records: [] })),
		writeRuleFile: overrides.writeRuleFile,
	});
	ext(pi);

	const makeCtx = (
		opts: { hasUI?: boolean; cwd?: string; sessionId?: string; sessionFile?: string } = {},
	) => ({
		hasUI: opts.hasUI ?? true,
		cwd: opts.cwd ?? "/work/repo",
		sessionManager: {
			getSessionId: () => opts.sessionId ?? "01a165a8-7467-71cb-b28d-0704b3a35a64",
			getSessionFile: () =>
				opts.sessionFile !== undefined
					? opts.sessionFile
					: "/home/u/.omp/agent/sessions/s.jsonl",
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

	return { state, writes, notifications, commands, emit, makeCtx, handlers };
}

describe("omp-rex extension lifecycle", () => {
	test("defers OSC 7577 report until session file exists on disk, then emits on agent_end", async () => {
		let persisted = false;
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			fileExists: () => persisted,
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", { type: "session_start" }, ctx);
		expect(h.writes).toHaveLength(0);
		expect(h.state.pendingSessionId).toBe("01a165a8-7467-71cb-b28d-0704b3a35a64");

		persisted = true;
		await h.emit("agent_end", { type: "agent_end" }, ctx);
		expect(h.writes).toHaveLength(1);
		expect(h.writes[0]).toStartWith("\x1b]7577;pid=4242:time=1795543200:argv=");
		expect(h.state.pendingSessionId).toBeNull();
	});

	test("never registers session_shutdown handler and never clears on shutdown", () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234" });
		expect(h.handlers.has("session_shutdown")).toBe(false);
	});

	test("emits clear=1 when switching from a reported session to an ephemeral session", async () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234" });
		await h.emit("session_start", { type: "session_start" }, h.makeCtx());
		expect(h.writes).toHaveLength(1);

		await h.emit("session_switch", { type: "session_switch" }, h.makeCtx({ sessionFile: "" }));
		expect(h.writes).toHaveLength(2);
		expect(h.writes[1]).toContain(":clear=1:");
	});

	test("ignores subagent / non-UI sessions completely", async () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234", rexBlock: "blk_1" });
		const ctx = h.makeCtx({ hasUI: false });
		await h.emit("session_start", { type: "session_start" }, ctx);
		const res = await h.emit("before_agent_start", { systemPrompt: ["base"] }, ctx);
		expect(h.writes).toHaveLength(0);
		expect(res).toBeUndefined();
	});

	test("skips Rex context injection when --no-tools was passed even without OSC7577_TOKEN", async () => {
		const h = makeHarness({ argv: ["--no-tools"], rexBlock: "blk_1" });
		const res = await h.emit("before_agent_start", { systemPrompt: ["base"] }, h.makeCtx());
		expect(res).toBeUndefined();
	});

	test("shows one-time untrusted warning after first report when Rex returns no_rule", async () => {
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			rexBlock: "blk_1",
			queryRecords: async () => ({
				ok: true,
				records: [{ ownerPid: 4242, trusted: false, untrustedReason: "no_rule" }],
			}),
		});
		const ctx = h.makeCtx();
		await h.emit("session_start", { type: "session_start" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		expect(h.notifications.some((n) => n.msg.includes("no_rule"))).toBe(true);
	});

	test("injects Rex context deterministically on before_agent_start", async () => {
		const h = makeHarness({ rexBlock: "blk_99" });
		const ctx = h.makeCtx();
		const r1 = await h.emit("before_agent_start", { systemPrompt: ["base"] }, ctx);
		expect(r1.systemPrompt).toHaveLength(2);
		expect(r1.systemPrompt[1]).toContain("REX_BLOCK=blk_99");
	});

	test("/rex rule prints Lua rule via UI notify without leaking token", async () => {
		const h = makeHarness({ token: "secret-token-should-never-appear" });
		const cmd = h.commands.get("rex");
		expect(cmd).toBeDefined();
		await cmd.handler("rule minimal", h.makeCtx());
		expect(h.notifications[0].msg).toContain('rex.set("resume.trust.omp"');
		expect(h.notifications[0].msg).not.toContain("secret-token-should-never-appear");
	});

	test("drops stale session_start report when session_switch to ephemeral occurs during async rule fetch", async () => {
		let resolveRule!: (val: any) => void;
		const rulePromise = new Promise((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			queryActiveRule: () => rulePromise,
		});

		const startPromise = h.emit("session_start", { type: "session_start" }, h.makeCtx());
		await h.emit("session_switch", { type: "session_switch" }, h.makeCtx({ sessionFile: "" }));
		resolveRule(null);
		await startPromise;

		expect(h.writes).toHaveLength(0);
		expect(h.state.hasReported).toBe(false);
		expect(h.state.lastReport).toBeNull();
		expect(h.state.lastSkipReason).toBe("ephemeral_session");
	});

	test("deduplicates concurrent rule fetch and only writes latest session on overlapping session_start + session_switch", async () => {
		let ruleCalls = 0;
		let resolveRule!: (val: any) => void;
		const rulePromise = new Promise((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			queryActiveRule: () => {
				ruleCalls++;
				return rulePromise;
			},
		});

		const sessionA = "01a165a8-7467-71cb-b28d-0704b3a35a64";
		const sessionB = "01a165a8-7467-71cb-b28d-0704b3a35a65";
		const pA = h.emit("session_start", { type: "session_start" }, h.makeCtx({ sessionId: sessionA }));
		const pB = h.emit("session_switch", { type: "session_switch" }, h.makeCtx({ sessionId: sessionB }));
		resolveRule(null);
		await Promise.all([pA, pB]);

		expect(ruleCalls).toBe(1);
		expect(h.writes).toHaveLength(1);
		expect(h.state.lastReport?.sessionId).toBe(sessionB);
	});

	test("deduplicates concurrent agent_start + agent_end flushDeferred calls on fast turns", async () => {
		let persisted = false;
		let ruleCalls = 0;
		let resolveRule!: (val: any) => void;
		const rulePromise = new Promise((r) => {
			resolveRule = r;
		});
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			fileExists: () => persisted,
			queryActiveRule: () => {
				ruleCalls++;
				return rulePromise;
			},
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", { type: "session_start" }, ctx);
		expect(h.state.pendingSessionId).toBe("01a165a8-7467-71cb-b28d-0704b3a35a64");

		persisted = true;
		const pStart = h.emit("agent_start", { type: "agent_start" }, ctx);
		const pEnd = h.emit("agent_end", { type: "agent_end" }, ctx);
		resolveRule(null);
		await Promise.all([pStart, pEnd]);

		expect(ruleCalls).toBe(1);
		expect(h.writes).toHaveLength(1);
		expect(h.state.pendingSessionId).toBeNull();
	});

	test("emits clear=1 and clears lastReport when switching from reported Session A to unpersisted Session B", async () => {
		const sessionA = "01a165a8-7467-71cb-b28d-0704b3a35a64";
		const sessionB = "01a165a8-7467-71cb-b28d-0704b3a35a65";
		const fileA = "/home/u/.omp/agent/sessions/a.jsonl";
		const fileB = "/home/u/.omp/agent/sessions/b.jsonl";
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			fileExists: (p) => p === fileA,
		});

		await h.emit(
			"session_start",
			{ type: "session_start" },
			h.makeCtx({ sessionId: sessionA, sessionFile: fileA }),
		);
		expect(h.writes).toHaveLength(1);
		expect(h.state.hasReported).toBe(true);
		expect(h.state.lastReport?.sessionId).toBe(sessionA);

		const ctxB = h.makeCtx({ sessionId: sessionB, sessionFile: fileB });
		await h.emit("session_switch", { type: "session_switch" }, ctxB);
		expect(h.writes).toHaveLength(2);
		expect(h.writes[1]).toContain(":clear=1:");
		expect(h.state.hasReported).toBe(false);
		expect(h.state.lastReport).toBeNull();
		expect(h.state.pendingSessionId).toBe(sessionB);
		expect(h.state.lastSkipReason).toBe("deferred_until_session_on_disk");

		const cmd = h.commands.get("rex");
		await cmd.handler("status", ctxB);
		expect(h.notifications.at(-1)?.msg).toContain("Last report: none (deferred_until_session_on_disk)");
	});

	test("/rex report reports current call outcome on defer, skip, and terminal write failure", async () => {
		let allowWrite = true;
		let tty = true;
		const writes: string[] = [];
		const fileA = "/home/u/.omp/agent/sessions/a.jsonl";
		const fileB = "/home/u/.omp/agent/sessions/b.jsonl";
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			fileExists: (p) => p === fileA,
			hasTty: () => tty,
			sink: (seq) => {
				if (!allowWrite) return false;
				writes.push(seq);
				return true;
			},
		});
		const cmd = h.commands.get("rex");
		const ctxA = h.makeCtx({
			sessionId: "01a165a8-7467-71cb-b28d-0704b3a35a64",
			sessionFile: fileA,
		});
		const ctxB = h.makeCtx({
			sessionId: "01a165a8-7467-71cb-b28d-0704b3a35a65",
			sessionFile: fileB,
		});

		// First report fails writeOscAtomic -> should NOT say "Skipped: unknown"
		allowWrite = false;
		await cmd.handler("report", ctxA);
		expect(h.notifications.at(-1)).toEqual({
			msg: "Skipped: terminal_write_failed",
			level: "warning",
		});
		expect(h.state.lastSkipReason).toBe("terminal_write_failed");

		// Successful report for Session A
		allowWrite = true;
		await cmd.handler("report", ctxA);
		expect(h.notifications.at(-1)?.level).toBe("info");
		expect(h.notifications.at(-1)?.msg).toStartWith("Reported: omp --resume ");

		// Subsequent write failure -> should NOT falsely report previous Session A
		allowWrite = false;
		await cmd.handler("report", ctxA);
		expect(h.notifications.at(-1)).toEqual({
			msg: "Skipped: terminal_write_failed",
			level: "warning",
		});

		// Subsequent TTY skip while lastReport is still set -> should NOT falsely report Session A
		allowWrite = true;
		tty = false;
		await cmd.handler("report", ctxA);
		expect(h.notifications.at(-1)).toEqual({
			msg: "Skipped: no_tty",
			level: "warning",
		});

		// Subsequent defer on unpersisted Session B -> clears A and reports deferred_until_session_on_disk
		tty = true;
		await cmd.handler("report", ctxB);
		expect(h.notifications.at(-1)).toEqual({
			msg: "Skipped: deferred_until_session_on_disk",
			level: "warning",
		});
		expect(writes.at(-1)).toContain(":clear=1:");
	});

	test("/rex status reports C environ scrub status accurately", async () => {
		const h = makeHarness({ token: "dummy-token-replace-me-1234" });
		const cmd = h.commands.get("rex");
		const ctx = h.makeCtx();

		// captureAndScrubState with a mock env does not touch process C environ
		await cmd.handler("status", ctx);
		expect(h.notifications.at(-1)?.msg).toContain(
			"OSC7577_TOKEN: captured (JS env scrubbed; C environ scrub unavailable)",
		);
	});

	test("maybeVerifyTrustOnce retries after empty initial query or rejection and latches once a record is observed", async () => {
		let calls = 0;
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			rexBlock: "blk_1",
			queryRecords: async () => {
				calls++;
				if (calls === 1) return { ok: true, records: [] };
				if (calls === 2) throw new Error("transient failure");
				return {
					ok: true,
					records: [{ ownerPid: 4242, trusted: false, untrustedReason: "no_rule" }],
				};
			},
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", { type: "session_start" }, ctx);
		await new Promise((r) => setTimeout(r, 15));
		expect(h.state.warnedUntrusted).toBe(false);
		expect(h.notifications).toHaveLength(0);

		await h.emit("session_switch", { type: "session_switch" }, ctx);
		await new Promise((r) => setTimeout(r, 15));
		expect(h.state.warnedUntrusted).toBe(false);
		expect(h.notifications).toHaveLength(0);

		await h.emit("session_switch", { type: "session_switch" }, ctx);
		await new Promise((r) => setTimeout(r, 15));
		expect(h.state.warnedUntrusted).toBe(true);
		expect(h.notifications).toHaveLength(1);
		expect(h.notifications[0].msg).toContain("no_rule");

		// Once latched, subsequent reports do not re-query.
		await h.emit("session_switch", { type: "session_switch" }, ctx);
		await new Promise((r) => setTimeout(r, 15));
		expect(calls).toBe(3);
	});

	test("does not permanently cache transient rex rule errors and surfaces them in /rex status", async () => {
		let attempts = 0;
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			queryActiveRuleDetailed: async () => {
				attempts++;
				if (attempts === 1) return { ok: false, error: "rex_timeout" };
				if (attempts === 2) return { ok: true, rule: null };
				return { ok: false, error: "broken_init_lua" };
			},
		});
		const ctx = h.makeCtx();

		await h.emit("session_start", { type: "session_start" }, ctx);
		expect(attempts).toBe(1);
		// Second report retries instead of using a permanently cached failure.
		await h.emit("session_switch", { type: "session_switch" }, ctx);
		expect(attempts).toBe(2);

		const cmd = h.commands.get("rex");
		await cmd.handler("status", ctx);
		expect(h.notifications.at(-1)?.msg).toContain("Rex rule: unavailable (broken_init_lua)");
	});

	test("skips reporting when resumeMode=restore is not permitted by active Rex rule command", async () => {
		const h = makeHarness({
			token: "dummy-token-replace-me-1234",
			config: { resumeMode: "restore" },
			queryActiveRule: async () => ({
				hasFlagsTable: false,
				flags: {},
				allowedVerbs: ["--resume"],
			}),
		});
		await h.emit("session_start", { type: "session_start" }, h.makeCtx());
		expect(h.writes).toHaveLength(0);
		expect(h.state.lastSkipReason).toBe("resume_verb_not_in_rex_rule:--restore");
	});

	test("handles win32, uid=0, no_tty, resumeMode=restore, empty ctx.cwd, unknown /rex subcmd, /rex rule --write, and never leaks token", async () => {
		const secret = "super-secret-osc7577-token-9999";

		const winH = makeHarness({ token: secret, platform: "win32" });
		await winH.emit("session_start", { type: "session_start" }, winH.makeCtx());
		expect(winH.writes).toHaveLength(0);
		expect(winH.state.lastSkipReason).toBe("unsupported_platform_win32");

		const rootH = makeHarness({ token: secret, getUid: () => 0 });
		await rootH.emit("session_start", { type: "session_start" }, rootH.makeCtx());
		expect(rootH.writes).toHaveLength(0);
		expect(rootH.state.lastSkipReason).toBe("unsupported_root_user");

		const noTtyH = makeHarness({ token: secret, hasTty: () => false });
		await noTtyH.emit("session_start", { type: "session_start" }, noTtyH.makeCtx());
		expect(noTtyH.writes).toHaveLength(0);
		expect(noTtyH.state.lastSkipReason).toBe("no_tty");

		let failWrite = false;
		const restoreH = makeHarness({
			token: secret,
			config: { resumeMode: "restore" },
			env: { XDG_CONFIG_HOME: "/xdg/cfg" },
			writeRuleFile: (variant) => {
				if (failWrite) throw new Error("EACCES: denied");
				return `/xdg/cfg/rex/omp-resume-${variant}.lua`;
			},
		});
		const cmd = restoreH.commands.get("rex");
		const ctx = restoreH.makeCtx({ cwd: "" });

		await cmd.handler("report", ctx);
		expect(restoreH.state.lastReport?.argv.slice(0, 2)).toEqual(["omp", "--restore"]);
		expect(restoreH.notifications.at(-1)?.msg).toContain("Reported: omp --restore ");
		expect(restoreH.notifications.at(-1)?.msg).not.toContain(secret);

		await cmd.handler("status", ctx);
		expect(restoreH.notifications.at(-1)?.msg).toContain("omp-rex status");
		expect(restoreH.notifications.at(-1)?.msg).not.toContain(secret);

		await cmd.handler("rule --write", ctx);
		expect(restoreH.notifications.at(-1)?.level).toBe("info");
		expect(restoreH.notifications.at(-1)?.msg).toContain("/xdg/cfg/rex/init.lua");
		expect(restoreH.notifications.at(-1)?.msg).not.toContain(secret);

		failWrite = true;
		await cmd.handler("rule --write", ctx);
		expect(restoreH.notifications.at(-1)?.level).toBe("error");
		expect(restoreH.notifications.at(-1)?.msg).toContain("EACCES: denied");

		await cmd.handler("bogus", ctx);
		expect(restoreH.notifications.at(-1)?.level).toBe("warning");
		expect(restoreH.notifications.at(-1)?.msg).toContain('Unknown /rex subcommand "bogus"');
	});
});
