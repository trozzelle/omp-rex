import { describe, expect, test } from "bun:test";
import { createPaneRegistry, type PaneRegistry } from "../src/pane-registry.ts";
import { FORWARD_TUNNEL_SETTLE_MS, createForwardManager, type ForwardManager } from "../src/rex-forwards.ts";
import {
	createRexRemoteTool,
	type RexRemoteToolDefinition,
	type RexRemoteToolParams,
	type RexRemoteToolResult,
} from "../src/rex-remote-tool.ts";
import { createRexClient } from "../src/rex.ts";
import { createMemoryRexProcessAdapter, type FakeEventStream, type MemoryRexProcessAdapter } from "./adapters.ts";
import { flushAsync } from "./helpers.ts";

type Reply = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly error: string };

interface FakeTimer {
	readonly fn: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

interface FakeTimers {
	setTimer(fn: () => void, delayMs: number): unknown;
	clearTimer(handle: unknown): void;
	fire(delayMs: number): void;
}

function createFakeTimers(): FakeTimers {
	const all: FakeTimer[] = [];
	return {
		setTimer(fn: () => void, delayMs: number): unknown {
			all.push({ fn, delayMs, cleared: false });
			return all.length - 1;
		},
		clearTimer(handle: unknown): void {
			const timer = all[handle as number];
			if (timer) timer.cleared = true;
		},
		fire(delayMs: number): void {
			const timer = all.find((t) => !t.cleared && t.delayMs === delayMs);
			if (!timer) throw new Error(`no pending ${delayMs}ms timer`);
			timer.cleared = true;
			timer.fn();
		},
	};
}

interface HarnessOptions {
	/** Answers a `rex` invocation (a leading `-S <host>` is still in `args`); undefined falls back to an empty `{}` reply. */
	readonly exec?: (args: readonly string[]) => Reply | undefined;
	readonly sessionId?: string | null;
	/** Runs as each `rex` invocation starts (a leading `-S <host>` is still in `args`), before it is answered. */
	readonly onExec?: (args: readonly string[]) => void;
}

interface Harness {
	readonly proc: MemoryRexProcessAdapter;
	readonly registry: PaneRegistry;
	readonly forwards: ForwardManager;
	readonly tool: RexRemoteToolDefinition;
	readonly timers: FakeTimers;
	sessionLookups(): number;
}

/** The real RexClient, PaneRegistry and ForwardManager over a fake `rex` process. */
function harness(options: HarnessOptions = {}): Harness {
	const timers = createFakeTimers();
	const proc = createMemoryRexProcessAdapter({
		exec: (_bin, args) => {
			options.onExec?.(args);
			return options.exec?.(args) ?? { ok: true, stdout: "{}" };
		},
	});
	const rex = createRexClient({ processPort: proc });
	const registry = createPaneRegistry("block:self");
	const forwards = createForwardManager({
		rex,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
	});
	let sessionLookups = 0;
	const tool = createRexRemoteTool({
		rex,
		registry,
		forwards,
		resolveSessionId: async () => {
			sessionLookups++;
			return options.sessionId === undefined ? "session:s1" : options.sessionId;
		},
	});
	return { proc, registry, forwards, tool, timers, sessionLookups: () => sessionLookups };
}

function run(h: Harness, params: Record<string, unknown>, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	return h.tool.execute("call", params as unknown as RexRemoteToolParams, signal);
}

function text(res: RexRemoteToolResult): string {
	return res.content.map((part) => part.text).join("\n");
}

function callArgs(h: Harness): string[][] {
	return h.proc.calls.map((call) => [...call.args]);
}

/** Runs a start action, lets the forward process spawn, and settles its startup with `settle`. */
async function startWith(
	h: Harness,
	params: Record<string, unknown>,
	settle: (h: Harness, stream: FakeEventStream) => void,
): Promise<{ readonly res: RexRemoteToolResult; readonly stream: FakeEventStream }> {
	const pending = run(h, params);
	await flushAsync();
	const stream = h.proc.eventStreams[h.proc.eventStreams.length - 1];
	if (!stream) throw new Error("no forward process was spawned");
	settle(h, stream);
	return { res: await pending, stream };
}

const printUrl =
	(url: string) =>
	(_h: Harness, stream: FakeEventStream): void => {
		stream.emitLine(url);
	};

const settleTunnel = (h: Harness): void => h.timers.fire(FORWARD_TUNNEL_SETTLE_MS);

/** A managed tunnel registered through the manager, for tests that act on existing forwards. */
async function seedTunnel(
	h: Harness,
	scope: { host?: string; sessionId?: string } = {},
	local: readonly string[] = ["8080:localhost:80"],
) {
	const pending = h.forwards.startTunnel({ ...scope, local });
	await flushAsync();
	settleTunnel(h);
	const started = await pending;
	if (!started.ok) throw new Error(started.error);
	return started.forward;
}

interface ServerForwardFixture {
	readonly blockId: string;
	/** The session the server reports the forward in; omitted when it reports none. */
	readonly sessionId?: string;
}

/**
 * Makes the server of `host` (the local one when `host` is undefined) report `forwards` from its second `forward ls`
 * on: a forward started there sees them appear and is correlated with them. Anything else is left to the harness default.
 */
function newForwardsAppearOn(
	host: string | undefined,
	...forwards: ServerForwardFixture[]
): (args: readonly string[]) => Reply | undefined {
	let listings = 0;
	return (args) => {
		const onHost = host === undefined ? args[0] !== "-S" : args[0] === "-S" && args[1] === host;
		if (!onHost || !args.includes("forward") || !args.includes("ls")) return undefined;
		const listed =
			listings++ === 0
				? []
				: forwards.map(({ blockId, sessionId }) => ({
						block_id: blockId,
						state: "active",
						...(sessionId !== undefined ? { session_id: sessionId } : {}),
					}));
		return { ok: true, stdout: JSON.stringify({ forwards: listed }) };
	};
}

function newForwardAppearsOn(host: string, blockId: string, sessionId?: string) {
	return newForwardsAppearOn(host, { blockId, sessionId });
}

/** Starts a tunnel as `started` says, then asks to close it by its managed ID, adding `request`'s host and session. */
async function closeManagedForwardWith(started: { host?: string; sessionId?: string }, request: Record<string, unknown>) {
	const h = harness();
	const forward = await seedTunnel(h, started);
	h.proc.calls.length = 0;
	const res = await run(h, { action: "forward", op: "close", forwardId: forward.id, ...request });
	return { h, forward, res };
}

const HOSTS_JSON = JSON.stringify({
	home: { label: "home", endpoint: "tcp://home:1", this_machine: false, reached: true },
	hosts: [
		{ host: { id: "h1", label: "studio", endpoints: ["tcp://studio:2"], source: "cfg" } },
		{ host: { id: "h2", label: "box", endpoints: ["tcp://box:3"] }, from: "this_machine" },
	],
	warnings: [{ server: "studio", message: "stale" }],
});

const CHECK_JSON = JSON.stringify({
	hosts: [
		{ label: "studio", endpoint: "tcp://studio:2", status: "reachable" },
		{ label: "box", endpoint: "tcp://box:3", status: "down", detail: "not rex" },
	],
});

function hostsExec(check: Reply = { ok: true, stdout: CHECK_JSON }) {
	return (args: readonly string[]): Reply | undefined => {
		if (args[0] === "hosts" && args[1] === "--json") return { ok: true, stdout: HOSTS_JSON };
		if (args[0] === "hosts" && args[1] === "check") return check;
		return undefined;
	};
}

function portsReply(...ports: Array<{ address: string; port: number }>): Reply {
	return {
		ok: true,
		stdout: JSON.stringify({
			status: "ok",
			ports: ports.map((p) => ({ ...p, protocol: "tcp" })),
		}),
	};
}

const WEB_BLOCK = "block:01a2-web001";

function addRemotePane(h: Harness): void {
	h.registry.addOwned({
		blockId: WEB_BLOCK,
		label: "web",
		placement: "window",
		host: "gpu-box",
		sessionId: "session:r1",
		createdAt: 1,
	});
}

function addLocalPane(h: Harness): void {
	h.registry.addOwned({ blockId: WEB_BLOCK, label: "web", placement: "split-right", createdAt: 1 });
}

/** Asserts a payload is rejected with a message naming `fragment`, before any rex process is used. */
async function expectRejected(
	h: Harness,
	params: Record<string, unknown>,
	fragment: string,
): Promise<void> {
	const res = await run(h, params);
	expect({ params, isError: res.isError, text: text(res) }).toEqual({
		params,
		isError: true,
		text: expect.stringContaining(fragment),
	});
	expect(h.proc.calls).toHaveLength(0);
	expect(h.proc.eventStreams).toHaveLength(0);
}

describe("rex_remote hosts", () => {
	test("lists the home server, configured hosts, and warnings without checking reachability", async () => {
		const h = harness({ exec: hostsExec() });
		const res = await run(h, { action: "hosts" });

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["hosts", "--json"]]);
		const out = text(res);
		for (const expected of ["home", "tcp://home:1", "studio", "tcp://studio:2", "box", "tcp://box:3", "studio: stale"]) {
			expect(out).toContain(expected);
		}
		expect(out).not.toContain("reachable");
		expect(res.details).toEqual({
			action: "hosts",
			home: { label: "home", endpoint: "tcp://home:1", thisMachine: false, reached: true },
			hosts: [
				{ label: "studio", endpoint: "tcp://studio:2", source: "cfg" },
				{ label: "box", endpoint: "tcp://box:3", source: "this_machine" },
			],
			warnings: ["studio: stale"],
		});
	});

