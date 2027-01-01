import { describe, expect, test } from "bun:test";
import {
	PANES_ENTRY_TYPE,
	WORKER_MODES,
	createPaneRegistry,
	extractLatestPersistedPanes,
	formatPaneSummary,
	getUntrackedSiblingTerminals,
	isValidWorkerMode,
	paneKey,
	refreshPaneMetadata,
	shortBlockId,
	type AddOwnedPaneInput,
	type PaneHostScope,
	type PaneRegistry,
	type PersistedPaneItemV1,
	type PersistedPanesEntryV1,
	type WorkerMode,
} from "../src/pane-registry.ts";
import { MAX_TERMINAL_PWD_CHARS, REX_TERMINAL_CREATOR, createRexClient, type RexBlockInfo } from "../src/rex.ts";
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

describe("PaneRegistry panes that share a block ID across hosts", () => {
	// Block IDs are only unique within one Rex server, so panes on different hosts (or on a host and in the local
	// session) can carry the same ID. The registry tells them apart by host and block together.
	const HOST = "gpu-box";
	const OTHER_HOST = "other-box";
	const SESSION = "session:01a2-remote1";
	const OTHER_SESSION = "session:01a2-other01";
	const SHARED = "block:01a2-dup777";
	const PORT = { address: "127.0.0.1", port: 8888, protocol: "tcp" };
	const CURSOR = { tailAnchor: ["a", "b", "c"], totalLines: 3, truncated: false };
	const local: PaneHostScope = { host: undefined };
	const remote: PaneHostScope = { host: HOST };

	function addLocal(reg: PaneRegistry, extra: Partial<AddOwnedPaneInput> = {}) {
		return reg.addOwned({ blockId: SHARED, label: "dev", placement: "split-right", createdAt: 1, ...extra });
	}

	function addRemote(reg: PaneRegistry, extra: Partial<AddOwnedPaneInput> = {}) {
		return reg.addOwned({
			blockId: SHARED,
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: SESSION,
			createdAt: 2,
			...extra,
		});
	}

	function liveBlock(blockId: string, label = ""): RexBlockInfo {
		return {
			blockId,
			label,
			creatorName: REX_TERMINAL_CREATOR,
			flavor: "com.superlogical.terminal.shell",
			placement: "placed",
		};
	}

	function persisted(blockId: string, extra: Partial<PersistedPaneItemV1> = {}): PersistedPaneItemV1 {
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

	const persistedRemote = (blockId: string, extra: Partial<PersistedPaneItemV1> = {}) =>
		persisted(blockId, { placement: "window", host: HOST, sessionId: SESSION, ...extra });

	test("paneKey tells hosts apart, ignores the case of a host, and treats no host as the local session", () => {
		expect(paneKey(SHARED)).toBe(paneKey(SHARED, undefined));
		expect(paneKey(SHARED, "GPU-Box")).toBe(paneKey(SHARED, "gpu-box"));
		expect(paneKey(SHARED, HOST)).not.toBe(paneKey(SHARED));
		expect(paneKey(SHARED, HOST)).not.toBe(paneKey(SHARED, OTHER_HOST));
		expect(paneKey("block:1", HOST)).not.toBe(paneKey("block:2", HOST));
	});

	test("a pane on another host never replaces the pane that shares its block ID", () => {
		const reg = createPaneRegistry("block:self");
		const localPane = addLocal(reg);
		const remotePane = addRemote(reg);
		const otherPane = addRemote(reg, { label: "other", host: OTHER_HOST, sessionId: OTHER_SESSION });

		expect(reg.list()).toEqual([localPane, remotePane, otherPane]);
		expect(reg.liveCount()).toBe(3);
		expect(reg.get(SHARED, local)).toBe(localPane);
		expect(reg.get(SHARED, remote)).toBe(remotePane);
		expect(reg.get(SHARED, { host: OTHER_HOST })).toBe(otherPane);
		expect(reg.get(SHARED, { host: "GPU-BOX" })).toBe(remotePane);
		expect(reg.get(SHARED, { host: "elsewhere" })).toBeUndefined();
		expect(reg.has(SHARED, remote)).toBe(true);
		expect(reg.has(SHARED, { host: "elsewhere" })).toBe(false);
	});

	test("watching a block on one host leaves the pane of the same ID elsewhere as it was", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		const watched = reg.upsertWatched({ blockId: SHARED, label: "logs", host: HOST, sessionId: SESSION, createdAt: 2 });
		expect(watched).toMatchObject({ role: "watched", label: "logs", host: HOST, sessionId: SESSION });
		expect(reg.get(SHARED, local)).toMatchObject({ role: "owned", label: "dev" });
		expect(reg.liveCount()).toBe(2);

		// Naming the host reaches the pane there; without one, the local pane is the one meant.
		reg.upsertWatched({
			blockId: SHARED,
			label: "logs renamed",
			wakeOnFail: true,
			host: HOST,
			sessionId: SESSION,
			createdAt: 3,
		});
		expect(reg.get(SHARED, remote)).toMatchObject({ label: "logs renamed", wakeOnFail: true, host: HOST });
		expect(reg.get(SHARED, local)).toMatchObject({ label: "dev", wakeOnFail: false });
		reg.upsertWatched({ blockId: SHARED, label: "dev renamed", wakeOnFail: true, createdAt: 4 });
		expect(reg.get(SHARED, local)).toMatchObject({ label: "dev renamed", wakeOnFail: true });
		expect(reg.get(SHARED, remote)).toMatchObject({ label: "logs renamed" });
		expect(reg.liveCount()).toBe(2);
	});

	test("a call without a host finds the local pane first, and otherwise the only pane with that ID on any host", () => {
		const reg = createPaneRegistry("block:self");
		const only = addRemote(reg);
		expect(reg.get(SHARED)).toBe(only);
		expect(reg.has(SHARED)).toBe(true);
		expect([reg.canRead(SHARED), reg.canWrite(SHARED), reg.canClose(SHARED)]).toEqual([true, true, true]);
		reg.recordPorts(SHARED, [PORT]);
		expect(reg.get(SHARED, remote)?.ports).toEqual([PORT]);

		const localPane = addLocal(reg);
		expect(reg.get(SHARED)).toBe(localPane);
		reg.recordPorts(SHARED, [{ ...PORT, port: 3000 }]);
		expect(reg.get(SHARED, local)?.ports.map((p) => p.port)).toEqual([3000]);
		expect(reg.get(SHARED, remote)?.ports.map((p) => p.port)).toEqual([8888]);
	});

	test("a call without a host cannot choose between panes of different remote hosts, so it finds none", () => {
		const reg = createPaneRegistry("block:self");
		addRemote(reg);
		addRemote(reg, { host: OTHER_HOST, sessionId: OTHER_SESSION });

		expect(reg.get(SHARED)).toBeUndefined();
		expect(reg.has(SHARED)).toBe(false);
		expect([reg.canRead(SHARED), reg.canWrite(SHARED), reg.canClose(SHARED)]).toEqual([false, false, false]);
		expect(reg.recordExit(SHARED, { exitCode: 1, at: 5 })).toBeNull();
		expect(reg.recordForeground(SHARED, { pid: 1, name: "bun" }, 5)).toBeNull();
		expect(reg.recordProgramStatus(SHARED, { state: "error" }, 5)).toBeNull();
		reg.recordPorts(SHARED, [PORT]);
		reg.recordDispatched(SHARED, 5);
		reg.recordReadCursor(SHARED, CURSOR);
		reg.hydrateExit(SHARED, { exitCode: 1, at: 5 });
		expect(reg.recordClosed(SHARED, 6)).toBeUndefined();
		expect(reg.remove(SHARED)).toBeUndefined();

		expect(reg.liveCount()).toBe(2);
		for (const where of [remote, { host: OTHER_HOST }]) {
			expect(reg.get(SHARED, where)).toMatchObject({ state: "running", ports: [], unreadEvents: [] });
		}
	});

	test("record calls with a host change only the pane of that host", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);

		reg.recordForeground(SHARED, { pid: 1, name: "bun" }, 10, remote);
		const finished = reg.recordForeground(SHARED, { pid: 2, name: "zsh" }, 11, remote);
		expect(finished).toMatchObject({ kind: "process_finished", summary: expect.stringContaining("train") });
		reg.recordPorts(SHARED, [PORT], remote);
		const status = reg.recordProgramStatus(SHARED, { state: "error", message: "OOM" }, 12, undefined, remote);
		expect(status).toMatchObject({ kind: "status_changed", summary: expect.stringContaining("train") });
		reg.recordDispatched(SHARED, 13, remote);
		reg.recordReadCursor(SHARED, CURSOR, remote);
		expect(reg.recordExit(SHARED, { exitCode: 1, at: 14 }, remote)).toMatchObject({ kind: "exited" });

		const untouched = reg.get(SHARED, local)!;
		expect(untouched).toMatchObject({ state: "running", ports: [], unreadEvents: [] });
		for (const unset of [untouched.foreground, untouched.programStatus, untouched.lastDispatchedAt, untouched.readCursor]) {
			expect(unset).toBeUndefined();
		}
		expect(reg.get(SHARED, remote)).toMatchObject({
			state: "exited",
			lastExit: { exitCode: 1, at: 14 },
			ports: [PORT],
			lastDispatchedAt: 13,
			readCursor: CURSOR,
		});

		reg.hydrateExit(SHARED, { exitCode: 0, at: 15 }, local);
		expect(reg.get(SHARED, local)).toMatchObject({ state: "exited", lastExit: { exitCode: 0, at: 15 } });
		expect(reg.get(SHARED, remote)).toMatchObject({ lastExit: { exitCode: 1, at: 14 } });
	});

	test("closing or removing a pane with a host leaves the pane of the same ID elsewhere tracked", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);
		reg.recordExit(SHARED, { exitCode: 2, at: 10 }, remote);

		expect(reg.recordClosed(SHARED, 11, remote)).toMatchObject({ label: "train", host: HOST });
		expect(reg.has(SHARED, remote)).toBe(false);
		expect(reg.has(SHARED, local)).toBe(true);
		// The closed pane's unread news is kept under its own label.
		expect(reg.drainUnreadEvents().map((d) => [d.blockId, d.label, d.event.kind])).toEqual([
			[SHARED, "train", "exited"],
			[SHARED, "train", "closed"],
		]);

		addRemote(reg);
		expect(reg.remove(SHARED, local)).toMatchObject({ label: "dev" });
		expect(reg.has(SHARED, remote)).toBe(true);
		expect(reg.has(SHARED, local)).toBe(false);
	});

	test("unread events are reported under each pane's block ID, never under a composite registry key", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);
		reg.recordExit(SHARED, { exitCode: 1, at: 10 }, local);
		reg.recordExit(SHARED, { exitCode: 2, at: 11 }, remote);

		expect(reg.drainUnreadEvents().map((d) => [d.blockId, d.label])).toEqual([
			[SHARED, "dev"],
			[SHARED, "train"],
		]);
		expect(reg.drainUnreadEvents()).toEqual([]);
	});

	test("permissions follow the pane of the host asked about", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		reg.upsertWatched({ blockId: SHARED, label: "logs", host: HOST, sessionId: SESSION, createdAt: 2 });
		const can = (where: PaneHostScope) => [
			reg.canRead(SHARED, where),
			reg.canWrite(SHARED, where),
			reg.canClose(SHARED, where),
		];
		expect(can(local)).toEqual([true, true, true]);
		expect(can(remote)).toEqual([true, false, false]);
		expect(can({ host: "elsewhere" })).toEqual([false, false, false]);

		// Only a pane of the local session can be the OMP pane: a remote pane may carry its ID.
		const hosted = createPaneRegistry("block:self");
		hosted.addOwned({ blockId: "block:self", label: "train", placement: "window", host: HOST, sessionId: SESSION, createdAt: 1 });
		expect(hosted.canRead("block:self", remote)).toBe(true);
		expect(hosted.canRead("block:self", local)).toBe(false);
	});

	test("restoring persisted panes keeps a local and a remote pane that share a block ID, in either order", () => {
		for (const remoteFirst of [false, true]) {
			const reg = createPaneRegistry("block:self");
			const restoreLocal = () =>
				reg.reconcileFromPersisted(
					{ version: 1, sessionId: "session:local", panes: [persisted(SHARED), persistedRemote(SHARED)] },
					[liveBlock(SHARED, "dev")],
					{ preserveExisting: true },
				);
			const restoreRemote = () =>
				reg.reconcileRemoteGroup([persistedRemote(SHARED)], HOST, SESSION, [liveBlock(SHARED, "train")], {
					preserveExisting: true,
				});
			const results = remoteFirst
				? { remote: restoreRemote(), local: restoreLocal() }
				: { local: restoreLocal(), remote: restoreRemote() };

			// Whichever pane is restored first, the other still is: they are different panes.
			expect({ remoteFirst, restored: [results.local.restored, results.remote.restored] }).toEqual({
				remoteFirst,
				restored: [[SHARED], [SHARED]],
			});
			expect(reg.liveCount()).toBe(2);
			expect(reg.get(SHARED, local)).toMatchObject({ label: "dev" });
			expect(reg.get(SHARED, remote)).toMatchObject({ label: "train", host: HOST, sessionId: SESSION });
		}
	});

	test("reconcileRemoteGroup replaces only its own group's panes, matching hosts without regard to case", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg, { blockId: "block:r-stale", label: "stale", host: "GPU-Box" });
		addRemote(reg, { label: "elsewhere", host: OTHER_HOST, sessionId: OTHER_SESSION });

		const result = reg.reconcileRemoteGroup(
			[persistedRemote("block:r-keep", { host: "GPU-BOX" }), persistedRemote(SHARED, { host: OTHER_HOST })],
			"gpu-box",
			SESSION,
			[liveBlock("block:r-keep", "keep"), liveBlock(SHARED, "wrong host")],
		);

		// The stale pane of this host and session is dropped whatever its spelling; the other host's items are not this group's.
		expect(result).toEqual({ restored: ["block:r-keep"], pruned: [] });
		expect(reg.has("block:r-stale", { host: HOST })).toBe(false);
		expect(reg.get("block:r-keep", { host: HOST })).toMatchObject({ label: "keep", sessionId: SESSION });
		expect(reg.get(SHARED, local)).toMatchObject({ label: "dev" });
		expect(reg.get(SHARED, { host: OTHER_HOST })).toMatchObject({ label: "elsewhere" });
		expect(reg.liveCount()).toBe(3);
	});

	test("a target naming a block ID that panes on two hosts share is ambiguous and names both", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);

		for (const target of [SHARED, "dup777"]) {
			const res = reg.resolveTarget(target);
			expect({ target, ok: res.ok }).toEqual({ target, ok: false });
			if (res.ok) continue;
			expect(res.reason).toBe("ambiguous");
			expect(res.error).toContain("ambiguous");
			expect(res.error).toContain("dev");
			expect(res.error).toContain("train");
			expect(res.error).toContain(HOST);
		}
	});

	test("panes on different hosts that share a block ID and a label are never merged into one match", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg, { label: "logs" });
		addRemote(reg, { label: "logs" });
		expect(reg.resolveTarget("logs")).toMatchObject({ ok: false, reason: "ambiguous" });
	});

	test("a label only one of the panes sharing a block ID carries resolves to that pane", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);
		const train = reg.resolveTarget("train");
		const dev = reg.resolveTarget("dev");
		expect(train.ok && train.entry.host).toBe(HOST);
		expect(dev.ok && dev.entry.host).toBeUndefined();
		expect(dev.ok && dev.entry.label).toBe("dev");
	});

	test("a local block stays tracked when a pane on another host that shares its ID is added later", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);
		const blocks = [liveBlock(SHARED, "dev"), liveBlock("block:sib", "other")];
		expect(getUntrackedSiblingTerminals(blocks, "block:self", reg).map((b) => b.blockId)).toEqual(["block:sib"]);
	});

	test("both panes that share a block ID are persisted with their own location", () => {
		const reg = createPaneRegistry("block:self");
		addLocal(reg);
		addRemote(reg);
		expect(reg.toPersistedEntry("session:s1").panes.map((p) => [p.blockId, p.label, p.host, p.sessionId])).toEqual([
			[SHARED, "dev", undefined, undefined],
			[SHARED, "train", HOST, SESSION],
		]);
	});

	describe("refreshPaneMetadata", () => {
		/** Answers `process` and `ports` queries: the local server reports bun on 3000, a host reports python on 8888. */
		function serverProc(onCall?: () => void) {
			return createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					onCall?.();
					const viaHost = args[0] === "-S";
					if (args.includes("process")) {
						const foreground = { pid: 7, name: viaHost ? "python" : "bun" };
						return { ok: true, stdout: JSON.stringify({ foreground, last_exit: null }) };
					}
					if (args.includes("ports")) {
						return { ok: true, stdout: JSON.stringify({ ports: [{ ...PORT, port: viaHost ? 8888 : 3000 }] }) };
					}
					return { ok: true, stdout: "" };
				},
			});
		}

		test("records what a host reports on the pane of that host only, and what the local server reports on the local one", async () => {
			const proc = serverProc();
			const rex = createRexClient({ processPort: proc });
			const reg = createPaneRegistry("block:self");
			addLocal(reg);
			addRemote(reg);

			await refreshPaneMetadata(rex, reg, SHARED, 100, undefined, remote);
			expect(reg.get(SHARED, remote)).toMatchObject({ foreground: { name: "python" }, ports: [{ port: 8888 }] });
			expect(reg.get(SHARED, local)?.foreground).toBeUndefined();
			expect(reg.get(SHARED, local)?.ports).toEqual([]);

			// Without a host the local pane is the one refreshed.
			await refreshPaneMetadata(rex, reg, SHARED, 101);
			expect(reg.get(SHARED, local)).toMatchObject({ foreground: { name: "bun" }, ports: [{ port: 3000 }] });
			expect(reg.get(SHARED, remote)).toMatchObject({ foreground: { name: "python" }, ports: [{ port: 8888 }] });
			expect(proc.calls.map((call) => (call.args[0] === "-S" ? call.args[1] : undefined))).toEqual([
				HOST,
				HOST,
				undefined,
				undefined,
			]);
		});

		test("a block untracked on the host it names is never recorded onto a pane of that ID elsewhere", async () => {
			const proc = serverProc();
			const reg = createPaneRegistry("block:self");
			addLocal(reg);

			await refreshPaneMetadata(createRexClient({ processPort: proc }), reg, SHARED, 100, undefined, {
				host: OTHER_HOST,
			});

			expect(proc.calls).toHaveLength(2);
			for (const call of proc.calls) expect(call.args.slice(0, 2)).toEqual(["-S", OTHER_HOST]);
			expect(reg.get(SHARED, local)?.foreground).toBeUndefined();
			expect(reg.get(SHARED, local)?.ports).toEqual([]);
		});

		test("applies nothing when the caller aborted while the queries were in flight", async () => {
			const controller = new AbortController();
			const proc = createMemoryRexProcessAdapter({
				exec: (_bin, args) => {
					// The caller gives up while the host is still answering.
					controller.abort();
					return args.includes("process")
						? { ok: true, stdout: JSON.stringify({ foreground: null, last_exit: { exit_code: 2 } }) }
						: { ok: true, stdout: JSON.stringify({ ports: [PORT] }) };
				},
			});
			const reg = createPaneRegistry("block:self");
			addRemote(reg);

			await refreshPaneMetadata(createRexClient({ processPort: proc }), reg, SHARED, 100, controller.signal, remote);

			const pane = reg.get(SHARED, remote);
			expect(pane).toMatchObject({ state: "running", ports: [], unreadEvents: [] });
			expect(pane?.foreground).toBeUndefined();
			expect(pane?.lastExit).toBeUndefined();
		});
	});
});

