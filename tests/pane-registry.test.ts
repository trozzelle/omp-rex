import { describe, expect, test } from "bun:test";
import {
	PANES_ENTRY_TYPE,
	createPaneRegistry,
	extractLatestPersistedPanes,
	formatPaneSummary,
	refreshPaneMetadata,
	shortBlockId,
} from "../src/pane-registry.ts";
import { createRexClient } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

describe("PaneRegistry", () => {
	test("enforces owned vs watched vs untracked vs self permissions", () => {
		const reg = createPaneRegistry("block:self0001");
		reg.addOwned({
			blockId: "block:01a20000-0000-0000-0000-000000aaaa11",
			label: "dev",
			placement: "split-right",
			command: ["bun", "run", "dev"],
			cwd: "/repo",
			wakeOnFail: false,
			createdAt: 1000,
		});
		reg.upsertWatched({
			blockId: "block:01a20000-0000-0000-0000-000000bbbb22",
			label: "tests",
			writable: false,
			wakeOnFail: false,
			createdAt: 1001,
		});

		expect(reg.canRead("block:01a20000-0000-0000-0000-000000aaaa11")).toBe(true);
		expect(reg.canWrite("block:01a20000-0000-0000-0000-000000aaaa11")).toBe(true);
		expect(reg.canClose("block:01a20000-0000-0000-0000-000000aaaa11")).toBe(true);

		expect(reg.canRead("block:01a20000-0000-0000-0000-000000bbbb22")).toBe(true);
		expect(reg.canWrite("block:01a20000-0000-0000-0000-000000bbbb22")).toBe(false);
		expect(reg.canClose("block:01a20000-0000-0000-0000-000000bbbb22")).toBe(false);

		reg.upsertWatched({
			blockId: "block:01a20000-0000-0000-0000-000000bbbb22",
			label: "tests",
			writable: true,
			createdAt: 1002,
		});
		expect(reg.canWrite("block:01a20000-0000-0000-0000-000000bbbb22")).toBe(true);
		expect(reg.canClose("block:01a20000-0000-0000-0000-000000bbbb22")).toBe(false);

		expect(() =>
			reg.upsertWatched({ blockId: "block:self0001", label: "self", createdAt: 1003 }),
		).toThrow(/self/i);
		expect(reg.canRead("block:self0001")).toBe(false);
		expect(reg.canWrite("block:self0001")).toBe(false);
		expect(reg.canClose("block:self0001")).toBe(false);
		expect(reg.canRead("block:untracked")).toBe(false);
	});

	test("resolves targets by full ID, short suffix, or unique label and rejects ambiguity", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:01a2-aaaa11",
			label: "logs",
			placement: "split-below",
			createdAt: 1,
		});
		reg.upsertWatched({
			blockId: "block:01a2-bbbb22",
			label: "logs",
			createdAt: 2,
		});

		expect(shortBlockId("block:01a23398-93af-7eb1-ab9c-538faaaecde3")).toBe("aecde3");
		expect(shortBlockId("block:01a2-aaaa11")).toBe("aaaa11");
		expect(reg.resolveTarget("block:01a2-aaaa11").ok).toBe(true);
		expect(reg.resolveTarget("aaaa11").ok).toBe(true);
		const ambig = reg.resolveTarget("logs");
		expect(ambig.ok).toBe(false);
		if (!ambig.ok) expect(ambig.error).toContain("ambiguous");
		expect(reg.resolveTarget("missing").ok).toBe(false);
	});

	test("preserves omitted flags when re-watching an existing watched pane", () => {
		const reg = createPaneRegistry("block:self");
		reg.upsertWatched({
			blockId: "block:w1",
			label: "srv",
			writable: true,
			wakeOnFail: true,
			createdAt: 1,
		});
		reg.upsertWatched({ blockId: "block:w1", label: "srv", createdAt: 2 });
		const entry = reg.get("block:w1")!;
		expect(entry.writable).toBe(true);
		expect(entry.wakeOnFail).toBe(true);

		reg.upsertWatched({ blockId: "block:w1", label: "srv", writable: false, createdAt: 3 });
		expect(reg.get("block:w1")!.writable).toBe(false);
		expect(reg.get("block:w1")!.wakeOnFail).toBe(true);
	});

	test("records process transitions, program status, ports, and bounds unread events to 10 per pane", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({ blockId: "block:o1", label: "dev", placement: "split-right", createdAt: 1 });

		reg.recordForeground("block:o1", { pid: 10, name: "bun" }, 2);
		const finished = reg.recordForeground("block:o1", { pid: 2, name: "zsh" }, 3);
		expect(finished?.kind).toBe("process_finished");
		expect(finished?.summary).toContain("bun finished");

		const statusEv = reg.recordProgramStatus(
			"block:o1",
			{ state: "error", app: "dev", message: "compile error" },
			4,
		);
		expect(statusEv?.kind).toBe("status_changed");
		expect(statusEv?.summary).toContain("status=error: compile error");
		// Repeated identical error is deduplicated until cleared
		expect(reg.recordProgramStatus("block:o1", { state: "error", app: "dev" }, 5)).toBeNull();
		reg.recordProgramStatus("block:o1", null, 6);
		expect(reg.recordProgramStatus("block:o1", { state: "error", app: "dev" }, 7)?.kind).toBe(
			"status_changed",
		);
		reg.recordPorts("block:o1", [{ address: "127.0.0.1", port: 3000, protocol: "tcp" }]);
		expect(reg.get("block:o1")?.ports).toHaveLength(1);

		for (let i = 0; i < 15; i++) {
			reg.recordExit("block:o1", { exitCode: i, at: 10 + i });
		}
		const drained = reg.drainUnreadEvents();
		expect(drained).toHaveLength(10);
		expect(drained[0].event.summary).toContain("code 5");
		expect(drained[9].event.summary).toContain("code 14");
		expect(reg.drainUnreadEvents()).toEqual([]);
	});

	test("persists snapshot, clears owned panes, and reconciles live vs pruned blocks", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:o1",
			label: "dev",
			placement: "split-right",
			command: ["bun", "dev"],
			createdAt: 10,
		});
		reg.upsertWatched({
			blockId: "block:w1",
			label: "tests",
			writable: true,
			wakeOnFail: true,
			createdAt: 20,
		});

		const persisted = reg.toPersistedEntry("session:s1");
		const extracted = extractLatestPersistedPanes(
			[{ type: "custom", customType: PANES_ENTRY_TYPE, data: persisted }],
			"session:s1",
		);
		expect(extracted).toEqual(persisted);

		const removed = reg.remove("block:o1");
		expect(removed?.blockId).toBe("block:o1");
		expect(reg.has("block:w1")).toBe(true);
		expect(reg.has("block:o1")).toBe(false);
		const restored = createPaneRegistry("block:self");
		const result = restored.reconcileFromPersisted(extracted!, [
			{
				blockId: "block:w1",
				label: "tests-renamed",
				creatorName: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
		]);
		expect(result.restored).toEqual(["block:w1"]);
		expect(result.pruned).toEqual(["block:o1"]);
		expect(restored.get("block:w1")?.label).toBe("tests-renamed");
		expect(restored.get("block:w1")?.writable).toBe(true);
		expect(restored.get("block:o1")).toBeUndefined();
	});

	test("hydrates exited state from block call process last_exit without emitting spurious unread events and preserves concurrent entries on reconcile", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return {
						ok: true,
						stdout: JSON.stringify({
							foreground: null,
							last_exit: { exit_code: 2, error: "exit status 2" },
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
					return { ok: true, stdout: JSON.stringify({ status: "ok", ports: [] }) };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:concurrent",
			label: "live",
			placement: "split-right",
			createdAt: 5,
		});
		const result = reg.reconcileFromPersisted(
			{
				version: 1,
				sessionId: "session:s1",
				panes: [
					{
						blockId: "block:exited1",
						label: "done",
						role: "owned",
						writable: true,
						wakeOnFail: false,
						placement: "split-below",
						createdAt: 1,
					},
				],
			},
			[
				{
					blockId: "block:exited1",
					label: "done",
					creatorName: "com.superlogical.terminal",
					flavor: "com.superlogical.terminal.shell",
					placement: "placed",
				},
			],
			{ preserveExisting: true },
		);
		expect(result.restored).toEqual(["block:exited1"]);
		expect(reg.has("block:concurrent")).toBe(true);

		await refreshPaneMetadata(rex, reg, "block:exited1", 100);
		const entry = reg.get("block:exited1")!;
		expect(entry.state).toBe("exited");
		expect(entry.lastExit).toEqual({ exitCode: 2, error: "exit status 2", at: 100 });
		expect(formatPaneSummary(entry)).toContain("exited(2)");
		expect(reg.drainUnreadEvents()).toEqual([]);
	});

	test("prioritizes exact short labels over suffix collisions and fails closed on 4+ char label/suffix ambiguity", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:01a2-0000db",
			label: "web",
			placement: "split-right",
			createdAt: 1,
		});
		reg.addOwned({
			blockId: "block:01a2-111111",
			label: "db",
			placement: "split-below",
			createdAt: 2,
		});

		// Short label "db" must resolve to the pane labeled "db", not the UUID ending in "db"
		const resolvedDb = reg.resolveTarget("db");
		expect(resolvedDb.ok).toBe(true);
		if (resolvedDb.ok) expect(resolvedDb.entry.blockId).toBe("block:01a2-111111");

		// Suffix shorter than 4 chars must not match arbitrarily
		expect(reg.resolveTarget("11").ok).toBe(false);

		// 4+ char target matching one pane's label and another pane's suffix must fail closed
		reg.addOwned({
			blockId: "block:01a2-00cafe",
			label: "other",
			placement: "split-right",
			createdAt: 3,
		});
		reg.addOwned({
			blockId: "block:01a2-222222",
			label: "cafe",
			placement: "split-below",
			createdAt: 4,
		});
		const crossAmbig = reg.resolveTarget("cafe");
		expect(crossAmbig.ok).toBe(false);
		if (!crossAmbig.ok) expect(crossAmbig.error).toContain("ambiguous");
	});

	test("preserves unread exit events across recordClosed and clears all state on clear()", () => {
		const reg = createPaneRegistry("block:self");
		const entry = reg.addOwned({
			blockId: "block:01a2-fast01",
			label: "oneshot",
			placement: "split-below",
			createdAt: 1,
		});
		expect(formatPaneSummary(entry)).toContain("oneshot [fast01] (owned, rw, running)");

		reg.recordExit("block:01a2-fast01", { exitCode: 2, error: "exit status 2", at: 10 });
		const closed = reg.recordClosed("block:01a2-fast01", 11);
		expect(closed?.blockId).toBe("block:01a2-fast01");
		expect(reg.has("block:01a2-fast01")).toBe(false);
		expect(reg.liveCount()).toBe(0);

		const drained = reg.drainUnreadEvents();
		expect(drained.some((d) => d.event.kind === "exited" && d.event.summary.includes("code 2"))).toBe(
			true,
		);
		expect(drained.some((d) => d.event.kind === "closed")).toBe(true);
		expect(reg.drainUnreadEvents()).toEqual([]);

		reg.addOwned({
			blockId: "block:01a2-fast02",
			label: "temp",
			placement: "split-right",
			createdAt: 20,
		});
		reg.recordExit("block:01a2-fast02", { exitCode: 1, at: 21 });
		reg.recordClosed("block:01a2-fast02", 22);
		reg.clear();
		expect(reg.list()).toEqual([]);
		expect(reg.drainUnreadEvents()).toEqual([]);
	});
});