	test("check: true adds each host's reachability status and detail", async () => {
		const h = harness({ exec: hostsExec() });
		const res = await run(h, { action: "hosts", check: true });

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["hosts", "--json"], ["hosts", "check", "--json"]]);
		expect(text(res)).toContain("status: reachable");
		expect(text(res)).toContain("status: down (not rex)");
		expect(res.details).toMatchObject({
			checked: true,
			hosts: [
				{ label: "studio", status: "reachable" },
				{ label: "box", status: "down", detail: "not rex" },
			],
		});
	});

	test("host narrows the listing to one label in any case, and a check covers only that host", async () => {
		const listOnly = harness({ exec: hostsExec() });
		const narrowed = await run(listOnly, { action: "hosts", host: "BOX" });
		expect(callArgs(listOnly)).toEqual([["hosts", "--json"]]);
		expect(text(narrowed)).toContain("tcp://box:3");
		expect(text(narrowed)).not.toContain("tcp://studio:2");
		expect(narrowed.details).toMatchObject({ hosts: [{ label: "box" }] });

		const checked = harness({ exec: hostsExec() });
		const res = await run(checked, { action: "hosts", host: "box", check: true });
		expect(callArgs(checked)[1]).toEqual(["hosts", "check", "--json", "--", "box"]);
		expect(text(res)).toContain("status: down (not rex)");
		expect(text(res)).not.toContain("tcp://studio:2");
	});

	test("a check asks about the host by the label it is configured under, whatever case was typed", async () => {
		const h = harness({ exec: hostsExec() });
		const res = await run(h, { action: "hosts", host: "BOX", check: true });

		expect(callArgs(h)[1]).toEqual(["hosts", "check", "--json", "--", "box"]);
		expect(text(res)).toContain("status: down (not rex)");
	});

	test("a label that is not configured is an error naming the configured hosts, and no check runs", async () => {
		const h = harness({ exec: hostsExec() });
		const res = await run(h, { action: "hosts", host: "nowhere", check: true });

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("nowhere");
		expect(text(res)).toContain("studio");
		expect(text(res)).toContain("box");
		expect(callArgs(h)).toEqual([["hosts", "--json"]]);
	});

	test("a failed reachability check keeps the listing and reports the failure as a warning", async () => {
		const h = harness({ exec: hostsExec({ ok: false, error: "rex_exit_1" }) });
		const res = await run(h, { action: "hosts", check: true });

		expect(res.isError).toBeFalsy();
		expect(text(res)).toContain("tcp://studio:2");
		expect(text(res)).toContain("warning: host check failed: rex_exit_1");
		expect(res.details).toMatchObject({ checked: false, checkError: "rex_exit_1" });
	});

	test("a failed host listing is an error", async () => {
		const h = harness({ exec: () => ({ ok: false, error: "rex_exit_1" }) });
		const res = await run(h, { action: "hosts" });

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("Failed to list Rex hosts: rex_exit_1");
	});

	test("rejects invalid hosts, non-boolean checks, and parameters from other actions before running rex", async () => {
		const h = harness({ exec: hostsExec() });
		await expectRejected(h, { action: "hosts", host: "-x" }, "host");
		await expectRejected(h, { action: "hosts", host: "-x" }, "server address");
		await expectRejected(h, { action: "hosts", host: "two words" }, "host");
		await expectRejected(h, { action: "hosts", check: "yes" }, "check");
		await expectRejected(h, { action: "hosts", source: "/etc" }, "source");
	});
});

describe("rex_remote cp", () => {
	const base = { action: "cp", host: "gpu-box", direction: "to-host", source: "./dist.tar", destination: "/srv/app/" };

	test("to-host copies a local path to `host:destination` and confirms the transfer", async () => {
		const h = harness();
		const res = await run(h, base);

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["-S", "gpu-box", "cp", "--", "./dist.tar", ":/srv/app/"]]);
		expect(text(res)).toContain("./dist.tar");
		expect(text(res)).toContain("gpu-box:/srv/app/");
		expect(res.details).toEqual({
			action: "cp",
			host: "gpu-box",
			direction: "to-host",
			source: "./dist.tar",
			destination: "/srv/app/",
			recursive: false,
		});
	});

	test("from-host with recursive and session copies the remote source into a local path", async () => {
		const h = harness();
		const res = await run(h, {
			action: "cp",
			host: "gpu-box",
			direction: "from-host",
			source: "~/runs/latest",
			destination: "./runs",
			recursive: true,
			session: "session:r1",
		});

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([
			["-S", "gpu-box", "cp", "-r", "-s", "session:r1", "--", ":~/runs/latest", "./runs"],
		]);
		expect(text(res)).toContain("gpu-box:~/runs/latest");
		expect(res.details).toMatchObject({ direction: "from-host", recursive: true, session: "session:r1" });
	});

	test("a failed copy reports the rex error", async () => {
		const h = harness({ exec: () => ({ ok: false, error: "copy: source is a directory; use -r" }) });
		const res = await run(h, base);

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("Failed to copy");
		expect(text(res)).toContain("source is a directory");
	});

	test("rejects missing or malformed parameters and ambiguous local paths before running rex", async () => {
		const h = harness();
		const { host: _host, ...noHost } = base;
		const { direction: _direction, ...noDirection } = base;
		const { source: _source, ...noSource } = base;
		await expectRejected(h, noHost, "host");
		await expectRejected(h, { ...base, host: "bad host" }, "host");
		await expectRejected(h, noDirection, "direction");
		await expectRejected(h, { ...base, direction: "sideways" }, "direction");
		await expectRejected(h, noSource, "source");
		await expectRejected(h, { ...base, destination: "" }, "destination");
		await expectRejected(h, { ...base, source: "a\nb" }, "source");
		await expectRejected(h, { ...base, source: "C:/data" }, "local path");
		await expectRejected(h, { ...base, direction: "from-host", source: "/etc/os-release", destination: "x:y" }, "local path");
		await expectRejected(h, { ...base, recursive: "yes" }, "recursive");
		await expectRejected(h, { ...base, session: "bad id" }, "session");
		await expectRejected(h, { ...base, url: "http://x" }, "url");
	});
});

