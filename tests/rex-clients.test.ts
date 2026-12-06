import { describe, expect, test } from "bun:test";
import {
	classifySessionClients,
	createSessionClientCache,
	parseClientList,
	type RexClientInfo,
	type RexClientListResult,
	type RexConnectedClient,
} from "../src/rex-clients.ts";

function client(
	id: string,
	info?: Partial<RexClientInfo>,
	extra: Partial<RexConnectedClient> = {},
): RexConnectedClient {
	return {
		clientId: id,
		connectionState: "connected",
		sessionIds: ["s1"],
		...(info ? { info: { kind: "app", platform: "macos", ...info } as RexClientInfo } : {}),
		...extra,
	};
}

describe("parseClientList", () => {
	test("parses app, cli, and lost clients with every field preserved", () => {
		const parsed = parseClientList({
			clients: [
				{
					client_id: "c1",
					connection_state: "connected",
					connected_at: "2026-12-06T10:00:00Z",
					session_ids: ["s1", "s2"],
					info: { kind: "app", platform: "macos", name: "Rex", version: "0.1.0", label: "Ada" },
				},
				{
					client_id: "c2",
					connection_state: "lost",
					session_ids: ["s1"],
					info: { kind: "cli", platform: "linux" },
				},
			],
		});
		expect(parsed).toEqual([
			{
				clientId: "c1",
				connectionState: "connected",
				connectedAt: "2026-12-06T10:00:00Z",
				sessionIds: ["s1", "s2"],
				info: { kind: "app", platform: "macos", name: "Rex", version: "0.1.0", label: "Ada" },
			},
			{
				clientId: "c2",
				connectionState: "lost",
				sessionIds: ["s1"],
				info: { kind: "cli", platform: "linux" },
			},
		]);
	});

	test("clients: null and an empty array both mean no clients", () => {
		expect(parseClientList({ clients: null })).toEqual([]);
		expect(parseClientList({ clients: [] })).toEqual([]);
	});

	test("rejects anything that is not an object with a clients array or null", () => {
		expect(parseClientList(null)).toBeNull();
		expect(parseClientList("x")).toBeNull();
		expect(parseClientList([])).toBeNull();
		expect(parseClientList({})).toBeNull();
		expect(parseClientList({ clients: "nope" })).toBeNull();
		expect(parseClientList({ clients: {} })).toBeNull();
	});

	test("normalizes unknown kind/platform to other and missing or unknown state to connected", () => {
		const [a, b, c] = parseClientList({
			clients: [
				{ client_id: "a", info: { kind: "toaster", platform: "plan9" } },
				{ client_id: "b", connection_state: "weird", info: { kind: "agent", platform: "web" } },
				{ client_id: "c", connection_state: "lost", info: { kind: "app", platform: "freebsd" } },
			],
		})!;
		expect(a).toEqual({
			clientId: "a",
			connectionState: "connected",
			sessionIds: [],
			info: { kind: "other", platform: "other" },
		});
		expect(b?.connectionState).toBe("connected");
		expect(b?.info).toEqual({ kind: "agent", platform: "web" });
		expect(c?.connectionState).toBe("lost");
		expect(c?.info?.platform).toBe("freebsd");
	});

	test("skips entries without a client id, drops non-string session ids, and tolerates missing info", () => {
		const parsed = parseClientList({
			clients: [
				null,
				"x",
				{ session_ids: ["s1"] },
				{ client_id: "", session_ids: ["s1"] },
				{ client_id: "ok", session_ids: ["s1", 7, "", "s2"] },
			],
		});
		expect(parsed).toEqual([{ clientId: "ok", connectionState: "connected", sessionIds: ["s1", "s2"] }]);
	});

	test("ignores empty or non-string info text fields", () => {
		const [c] = parseClientList({
			clients: [{ client_id: "c", info: { kind: "app", platform: "ios", name: "", version: 3, label: null } }],
		})!;
		expect(c?.info).toEqual({ kind: "app", platform: "ios" });
	});
});