describe("PaneRegistry terminal state", () => {
	function setup() {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({ blockId: "block:o1", label: "dev", placement: "split-right", createdAt: 1 });
		return reg;
	}

	test("recordPwd updates the cwd, reports whether it changed, and never creates an unread event", () => {
		const reg = setup();
		expect(reg.recordPwd("block:o1", "/work/app")).toBe(true);
		expect(reg.get("block:o1")?.cwd).toBe("/work/app");
		expect(reg.recordPwd("block:o1", "/work/app")).toBe(false);
		expect(reg.recordPwd("block:o1", "/work/other")).toBe(true);
		expect(reg.get("block:o1")?.unreadEvents).toEqual([]);
		expect(reg.recordPwd("block:missing", "/x")).toBe(false);
	});

	test("recordTitle sanitizes, bounds, clears on empty, and reports changes", () => {
		const reg = setup();
		expect(reg.recordTitle("block:o1", "vim \u001b[31mfoo\u001b[0m")).toBe(true);
		expect(reg.get("block:o1")?.title).toBe("vim foo");
		expect(reg.recordTitle("block:o1", "vim foo")).toBe(false);
		expect(reg.recordTitle("block:o1", "x".repeat(500))).toBe(true);
		expect(reg.get("block:o1")?.title?.length).toBeLessThanOrEqual(120);
		expect(reg.recordTitle("block:o1", "")).toBe(true);
		expect(reg.get("block:o1")?.title).toBeUndefined();
		expect(reg.recordTitle("block:o1", "")).toBe(false);
		expect(reg.get("block:o1")?.unreadEvents).toEqual([]);
		expect(reg.recordTitle("block:missing", "t")).toBe(false);
	});

	test("recordProgress stores, dedupes, and clears on remove", () => {
		const reg = setup();
		expect(reg.recordProgress("block:o1", { state: "set", progress: 42 })).toBe(true);
		expect(reg.get("block:o1")?.progress).toEqual({ state: "set", progress: 42 });
		expect(reg.recordProgress("block:o1", { state: "set", progress: 42 })).toBe(false);
		expect(reg.recordProgress("block:o1", { state: "set", progress: 43 })).toBe(true);
		expect(reg.recordProgress("block:o1", { state: "indeterminate" })).toBe(true);
		expect(reg.get("block:o1")?.progress).toEqual({ state: "indeterminate" });
		expect("progress" in (reg.get("block:o1")?.progress ?? {})).toBe(false);
		expect(reg.recordProgress("block:o1", { state: "remove" })).toBe(true);
		expect(reg.get("block:o1")?.progress ?? null).toBeNull();
		expect(reg.recordProgress("block:o1", { state: "remove" })).toBe(false);
		expect(reg.get("block:o1")?.unreadEvents).toEqual([]);
		expect(reg.recordProgress("block:missing", { state: "pause" })).toBe(false);
	});

	test("recordProgress ignores late reports on an exited pane", () => {
		const reg = setup();
		reg.recordExit("block:o1", { exitCode: 0, at: 5 });
		expect(reg.recordProgress("block:o1", { state: "set", progress: 50 })).toBe(false);
		expect(reg.recordProgress("block:o1", { state: "indeterminate" })).toBe(false);
		expect(reg.get("block:o1")?.progress ?? null).toBeNull();
		expect(reg.recordProgress("block:o1", { state: "remove" })).toBe(false);
	});

	test("hydrateExit on an already exited pane still clears a late progress and program status", () => {
		const reg = setup();
		reg.recordExit("block:o1", { exitCode: 0, at: 5 });
		// A late status write (not guarded by exit) lands on the exited pane before the exit is rehydrated.
		reg.recordProgramStatus("block:o1", { state: "working" }, 6);
		expect(reg.get("block:o1")?.programStatus).not.toBeNull();
		reg.hydrateExit("block:o1", { exitCode: 0, at: 7 });
		const entry = reg.get("block:o1");
		expect(entry?.state).toBe("exited");
		expect(entry?.programStatus ?? null).toBeNull();
		expect(entry?.progress ?? null).toBeNull();
		expect(entry?.lastExit).toEqual({ exitCode: 0, at: 5 });
	});

	test("recordPwd rejects empty, control-character, and oversized values", () => {
		const reg = setup();
		expect(reg.recordPwd("block:o1", "/work/app")).toBe(true);
		expect(reg.recordPwd("block:o1", "")).toBe(false);
		expect(reg.recordPwd("block:o1", "/work/a\u001bb")).toBe(false);
		expect(reg.recordPwd("block:o1", "/work/a\nb")).toBe(false);
		expect(reg.recordPwd("block:o1", `/${"x".repeat(MAX_TERMINAL_PWD_CHARS)}`)).toBe(false);
		expect(reg.get("block:o1")?.cwd).toBe("/work/app");
		const longest = `/${"x".repeat(MAX_TERMINAL_PWD_CHARS - 1)}`;
		expect(reg.recordPwd("block:o1", longest)).toBe(true);
		expect(reg.get("block:o1")?.cwd).toBe(longest);
	});

	test("recordBell appends one unread bell event", () => {
		const reg = setup();
		const event = reg.recordBell("block:o1", 50);
		expect(event).toEqual({ at: 50, kind: "bell", summary: "dev [o1] rang bell" });
		expect(reg.get("block:o1")?.unreadEvents).toEqual([event!]);
		expect(reg.recordBell("block:missing", 51)).toBeNull();
		expect(reg.drainUnreadEvents().map((d) => d.event.kind)).toEqual(["bell"]);
	});

	test("recordNotification sanitizes, bounds, and ignores empty notifications", () => {
		const reg = setup();
		expect(reg.recordNotification("block:o1", { title: "", body: "" }, 1)).toBeNull();
		expect(reg.recordNotification("block:o1", { title: " \u001b[1m ", body: "\n" }, 1)).toBeNull();
		expect(reg.get("block:o1")?.unreadEvents).toEqual([]);

		expect(reg.recordNotification("block:o1", { title: "Build", body: "done" }, 2)).toEqual({
			at: 2,
			kind: "notification",
			summary: "dev [o1] notification: Build: done",
		});
		expect(reg.recordNotification("block:o1", { title: "", body: "only body" }, 3)?.summary).toBe(
			"dev [o1] notification: only body",
		);
		expect(reg.recordNotification("block:o1", { title: "only title", body: "" }, 4)?.summary).toBe(
			"dev [o1] notification: only title",
		);
		const long = reg.recordNotification("block:o1", { title: "t".repeat(300), body: "b".repeat(300) }, 5);
		expect(long?.summary.length).toBeLessThan(80 + 160 + 60);
		expect(reg.recordNotification("block:missing", { title: "a", body: "b" }, 6)).toBeNull();
	});

	test("scoped methods hit only the pane of that host", () => {
		const reg = createPaneRegistry("block:self");
		const remote: PaneHostScope = { host: "gpu-box" };
		reg.addOwned({ blockId: "block:dup", label: "local", placement: "split-right", createdAt: 1 });
		reg.addOwned({
			blockId: "block:dup",
			label: "remote",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});
		expect(reg.recordTitle("block:dup", "remote title", remote)).toBe(true);
		expect(reg.recordProgress("block:dup", { state: "pause" }, remote)).toBe(true);
		expect(reg.recordPwd("block:dup", "/r", remote)).toBe(true);
		expect(reg.recordBell("block:dup", 1, remote)?.summary).toContain("remote");
		expect(reg.get("block:dup", {})?.title).toBeUndefined();
		expect(reg.get("block:dup", {})?.progress ?? null).toBeNull();
		expect(reg.get("block:dup", {})?.unreadEvents).toEqual([]);
	});

	test("title and progress are runtime-only: kept on re-watch, cleared on exit, never persisted", () => {
		const reg = createPaneRegistry("block:self");
		reg.upsertWatched({ blockId: "block:w1", label: "watch", createdAt: 1 });
		reg.recordTitle("block:w1", "shell title");
		reg.recordProgress("block:w1", { state: "set", progress: 10 });
		const again = reg.upsertWatched({ blockId: "block:w1", label: "watch", createdAt: 2 });
		expect(again.title).toBe("shell title");
		expect(again.progress).toEqual({ state: "set", progress: 10 });

		const persisted = JSON.stringify(reg.toPersistedEntry("session:s1"));
		expect(persisted).not.toContain("shell title");
		expect(persisted).not.toContain("progress");

		reg.recordExit("block:w1", { exitCode: 0, at: 5 });
		expect(reg.get("block:w1")?.progress ?? null).toBeNull();
		expect(reg.get("block:w1")?.title).toBe("shell title");

		reg.upsertWatched({ blockId: "block:w2", label: "w2", createdAt: 1 });
		reg.recordProgress("block:w2", { state: "error" });
		reg.hydrateExit("block:w2", { exitCode: 1, at: 6 });
		expect(reg.get("block:w2")?.progress ?? null).toBeNull();
	});

	test("formatPaneSummary shows a distinct title and active progress", () => {
		const reg = setup();
		const summary = () => formatPaneSummary(reg.get("block:o1")!);
		expect(summary()).not.toContain("title=");
		expect(summary()).not.toContain("progress=");

		reg.recordTitle("block:o1", "DEV");
		expect(summary()).not.toContain("title=");
		reg.recordTitle("block:o1", 'vim "a"');
		expect(summary()).toContain(`, title=${JSON.stringify('vim "a"')}`);
		reg.recordTitle("block:o1", "t".repeat(100));
		expect(summary()).toContain(`title=${JSON.stringify(`${"t".repeat(63)}…`)}`);

		const cases: Array<[Parameters<PaneRegistry["recordProgress"]>[1], string]> = [
			[{ state: "set", progress: 42 }, "progress=42%"],
			[{ state: "set" }, "progress=busy"],
			[{ state: "indeterminate" }, "progress=busy"],
			[{ state: "pause" }, "progress=paused"],
			[{ state: "pause", progress: 42 }, "progress=paused 42%"],
			[{ state: "error" }, "progress=error"],
			[{ state: "error", progress: 42 }, "progress=error 42%"],
		];
		for (const [report, text] of cases) {
			reg.recordProgress("block:o1", report);
			expect(summary()).toContain(`, ${text}`);
		}
		reg.recordProgress("block:o1", { state: "remove" });
		expect(summary()).not.toContain("progress=");
	});
});