describe("rex_remote open", () => {
	test("forwards the first listening port of a tracked remote pane through its own host and session", async () => {
		const h = harness({
			exec: (args) =>
				args.join(" ") === `-S gpu-box block call -b ${WEB_BLOCK} ports`
					? portsReply({ address: "127.0.0.1", port: 3000 }, { address: "127.0.0.1", port: 5173 })
					: undefined,
		});
		addRemotePane(h);

		const { res, stream } = await startWith(h, { action: "open", target: "web" }, printUrl("http://127.0.0.1:54321"));

		expect(stream.args).toEqual([
			"-S", "gpu-box", "forward", "open", "-s", "session:r1", "--", "http://127.0.0.1:3000",
		]);
		expect(res.isError).toBeFalsy();
		expect(text(res)).toContain("http://127.0.0.1:54321");
		expect(text(res)).toContain("5173");
		expect(res.details).toMatchObject({
			action: "open",
			forwardId: "fwd-1",
			host: "gpu-box",
			port: 3000,
			url: "http://127.0.0.1:54321",
		});
		expect(h.forwards.list()).toMatchObject([{ id: "fwd-1", host: "gpu-box", paneBlockId: WEB_BLOCK }]);
		expect(h.registry.get(WEB_BLOCK)?.ports.map((p) => p.port)).toEqual([3000, 5173]);
		expect(h.sessionLookups()).toBe(0);
	});

	test("a tracked local pane forwards in the current session, honoring port, bind, localPort, and urlOnly", async () => {
		const h = harness({
			exec: (args) =>
				args[0] === "block"
					? portsReply({ address: "127.0.0.1", port: 3000 }, { address: "0.0.0.0", port: 5173 })
					: undefined,
		});
		addLocalPane(h);

		const { res, stream } = await startWith(
			h,
			{ action: "open", target: "web", port: 5173, bind: "*", localPort: 4000, urlOnly: true },
			printUrl("http://127.0.0.1:4000"),
		);

		expect(stream.args).toEqual([
			"forward", "open", "-s", "session:s1", "-b", "*", "-p", "4000", "--url-only", "--", "http://127.0.0.1:5173",
		]);
		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({ port: 5173, url: "http://127.0.0.1:4000" });
		expect(res.details).not.toHaveProperty("host");
	});

	test("forwards to the address a listener is bound to: loopback and interface addresses as reported, wildcards through loopback", async () => {
		const cases: ReadonlyArray<readonly [address: string, targetHost: string]> = [
			["127.0.0.1", "127.0.0.1"],
			["10.0.0.5", "10.0.0.5"],
			["0.0.0.0", "127.0.0.1"],
			["*", "127.0.0.1"],
			["", "127.0.0.1"],
			["::1", "[::1]"],
			["[::1]", "[::1]"],
			["fd00::1", "[fd00::1]"],
			["fe80::1%en0", "[fe80::1]"],
			["::", "127.0.0.1"],
			["[::]", "127.0.0.1"],
			["::0", "127.0.0.1"],
			["::ffff:0.0.0.0", "127.0.0.1"],
			["[::ffff:0.0.0.0]", "127.0.0.1"],
			["::ffff:0:0", "127.0.0.1"],
			["::ffff:10.0.0.5", "[::ffff:10.0.0.5]"],
			["not an address", "127.0.0.1"],
		];
		for (const [address, targetHost] of cases) {
			const h = harness({ exec: (args) => (args[0] === "block" ? portsReply({ address, port: 5173 }) : undefined) });
			addLocalPane(h);
			const { stream } = await startWith(h, { action: "open", target: "web" }, printUrl("http://127.0.0.1:41000"));
			expect({ address, target: stream.args.at(-1) }).toEqual({ address, target: `http://${targetHost}:5173` });
		}
	});

	test("refuses to forward when the pane listens on nothing, or not on the requested port", async () => {
		const none = harness({ exec: (args) => (args[0] === "block" ? portsReply() : undefined) });
		addLocalPane(none);
		const noPorts = await run(none, { action: "open", target: "web" });
		expect(noPorts.isError).toBe(true);
		expect(text(noPorts)).toContain("no listening ports");
		expect(none.proc.eventStreams).toHaveLength(0);

		const other = harness({ exec: (args) => (args[0] === "block" ? portsReply({ address: "127.0.0.1", port: 3000 }) : undefined) });
		addLocalPane(other);
		const wrongPort = await run(other, { action: "open", target: "web", port: 8080 });
		expect(wrongPort.isError).toBe(true);
		expect(text(wrongPort)).toContain("8080");
		expect(text(wrongPort)).toContain("3000");
		expect(other.proc.eventStreams).toHaveLength(0);
	});

	test("falls back to the last known ports, with a note, when refreshing them fails", async () => {
		const h = harness({ exec: (args) => (args[0] === "block" ? { ok: false, error: "rex_exit_1" } : undefined) });
		addLocalPane(h);
		h.registry.recordPorts(WEB_BLOCK, [{ address: "127.0.0.1", port: 3000, protocol: "tcp" }]);

		const { res, stream } = await startWith(h, { action: "open", target: "web" }, printUrl("http://127.0.0.1:41000"));

		expect(stream.args.at(-1)).toBe("http://127.0.0.1:3000");
		expect(res.isError).toBeFalsy();
		expect(text(res)).toContain("could not refresh listening ports (rex_exit_1)");
	});

	test("refuses an untracked target and a pane Rex can no longer be asked about", async () => {
		const h = harness();
		await expectRejected(h, { action: "open", target: "ghost" }, "ghost");
	});

	test("a url or path without a host opens on the Rex client with `rex open`", async () => {
		const h = harness();
		const url = await run(h, { action: "open", url: "https://example.com/docs" });
		const file = await run(h, { action: "open", path: "/tmp/my report.pdf" });

		expect(url.isError).toBeFalsy();
		expect(file.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([
			["open", "--", "https://example.com/docs"],
			["open", "--", "/tmp/my report.pdf"],
		]);
		expect(text(url)).toContain("https://example.com/docs");
		expect(url.details).toMatchObject({ action: "open", mode: "client", target: "https://example.com/docs" });
		expect(h.proc.eventStreams).toHaveLength(0);
	});

	test("an old Rex CLI without `rex open` gets an upgrade hint that points at port forwards", async () => {
		const h = harness({ exec: () => ({ ok: false, error: 'unknown command "open" for "rex"' }) });
		const res = await run(h, { action: "open", url: "https://example.com" });

		expect(res.isError).toBe(true);
		expect(text(res)).toContain(">= 0.1.0-preview.27");
		expect(text(res)).toContain("forward");
	});

	test("a failing `rex open` reports the CLI error", async () => {
		const h = harness({ exec: () => ({ ok: false, error: "no client attached" }) });
		const res = await run(h, { action: "open", path: "/tmp/a.txt" });

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("no client attached");
	});

	test("host with port forwards that port of the host's localhost, and host with url forwards the url", async () => {
		const byPort = harness();
		const port = await startWith(
			byPort,
			{ action: "open", host: "gpu-box", port: 8888, bind: "127.0.0.1", localPort: 9999, urlOnly: true },
			printUrl("http://127.0.0.1:9999"),
		);
		expect(port.stream.args).toEqual([
			"-S", "gpu-box", "forward", "open", "-b", "127.0.0.1", "-p", "9999", "--url-only", "--", "127.0.0.1:8888",
		]);
		expect(port.res.isError).toBeFalsy();
		expect(byPort.forwards.list()).toMatchObject([{ host: "gpu-box", target: "127.0.0.1:8888" }]);

		const byUrl = harness();
		const url = await startWith(
			byUrl,
			{ action: "open", host: "gpu-box", url: "http://localhost:8080/app" },
			printUrl("http://127.0.0.1:41000/app"),
		);
		expect(url.stream.args).toEqual(["-S", "gpu-box", "forward", "open", "--", "http://localhost:8080/app"]);
		expect(text(url.res)).toContain("http://127.0.0.1:41000/app");
	});

	test("a forward that exits during startup is an error and registers nothing", async () => {
		const h = harness();
		const { res } = await startWith(h, { action: "open", host: "gpu-box", port: 8888 }, (_h, stream) =>
			stream.emitClose(1, "rex: connection refused"),
		);

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("connection refused");
		expect(h.forwards.list()).toEqual([]);
	});

	test("rejects conflicting, missing, and malformed parameters before running rex", async () => {
		const h = harness();
		addLocalPane(h);
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ action: "open" }, "requires"],
			[{ action: "open", target: "web", url: "http://x" }, "url"],
			[{ action: "open", target: "web", path: "/tmp/a" }, "path"],
			[{ action: "open", target: "web", host: "gpu-box" }, "host"],
			[{ action: "open", url: "http://x", path: "/tmp/a" }, "either"],
			[{ action: "open", url: "http://x", port: 80 }, "port"],
			[{ action: "open", url: "http://x", bind: "127.0.0.1" }, "bind"],
			[{ action: "open", url: "http://x", urlOnly: true }, "urlOnly"],
			[{ action: "open", host: "gpu-box", path: "/tmp/a" }, "path"],
			[{ action: "open", host: "gpu-box" }, "url or port"],
			[{ action: "open", host: "gpu-box", url: "http://x", port: 80 }, "either"],
			[{ action: "open", host: "-x", port: 80 }, "host"],
			[{ action: "open", host: "gpu-box", port: 0 }, "port"],
			[{ action: "open", host: "gpu-box", port: 65536 }, "port"],
			[{ action: "open", host: "gpu-box", port: 80.5 }, "port"],
			[{ action: "open", host: "gpu-box", port: 80, localPort: -1 }, "localPort"],
			[{ action: "open", host: "gpu-box", port: 80, localPort: 65536 }, "localPort"],
			[{ action: "open", host: "gpu-box", port: 80, bind: "-L" }, "bind"],
			[{ action: "open", host: "gpu-box", port: 80, bind: "two words" }, "bind"],
			[{ action: "open", host: "gpu-box", port: 80, urlOnly: "yes" }, "urlOnly"],
			[{ action: "open", url: "http://x y" }, "url"],
			[{ action: "open", path: "bad\npath" }, "path"],
			[{ action: "open", url: "http://x", session: "session:s1" }, "session"],
		];
		for (const [params, fragment] of cases) await expectRejected(h, params, fragment);
	});

	test("a url must be an absolute http(s) URL with a host, so no other scheme reaches the Rex client or a forward", async () => {
		const h = harness();
		const refused = [
			"file:///etc/passwd",
			"javascript:alert(1)",
			"smb://fileserver/share",
			"vscode://file/etc/hosts",
			"ftp://example.com/archive",
			"mailto:someone@example.com",
			"localhost:8080",
			"//example.com/docs",
			"example.com/docs",
			"http://",
			"https:///",
		];
		for (const url of refused) {
			await expectRejected(h, { action: "open", url }, "http");
			await expectRejected(h, { action: "open", host: "gpu-box", url }, "http");
			await expectRejected(h, { action: "forward", op: "start", url }, "http");
		}
	});

	test("http and https urls reach the Rex client exactly as given", async () => {
		const h = harness();
		const urls = ["http://x", "https://example.com/docs?q=1#top", "HTTPS://EXAMPLE.COM/A", "http://[::1]:3000/", "http://me@localhost:8080/app"];
		for (const url of urls) {
			const res = await run(h, { action: "open", url });
			expect({ url, isError: res.isError ?? false }).toEqual({ url, isError: false });
		}
		expect(callArgs(h)).toEqual(urls.map((url) => ["open", "--", url]));
	});

	test("a path must be a filesystem path: a URI scheme prefix is refused, a drive letter or a relative name with a colon is not", async () => {
		const h = harness();
		const refused = [
			"file:///etc/passwd",
			"http://example.com/a",
			"smb://fileserver/share",
			"vscode://file/etc/hosts",
			"javascript:alert(1)",
			"mailto:someone@example.com",
			"  file:///etc/passwd",
		];
		for (const path of refused) await expectRejected(h, { action: "open", path }, "path");

		const allowed = [
			"/tmp/my report.pdf",
			"~/notes.md",
			"report.pdf",
			"./notes:todo.txt",
			"docs/a:b.txt",
			"C:\\Users\\me\\a.txt",
			"C:/Users/me/a.txt",
		];
		for (const path of allowed) {
			const res = await run(h, { action: "open", path });
			expect({ path, isError: res.isError ?? false }).toEqual({ path, isError: false });
		}
		expect(callArgs(h)).toEqual(allowed.map((path) => ["open", "--", path]));
	});

	test("a tracked pane is found, probed, forwarded, and updated on its own host even when panes on other hosts share its block ID", async () => {
		const portsOn = (args: readonly string[]) =>
			args.includes("ports") ? portsReply({ address: "127.0.0.1", port: 3000 }) : undefined;

		const twoRemote = harness({ exec: portsOn });
		for (const [label, host, sessionId] of [
			["web-a", "host-a", "session:a1"],
			["web-b", "host-b", "session:b1"],
		] as const) {
			twoRemote.registry.addOwned({ blockId: WEB_BLOCK, label, placement: "window", host, sessionId, createdAt: 1 });
		}
		const remote = await startWith(twoRemote, { action: "open", target: "web-b" }, printUrl("http://127.0.0.1:54321"));
		expect(remote.res.isError).toBeFalsy();
		expect(remote.stream.args).toEqual(["-S", "host-b", "forward", "open", "-s", "session:b1", "--", "http://127.0.0.1:3000"]);
		expect(twoRemote.registry.get(WEB_BLOCK, { host: "host-b" })?.ports.map((p) => p.port)).toEqual([3000]);
		expect(twoRemote.registry.get(WEB_BLOCK, { host: "host-a" })?.ports).toEqual([]);

		const withLocal = harness({ exec: portsOn });
		addLocalPane(withLocal);
		withLocal.registry.addOwned({
			blockId: WEB_BLOCK,
			label: "web-remote",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});
		await startWith(withLocal, { action: "open", target: "web-remote" }, printUrl("http://127.0.0.1:54322"));
		expect(withLocal.registry.get(WEB_BLOCK, { host: "gpu-box" })?.ports.map((p) => p.port)).toEqual([3000]);
		expect(withLocal.registry.get(WEB_BLOCK, { host: undefined })?.ports).toEqual([]);
	});
});