describe("classifySessionClients", () => {
	test("no clients is detached", () => {
		expect(classifySessionClients([])).toEqual({
			interactiveApps: [],
			hasInteractiveApp: false,
			isMobileOnly: false,
			platforms: [],
			display: "none (detached)",
		});
	});

	test("macOS app only", () => {
		const mac = client("c1", { platform: "macos", label: "Ada" });
		const res = classifySessionClients([mac]);
		expect(res.interactiveApps).toEqual([mac]);
		expect(res.hasInteractiveApp).toBe(true);
		expect(res.isMobileOnly).toBe(false);
		expect(res.platforms).toEqual(["macos"]);
		expect(res.display).toBe('macos ("Ada")');
	});

	test("an app without a label shows just its platform", () => {
		expect(classifySessionClients([client("c1", { platform: "windows" })]).display).toBe("windows");
	});

	test("iOS-only is mobile-only", () => {
		const res = classifySessionClients([client("c1", { platform: "ios", label: "Phone" })]);
		expect(res.isMobileOnly).toBe(true);
		expect(res.hasInteractiveApp).toBe(true);
		expect(res.display).toBe('ios ("Phone")');
	});

	test("macOS plus iOS is not mobile-only and lists platforms uniquely in connection order", () => {
		const res = classifySessionClients([
			client("c1", { platform: "ios", label: "Phone" }),
			client("c2", { platform: "macos" }),
			client("c3", { platform: "ios", label: "Pad" }),
		]);
		expect(res.isMobileOnly).toBe(false);
		expect(res.platforms).toEqual(["ios", "macos"]);
		expect(res.display).toBe('ios ("Phone"), macos, ios ("Pad")');
	});

	test("a lost app does not count as interactive", () => {
		const res = classifySessionClients([
			client("c1", { platform: "macos" }, { connectionState: "lost" }),
			client("c2", { platform: "ios" }),
		]);
		expect(res.interactiveApps.map((c) => c.clientId)).toEqual(["c2"]);
		expect(res.isMobileOnly).toBe(true);
		const onlyLost = classifySessionClients([client("c1", { platform: "macos" }, { connectionState: "lost" })]);
		expect(onlyLost.hasInteractiveApp).toBe(false);
		expect(onlyLost.display).toBe("none (detached)");
	});

	test("cli and agent clients alone leave the session detached", () => {
		const res = classifySessionClients([
			client("c1", { kind: "cli", platform: "linux" }),
			client("c2", { kind: "agent", platform: "linux" }),
			client("c3", { kind: "other", platform: "other" }),
			{ clientId: "c4", connectionState: "connected", sessionIds: [] },
		]);
		expect(res.hasInteractiveApp).toBe(false);
		expect(res.isMobileOnly).toBe(false);
		expect(res.platforms).toEqual([]);
		expect(res.display).toBe("none (detached)");
	});

	test("sanitizes and bounds labels", () => {
		const res = classifySessionClients([
			client("c1", { platform: "macos", label: "A\x1b[31mda\n\u202eEvil\u0000" }),
			client("c2", { platform: "linux", label: "x".repeat(200) }),
			client("c3", { platform: "web", label: " \n\t " }),
		]);
		const parts = res.display.split(", ");
		expect(parts[0]).toBe('macos ("A da Evil")');
		expect(parts[1]).toBe(`linux ("${"x".repeat(47)}…")`);
		expect(parts[2]).toBe("web");
		expect(res.display).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202e]/);
	});
});