describe("PaneRegistry parked state", () => {
	function setup(): PaneRegistry {
		const reg = createPaneRegistry("block:self");
		reg.addOwned({ blockId: "block:o1", label: "dev", placement: "split-right", createdAt: 1 });
		return reg;
	}

	test("recordParked sets and clears the flag and reports whether it changed", () => {
		const reg = setup();
		expect(reg.get("block:o1")?.parked).toBeUndefined();
		expect(reg.recordParked("block:o1", true)).toBe(true);
		expect(reg.get("block:o1")?.parked).toBe(true);
		expect(reg.recordParked("block:o1", true)).toBe(false);
		expect(reg.recordParked("block:o1", false)).toBe(true);
		expect(reg.get("block:o1")?.parked).toBeFalsy();
		expect("parked" in (reg.get("block:o1") ?? {})).toBe(false);
		// Clearing an un-parked pane is not a change.
		expect(reg.recordParked("block:o1", false)).toBe(false);
		expect(reg.get("block:o1")?.unreadEvents).toEqual([]);
	});

	test("recordParked ignores untracked panes", () => {
		const reg = setup();
		expect(reg.recordParked("block:missing", true)).toBe(false);
		expect(reg.recordParked("block:missing", false)).toBe(false);
	});

	test("recordParked only touches the pane on the given host", () => {
		const reg = createPaneRegistry("block:self");
		const remote: PaneHostScope = { host: "gpu-box" };
		reg.addOwned({ blockId: "block:dup", label: "local", placement: "split-right", createdAt: 1 });
		reg.addOwned({
			blockId: "block:dup",
			label: "remote",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 2,
		});
		expect(reg.recordParked("block:dup", true, remote)).toBe(true);
		expect(reg.get("block:dup", remote)?.parked).toBe(true);
		expect(reg.get("block:dup", {})?.parked).toBeUndefined();
		expect(reg.recordParked("block:dup", true)).toBe(true);
		expect(reg.recordParked("block:dup", false, remote)).toBe(true);
		expect(reg.get("block:dup", remote)?.parked).toBeFalsy();
		expect(reg.get("block:dup", {})?.parked).toBe(true);
	});

	test("parked survives a re-watch of watched and owned panes", () => {
		const reg = createPaneRegistry("block:self");
		reg.upsertWatched({ blockId: "block:w1", label: "watch", createdAt: 1 });
		reg.recordParked("block:w1", true);
		expect(reg.upsertWatched({ blockId: "block:w1", label: "watch", createdAt: 2 }).parked).toBe(true);
		expect(reg.get("block:w1")?.parked).toBe(true);

		reg.addOwned({ blockId: "block:o1", label: "dev", placement: "window", createdAt: 1 });
		reg.recordParked("block:o1", true);
		expect(reg.upsertWatched({ blockId: "block:o1", label: "dev", createdAt: 2 }).parked).toBe(true);
	});

	test("a pane that exits is no longer parked", () => {
		const reg = setup();
		reg.recordParked("block:o1", true);
		reg.recordExit("block:o1", { exitCode: 0, at: 5 });
		expect(reg.get("block:o1")?.parked).toBeFalsy();

		reg.upsertWatched({ blockId: "block:w2", label: "w2", createdAt: 1 });
		reg.recordParked("block:w2", true);
		reg.hydrateExit("block:w2", { exitCode: 1, at: 6 });
		expect(reg.get("block:w2")?.parked).toBeFalsy();
		expect(reg.get("block:w2")?.state).toBe("exited");
	});

	test("parked is runtime-only and never persisted", () => {
		const reg = setup();
		reg.recordParked("block:o1", true);
		const persisted = reg.toPersistedEntry("session:s1");
		expect(JSON.stringify(persisted)).not.toContain("parked");
		expect(Object.keys(persisted.panes[0] ?? {})).not.toContain("parked");
	});

	test("formatPaneSummary tags a parked pane and nothing else", () => {
		const reg = setup();
		expect(formatPaneSummary(reg.get("block:o1")!)).not.toContain("parked");
		reg.recordParked("block:o1", true);
		expect(formatPaneSummary(reg.get("block:o1")!)).toContain(", parked");
		reg.recordParked("block:o1", false);
		expect(formatPaneSummary(reg.get("block:o1")!)).not.toContain("parked");
	});

	test("clearReadCursor removes in-memory readCursor for the matching host scope only", () => {
		const reg = setup();
		reg.addOwned({
			blockId: "block:o1",
			label: "remote",
			host: "studio",
			sessionId: "session:rs1",
			placement: "window",
			createdAt: 2,
		});
		const cursor = { totalLines: 10, tailAnchor: ["line 10"], truncated: false };
		reg.recordReadCursor("block:o1", cursor, { host: undefined });
		reg.recordReadCursor("block:o1", cursor, { host: "studio" });

		reg.clearReadCursor("block:o1", { host: undefined });
		expect(reg.get("block:o1", { host: undefined })?.readCursor).toBeUndefined();
		expect(reg.get("block:o1", { host: "studio" })?.readCursor).toEqual(cursor);
	});

	test("persists, reconciles, and summarizes local worker worktree metadata safely", () => {
		const reg = createPaneRegistry("block:self");
		const wt = {
			path: "/home/u/.omp/agent/omp-rex/worktrees/repo-123/fix-auth",
			branch: "omp-rex/fix-auth",
			repoRoot: "/repo",
		};
		const entry = reg.addOwned({
			blockId: "block:01a2-wt001",
			label: "auth-worker",
			placement: "split-right",
			workerMode: "interactive",
			cwd: wt.path,
			worktree: wt,
			createdAt: 10,
		});
		expect(entry.worktree).toEqual(wt);
		expect(formatPaneSummary(entry)).toContain(", wt=omp-rex/fix-auth");

		const persisted = reg.toPersistedEntry("session:s1");
		expect(persisted.panes[0]?.worktree).toEqual(wt);

		const extracted = extractLatestPersistedPanes(
			[{ customType: PANES_ENTRY_TYPE, data: persisted }],
			"session:s1",
		);
		expect(extracted?.panes[0]?.worktree).toEqual(wt);

		const restored = createPaneRegistry("block:self");
		restored.reconcileFromPersisted(extracted!, [
			{
				blockId: "block:01a2-wt001",
				label: "auth-worker",
				creatorName: "com.superlogical.terminal",
				flavor: "shell",
				placement: "placed",
			},
		]);
		expect(restored.get("block:01a2-wt001")?.worktree).toEqual(wt);

		// Invalid persisted worktree payloads (non-worker pane, relative paths, non-omp-rex branch) are discarded safely
		const badPersisted = {
			...persisted,
			panes: [
				{
					...persisted.panes[0]!,
					blockId: "block:01a2-wt002",
					workerMode: undefined,
					worktree: wt,
				},
				{
					...persisted.panes[0]!,
					blockId: "block:01a2-wt003",
					worktree: { path: "relative/wt", branch: "omp-rex/ok", repoRoot: "/repo" },
				},
				{
					...persisted.panes[0]!,
					blockId: "block:01a2-wt004",
					worktree: { path: "/abs/wt", branch: "main", repoRoot: "/repo" },
				},
			],
		};
		const badExtracted = extractLatestPersistedPanes(
			[{ customType: PANES_ENTRY_TYPE, data: badPersisted }],
			"session:s1",
		);
		expect(badExtracted?.panes).toHaveLength(3);
		for (const p of badExtracted?.panes ?? []) {
			expect(p.worktree).toBeUndefined();
		}
	});
});