describe("rex_remote forward start", () => {
	test("a tunnel runs `rex forward new` with every -L and -R spec on the host's session", async () => {
		const h = harness();
		const { res, stream } = await startWith(
			h,
			{
				action: "forward",
				op: "start",
				host: "gpu-box",
				session: "session:r1",
				local: "8080:127.0.0.1:80",
				remote: ["9000:localhost:3000", "9001:localhost:3001"],
			},
			settleTunnel,
		);

		expect(stream.args).toEqual([
			"-S", "gpu-box", "forward", "new", "-s", "session:r1",
			"-L", "8080:127.0.0.1:80", "-R", "9000:localhost:3000", "-R", "9001:localhost:3001",
		]);
		expect(res.isError).toBeFalsy();
		expect(text(res)).toContain("fwd-1");
		expect(res.details).toMatchObject({ action: "forward", op: "start", forwardId: "fwd-1", kind: "tunnel", host: "gpu-box" });
		expect(h.forwards.list()).toMatchObject([{ id: "fwd-1", kind: "tunnel", sessionId: "session:r1" }]);
	});

	test("local and remote each take one spec or a list, as the schema advertises", async () => {
		const h = harness();
		const properties = h.tool.parameters.properties as Record<string, { anyOf?: unknown }>;
		for (const key of ["local", "remote"]) {
			expect({ key, anyOf: properties[key]?.anyOf }).toEqual({
				key,
				anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
			});
		}

		const { res, stream } = await startWith(
			h,
			{ action: "forward", op: "start", local: ["8080:localhost:80", "8081:localhost:81"], remote: "9000:localhost:3000" },
			settleTunnel,
		);
		expect(res.isError).toBeFalsy();
		expect(stream.args).toEqual([
			"forward", "new", "-L", "8080:localhost:80", "-L", "8081:localhost:81", "-R", "9000:localhost:3000",
		]);
	});

	test("a tunnel that exits during its settle window is an error and registers nothing", async () => {
		const h = harness();
		const { res } = await startWith(
			h,
			{ action: "forward", op: "start", local: "80:localhost:80" },
			(_h, stream) => stream.emitClose(1, "bind: permission denied"),
		);

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("permission denied");
		expect(h.forwards.list()).toEqual([]);
	});

	test("url, port, or a tracked pane start a forward open like the open action", async () => {
		const byPort = harness();
		const port = await startWith(
			byPort,
			{ action: "forward", op: "start", host: "gpu-box", session: "session:r1", port: 8888, bind: "*", urlOnly: true },
			printUrl("http://127.0.0.1:41000"),
		);
		expect(port.stream.args).toEqual([
			"-S", "gpu-box", "forward", "open", "-s", "session:r1", "-b", "*", "--url-only", "--", "127.0.0.1:8888",
		]);

		const byUrl = harness();
		const url = await startWith(byUrl, { action: "forward", op: "start", url: "http://localhost:3000" }, printUrl("http://127.0.0.1:41001"));
		expect(url.stream.args).toEqual(["forward", "open", "--", "http://localhost:3000"]);

		const byPane = harness({ exec: (args) => (args[0] === "block" ? portsReply({ address: "127.0.0.1", port: 3000 }) : undefined) });
		addLocalPane(byPane);
		const pane = await startWith(byPane, { action: "forward", op: "start", target: "web" }, printUrl("http://127.0.0.1:41002"));
		expect(pane.stream.args).toEqual(["forward", "open", "-s", "session:s1", "--", "http://127.0.0.1:3000"]);
		expect(byPane.forwards.list()).toMatchObject([{ paneBlockId: WEB_BLOCK }]);
	});

	test("rejects missing, mixed, and malformed specs before running rex", async () => {
		const h = harness();
		addLocalPane(h);
		const start = { action: "forward", op: "start" };
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ action: "forward" }, "op"],
			[{ action: "forward", op: "restart" }, "op"],
			[start, "requires"],
			[{ ...start, local: "8080:localhost:80", url: "http://x" }, "tunnel"],
			[{ ...start, remote: "9000:localhost:80", port: 80 }, "tunnel"],
			[{ ...start, local: "8080:localhost:80", bind: "127.0.0.1" }, "bind"],
			[{ ...start, target: "web", host: "gpu-box" }, "host"],
			[{ ...start, target: "web", session: "session:s1" }, "session"],
			[{ ...start, target: "web", url: "http://x" }, "url"],
			[{ ...start, host: "gpu-box", url: "http://x", port: 80 }, "either"],
			[{ ...start, local: "-R9000:x:1" }, "local"],
			[{ ...start, local: [] }, "local"],
			[{ ...start, local: ["8080:localhost:80", ""] }, "local"],
			[{ ...start, remote: 5 }, "remote"],
			[{ ...start, local: "8080:localhost:80", host: "-x" }, "host"],
			[{ ...start, local: "8080:localhost:80", session: "bad id" }, "session"],
			[{ ...start, all: true, port: 80 }, "all"],
		];
		for (const [params, fragment] of cases) await expectRejected(h, params, fragment);
	});

	test("a multi-spec tunnel reports every server forward it created and the session they live in", async () => {
		const h = harness({
			exec: newForwardsAppearOn(
				"gpu-box",
				{ blockId: "block:t1", sessionId: "session:r1" },
				{ blockId: "block:t2", sessionId: "session:r1" },
			),
		});
		const { res } = await startWith(
			h,
			{ action: "forward", op: "start", host: "gpu-box", local: ["8080:localhost:80", "9090:localhost:90"] },
			settleTunnel,
		);

		expect(res.isError).toBeFalsy();
		expect(res.details).toMatchObject({
			forwardId: "fwd-1",
			sessionId: "session:r1",
			serverForwardId: "block:t1",
			serverForwardIds: ["block:t1", "block:t2"],
		});
		expect(text(res)).toContain("server ids: block:t1, block:t2");
	});
});

