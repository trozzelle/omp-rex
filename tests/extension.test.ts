import { describe, expect, test } from "bun:test";
import { createOmpRexExtension } from "../extensions/index.ts";
import { captureAndScrubState } from "../src/state.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

function makeHarness(
	overrides: {
		token?: string;
		argv?: string[];
		fileExists?: (p: string) => boolean;
		rexBlock?: string;
		queryRecords?: (block: string, pid: number) => Promise<any>;
		queryActiveRule?: () => Promise<any>;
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
		config: { ...DEFAULT_CONFIG },
		sink: (seq) => (writes.push(seq), true),
		hasTty: () => true,
		fileExists: overrides.fileExists ?? (() => true),
		platform: overrides.platform ?? "darwin",
		getUid: overrides.getUid ?? (() => 501),
		pid: 4242,
		nowMs: () => 1_795_543_200_000,
		rexBlock: overrides.rexBlock,
		queryActiveRule: overrides.queryActiveRule ?? (async () => null),
		queryRecords: overrides.queryRecords ?? (async () => ({ ok: true, records: [] })),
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
});
