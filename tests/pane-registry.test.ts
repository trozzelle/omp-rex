import { describe, expect, test } from "bun:test";
import {
	PANES_ENTRY_TYPE,
	WORKER_MODES,
	createPaneRegistry,
	extractLatestPersistedPanes,
	formatPaneSummary,
	getUntrackedSiblingTerminals,
	isValidWorkerMode,
	refreshPaneMetadata,
	shortBlockId,
	type PersistedPaneItemV1,
	type PersistedPanesEntryV1,
	type WorkerMode,
} from "../src/pane-registry.ts";
import { REX_TERMINAL_CREATOR, createRexClient, type RexBlockInfo } from "../src/rex.ts";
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

	test("persists and reconciles workerMode for owned panes only while staying backward compatible with v1 snapshots", () => {
		for (const mode of WORKER_MODES) {
			expect(isValidWorkerMode(mode)).toBe(true);
		}
		expect(isValidWorkerMode("batch")).toBe(false);
		expect(isValidWorkerMode(undefined)).toBe(false);
		expect(isValidWorkerMode(null)).toBe(false);

		const reg = createPaneRegistry("block:self");
		const workerInteractive = reg.addOwned({
			blockId: "block:01a2-wrk001",
			label: "worker-a",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 10,
		});
		const workerPrint = reg.addOwned({
			blockId: "block:01a2-wrk002",
			label: "worker-b",
			placement: "split-below",
			workerMode: "print",
			createdAt: 11,
		});
		const plainOwned = reg.addOwned({
			blockId: "block:01a2-own003",
			label: "dev",
			placement: "split-right",
			createdAt: 12,
		});
		const invalidModeOwned = reg.addOwned({
			blockId: "block:01a2-own004",
			label: "badmode",
			placement: "split-right",
			workerMode: "invalid" as unknown as WorkerMode,
			createdAt: 13,
		});

		expect(workerInteractive.workerMode).toBe("interactive");
		expect(workerPrint.workerMode).toBe("print");
		expect(plainOwned.workerMode).toBeUndefined();
		expect(invalidModeOwned.workerMode).toBeUndefined();

		// upsertWatched on an existing owned worker preserves workerMode
		reg.upsertWatched({
			blockId: "block:01a2-wrk001",
			label: "worker-a",
			wakeOnFail: true,
			createdAt: 14,
		});
		expect(reg.get("block:01a2-wrk001")?.workerMode).toBe("interactive");

		const persisted = reg.toPersistedEntry("session:s1");
		const persistedPlain = persisted.panes.find((p) => p.blockId === "block:01a2-own003")!;
		expect("workerMode" in persistedPlain).toBe(false);
		expect(persisted.panes.find((p) => p.blockId === "block:01a2-wrk001")?.workerMode).toBe(
			"interactive",
		);
		expect(persisted.panes.find((p) => p.blockId === "block:01a2-wrk002")?.workerMode).toBe(
			"print",
		);

		// Raw v1 snapshot with watched pane carrying bogus workerMode and owned pane with invalid workerMode
		const extracted = extractLatestPersistedPanes(
			[
				{
					type: "custom",
					customType: PANES_ENTRY_TYPE,
					data: {
						version: 1,
						sessionId: "session:s1",
						panes: [
							...persisted.panes,
							{
								blockId: "block:01a2-wat005",
								label: "watched-pane",
								role: "watched",
								workerMode: "interactive",
								writable: false,
								wakeOnFail: false,
								placement: "existing",
								createdAt: 15,
							},
							{
								blockId: "block:01a2-own006",
								label: "legacy-v1",
								role: "owned",
								workerMode: "bogus",
								writable: true,
								wakeOnFail: false,
								placement: "split-right",
								createdAt: 16,
							},
						],
					},
				},
			],
			"session:s1",
		);
		expect(extracted).not.toBeNull();
		const parsedWatched = extracted!.panes.find((p) => p.blockId === "block:01a2-wat005")!;
		expect("workerMode" in parsedWatched).toBe(false);
		const parsedLegacy = extracted!.panes.find((p) => p.blockId === "block:01a2-own006")!;
		expect("workerMode" in parsedLegacy).toBe(false);

		const restored = createPaneRegistry("block:self");
		const liveBlocks = [
			"block:01a2-wrk001",
			"block:01a2-wrk002",
			"block:01a2-own003",
			"block:01a2-wat005",
			"block:01a2-own006",
		].map((blockId) => ({
			blockId,
			label: "",
			creatorName: "com.superlogical.terminal",
			flavor: "com.superlogical.terminal.shell",
			placement: "placed",
		}));
		restored.reconcileFromPersisted(
			{
				...extracted!,
				panes: [
					...extracted!.panes,
					// Also verify reconcileFromPersisted strips workerMode if passed directly on watched item
					{
						blockId: "block:01a2-wat005",
						label: "watched-pane",
						role: "watched",
						workerMode: "print",
						writable: false,
						wakeOnFail: false,
						placement: "existing",
						createdAt: 15,
					},
				],
			},
			liveBlocks,
		);
		expect(restored.get("block:01a2-wrk001")?.workerMode).toBe("interactive");
		expect(restored.get("block:01a2-wrk002")?.workerMode).toBe("print");
		expect(restored.get("block:01a2-own003")?.workerMode).toBeUndefined();
		expect(restored.get("block:01a2-wat005")?.workerMode).toBeUndefined();
		expect(restored.get("block:01a2-own006")?.workerMode).toBeUndefined();
	});

	test("records dispatch timestamps and snapshots programStatus.updatedAt", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:01a2-dsp001",
			label: "worker",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});

		// No-op on unknown block
		reg.recordDispatched("block:missing", 100);
		expect(reg.get("block:missing")).toBeUndefined();

		reg.recordProgramStatus(
			"block:01a2-dsp001",
			{ state: "done", updatedAt: "2026-12-02T10:00:00Z" },
			50,
		);
		reg.recordDispatched("block:01a2-dsp001", 100);
		expect(reg.get("block:01a2-dsp001")?.lastDispatchedAt).toBe(100);
		expect(reg.get("block:01a2-dsp001")?.lastDispatchedStatusAt).toBe("2026-12-02T10:00:00Z");

		// Clearing program status and dispatching again clears lastDispatchedStatusAt
		reg.recordProgramStatus("block:01a2-dsp001", null, 150);
		reg.recordDispatched("block:01a2-dsp001", 200);
		expect(reg.get("block:01a2-dsp001")?.lastDispatchedAt).toBe(200);
		expect(reg.get("block:01a2-dsp001")?.lastDispatchedStatusAt).toBeUndefined();

		// Re-upserting a watched pane preserves dispatch metadata
		reg.upsertWatched({
			blockId: "block:01a2-dsp002",
			label: "watched-worker",
			writable: true,
			createdAt: 10,
		});
		reg.recordProgramStatus(
			"block:01a2-dsp002",
			{ state: "idle", updatedAt: "2026-12-02T10:05:00Z" },
			20,
		);
		reg.recordDispatched("block:01a2-dsp002", 30);
		reg.upsertWatched({
			blockId: "block:01a2-dsp002",
			label: "watched-worker",
			wakeOnFail: true,
			createdAt: 40,
		});
		expect(reg.get("block:01a2-dsp002")?.lastDispatchedAt).toBe(30);
		expect(reg.get("block:01a2-dsp002")?.lastDispatchedStatusAt).toBe("2026-12-02T10:05:00Z");
	});

	test("tracks blocked, error, and worker done transitions of the root status record", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:01a2-wrk111",
			label: "w1",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		reg.addOwned({
			blockId: "block:01a2-pln222",
			label: "plain",
			placement: "split-below",
			createdAt: 2,
		});

		// Root working status
		expect(
			reg.recordProgramStatus("block:01a2-wrk111", { state: "working", message: "Thinking" }, 10),
		).toBeNull();
		expect(reg.get("block:01a2-wrk111")?.programStatus?.state).toBe("working");

		// Root blocked transition emits unread event with kind and message
		const blockedEv = reg.recordProgramStatus(
			"block:01a2-wrk111",
			{ state: "blocked", kind: "approval", message: "Allow bash?" },
			20,
		);
		expect(blockedEv).toEqual({
			at: 20,
			kind: "status_changed",
			summary: "w1 [wrk111] status=blocked(approval): Allow bash?",
		});

		// Repeated blocked heartbeat (even uppercase) is deduplicated
		expect(
			reg.recordProgramStatus(
				"block:01a2-wrk111",
				{ state: "BLOCKED", kind: "approval", message: "Allow bash?" },
				21,
			),
		).toBeNull();

		// Transition to done on worker emits unread event
		const doneEv = reg.recordProgramStatus(
			"block:01a2-wrk111",
			{ state: "done", message: "All tests pass" },
			30,
		);
		expect(doneEv).toEqual({
			at: 30,
			kind: "status_changed",
			summary: "w1 [wrk111] status=done: All tests pass",
		});
		// Repeated done is deduplicated
		expect(reg.recordProgramStatus("block:01a2-wrk111", { state: "done" }, 31)).toBeNull();

		// Non-worker pane transitioning to done does NOT emit an unread event
		expect(
			reg.recordProgramStatus("block:01a2-pln222", { state: "done", message: "Finished" }, 40),
		).toBeNull();
		// Unknown states stay unknown and raise no unread events
		expect(reg.recordProgramStatus("block:01a2-pln222", { state: "custom_unknown" }, 41)).toBeNull();
		expect(reg.recordProgramStatus("block:01a2-pln222", { state: "idle" }, 42)).toBeNull();

		const drained = reg.drainUnreadEvents();
		expect(drained).toHaveLength(2);
		expect(drained[0].event.summary).toBe("w1 [wrk111] status=blocked(approval): Allow bash?");
		expect(drained[1].event.summary).toBe("w1 [wrk111] status=done: All tests pass");

		// suppressUnread returns transition event and updates state without buffering unreadEvents
		const suppressedBlocked = reg.recordProgramStatus(
			"block:01a2-wrk111",
			{ state: "blocked", kind: "input", message: "Enter code" },
			50,
			{ suppressUnread: true },
		);
		expect(suppressedBlocked).toEqual({
			at: 50,
			kind: "status_changed",
			summary: "w1 [wrk111] status=blocked(input): Enter code",
		});
		expect(reg.get("block:01a2-wrk111")?.programStatus?.state).toBe("blocked");
		// Deduplication still holds after suppressUnread update
		expect(
			reg.recordProgramStatus(
				"block:01a2-wrk111",
				{ state: "blocked", kind: "input", message: "Still waiting" },
				51,
				{ suppressUnread: true },
			),
		).toBeNull();
		expect(reg.drainUnreadEvents()).toEqual([]);
	});

	test("formatPaneSummary renders worker role tags and blocked(kind) status tags", () => {
		const reg = createPaneRegistry("block:self");
		const worker = reg.addOwned({
			blockId: "block:01a2-wrk901",
			label: "agent",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		expect(formatPaneSummary(worker)).toBe(
			"- agent [wrk901] (worker:interactive, rw, running)",
		);

		reg.recordProgramStatus("block:01a2-wrk901", { state: "working" }, 2);
		expect(formatPaneSummary(reg.get("block:01a2-wrk901")!)).toBe(
			"- agent [wrk901] (worker:interactive, rw, running, status=working)",
		);

		reg.recordProgramStatus(
			"block:01a2-wrk901",
			{ state: "blocked", kind: "approval", message: "Run rm?" },
			3,
		);
		expect(formatPaneSummary(reg.get("block:01a2-wrk901")!)).toBe(
			"- agent [wrk901] (worker:interactive, rw, running, status=blocked(approval))",
		);

		reg.recordProgramStatus("block:01a2-wrk901", { state: "blocked" }, 4);
		expect(formatPaneSummary(reg.get("block:01a2-wrk901")!)).toBe(
			"- agent [wrk901] (worker:interactive, rw, running, status=blocked)",
		);

		const printWorker = reg.addOwned({
			blockId: "block:01a2-wrk902",
			label: "oneshot",
			placement: "split-below",
			workerMode: "print",
			createdAt: 5,
		});
		expect(formatPaneSummary(printWorker)).toBe(
			"- oneshot [wrk902] (worker:print, rw, running)",
		);
	});
});