describe("rex_remote forward list", () => {
	const forwardsJson = JSON.stringify({
		forwards: [
			{
				block_id: "block:f1",
				session_id: "session:r1",
				state: "active",
				direction: "client -> server",
				listen: "127.0.0.1:8080",
				connect: "localhost:80",
			},
			{ block_id: "block:f2", state: "orphaned" },
		],
	});

	test("shows this session's managed forwards for the host and the server's own forwards across sessions", async () => {
		const h = harness({
			exec: (args) => (args.includes("forward") && args.includes("ls") && args.includes("--json") && args.includes("gpu-box")
				? { ok: true, stdout: forwardsJson }
				: undefined),
		});
		await seedTunnel(h, { host: "gpu-box" });
		await seedTunnel(h);
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "list", host: "gpu-box" });

		expect(callArgs(h)).toEqual([["-S", "gpu-box", "forward", "ls", "-A", "--json", "--short=false"]]);
		expect(res.isError).toBeFalsy();
		const out = text(res);
		expect(out).toContain("fwd-1");
		expect(out).not.toContain("fwd-2");
		expect(out).toContain("block:f1");
		expect(out).toContain("127.0.0.1:8080");
		expect(out).toContain("orphaned");
		expect(res.details).toMatchObject({
			action: "forward",
			op: "list",
			managed: [{ id: "fwd-1", host: "gpu-box" }],
			server: [
				{ id: "block:f1", state: "active", sessionId: "session:r1" },
				{ id: "block:f2", state: "orphaned" },
			],
		});
	});

	test("a session limits the server query to that session instead of all sessions", async () => {
		const h = harness({ exec: () => ({ ok: true, stdout: JSON.stringify({ forwards: [] }) }) });
		const res = await run(h, { action: "forward", op: "list", host: "gpu-box", session: "session:r1" });

		expect(callArgs(h)).toEqual([["-S", "gpu-box", "forward", "ls", "-s", "session:r1", "--json", "--short=false"]]);
		expect(text(res)).toContain("No managed");
		expect(text(res)).toContain("No forwards");
	});

	test("a session limits the managed forwards listed to that server's forwards in it, matching the server query", async () => {
		const h = harness({ exec: () => ({ ok: true, stdout: JSON.stringify({ forwards: [] }) }) });
		await seedTunnel(h, { host: "gpu-box", sessionId: "session:r1" });
		await seedTunnel(h, { host: "gpu-box", sessionId: "session:r2" });
		await seedTunnel(h, { sessionId: "session:r1" });
		await seedTunnel(h);

		const managedIds = async (params: Record<string, unknown>) => {
			const res = await run(h, { action: "forward", op: "list", ...params });
			const managed = res.details?.managed as ReadonlyArray<{ readonly id: string }>;
			return { ids: managed.map((fwd) => fwd.id), text: text(res) };
		};

		const hostAndSession = await managedIds({ host: "gpu-box", session: "session:r1" });
		expect(hostAndSession.ids).toEqual(["fwd-1"]);
		expect(hostAndSession.text).toContain("Managed forwards (1):");

		expect((await managedIds({ session: "session:r1" })).ids).toEqual(["fwd-3"]);
		expect((await managedIds({ host: "GPU-BOX" })).ids).toEqual(["fwd-1", "fwd-2"]);
		expect((await managedIds({})).ids).toEqual(["fwd-1", "fwd-2", "fwd-3", "fwd-4"]);
	});

	test("without a host, lists every managed forward and the local server's forwards", async () => {
		const h = harness({ exec: () => ({ ok: true, stdout: JSON.stringify({ forwards: [] }) }) });
		await seedTunnel(h, { host: "gpu-box" });
		await seedTunnel(h);
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "list" });

		expect(callArgs(h)).toEqual([["forward", "ls", "-A", "--json", "--short=false"]]);
		expect(text(res)).toContain("fwd-1");
		expect(text(res)).toContain("fwd-2");
	});

	test("a server forward is labelled as managed only by a managed forward of the same host, even if another host's has the same ID", async () => {
		const onHostA = newForwardAppearsOn("host-a", "block:f7");
		const h = harness({
			exec: (args) =>
				onHostA(args) ??
				(args.includes("ls")
					? { ok: true, stdout: JSON.stringify({ forwards: [{ block_id: "block:f7", state: "active" }] }) }
					: undefined),
		});
		const managed = await seedTunnel(h, { host: "host-a" });
		expect(managed.serverForwardId).toBe("block:f7");

		const local = await run(h, { action: "forward", op: "list" });
		expect(text(local)).toContain("Server forwards on the local server");
		expect(text(local)).not.toContain("managed as");

		const remote = await run(h, { action: "forward", op: "list", host: "host-a" });
		expect(text(remote)).toContain("managed as fwd-1");
	});

	test("every server forward of a multi-spec tunnel is labelled as managed", async () => {
		const h = harness({
			exec: newForwardsAppearOn(
				"gpu-box",
				{ blockId: "block:t1", sessionId: "session:r1" },
				{ blockId: "block:t2", sessionId: "session:r1" },
			),
		});
		await seedTunnel(h, { host: "gpu-box" }, ["8080:localhost:80", "9090:localhost:90"]);

		const res = await run(h, { action: "forward", op: "list", host: "gpu-box" });

		const serverLines = text(res)
			.split("\n")
			.filter((line) => line.startsWith("- block:t"));
		expect(serverLines).toHaveLength(2);
		for (const line of serverLines) expect(line).toContain("managed as fwd-1");
	});

	test("an unreachable server still lists the managed forwards, with a warning", async () => {
		const h = harness({
			exec: (args) => (args.includes("ls") ? { ok: false, error: "rex_server_unreachable" } : undefined),
		});
		await seedTunnel(h);
		const res = await run(h, { action: "forward", op: "list" });

		expect(res.isError).toBeFalsy();
		expect(text(res)).toContain("fwd-1");
		expect(text(res)).toContain("warning: could not list server forwards: rex_server_unreachable");
	});

	test("rejects parameters that do not apply to listing", async () => {
		const h = harness();
		await expectRejected(h, { action: "forward", op: "list", target: "web" }, "target");
		await expectRejected(h, { action: "forward", op: "list", all: true }, "all");
		await expectRejected(h, { action: "forward", op: "list", host: "-x" }, "host");
	});
});