describe("createSessionClientCache", () => {
	function stubRex(responder: (sessionId: string | undefined, signal?: AbortSignal) => Promise<RexClientListResult>) {
		const calls: Array<{ sessionId?: string; server?: string }> = [];
		return {
			calls,
			rex: {
				listClients: async (
					options?: { readonly sessionId?: string; readonly server?: string },
					signal?: AbortSignal,
				) => {
					calls.push({ ...(options ?? {}) });
					return responder(options?.sessionId, signal);
				},
			},
		};
	}
	const okClients = (...clients: RexConnectedClient[]): RexClientListResult => ({ ok: true, clients });

	test("refresh stores the summary and getCached returns it only for that session", async () => {
		const { rex, calls } = stubRex(async () => okClients(client("c1", { platform: "macos" })));
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		expect(cache.getCached("s1")).toBeUndefined();
		const summary = await cache.refresh("s1");
		expect(summary?.hasInteractiveApp).toBe(true);
		expect(calls).toEqual([{ sessionId: "s1" }]);
		expect(cache.getCached("s1")).toBe(summary!);
		expect(cache.getCached("s2")).toBeUndefined();
	});

	test("getFreshOrCached serves within the TTL and refetches after it", async () => {
		let now = 1_000;
		let n = 0;
		const { rex, calls } = stubRex(async () => {
			n++;
			return okClients(client(`c${n}`, { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex, { ttlMs: 5_000, nowMs: () => now });
		const first = await cache.getFreshOrCached("s1");
		now += 4_999;
		expect(await cache.getFreshOrCached("s1")).toBe(first!);
		expect(calls).toHaveLength(1);
		now += 1;
		const second = await cache.getFreshOrCached("s1");
		expect(calls).toHaveLength(2);
		expect(second).not.toBe(first!);
		expect(second?.interactiveApps[0]?.clientId).toBe("c2");
	});

	test("defaults to a 10 second TTL", async () => {
		let now = 0;
		const { rex, calls } = stubRex(async () => okClients());
		const cache = createSessionClientCache(rex, { nowMs: () => now });
		await cache.getFreshOrCached("s1");
		now = 9_999;
		await cache.getFreshOrCached("s1");
		expect(calls).toHaveLength(1);
		now = 10_000;
		await cache.getFreshOrCached("s1");
		expect(calls).toHaveLength(2);
	});

	test("a different session is never served from another session's cache", async () => {
		const { rex, calls } = stubRex(async (id) =>
			okClients(client(`for-${id}`, { platform: id === "s1" ? "macos" : "ios" })),
		);
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		await cache.getFreshOrCached("s1");
		const other = await cache.getFreshOrCached("s2");
		expect(other?.isMobileOnly).toBe(true);
		expect(calls.map((c) => c.sessionId)).toEqual(["s1", "s2"]);
		expect(cache.getCached("s1")).toBeUndefined();
	});

	test("refresh always refetches even when the cache is fresh", async () => {
		const { rex, calls } = stubRex(async () => okClients());
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		await cache.refresh("s1");
		await cache.refresh("s1");
		expect(calls).toHaveLength(2);
	});

	test("failures fail open: null result and the previous cache stays intact", async () => {
		let fail = false;
		const { rex } = stubRex(async () =>
			fail ? { ok: false, error: "boom" } : okClients(client("c1", { platform: "macos" })),
		);
		let now = 100;
		const cache = createSessionClientCache(rex, { ttlMs: 1, nowMs: () => now });
		const good = await cache.refresh("s1");
		fail = true;
		now += 5;
		expect(await cache.refresh("s1")).toBeNull();
		expect(await cache.getFreshOrCached("s1")).toBeNull();
		expect(cache.getCached("s1")).toBe(good!);
	});

	test("a failed first fetch caches nothing", async () => {
		const { rex } = stubRex(async () => ({ ok: false, error: "unsupported" }));
		const cache = createSessionClientCache(rex);
		expect(await cache.refresh("s1")).toBeNull();
		expect(cache.getCached("s1")).toBeUndefined();
	});

	test("an aborted signal yields null and does not store a late result", async () => {
		const controller = new AbortController();
		const { rex } = stubRex(async () => {
			controller.abort();
			return okClients(client("c1", { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex);
		expect(await cache.refresh("s1", controller.signal)).toBeNull();
		expect(cache.getCached("s1")).toBeUndefined();
	});

	test("the signal is forwarded to listClients", async () => {
		const controller = new AbortController();
		let seen: AbortSignal | undefined;
		const { rex } = stubRex(async (_id, signal) => {
			seen = signal;
			return okClients();
		});
		await createSessionClientCache(rex).refresh("s1", controller.signal);
		expect(seen).toBe(controller.signal);
	});

	test("an earlier slow refresh resolving after a later fast one does not overwrite the newer snapshot", async () => {
		const slowGate = Promise.withResolvers<void>();
		let n = 0;
		const { rex } = stubRex(async () => {
			const call = ++n;
			if (call === 1) {
				await slowGate.promise;
				return okClients(client("old", { platform: "macos" }));
			}
			return okClients(client("new", { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		const slow = cache.refresh("s1");
		const fast = await cache.refresh("s1");
		expect(fast?.interactiveApps[0]?.clientId).toBe("new");
		slowGate.resolve();
		const slowResult = await slow;
		expect(slowResult).toBe(fast!);
		expect(cache.getCached("s1")).toBe(fast!);
	});

	test("an earlier slow refresh for another session returns null rather than the newer session's snapshot", async () => {
		const slowGate = Promise.withResolvers<void>();
		const { rex } = stubRex(async (id) => {
			if (id === "s1") await slowGate.promise;
			return okClients(client(`for-${id}`, { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		const slow = cache.refresh("s1");
		const fast = await cache.refresh("s2");
		slowGate.resolve();
		expect(await slow).toBeNull();
		expect(cache.getCached("s2")).toBe(fast!);
		expect(cache.getCached("s1")).toBeUndefined();
	});

	test("a later refresh still applies after an earlier one was superseded", async () => {
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let n = 0;
		const { rex } = stubRex(async () => {
			const call = n++;
			await gates[call]!.promise;
			return okClients(client(`c${call}`, { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		const first = cache.refresh("s1");
		const second = cache.refresh("s1");
		gates[1]!.resolve();
		const secondResult = await second;
		gates[0]!.resolve();
		expect(await first).toBe(secondResult!);
		expect(cache.getCached("s1")?.interactiveApps[0]?.clientId).toBe("c1");
	});

	test("a refresh started after clear() applies while one started before it stays discarded", async () => {
		const gate = Promise.withResolvers<void>();
		let n = 0;
		const { rex } = stubRex(async () => {
			const call = ++n;
			if (call === 1) await gate.promise;
			return okClients(client(`c${call}`, { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		const before = cache.refresh("s1");
		cache.clear();
		const after = await cache.refresh("s1");
		expect(after?.interactiveApps[0]?.clientId).toBe("c2");
		gate.resolve();
		expect(await before).toBe(after!);
		expect(cache.getCached("s1")).toBe(after!);
	});

	test("clear() drops the cache and invalidates an in-flight refresh", async () => {
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { rex } = stubRex(async () => {
			await gate;
			return okClients(client("stale", { platform: "macos" }));
		});
		const cache = createSessionClientCache(rex, { nowMs: () => 0 });
		const inFlight = cache.refresh("s1");
		cache.clear();
		release();
		expect(await inFlight).toBeNull();
		expect(cache.getCached("s1")).toBeUndefined();

		const { rex: rex2 } = stubRex(async () => okClients(client("c1", { platform: "macos" })));
		const cache2 = createSessionClientCache(rex2, { nowMs: () => 0 });
		await cache2.refresh("s1");
		cache2.clear();
		expect(cache2.getCached("s1")).toBeUndefined();
	});
});