describe("PaneRegistry read cursor", () => {
	const cursor = { tailAnchor: ["a", "b", "c"], totalLines: 3, truncated: false };

	test("recordReadCursor updates tracked entries, ignores unknown ids, and is not persisted", () => {
		const reg = createPaneRegistry();
		reg.addOwned({
			blockId: "block:o1",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		reg.recordReadCursor("block:o1", cursor);
		reg.recordReadCursor("block:missing", cursor);
		expect(reg.get("block:o1")?.readCursor).toEqual(cursor);
		expect(reg.has("block:missing")).toBe(false);

		const persisted = reg.toPersistedEntry("s1");
		expect(persisted.panes).toHaveLength(1);
		expect("readCursor" in persisted.panes[0]!).toBe(false);
		expect(JSON.stringify(persisted)).not.toContain("tailAnchor");
	});

	test("upsertWatched and preserveExisting reconcile keep the read cursor", () => {
		const reg = createPaneRegistry();
		reg.upsertWatched({ blockId: "block:w1", label: "tests", createdAt: 1 });
		reg.recordReadCursor("block:w1", cursor);
		reg.upsertWatched({ blockId: "block:w1", label: "tests renamed", createdAt: 2 });
		expect(reg.get("block:w1")?.readCursor).toEqual(cursor);

		const persisted = reg.toPersistedEntry("s1");
		reg.reconcileFromPersisted(
			persisted,
			[{ blockId: "block:w1", label: "tests renamed" } as never],
			{ preserveExisting: true },
		);
		expect(reg.get("block:w1")?.readCursor).toEqual(cursor);
	});

	test("remove and clear drop the read cursor", () => {
		const reg = createPaneRegistry();
		reg.upsertWatched({ blockId: "block:w1", label: "a", createdAt: 1 });
		reg.recordReadCursor("block:w1", cursor);
		reg.remove("block:w1");
		expect(reg.get("block:w1")).toBeUndefined();
		reg.upsertWatched({ blockId: "block:w1", label: "a", createdAt: 2 });
		expect(reg.get("block:w1")?.readCursor).toBeUndefined();

		reg.recordReadCursor("block:w1", cursor);
		reg.clear();
		reg.upsertWatched({ blockId: "block:w1", label: "a", createdAt: 3 });
		expect(reg.get("block:w1")?.readCursor).toBeUndefined();
	});
});

describe("PaneRegistry multi-host panes", () => {
	const HOST = "gpu-box";
	const SESSION = "session:01a2-remote1";

	function liveBlock(blockId: string, label = ""): RexBlockInfo {
		return {
			blockId,
			label,
			creatorName: REX_TERMINAL_CREATOR,
			flavor: "com.superlogical.terminal.shell",
			placement: "placed",
		};
	}

	function localItem(blockId: string, extra: Partial<PersistedPaneItemV1> = {}): PersistedPaneItemV1 {
		return {
			blockId,
			label: blockId,
			role: "owned",
			writable: true,
			wakeOnFail: false,
			placement: "split-right",
			createdAt: 1,
			...extra,
		};
	}

	function remoteItem(blockId: string, extra: Partial<PersistedPaneItemV1> = {}): PersistedPaneItemV1 {
		return localItem(blockId, { placement: "window", host: HOST, sessionId: SESSION, ...extra });
	}

	test("remote panes record their host and session; local panes carry neither, even when handed a session", () => {
		const reg = createPaneRegistry("block:self");
		const remote = reg.addOwned({
			blockId: "block:r1",
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 1,
		});
		const local = reg.addOwned({
			blockId: "block:l1",
			label: "dev",
			placement: "split-right",
			sessionId: "session:local",
			createdAt: 2,
		});
		const watched = reg.upsertWatched({
			blockId: "block:w1",
			label: "logs",
			host: HOST,
			sessionId: SESSION,
			createdAt: 3,
		});

		expect(remote).toMatchObject({ host: HOST, sessionId: SESSION });
		expect(watched).toMatchObject({ role: "watched", host: HOST, sessionId: SESSION });
		expect("host" in local).toBe(false);
		expect("sessionId" in local).toBe(false);

		// Re-watching without a location keeps where the pane lives.
		reg.upsertWatched({ blockId: "block:w1", label: "logs renamed", wakeOnFail: true, createdAt: 4 });
		expect(reg.get("block:w1")).toMatchObject({ label: "logs renamed", host: HOST, sessionId: SESSION });
		reg.upsertWatched({ blockId: "block:r1", label: "train", wakeOnFail: true, createdAt: 5 });
		expect(reg.get("block:r1")).toMatchObject({ role: "owned", host: HOST, sessionId: SESSION });
	});

	test("formatPaneSummary names the host of remote panes only and sanitizes it for display", () => {
		const reg = createPaneRegistry("block:self");
		const remote = reg.addOwned({
			blockId: "block:01a2-rmt001",
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 1,
		});
		const local = reg.addOwned({
			blockId: "block:01a2-lcl001",
			label: "dev",
			placement: "split-right",
			createdAt: 2,
		});
		expect(formatPaneSummary(remote)).toBe("- train [rmt001] (owned, rw, running, host=gpu-box)");
		expect(formatPaneSummary(local)).toBe("- dev [lcl001] (owned, rw, running)");

		reg.recordPorts("block:01a2-rmt001", [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }]);
		expect(formatPaneSummary(reg.get("block:01a2-rmt001")!)).toBe(
			"- train [rmt001] (owned, rw, running, ports: 127.0.0.1:8888, host=gpu-box)",
		);

		const spoofed = reg.addOwned({
			blockId: "block:01a2-rmt002",
			label: "x",
			placement: "window",
			host: "gpu\u202e-box",
			sessionId: SESSION,
			createdAt: 3,
		});
		expect(formatPaneSummary(spoofed)).toContain("host=gpu-box");
		expect(formatPaneSummary(spoofed)).not.toContain("\u202e");
	});

	test("persists a remote pane's host and session while local panes keep the v1 shape exactly", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({ blockId: "block:l1", label: "dev", placement: "split-right", createdAt: 1 });
		reg.addOwned({
			blockId: "block:r1",
			label: "train",
			placement: "window",
			workerMode: "print",
			host: HOST,
			sessionId: SESSION,
			createdAt: 2,
		});
		reg.upsertWatched({
			blockId: "block:r2",
			label: "logs",
			host: HOST,
			sessionId: SESSION,
			createdAt: 3,
		});

		const persisted = reg.toPersistedEntry("session:local");
		const [local, remoteOwned, remoteWatched] = persisted.panes;
		expect(Object.keys(local!).sort()).toEqual([
			"blockId",
			"createdAt",
			"label",
			"placement",
			"role",
			"wakeOnFail",
			"writable",
		]);
		expect(remoteOwned).toMatchObject({
			blockId: "block:r1",
			host: HOST,
			sessionId: SESSION,
			workerMode: "print",
		});
		expect(remoteWatched).toMatchObject({
			blockId: "block:r2",
			role: "watched",
			host: HOST,
			sessionId: SESSION,
		});

		// Survives the JSON round trip through the OMP session file.
		const reloaded = extractLatestPersistedPanes(
			[{ customType: PANES_ENTRY_TYPE, data: JSON.parse(JSON.stringify(persisted)) }],
			"session:local",
		);
		expect(reloaded).toEqual(persisted);
	});

	test("extractLatestPersistedPanes drops panes whose host and session do not form a valid remote pair", () => {
		const base = {
			label: "x",
			role: "owned",
			writable: true,
			wakeOnFail: false,
			placement: "window",
			createdAt: 1,
		};
		const extracted = extractLatestPersistedPanes(
			[
				{
					customType: PANES_ENTRY_TYPE,
					data: {
						version: 1,
						sessionId: "session:local",
						panes: [
							{ ...base, blockId: "block:ok-remote", host: HOST, sessionId: SESSION },
							{ ...base, blockId: "block:ok-local" },
							{ ...base, blockId: "block:host-only", host: HOST },
							{ ...base, blockId: "block:session-only", sessionId: SESSION },
							{ ...base, blockId: "block:flag-host", host: "-oProxyCommand=evil", sessionId: SESSION },
							{ ...base, blockId: "block:space-host", host: "gpu box", sessionId: SESSION },
							{ ...base, blockId: "block:bad-session", host: HOST, sessionId: "not a session!" },
							{ ...base, blockId: "block:null-host", host: null, sessionId: SESSION },
						],
					},
				},
			],
			"session:local",
		);
		expect(extracted?.panes.map((p) => p.blockId)).toEqual(["block:ok-remote", "block:ok-local"]);
		expect(extracted?.panes[0]).toMatchObject({ host: HOST, sessionId: SESSION });
		expect("host" in extracted!.panes[1]!).toBe(false);
	});

	test("reconcileFromPersisted restores local panes and hands remote ones back instead of pruning them against local blocks", () => {
		const remote = remoteItem("block:r1");
		const persisted: PersistedPanesEntryV1 = {
			version: 1,
			sessionId: "session:local",
			panes: [localItem("block:l-live"), localItem("block:l-gone"), remote],
		};
		const reg = createPaneRegistry("block:self");

		const result = reg.reconcileFromPersisted(persisted, [liveBlock("block:l-live", "dev")]);
		expect(result.restored).toEqual(["block:l-live"]);
		expect(result.pruned).toEqual(["block:l-gone"]);
		expect(result.pendingRemote).toEqual([remote]);
		expect(reg.has("block:r1")).toBe(false);
		expect("host" in reg.get("block:l-live")!).toBe(false);

		// A remote pane that is already tracked is left alone by a later local reconcile.
		reg.addOwned({
			blockId: "block:r1",
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 5,
		});
		const again = reg.reconcileFromPersisted(persisted, [liveBlock("block:l-live", "dev")], {
			preserveExisting: true,
		});
		expect(again.pruned).toEqual(["block:l-gone"]);
		expect(again.pendingRemote).toEqual([remote]);
		expect(reg.get("block:r1")).toMatchObject({ host: HOST, sessionId: SESSION, createdAt: 5 });
	});

	test("reconcileRemoteGroup restores live panes of that host and session, prunes vanished ones, and leaves other groups alone", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({ blockId: "block:l1", label: "dev", placement: "split-right", createdAt: 1 });
		reg.addOwned({
			blockId: "block:o1",
			label: "other",
			placement: "window",
			host: "other-box",
			sessionId: "session:o1",
			createdAt: 2,
		});
		const items = [
			remoteItem("block:r-live", { workerMode: "interactive", wakeOnFail: true, cwd: "/work" }),
			remoteItem("block:r-gone"),
			remoteItem("block:elsewhere", { host: "other-box", sessionId: "session:o1" }),
			remoteItem("block:other-session", { sessionId: "session:r2" }),
		];

		const result = reg.reconcileRemoteGroup(items, HOST, SESSION, [liveBlock("block:r-live", "renamed")], {
			preserveExisting: true,
		});
		expect(result).toEqual({ restored: ["block:r-live"], pruned: ["block:r-gone"] });
		expect(reg.get("block:r-live")).toMatchObject({
			role: "owned",
			label: "renamed",
			host: HOST,
			sessionId: SESSION,
			workerMode: "interactive",
			wakeOnFail: true,
			cwd: "/work",
			state: "running",
		});
		// Items of other groups are neither restored nor pruned here; their own reconcile decides.
		expect(reg.has("block:elsewhere")).toBe(false);
		expect(reg.has("block:other-session")).toBe(false);
		expect(reg.has("block:l1")).toBe(true);
		expect(reg.has("block:o1")).toBe(true);
	});

	test("reconcileRemoteGroup replaces only its own group's entries unless preserveExisting", () => {
		const build = () => {
			const reg = createPaneRegistry("block:self");
			reg.addOwned({ blockId: "block:l1", label: "dev", placement: "split-right", createdAt: 1 });
			reg.addOwned({
				blockId: "block:o1",
				label: "other",
				placement: "window",
				host: "other-box",
				sessionId: "session:o1",
				createdAt: 2,
			});
			reg.addOwned({
				blockId: "block:r-stale",
				label: "stale",
				placement: "window",
				host: HOST,
				sessionId: SESSION,
				createdAt: 3,
			});
			reg.addOwned({
				blockId: "block:r-kept",
				label: "kept",
				placement: "window",
				host: HOST,
				sessionId: SESSION,
				createdAt: 4,
			});
			reg.recordPorts("block:r-kept", [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }]);
			return reg;
		};
		const items = [remoteItem("block:r-kept")];
		const live = [liveBlock("block:r-kept", "kept")];

		const replaced = build();
		expect(replaced.reconcileRemoteGroup(items, HOST, SESSION, live)).toEqual({
			restored: ["block:r-kept"],
			pruned: [],
		});
		expect(replaced.has("block:r-stale")).toBe(false);
		expect(replaced.get("block:r-kept")?.ports).toEqual([]);
		expect(replaced.has("block:l1")).toBe(true);
		expect(replaced.has("block:o1")).toBe(true);

		const preserved = build();
		expect(preserved.reconcileRemoteGroup(items, HOST, SESSION, live, { preserveExisting: true })).toEqual({
			restored: [],
			pruned: [],
		});
		expect(preserved.has("block:r-stale")).toBe(true);
		expect(preserved.get("block:r-kept")?.ports).toHaveLength(1);
	});

	test("refreshPaneMetadata queries a remote pane through its host and a local pane without -S", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args.includes("process")) {
					return { ok: true, stdout: JSON.stringify({ foreground: { pid: 7, name: "python" }, last_exit: null }) };
				}
				if (args.includes("ports")) {
					return {
						ok: true,
						stdout: JSON.stringify({
							ports: [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }],
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:r1",
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 1,
		});
		reg.addOwned({ blockId: "block:l1", label: "dev", placement: "split-right", createdAt: 2 });

		await refreshPaneMetadata(rex, reg, "block:r1", 100);
		await refreshPaneMetadata(rex, reg, "block:l1", 100);

		const remoteCalls = proc.calls.filter((call) => call.args.includes("block:r1"));
		expect(remoteCalls).toHaveLength(2);
		for (const call of remoteCalls) expect(call.args.slice(0, 2)).toEqual(["-S", HOST]);
		const localCalls = proc.calls.filter((call) => call.args.includes("block:l1"));
		expect(localCalls).toHaveLength(2);
		for (const call of localCalls) expect(call.args).not.toContain("-S");
		expect(reg.get("block:r1")?.foreground?.name).toBe("python");
		expect(reg.get("block:r1")?.ports).toHaveLength(1);
	});

	test("a remote pane that shares the OMP pane's block ID is tracked, readable, writable, closable, and reconciled like any remote pane", () => {
		// Block IDs are only unique within one Rex server, so another host may hold a different pane under this one.
		const reg = createPaneRegistry("block:self");
		const owned = reg.addOwned({
			blockId: "block:self",
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 1,
		});
		expect(owned).toMatchObject({ role: "owned", host: HOST, sessionId: SESSION });
		expect([reg.canRead("block:self"), reg.canWrite("block:self"), reg.canClose("block:self")]).toEqual([true, true, true]);
		// Re-watching without naming a location keeps the pane where it lives, so it is still a remote pane.
		reg.upsertWatched({ blockId: "block:self", label: "train", wakeOnFail: true, createdAt: 2 });
		expect(reg.get("block:self")).toMatchObject({ role: "owned", host: HOST, wakeOnFail: true });

		const watching = createPaneRegistry("block:self");
		expect(
			watching.upsertWatched({ blockId: "block:self", label: "logs", host: HOST, sessionId: SESSION, createdAt: 3 }),
		).toMatchObject({ role: "watched", host: HOST, sessionId: SESSION });
		expect([watching.canRead("block:self"), watching.canWrite("block:self"), watching.canClose("block:self")]).toEqual([
			true,
			false,
			false,
		]);

		const reconciled = createPaneRegistry("block:self");
		expect(
			reconciled.reconcileRemoteGroup([remoteItem("block:self")], HOST, SESSION, [liveBlock("block:self", "train")]),
		).toEqual({ restored: ["block:self"], pruned: [] });
		expect(reconciled.get("block:self")).toMatchObject({ host: HOST, sessionId: SESSION });
	});

	test("a local pane with the OMP pane's block ID is still refused, pruned on reconcile, and never readable", () => {
		const reg = createPaneRegistry("block:self");
		expect(() =>
			reg.addOwned({ blockId: "block:self", label: "me", placement: "split-right", createdAt: 1 }),
		).toThrow(/self/i);
		expect(() => reg.upsertWatched({ blockId: "block:self", label: "me", createdAt: 2 })).toThrow(/self/i);
		expect([reg.canRead("block:self"), reg.canWrite("block:self"), reg.canClose("block:self")]).toEqual([false, false, false]);

		const result = reg.reconcileFromPersisted(
			{ version: 1, sessionId: "session:local", panes: [localItem("block:self"), localItem("block:l1")] },
			[liveBlock("block:self", "omp"), liveBlock("block:l1", "dev")],
		);
		expect(result).toMatchObject({ restored: ["block:l1"], pruned: ["block:self"] });
		expect(reg.has("block:self")).toBe(false);
	});

	test("a block of the local session counts as tracked only by a local pane, never by a remote pane sharing its ID", () => {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({
			blockId: "block:dup",
			label: "remote-train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 1,
		});
		reg.addOwned({ blockId: "block:own", label: "dev", placement: "split-right", createdAt: 2 });
		const blocks = [
			liveBlock("block:self", "omp"),
			liveBlock("block:dup", "local-logs"),
			liveBlock("block:own", "dev"),
			liveBlock("block:sib", "other"),
			{ ...liveBlock("block:web", "docs"), creatorName: "com.superlogical.browser" },
		];

		expect(getUntrackedSiblingTerminals(blocks, "block:self", reg).map((b) => b.blockId)).toEqual([
			"block:dup",
			"block:sib",
		]);
	});
});