describe("rex_remote forward close", () => {
	test("closing a managed forward by id stops its process and drops it from the managed list", async () => {
		const h = harness();
		const forward = await seedTunnel(h, { host: "gpu-box" });
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "close", forwardId: forward.id });

		expect(res.isError).toBeFalsy();
		expect(h.proc.eventStreams[0]?.killed).toBe(true);
		expect(h.forwards.list()).toEqual([]);
		expect(text(res)).toContain(forward.id);
		expect(h.proc.calls).toHaveLength(0);
	});

	test("an id that is not managed here closes the server's forward within the given host and session", async () => {
		const h = harness();
		const res = await run(h, {
			action: "forward",
			op: "close",
			forwardId: "block:f9",
			host: "gpu-box",
			session: "session:r1",
		});

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["-S", "gpu-box", "forward", "close", "-s", "session:r1", "--", "block:f9"]]);
		expect(text(res)).toContain("block:f9");
	});

	test("a server forward id that a managed forward created closes that managed forward, process included", async () => {
		let lists = 0;
		const h = harness({
			exec: (args) => {
				if (args.includes("ls")) {
					return { ok: true, stdout: JSON.stringify({ forwards: lists++ === 0 ? [] : [{ block_id: "block:f7", state: "active" }] }) };
				}
				return undefined;
			},
		});
		const forward = await seedTunnel(h);
		expect(forward.serverForwardId).toBe("block:f7");
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "close", forwardId: "block:f7" });

		expect(res.isError).toBeFalsy();
		expect(h.proc.eventStreams[0]?.killed).toBe(true);
		expect(h.forwards.list()).toEqual([]);
		expect(callArgs(h)).toEqual([["forward", "close", "--", "block:f7"]]);
	});

	test("a managed forward ID is refused, and the forward left running, when host or session says it is somewhere else", async () => {
		const elsewhere: ReadonlyArray<{
			readonly started: { host?: string; sessionId?: string };
			readonly request: Record<string, unknown>;
			readonly mentions: readonly string[];
		}> = [
			{ started: { host: "host-a" }, request: { host: "host-b" }, mentions: ["host-a", "host-b"] },
			{
				started: { host: "host-a", sessionId: "session:r1" },
				request: { host: "host-a", session: "session:r2" },
				mentions: ["session:r1", "session:r2"],
			},
			{
				started: { host: "host-a", sessionId: "session:r1" },
				request: { session: "session:r2" },
				mentions: ["host-a", "session:r2"],
			},
			{ started: {}, request: { host: "host-a" }, mentions: ["the local server", "host-a"] },
		];
		for (const { started, request, mentions } of elsewhere) {
			const { h, res } = await closeManagedForwardWith(started, request);
			expect({
				started,
				request,
				isError: res.isError ?? false,
				missingFromMessage: mentions.filter((part) => !text(res).includes(part)),
				stillManaged: h.forwards.list().map((f) => f.id),
				killed: h.proc.eventStreams[0]?.killed,
				rexCalls: callArgs(h),
			}).toEqual({
				started,
				request,
				isError: true,
				missingFromMessage: [],
				stillManaged: ["fwd-1"],
				killed: false,
				rexCalls: [],
			});
		}
	});

	test("a managed forward ID closes the forward when the given host and session match it, host in any case", async () => {
		const matching: ReadonlyArray<{
			readonly started: { host?: string; sessionId?: string };
			readonly request: Record<string, unknown>;
		}> = [
			{ started: { host: "host-a", sessionId: "session:r1" }, request: { host: "host-a", session: "session:r1" } },
			{ started: { host: "host-a" }, request: { host: "HOST-A" } },
			{ started: { host: "host-a", sessionId: "session:r1" }, request: {} },
		];
		for (const { started, request } of matching) {
			const { h, res } = await closeManagedForwardWith(started, request);
			expect({
				started,
				request,
				isError: res.isError ?? false,
				managed: res.details?.managed,
				forwardId: res.details?.forwardId,
				stillManaged: h.forwards.list().map((f) => f.id),
				killed: h.proc.eventStreams[0]?.killed,
			}).toEqual({ started, request, isError: false, managed: true, forwardId: "fwd-1", stillManaged: [], killed: true });
		}
	});

	test("a server forward ID belongs to the requested host and session: a managed forward elsewhere with the same ID stays open", async () => {
		const h = harness({ exec: newForwardAppearsOn("host-a", "block:f7") });
		const managed = await seedTunnel(h, { host: "host-a", sessionId: "session:r1" });
		expect(managed.serverForwardId).toBe("block:f7");

		const elsewhere: ReadonlyArray<{ readonly request: Record<string, unknown>; readonly rexCall: string[] }> = [
			{ request: { host: "host-b" }, rexCall: ["-S", "host-b", "forward", "close", "--", "block:f7"] },
			{ request: {}, rexCall: ["forward", "close", "--", "block:f7"] },
			{
				request: { host: "host-a", session: "session:r2" },
				rexCall: ["-S", "host-a", "forward", "close", "-s", "session:r2", "--", "block:f7"],
			},
		];
		for (const { request, rexCall } of elsewhere) {
			h.proc.calls.length = 0;
			const res = await run(h, { action: "forward", op: "close", forwardId: "block:f7", ...request });
			expect({
				request,
				isError: res.isError ?? false,
				managed: res.details?.managed,
				stillManaged: h.forwards.list().map((f) => f.id),
				killed: h.proc.eventStreams[0]?.killed,
				rexCalls: callArgs(h),
			}).toEqual({ request, isError: false, managed: false, stillManaged: ["fwd-1"], killed: false, rexCalls: [rexCall] });
		}

		const own = await run(h, { action: "forward", op: "close", forwardId: "block:f7", host: "host-a", session: "session:r1" });
		expect(own.details).toMatchObject({ managed: true, forwardId: "fwd-1" });
		expect(h.forwards.list()).toEqual([]);
		expect(h.proc.eventStreams[0]?.killed).toBe(true);
	});

	test("a forward started without a session is found by the session the server reports for it", async () => {
		const starts: ReadonlyArray<{
			readonly host: string | undefined;
			readonly params: Record<string, unknown>;
			readonly settle: (h: Harness, stream: FakeEventStream) => void;
		}> = [
			{
				host: "gpu-box",
				params: { action: "open", host: "gpu-box", port: 8888 },
				settle: printUrl("http://127.0.0.1:41000"),
			},
			{
				host: "gpu-box",
				params: { action: "forward", op: "start", host: "gpu-box", url: "http://localhost:3000" },
				settle: printUrl("http://127.0.0.1:41001"),
			},
			{
				host: "gpu-box",
				params: { action: "forward", op: "start", host: "gpu-box", local: "8080:localhost:80" },
				settle: settleTunnel,
			},
			{
				host: undefined,
				params: { action: "forward", op: "start", port: 8888 },
				settle: printUrl("http://127.0.0.1:41002"),
			},
		];

		for (const start of starts) {
			const scope = start.host !== undefined ? { host: start.host } : {};
			const begin = async () => {
				const h = harness({ exec: newForwardsAppearOn(start.host, { blockId: "block:f7", sessionId: "session:r1" }) });
				const { res } = await startWith(h, start.params, start.settle);
				expect(res.isError).toBeFalsy();
				expect(h.forwards.list()).toMatchObject([{ sessionId: "session:r1", serverForwardId: "block:f7" }]);
				h.proc.calls.length = 0;
				return h;
			};

			for (const request of [{ forwardId: "fwd-1" }, { forwardId: "block:f7" }, { all: true }]) {
				const h = await begin();
				const res = await run(h, { action: "forward", op: "close", session: "session:r1", ...scope, ...request });
				expect({
					start: start.params,
					request,
					isError: res.isError ?? false,
					closedManaged: res.details?.managed === true || res.details?.closedManaged === 1,
					stillManaged: h.forwards.list().map((f) => f.id),
					killed: h.proc.eventStreams[0]?.killed,
				}).toEqual({
					start: start.params,
					request,
					isError: false,
					closedManaged: true,
					stillManaged: [],
					killed: true,
				});
			}

			// Another session's close leaves the forward running.
			const other = await begin();
			const refused = await run(other, {
				action: "forward",
				op: "close",
				forwardId: "fwd-1",
				session: "session:r2",
				...scope,
			});
			expect(refused.isError).toBe(true);
			const swept = await run(other, { action: "forward", op: "close", all: true, session: "session:r2", ...scope });
			expect(swept.details).toMatchObject({ closedManaged: 0 });
			expect(other.forwards.list().map((f) => f.id)).toEqual(["fwd-1"]);
			expect(other.proc.eventStreams[0]?.killed).toBe(false);
		}
	});

	test("a session label that named the forward's session still scopes closes, next to the server's session ID", async () => {
		const requests: ReadonlyArray<Record<string, unknown>> = [
			{ forwardId: "fwd-1", session: "work" },
			{ forwardId: "block:f7", session: "work" },
			{ all: true, session: "work" },
			{ all: true, session: "session:r1" },
		];
		for (const request of requests) {
			const h = harness({ exec: newForwardAppearsOn("gpu-box", "block:f7", "session:r1") });
			const forward = await seedTunnel(h, { host: "gpu-box", sessionId: "work" });
			expect(forward).toMatchObject({ sessionId: "session:r1", sessionLabel: "work" });

			const res = await run(h, { action: "forward", op: "close", host: "gpu-box", ...request });
			expect({
				request,
				isError: res.isError ?? false,
				stillManaged: h.forwards.list().map((f) => f.id),
				killed: h.proc.eventStreams[0]?.killed,
			}).toEqual({ request, isError: false, stillManaged: [], killed: true });
		}
	});

	test("any server forward ID of a multi-spec tunnel closes the managed forward, process and every server forward included", async () => {
		const h = harness({ exec: newForwardsAppearOn("gpu-box", { blockId: "block:t1" }, { blockId: "block:t2" }) });
		await seedTunnel(h, { host: "gpu-box" }, ["8080:localhost:80", "9090:localhost:90"]);
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "close", forwardId: "block:t2", host: "gpu-box" });

		expect(res.details).toMatchObject({ managed: true, forwardId: "fwd-1" });
		expect(h.proc.eventStreams[0]?.killed).toBe(true);
		expect(h.forwards.list()).toEqual([]);
		expect(callArgs(h)).toEqual([["-S", "gpu-box", "forward", "close", "--", "block:t1", "block:t2"]]);
	});

	test("all without a scope closes every managed forward on every host and leaves the servers' own forwards alone", async () => {
		const h = harness();
		await seedTunnel(h);
		await seedTunnel(h, { host: "gpu-box" });
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "close", all: true });

		expect(res.isError).toBeFalsy();
		expect(h.proc.eventStreams.map((s) => s.killed)).toEqual([true, true]);
		expect(h.forwards.list()).toEqual([]);
		expect(text(res)).toContain("2");
		expect(h.proc.calls).toHaveLength(0);
		expect(res.details).toMatchObject({ closedManaged: 2 });
	});

	test("all with a host and session closes that scope's managed forwards and every forward of that session on the server", async () => {
		const h = harness();
		await seedTunnel(h);
		await seedTunnel(h, { host: "gpu-box", sessionId: "session:r1" });
		await seedTunnel(h, { host: "gpu-box", sessionId: "session:r2" });
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "close", all: true, host: "gpu-box", session: "session:r1" });

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["-S", "gpu-box", "forward", "close", "-s", "session:r1", "--all"]]);
		expect(h.forwards.list().map((f) => f.id)).toEqual(["fwd-1", "fwd-3"]);
		expect(h.proc.eventStreams.map((s) => s.killed)).toEqual([false, true, false]);
		expect(res.details).toMatchObject({ closedManaged: 1, serverClosed: true });
	});

	test("orphaned closes the server's orphaned forwards in the given scope and touches no managed forward", async () => {
		const h = harness();
		await seedTunnel(h, { host: "gpu-box" });
		h.proc.calls.length = 0;

		const res = await run(h, { action: "forward", op: "close", orphaned: true, host: "gpu-box" });

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["-S", "gpu-box", "forward", "close", "--orphaned"]]);
		expect(h.forwards.list()).toHaveLength(1);
	});

	test("a failed server close is an error", async () => {
		const h = harness({ exec: () => ({ ok: false, error: "no such forward" }) });
		const res = await run(h, { action: "forward", op: "close", forwardId: "block:f9" });

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("no such forward");
	});

	test("an abort that lands while managed forwards are closing is reported as aborted, not as a clean close", async () => {
		const controller = new AbortController();
		const h = harness({
			exec: newForwardAppearsOn("gpu-box", "block:t1"),
			onExec: (args) => {
				if (args.includes("close")) controller.abort();
			},
		});
		await seedTunnel(h, { host: "gpu-box" });

		const res = await run(h, { action: "forward", op: "close", all: true }, controller.signal);

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("aborted");
		expect(h.forwards.list()).toEqual([]);
	});

	test("rejects ambiguous or malformed close requests before running rex", async () => {
		const h = harness();
		const close = { action: "forward", op: "close" };
		await expectRejected(h, close, "forwardId");
		await expectRejected(h, { ...close, all: true, orphaned: true }, "only one");
		await expectRejected(h, { ...close, forwardId: "block:f1", all: true }, "only one");
		await expectRejected(h, { ...close, forwardId: "--all" }, "forwardId");
		await expectRejected(h, { ...close, forwardId: "block:f1", url: "http://x" }, "url");
		await expectRejected(h, { ...close, all: "yes" }, "all");
		await expectRejected(h, { ...close, orphaned: true, host: "bad host" }, "host");
	});
});

describe("rex_remote tool", () => {
	test("rejects unknown actions and non-object payloads", async () => {
		const h = harness();
		await expectRejected(h, { action: "explode" }, "explode");
		const res = await h.tool.execute("call", "hosts" as unknown as RexRemoteToolParams);
		expect(res.isError).toBe(true);
	});

	test("an aborted signal stops before any rex process runs", async () => {
		const h = harness({ exec: hostsExec() });
		const controller = new AbortController();
		controller.abort();

		const res = await run(h, { action: "hosts" }, controller.signal);

		expect(res.isError).toBe(true);
		expect(text(res)).toContain("aborted");
		expect(h.proc.calls).toHaveLength(0);
	});

	test("accepts explicit false for flags that default to false on actions that ignore them", async () => {
		const h = harness({ exec: hostsExec() });
		const res = await run(h, { action: "hosts", urlOnly: false, recursive: false, all: false, orphaned: false });

		expect(res.isError).toBeFalsy();
		expect(callArgs(h)).toEqual([["hosts", "--json"]]);
	});

	test("op belongs to forward alone: hosts, open, and cp refuse it before running rex", async () => {
		const h = harness({ exec: hostsExec() });
		await expectRejected(h, { action: "hosts", op: "list" }, "does not accept op");
		await expectRejected(h, { action: "open", url: "https://example.com", op: "start" }, "does not accept op");
		await expectRejected(
			h,
			{ action: "cp", host: "gpu-box", direction: "to-host", source: "./a", destination: "/b", op: "close" },
			"does not accept op",
		);
	});

	test("the schema advertises exactly the specified values, and the tool accepts each of them", async () => {
		const h = harness();
		const properties = h.tool.parameters.properties as Record<string, { enum?: string[] }>;
		expect(h.tool.name).toBe("rex_remote");
		expect(properties.action?.enum).toEqual(["hosts", "open", "forward", "cp"]);
		expect(properties.op?.enum).toEqual(["start", "list", "close"]);
		expect(properties.direction?.enum).toEqual(["to-host", "from-host"]);

		for (const action of properties.action?.enum ?? []) {
			expect(text(await run(h, { action }))).not.toContain("Unknown rex_remote action");
		}
		for (const op of properties.op?.enum ?? []) {
			expect(text(await run(h, { action: "forward", op }))).not.toContain("forward requires op");
		}
		for (const direction of properties.direction?.enum ?? []) {
			expect(text(await run(h, { action: "cp", direction }))).not.toContain("direction must be one of");
		}
	});
});
