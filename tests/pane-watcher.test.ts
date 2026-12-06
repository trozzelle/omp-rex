import { describe, expect, test } from "bun:test";
import { createPaneRegistry } from "../src/pane-registry.ts";
import {
	createPaneWatcher,
	type BlockStreamEvent,
	type PaneWakePayload,
	type WatcherStatus,
} from "../src/pane-watcher.ts";
import { createRexClient, type ProcessExecResult, type RexBlockInfo } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";
import { blockClosedLine, blockEventLine, flushAsync, sessionEventLine } from "./helpers.ts";

describe("PaneWatcher", () => {
	test("starts lazily on first tracked pane and stops when empty", () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 3000,
			notify: () => {},
			wake: () => {},
			persist: () => {},
		});

		watcher.setSessionId("session:s1");
		watcher.sync();
		expect(watcher.status()).toBe("idle");
		expect(proc.eventStreams).toHaveLength(0);

		registry.addOwned({
			blockId: "block:o1",
			label: "dev",
			placement: "split-right",
			createdAt: 1,
		});
		watcher.sync();
		expect(watcher.status()).toBe("running");
		expect(proc.eventStreams).toHaveLength(1);

		registry.remove("block:o1");
		watcher.sync();
		expect(watcher.status()).toBe("idle");
		expect(proc.eventStreams[0].killed).toBe(true);
	});

	test("handles child_exited, ports_changed, process_changed, program_status_changed, and block_closed", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const wakes: Array<{ blockId: string; content: string }> = [];
		let persistCount = 0;

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") {
					return { ok: true, stdout: "FAIL src/app.test.ts\nAssertionError\n" };
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:o1",
			label: "tests",
			placement: "split-below",
			wakeOnFail: true,
			createdAt: 1,
		});

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 3000,
			nowMs: () => 10_000,
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: (p) => wakes.push({ blockId: p.blockId, content: p.content }),
			persist: () => {
				persistCount++;
			},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		const stream = proc.eventStreams[0];

		// Malformed & untracked lines are ignored cleanly
		stream.emitLine("{bad json");
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:untracked",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 1 },
				},
			}),
		);
		expect(notifications).toHaveLength(0);

		// Ports update silently
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "ports_changed",
					payload: { ports: [{ address: "127.0.0.1", port: 5173, protocol: "tcp" }] },
				},
			}),
		);
		expect(registry.get("block:o1")?.ports).toHaveLength(1);
		expect(notifications).toHaveLength(0);

		// Process finish in shell buffers event but does NOT trigger wake
		registry.recordForeground("block:o1", { pid: 10, name: "bun" }, 9000);
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "process_changed",
					payload: { foreground: { pid: 2, name: "zsh" } },
				},
			}),
		);
		expect(wakes).toHaveLength(0);

		// Non-zero child_exited triggers notify + opt-in wake with tail
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 1, error: "exit status 1" },
				},
			}),
		);
		await flushAsync();
		expect(notifications.some((n) => n.level === "warning" && n.msg.includes("tests"))).toBe(true);
		expect(wakes).toHaveLength(1);
		expect(wakes[0].content).toContain("AssertionError");

		// block_closed prunes pane, persists, preserves unread exit event, and stops stream
		stream.emitLine(
			sessionEventLine({
				type: "block_closed",
				payload: { block_id: "block:o1" },
			}),
		);
		expect(registry.has("block:o1")).toBe(false);
		expect(persistCount).toBe(1);
		expect(watcher.status()).toBe("idle");
		const drained = registry.drainUnreadEvents();
		expect(drained.some((d) => d.event.kind === "exited")).toBe(true);
		expect(drained.some((d) => d.event.kind === "closed")).toBe(true);
	});

	test("respects per-pane wakeCooldownMs, doubles reconnect backoff, and resets backoff on healthy events", async () => {
		const timers: Array<{ delay: number; fn: () => void }> = [];
		const wakes: string[] = [];
		let now = 10_000;

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") return { ok: true, stdout: "err\n" };
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:o1",
									label: "srv",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:o1",
			label: "srv",
			placement: "split-right",
			wakeOnFail: true,
			createdAt: 1,
		});

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 3000,
			nowMs: () => now,
			setTimer: (fn, delay) => {
				timers.push({ fn, delay });
				return timers.length;
			},
			clearTimer: () => {},
			notify: () => {},
			wake: (p) => wakes.push(p.reason),
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();

		const errorLine = sessionEventLine({
			type: "block_event",
			payload: {
				block_id: "block:o1",
				creator_name: "com.superlogical.terminal",
				name: "program_status_changed",
				payload: { record: { state: "error", app: "srv", msg: "boom" } },
			},
		});
		proc.eventStreams[0].emitLine(errorLine);
		await flushAsync();
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toContain("boom");

		// Clear status via program_status_removed, then fail again inside 3000ms cooldown -> throttled
		now += 1000;
		proc.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "program_status_removed",
					payload: { ids: [""], reason: "clear" },
				},
			}),
		);
		proc.eventStreams[0].emitLine(errorLine);
		await flushAsync();
		expect(wakes).toHaveLength(1);

		// Clear again and fail after cooldown expires -> wakes again
		now += 5000;
		proc.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "program_status_removed",
					payload: { ids: [""], reason: "prompt" },
				},
			}),
		);
		proc.eventStreams[0].emitLine(errorLine);
		await flushAsync();
		expect(wakes).toHaveLength(2);

		// Consecutive EOFs double backoff: 500 -> 1000
		proc.eventStreams[0].emitClose(1);
		expect(watcher.status()).toBe("reconnecting");
		expect(timers[0].delay).toBe(500);
		timers[0].fn();
		await flushAsync();
		expect(proc.eventStreams).toHaveLength(2);
		expect(watcher.status()).toBe("running");

		proc.eventStreams[1].emitClose(1);
		expect(timers[1].delay).toBe(1000);
		timers[1].fn();
		await flushAsync();
		expect(proc.eventStreams).toHaveLength(3);

		// Receiving a healthy event resets backoff back to 500ms
		proc.eventStreams[2].emitLine(sessionEventLine({ type: "session_heartbeat" }));
		proc.eventStreams[2].emitClose(1);
		expect(timers[2].delay).toBe(500);
		watcher.stop();
	});

	test("cancels in-flight wakes on stop(), resetSession(), unwatch, or wakeOnFail=false, ignores stale streams, sanitizes headers, and falls back when capture fails", async () => {
		let resolveCapture!: (val: { ok: true; stdout: string } | { ok: false; error: string }) => void;
		const wakes: string[] = [];
		const notifications: string[] = [];
		let captureFailNext = false;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") {
					if (captureFailNext) {
						return { ok: false, error: "capture_failed" };
					}
					return new Promise((resolve) => {
						resolveCapture = resolve;
					});
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:o1",
			label: "build",
			placement: "split-right",
			wakeOnFail: true,
			createdAt: 1,
		});

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 0,
			notify: (m) => notifications.push(m),
			wake: (p) => wakes.push(p.content),
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();

		// 1. In-flight program_status_changed wake cancelled when wakeOnFail toggled off (--no-wake)
		proc.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { record: { state: "error", msg: "first" } },
				},
			}),
		);
		registry.upsertWatched({ blockId: "block:o1", label: "build", wakeOnFail: false, createdAt: 2 });
		resolveCapture({ ok: true, stdout: "late output\n" });
		await flushAsync();
		expect(wakes).toHaveLength(0);

		// 2. Re-enable wakeOnFail, trigger program_status_changed, unwatch before capture resolves -> cancelled
		registry.recordProgramStatus("block:o1", null, 3);
		registry.upsertWatched({ blockId: "block:o1", label: "build", wakeOnFail: true, createdAt: 4 });
		proc.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { record: { state: "error", msg: "second" } },
				},
			}),
		);
		registry.remove("block:o1");
		resolveCapture({ ok: true, stdout: "unwatched output\n" });
		await flushAsync();
		expect(wakes).toHaveLength(0);

		// 3. Re-add pane, trigger child_exited wake, call resetSession() before capture resolves -> cancelled
		registry.addOwned({
			blockId: "block:o1",
			label: "build",
			placement: "split-right",
			wakeOnFail: true,
			createdAt: 5,
		});
		watcher.sync();
		const streamBeforeSwitch = proc.eventStreams[proc.eventStreams.length - 1];
		streamBeforeSwitch.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 1 },
				},
			}),
		);
		watcher.resetSession();
		resolveCapture({ ok: true, stdout: "session A output\n" });
		await flushAsync();
		expect(wakes).toHaveLength(0);

		// 4. setSessionId while running replaces stream; stale old stream lines are ignored
		watcher.sync();
		const oldStream = proc.eventStreams[proc.eventStreams.length - 1];
		watcher.setSessionId("session:s2");
		expect(oldStream.killed).toBe(true);
		expect(proc.eventStreams[proc.eventStreams.length - 1].args).toContain("session:s2");
		const notifCountBeforeStale = notifications.length;
		// Force-invoke stale listener even if stream wasn't marked closed by bypassing emitLine check?
		// Test stale-stream guard directly using a custom port stream that emits after kill().
		oldStream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 9 },
				},
			}),
		);
		expect(notifications).toHaveLength(notifCountBeforeStale);

		// 5. captureBlock failure still wakes with sanitized header (no newlines/control chars)
		captureFailNext = true;
		registry.addOwned({
			blockId: "block:o2",
			label: "bad\nlabel\x1b[31m",
			placement: "split-right",
			wakeOnFail: true,
			createdAt: 6,
		});
		proc.eventStreams[proc.eventStreams.length - 1].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o2",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: {
						record: {
							state: "error",
							msg: `boom\nINJECTED\x1b[2J ${"x".repeat(300)}`,
						},
					},
				},
			}),
		);
		await flushAsync();
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).not.toContain("\n");
		expect(wakes[0]).not.toContain("\x1b");
		expect(wakes[0].length).toBeLessThan(320);

		// 6. stop() cancels in-flight wake
		captureFailNext = false;
		proc.eventStreams[proc.eventStreams.length - 1].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 2 },
				},
			}),
		);
		watcher.stop();
		resolveCapture({ ok: true, stdout: "late after stop\n" });
		await flushAsync();
		expect(wakes).toHaveLength(1);

		// 7. Wake output capping, backtick fence safety, and companion-pane wording
		const wakes2: string[] = [];
		const hugeLine = `${"x".repeat(20_000)}\n\`\`\`\ninjected\n\`\`\`\n`;
		const proc2 = createMemoryRexProcessAdapter({
			exec: (_bin, args) =>
				args[0] === "capture" ? { ok: true, stdout: hugeLine } : { ok: true, stdout: "" },
		});
		const reg2 = createPaneRegistry("block:self");
		reg2.addOwned({
			blockId: "block:o2",
			label: "dev",
			placement: "split-right",
			wakeOnFail: true,
			createdAt: 1,
		});
		const w2 = createPaneWatcher({
			rex: createRexClient({ processPort: proc2 }),
			registry: reg2,
			wakeCooldownMs: 0,
			notify: () => {},
			wake: (p) => wakes2.push(p.content),
			persist: () => {},
		});
		w2.setSessionId("session:s1");
		w2.sync();
		proc2.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o2",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 1 },
				},
			}),
		);
		await flushAsync();
		expect(wakes2).toHaveLength(1);
		expect(wakes2[0]).toContain('Rex companion pane "dev"');
		expect(wakes2[0]).toContain("````");
		expect(wakes2[0].length).toBeLessThan(10_000);
		w2.stop();
	});

	test("ignores lines emitted from a replaced stream even if the underlying handle still fires", () => {
		const lineHandlers: Array<(line: string) => void> = [];
		const notifications: string[] = [];
		const rex = {
			subscribeSessionEvents: () => ({
				onLine(cb: (line: string) => void) {
					lineHandlers.push(cb);
				},
				onClose() {},
				kill() {},
			}),
			captureBlock: async () => ({ ok: true as const, text: "" }),
			listBlocks: async () => ({ ok: true as const, blocks: [] }),
		};
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:o1", label: "dev", placement: "split-right", createdAt: 1 });
		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 0,
			notify: (m) => notifications.push(m),
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		watcher.setSessionId("session:s2");
		expect(lineHandlers).toHaveLength(2);

		// Stale stream 0 emits an event after stream 1 became active -> must be ignored
		lineHandlers[0](
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:o1",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 1 },
				},
			}),
		);
		expect(notifications).toHaveLength(0);
		watcher.stop();
	});

	test("reconcileAfterReconnect prunes dead panes without pruning concurrently spawned panes and aborts on resetSession()", async () => {
		const timers: Array<{ delay: number; fn: () => void }> = [];
		let resolveList!: (val: { ok: true; stdout: string }) => void;
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "ls") {
					return new Promise((resolve) => {
						resolveList = resolve;
					});
				}
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:dead1", label: "old", placement: "split-right", createdAt: 1 });
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: 3000,
			setTimer: (fn, delay) => {
				timers.push({ fn, delay });
				return timers.length;
			},
			clearTimer: () => {},
			notify: () => {},
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();

		// Disconnect -> reconnect triggers reconcileAfterReconnect
		proc.eventStreams[0].emitClose(1);
		timers[0].fn();

		// Spawn a new pane while listBlocks is in flight
		registry.addOwned({ blockId: "block:fresh2", label: "fresh", placement: "split-below", createdAt: 2 });

		// Stale listBlocks response returns neither block:dead1 nor block:fresh2
		resolveList({ ok: true, stdout: JSON.stringify({ blocks: [] }) });
		await flushAsync();

		expect(registry.has("block:dead1")).toBe(false);
		expect(registry.has("block:fresh2")).toBe(true);

		// Another reconnect followed by resetSession() cancels stale reconcileAfterReconnect
		proc.eventStreams[1].emitClose(1);
		timers[1].fn();
		watcher.resetSession();
		resolveList({ ok: true, stdout: JSON.stringify({ blocks: [] }) });
		await flushAsync();
		expect(registry.has("block:fresh2")).toBe(true);
		watcher.stop();
	});

	test("suppressBlockEvents supports nested ref-counting, idempotent release, exitHandled cleanup, and suppressed reconnect reconciliation", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const timers: Array<{ delay: number; fn: () => void }> = [];
		let listedBlocks: Array<Record<string, unknown>> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: listedBlocks }) };
				}
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:s1", label: "one", placement: "split-right", createdAt: 1 });
		registry.addOwned({ blockId: "block:s2", label: "two", placement: "split-right", createdAt: 2 });
		registry.addOwned({ blockId: "block:s3", label: "three", placement: "split-right", createdAt: 3 });
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: 3000,
			nowMs: () => 5000,
			setTimer: (fn, delay) => {
				timers.push({ fn, delay });
				return timers.length;
			},
			clearTimer: () => {},
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();

		// 1. Nested ref-counting + idempotent double release
		const r1 = watcher.suppressBlockEvents("block:s1");
		const r2 = watcher.suppressBlockEvents("block:s1");
		r1();
		r1(); // idempotent: must not release r2's count
		proc.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:s1",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 0 },
				},
			}),
		);
		expect(notifications).toEqual([]);
		expect(registry.drainUnreadEvents()).toEqual([]);
		expect(registry.get("block:s1")?.state).toBe("exited");
		// Release r2 with exitHandled: true after exit already arrived -> no stale handledExitBlocks entry
		r2({ exitHandled: true });

		// 2. exitHandled: true when child_exited arrives AFTER release suppresses the late event once
		const rLate = watcher.suppressBlockEvents("block:s2");
		rLate({ exitHandled: true });
		proc.eventStreams[0].emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:s2",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 0 },
				},
			}),
		);
		expect(notifications).toEqual([]);
		expect(registry.drainUnreadEvents()).toEqual([]);
		expect(registry.get("block:s2")?.state).toBe("exited");

		// 3. reconcileAfterReconnect while suppressed removes block silently without orphaned closed event
		const rClose = watcher.suppressBlockEvents("block:s3");
		listedBlocks = [
			{
				block_id: "block:s1",
				label: "one",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
			{
				block_id: "block:s2",
				label: "two",
				creator_name: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
			},
		];
		proc.eventStreams[0].emitClose(1);
		timers[0].fn();
		await flushAsync();
		rClose();

		expect(registry.has("block:s3")).toBe(false);
		expect(registry.drainUnreadEvents()).toEqual([]);
		expect(notifications).toEqual([]);
		watcher.stop();
	});

	test("subscribeBlockEvents delivers parsed events even when suppressed or untracked, isolates listener throws, and supports safe unsubscribe", () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-tap001",
			label: "worker",
			placement: "split-right",
			workerMode: "interactive",
			createdAt: 1,
		});
		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 3000,
			nowMs: () => 1000,
			notify: () => {},
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();

		const receivedSuppressed: BlockStreamEvent[] = [];
		const receivedSibling: BlockStreamEvent[] = [];
		const receivedUntracked: BlockStreamEvent[] = [];

		const releaseSuppress = watcher.suppressBlockEvents("block:01a2-tap001");
		const unsubThrowing = watcher.subscribeBlockEvents("block:01a2-tap001", () => {
			throw new Error("boom");
		});
		let unsubSelf!: () => void;
		unsubSelf = watcher.subscribeBlockEvents("block:01a2-tap001", (ev) => {
			receivedSuppressed.push(ev);
			if (ev.kind === "child_exited") {
				unsubSelf();
				unsubSelf(); // idempotent
			}
		});
		const unsubSibling = watcher.subscribeBlockEvents("block:01a2-tap001", (ev) => {
			receivedSibling.push(ev);
		});
		const unsubUntracked = watcher.subscribeBlockEvents("block:01a2-untr99", (ev) => {
			receivedUntracked.push(ev);
		});

		const stream = proc.eventStreams[0];
		// "other" event is never delivered
		stream.emitLine(sessionEventLine({ type: "session_heartbeat" }));
		// Suppressed block events still reach subscribers (including child recordId)
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-tap001",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { id: "child-1", record: { id: "child-1", state: "working" } },
				},
			}),
		);
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-tap001",
					creator_name: "com.superlogical.terminal",
					name: "child_exited",
					payload: { exit_code: 0 },
				},
			}),
		);
		// Second event after unsubSelf unsubscribed inside callback
		stream.emitLine(
			sessionEventLine({
				type: "block_closed",
				payload: { block_id: "block:01a2-tap001" },
			}),
		);

		// Re-add another pane so stream stays open to verify untracked block listener delivery
		registry.addOwned({
			blockId: "block:01a2-keep01",
			label: "keep",
			placement: "split-below",
			createdAt: 2,
		});
		watcher.sync();
		const activeStream = proc.eventStreams[proc.eventStreams.length - 1];
		activeStream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-untr99",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { id: "", record: { state: "done" } },
				},
			}),
		);

		expect(receivedSuppressed.map((e) => e.kind)).toEqual([
			"program_status_changed",
			"child_exited",
		]);
		expect(receivedSibling.map((e) => e.kind)).toEqual([
			"program_status_changed",
			"child_exited",
			"block_closed",
		]);
		expect(receivedUntracked.map((e) => e.kind)).toEqual(["program_status_changed"]);

		releaseSuppress();
		unsubThrowing();
		unsubSibling();
		unsubUntracked();
		watcher.stop();
	});

	test("block subscribers keep the stream open without tracked panes and get stream_resumed after a session reset", () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: JSON.stringify({ blocks: [] }) }) });
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 0,
			notify: () => {},
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		expect(watcher.status()).toBe("idle");

		const received: BlockStreamEvent[] = [];
		const unsubscribe = watcher.subscribeBlockEvents("block:01a2-sub001", (ev) => received.push(ev));
		expect(watcher.status()).toBe("running");
		expect(proc.eventStreams).toHaveLength(1);

		// A session reset (e.g. OMP session switch) closes the stream; the reopened one tells subscribers to re-read
		watcher.resetSession();
		expect(proc.eventStreams[0].killed).toBe(true);
		watcher.sync();
		expect(proc.eventStreams).toHaveLength(2);
		expect(received).toEqual([{ kind: "stream_resumed", blockId: "block:01a2-sub001" }]);

		unsubscribe();
		expect(proc.eventStreams[1].killed).toBe(true);
		expect(watcher.status()).toBe("idle");
		watcher.stop();
	});

	test("ignores child program status events, notifies on blocked with focus hint without waking, and notifies on worker done only", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const wakes: Array<{ blockId: string; reason: string }> = [];
		const execCalls: string[][] = [];

		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				execCalls.push([...args]);
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-wrk777",
			label: "worker-1",
			placement: "split-right",
			workerMode: "interactive",
			wakeOnFail: true,
			createdAt: 1,
		});
		registry.addOwned({
			blockId: "block:01a2-pln888",
			label: "shell-1",
			placement: "split-below",
			wakeOnFail: true,
			createdAt: 2,
		});

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 0,
			nowMs: () => 5000,
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: (p) => wakes.push({ blockId: p.blockId, reason: p.reason }),
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		const stream = proc.eventStreams[0];

		// Root working status sets registry state quietly
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { id: "", record: { state: "working", msg: "Running" } },
				},
			}),
		);
		expect(registry.get("block:01a2-wrk777")?.programStatus?.state).toBe("working");
		expect(notifications).toHaveLength(0);

		// Child program_status_changed & program_status_removed are ignored completely
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: {
						id: "sub-1",
						record: { id: "sub-1", state: "blocked", kind: "approval", msg: "Child wait" },
					},
				},
			}),
		);
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_removed",
					payload: { ids: ["sub-1"], reason: "clear" },
				},
			}),
		);
		expect(registry.get("block:01a2-wrk777")?.programStatus?.state).toBe("working");
		expect(notifications).toHaveLength(0);

		// Root blocked emits warning toast with /rex focus hint, no wake, no focus CLI call
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: {
						id: "",
						record: {
							state: "blocked",
							kind: "approval",
							msg: "Approve tool\nline2",
						},
					},
				},
			}),
		);
		await flushAsync();
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toEqual({
			level: "warning",
			msg: 'Rex pane "worker-1" [wrk777] blocked(approval): Approve tool line2. Use /rex focus wrk777 to inspect.',
		});
		expect(wakes).toHaveLength(0);
		expect(execCalls.some((args) => args.includes("focus"))).toBe(false);

		// Removing a child record leaves the root blocked status alone, so the next identical
		// blocked report is still a duplicate: no second toast, no unread event
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_removed",
					payload: { ids: ["sub-1"], reason: "clear" },
				},
			}),
		);
		expect(registry.get("block:01a2-wrk777")?.programStatus?.state).toBe("blocked");
		// Repeated blocked heartbeat is deduplicated
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { id: "", record: { state: "blocked", kind: "approval", msg: "Still waiting" } },
				},
			}),
		);
		expect(notifications).toHaveLength(1);
		expect(registry.drainUnreadEvents().map((e) => e.event.summary)).toEqual([
			"worker-1 [wrk777] status=blocked(approval): Approve tool line2",
		]);

		// Worker done emits info toast and no wake
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { id: "", record: { state: "done", msg: "Completed" } },
				},
			}),
		);
		await flushAsync();
		expect(notifications).toHaveLength(2);
		expect(notifications[1]).toEqual({
			level: "info",
			msg: 'Rex worker "worker-1" [wrk777] finished.',
		});
		expect(wakes).toHaveLength(0);

		// Non-worker done emits no toast and no unread event
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-pln888",
					creator_name: "com.superlogical.terminal",
					name: "program_status_changed",
					payload: { id: "", record: { state: "done" } },
				},
			}),
		);
		expect(notifications).toHaveLength(2);

		// Root program_status_removed clears root status
		stream.emitLine(
			sessionEventLine({
				type: "block_event",
				payload: {
					block_id: "block:01a2-wrk777",
					creator_name: "com.superlogical.terminal",
					name: "program_status_removed",
					payload: { ids: ["", "sub-1"], reason: "prompt" },
				},
			}),
		);
		expect(registry.get("block:01a2-wrk777")?.programStatus).toBeNull();
		watcher.stop();
	});

	test("status muting applies only while every suppression holder asked for it", async () => {
		const notifications: Array<{ msg: string; level: string }> = [];
		const wakes: string[] = [];

		const proc = createMemoryRexProcessAdapter({
			exec: () => ({ ok: true, stdout: "tail\n" }),
		});
		const rex = createRexClient({ processPort: proc });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-sup100",
			label: "worker",
			placement: "split-right",
			workerMode: "interactive",
			wakeOnFail: true,
			createdAt: 1,
		});

		const watcher = createPaneWatcher({
			rex,
			registry,
			wakeCooldownMs: 0,
			nowMs: () => 5000,
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: (p) => wakes.push(p.reason),
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		const stream = proc.eventStreams[0];

		const emitStatus = (state: string, extra: Record<string, unknown> = {}) => {
			stream.emitLine(
				sessionEventLine({
					type: "block_event",
					payload: {
						block_id: "block:01a2-sup100",
						creator_name: "com.superlogical.terminal",
						name: "program_status_changed",
						payload: { id: "", record: { state, ...extra } },
					},
				}),
			);
		};

		// 1. A status-wait token silences blocked, done, and error notifications/wakes/unreadEvents while updating registry
		const releaseMute = watcher.suppressBlockEvents("block:01a2-sup100", { muteStatus: true });
		emitStatus("blocked", { kind: "input", msg: "Enter token" });
		emitStatus("done");
		emitStatus("error", { msg: "failed" });
		await flushAsync();
		expect(notifications).toHaveLength(0);
		expect(wakes).toHaveLength(0);
		expect(registry.drainUnreadEvents()).toEqual([]);
		expect(registry.get("block:01a2-sup100")?.programStatus?.state).toBe("error");

		// 2. A second status-wait token that keeps blocked notifications lets blocked through, still muting done/error
		const releaseKeep = watcher.suppressBlockEvents("block:01a2-sup100", {
			muteStatus: true,
			keepBlockedNotifications: true,
		});
		emitStatus("blocked", { kind: "approval", msg: "Allow edit?" });
		emitStatus("done");
		emitStatus("error", { msg: "failed again" });
		await flushAsync();
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toEqual({
			level: "warning",
			msg: 'Rex pane "worker" [sup100] blocked(approval): Allow edit?. Use /rex focus sup100 to inspect.',
		});
		expect(wakes).toHaveLength(0);
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 3. Releasing the keep token while the mute token remains suppresses blocked again
		releaseKeep();
		emitStatus("working");
		emitStatus("blocked", { msg: "Hidden while muted" });
		expect(notifications).toHaveLength(1);
		expect(registry.drainUnreadEvents()).toEqual([]);

		// 4. An exit wait or close (plain token) never opted out of status alerts: with one active,
		// blocked and error alerts, wakes, and unread events flow even though the mute token remains
		const releasePlain = watcher.suppressBlockEvents("block:01a2-sup100");
		emitStatus("working");
		emitStatus("blocked", { kind: "question", msg: "Pick one" });
		emitStatus("error", { msg: "visible error" });
		await flushAsync();
		expect(notifications.slice(1)).toEqual([
			{
				level: "warning",
				msg: 'Rex pane "worker" [sup100] blocked(question): Pick one. Use /rex focus sup100 to inspect.',
			},
			{ level: "warning", msg: 'Rex pane "worker" [sup100] status: error (visible error).' },
		]);
		expect(wakes).toHaveLength(1);
		expect(registry.drainUnreadEvents().map((e) => e.event.summary)).toEqual([
			"worker [sup100] status=blocked(question): Pick one",
			"worker [sup100] status=error: visible error",
		]);

		// 5. Plain token alone (exit wait) still alerts on worker done
		releaseMute();
		emitStatus("done", { msg: "Finished" });
		await flushAsync();
		expect(notifications.at(-1)).toEqual({ level: "info", msg: 'Rex worker "worker" [sup100] finished.' });
		releasePlain();
		watcher.stop();
	});

	test("block subscribers get stream_resumed after the event stream reconnects", async () => {
		const timers: Array<() => void> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) =>
				args[0] === "block" && args[1] === "ls"
					? {
							ok: true,
							stdout: JSON.stringify({
								blocks: [
									{
										block_id: "block:01a2-rsm001",
										label: "worker",
										creator_name: "com.superlogical.terminal",
										flavor: "com.superlogical.terminal.shell",
										placement: "placed",
									},
								],
							}),
						}
					: { ok: true, stdout: "" },
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:01a2-rsm001",
			label: "worker",
			placement: "split-right",
			createdAt: 1,
		});
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: 0,
			notify: () => {},
			wake: () => {},
			persist: () => {},
			setTimer: (fn) => {
				timers.push(fn);
				return timers.length;
			},
			clearTimer: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		const received: string[] = [];
		const unsubscribe = watcher.subscribeBlockEvents("block:01a2-rsm001", (ev) => received.push(ev.kind));

		proc.eventStreams[0].emitClose(1, "socket reset");
		expect(watcher.status()).toBe("reconnecting");
		expect(received).toEqual([]);
		timers[0]();
		expect(proc.eventStreams).toHaveLength(2);
		expect(received).toEqual(["stream_resumed"]);
		await flushAsync();
		expect(registry.has("block:01a2-rsm001")).toBe(true);

		unsubscribe();
		watcher.stop();
	});
});

describe("PaneWatcher wake details and state-change notifications", () => {
	function setup(options: { capture?: string; wakeOnFail?: boolean; truncatedCapture?: boolean } = {}) {
		const stateChanges: WatcherStatus[] = [];
		const wakes: PaneWakePayload[] = [];
		const timers: Array<{ delay: number; fn: () => void }> = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") return { ok: true, stdout: options.capture ?? "" };
				if (args[0] === "block" && args[1] === "ls") {
					return { ok: true, stdout: JSON.stringify({ blocks: [] }) };
				}
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:o1",
			label: "tests",
			placement: "split-below",
			wakeOnFail: options.wakeOnFail ?? true,
			createdAt: 1,
		});
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: 0,
			nowMs: () => 10_000,
			setTimer: (fn, delay) => {
				timers.push({ fn, delay });
				return timers.length;
			},
			clearTimer: () => {},
			notify: () => {},
			wake: (p) => wakes.push(p),
			persist: () => {},
			onStateChanged: () => stateChanges.push(watcher.status()),
		});
		return { proc, registry, watcher, stateChanges, wakes, timers };
	}

	test("wake payload carries role and structured card details with sanitized text and the raw tail", async () => {
		const { proc, watcher, wakes } = setup({ capture: "line one\nFAIL src/app.test.ts\n" });
		watcher.setSessionId("session:s1");
		watcher.sync();
		proc.eventStreams[0].emitLine(
			blockEventLine("block:o1", "child_exited", { exit_code: 2, error: "bad\u001b[31m exit" }),
		);
		await flushAsync();

		expect(wakes).toHaveLength(1);
		const wake = wakes[0];
		expect(wake.role).toBe("owned");
		expect(wake.details).toEqual({
			blockId: "block:o1",
			label: "tests",
			role: "owned",
			reason: "exited with code 2 (bad exit)",
			tail: "line one\nFAIL src/app.test.ts",
		});
		expect(wake.details.reason).toBe(wake.reason);
		expect(wake.details.label).toBe(wake.label);
		expect("truncated" in wake.details).toBe(false);
		watcher.stop();
	});

	test("wake details omit the tail when capture is empty and flag truncated output", async () => {
		const empty = setup({ capture: "" });
		empty.watcher.setSessionId("session:s1");
		empty.watcher.sync();
		empty.proc.eventStreams[0].emitLine(blockEventLine("block:o1", "child_exited", { exit_code: 1 }));
		await flushAsync();
		expect(empty.wakes).toHaveLength(1);
		expect("tail" in empty.wakes[0].details).toBe(false);
		empty.watcher.stop();

		const long = setup({ capture: Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n") });
		long.watcher.setSessionId("session:s1");
		long.watcher.sync();
		long.proc.eventStreams[0].emitLine(blockEventLine("block:o1", "child_exited", { exit_code: 1 }));
		await flushAsync();
		expect(long.wakes[0].details.truncated).toBe(true);
		expect(long.wakes[0].details.tail?.split("\n")).toHaveLength(40);
		expect(long.wakes[0].details.tail?.endsWith("row 99")).toBe(true);
		long.watcher.stop();
	});

	test("watched panes report role watched in the wake payload", async () => {
		const { proc, registry, watcher, wakes } = setup({ capture: "boom\n" });
		registry.upsertWatched({
			blockId: "block:w1",
			label: "dev",
			wakeOnFail: true,
			createdAt: 2,
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		proc.eventStreams[0].emitLine(blockEventLine("block:w1", "child_exited", { exit_code: 1 }));
		await flushAsync();
		const wake = wakes.find((w) => w.blockId === "block:w1");
		expect(wake?.role).toBe("watched");
		expect(wake?.details.role).toBe("watched");
		watcher.stop();
	});

	test("onStateChanged fires on watcher status transitions only when the status changes", () => {
		const { proc, registry, watcher, stateChanges, timers } = setup();
		watcher.setSessionId("session:s1");
		expect(stateChanges).toEqual(["running"]);

		watcher.sync();
		expect(stateChanges).toEqual(["running"]);

		proc.eventStreams[0].emitClose(1);
		expect(stateChanges).toEqual(["running", "reconnecting"]);

		timers[0].fn();
		expect(stateChanges).toEqual(["running", "reconnecting", "running"]);

		registry.remove("block:o1");
		watcher.sync();
		expect(stateChanges.at(-1)).toBe("idle");
		const count = stateChanges.length;
		watcher.sync();
		expect(stateChanges).toHaveLength(count);
		watcher.stop();
	});

	test("onStateChanged fires for every tracked pane mutation event", () => {
		const { proc, watcher, stateChanges } = setup({ wakeOnFail: false });
		watcher.setSessionId("session:s1");
		const stream = proc.eventStreams[0];
		const baseline = stateChanges.length;
		let seen = baseline;
		const expectFired = (label: string) => {
			expect(stateChanges.length, label).toBeGreaterThan(seen);
			seen = stateChanges.length;
		};

		stream.emitLine(
			blockEventLine("block:o1", "ports_changed", {
				ports: [{ address: "127.0.0.1", port: 5173, protocol: "tcp" }],
			}),
		);
		expectFired("ports_changed");

		stream.emitLine(blockEventLine("block:o1", "process_changed", { foreground: { pid: 2, name: "bun" } }));
		expectFired("process_changed");

		stream.emitLine(
			blockEventLine("block:o1", "program_status_changed", {
				id: "",
				record: { state: "working", msg: "Running" },
			}),
		);
		expectFired("program_status_changed");

		stream.emitLine(blockEventLine("block:o1", "program_status_removed", { ids: [""] }));
		expectFired("program_status_removed");

		stream.emitLine(blockEventLine("block:o1", "child_exited", { exit_code: 1 }));
		expectFired("child_exited");

		stream.emitLine(blockClosedLine("block:o1"));
		expectFired("block_closed");
		watcher.stop();
	});

	test("onStateChanged ignores events for untracked panes and fires for probed statuses", () => {
		const { proc, watcher, stateChanges } = setup();
		watcher.setSessionId("session:s1");
		const baseline = stateChanges.length;

		proc.eventStreams[0].emitLine(blockEventLine("block:untracked", "ports_changed", { ports: [] }));
		proc.eventStreams[0].emitLine(blockClosedLine("block:untracked"));
		watcher.recordProbedStatus("block:untracked", { state: "working" });
		expect(stateChanges).toHaveLength(baseline);

		watcher.recordProbedStatus("block:o1", { state: "blocked", kind: "permission" });
		expect(stateChanges.length).toBeGreaterThan(baseline);
		watcher.stop();
	});

	test("onStateChanged fires when reconnect reconciliation prunes closed panes", async () => {
		const { proc, registry, watcher, stateChanges, timers } = setup();
		watcher.setSessionId("session:s1");
		proc.eventStreams[0].emitClose(1);
		timers[0].fn();
		await flushAsync();
		expect(registry.has("block:o1")).toBe(false);
		// running -> reconnecting -> running, plus the prune itself and the resulting idle.
		expect(stateChanges.length).toBeGreaterThanOrEqual(4);
		watcher.stop();
	});

	test("a throwing onStateChanged never breaks event processing", () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: "block:o1", label: "x", placement: "split-right", createdAt: 1 });
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: 0,
			notify: () => {},
			wake: () => {},
			persist: () => {},
			onStateChanged: () => {
				throw new Error("ui exploded");
			},
		});
		watcher.setSessionId("session:s1");
		expect(watcher.status()).toBe("running");
		proc.eventStreams[0].emitLine(
			blockEventLine("block:o1", "ports_changed", {
				ports: [{ address: "127.0.0.1", port: 80, protocol: "tcp" }],
			}),
		);
		expect(registry.get("block:o1")?.ports).toHaveLength(1);
		watcher.stop();
	});
});

describe("PaneWatcher multi-host streams", () => {
	const HOST = "gpu-box";
	const LOCAL_SESSION = "session:s1";
	const REMOTE_SESSION = "session:r1";
	const LOCAL_BLOCK = "block:01a2-local1";
	const REMOTE_BLOCK = "block:01a2-remot1";

	/** A Rex call a test holds back to observe work in flight; `finish` lets it complete. */
	interface HeldCall {
		readonly kind: "capture" | "list";
		/** The host the call was routed to; `undefined` for the local server. */
		readonly host: string | undefined;
		readonly signal: AbortSignal | undefined;
		readonly finish: () => void;
	}

	const errorStatusLine = (blockId: string): string =>
		blockEventLine(blockId, "program_status_changed", { id: "", record: { state: "error", msg: "boom" } });

	function setup(
		options: {
			readonly wakeOnFail?: boolean;
			readonly wakeCooldownMs?: number;
			/** The kinds of Rex call to hold back until the test finishes them. */
			readonly hold?: readonly HeldCall["kind"][];
		} = {},
	) {
		const execCalls: string[][] = [];
		const held: HeldCall[] = [];
		const timers: Array<{ delay: number; fn: () => void }> = [];
		const notifications: Array<{ msg: string; level: string }> = [];
		const wakes: PaneWakePayload[] = [];
		const stateChanges: WatcherStatus[] = [];
		const sessionBlocksListed: Array<readonly RexBlockInfo[]> = [];
		const blocksClosed: string[][] = [];
		let persistCount = 0;
		// What `rex block ls` reports for the local session and for the remote one.
		const listed = { local: [LOCAL_BLOCK], remote: [REMOTE_BLOCK] } as { local: string[]; remote: string[] };
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args, _timeoutMs, signal) => {
				execCalls.push([...args]);
				const remote = args[0] === "-S";
				const rest = remote ? args.slice(2) : args;
				const respond = (kind: HeldCall["kind"], stdout: string) => {
					if (!options.hold?.includes(kind)) return { ok: true as const, stdout };
					const { promise, resolve } = Promise.withResolvers<ProcessExecResult>();
					held.push({
						kind,
						host: remote ? args[1] : undefined,
						signal,
						finish: () => resolve({ ok: true, stdout }),
					});
					return promise;
				};
				if (rest[0] === "capture") return respond("capture", remote ? "remote tail\n" : "local tail\n");
				if (rest[0] === "block" && rest[1] === "ls") {
					const blocks = (remote ? listed.remote : listed.local).map((blockId) => ({
						block_id: blockId,
						label: blockId,
						creator_name: "com.superlogical.terminal",
						flavor: "com.superlogical.terminal.shell",
						placement: "placed",
					}));
					return respond("list", JSON.stringify({ blocks }));
				}
				return { ok: true, stdout: "" };
			},
		});
		const registry = createPaneRegistry("block:self");
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: options.wakeCooldownMs ?? 0,
			nowMs: () => 10_000,
			setTimer: (fn, delay) => {
				timers.push({ fn, delay });
				return timers.length;
			},
			clearTimer: () => {},
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: (payload) => wakes.push(payload),
			persist: () => {
				persistCount++;
			},
			onSessionBlocksListed: (blocks) => sessionBlocksListed.push(blocks),
			onBlocksClosed: (blockIds) => blocksClosed.push([...blockIds]),
			onStateChanged: () => stateChanges.push(watcher.status()),
		});
		const addLocal = (blockId = LOCAL_BLOCK, extra: { wakeOnFail?: boolean } = {}) =>
			registry.addOwned({
				blockId,
				label: blockId,
				placement: "split-right",
				wakeOnFail: options.wakeOnFail ?? false,
				createdAt: 1,
				...extra,
			});
		const addRemote = (blockId = REMOTE_BLOCK, extra: { wakeOnFail?: boolean } = {}) =>
			registry.addOwned({
				blockId,
				label: blockId,
				placement: "window",
				wakeOnFail: options.wakeOnFail ?? false,
				host: HOST,
				sessionId: REMOTE_SESSION,
				createdAt: 2,
				...extra,
			});
		/** Every stream opened for that host (or the local session when omitted), oldest first. */
		const streamsFor = (host?: string) =>
			proc.eventStreams.filter((s) => (host === undefined ? s.args[0] === "events" : s.args[0] === "-S" && s.args[1] === host));
		const stream = (host?: string) => streamsFor(host).at(-1)!;
		return {
			proc,
			registry,
			watcher,
			execCalls,
			held,
			timers,
			notifications,
			wakes,
			stateChanges,
			sessionBlocksListed,
			blocksClosed,
			listed,
			persistCount: () => persistCount,
			addLocal,
			addRemote,
			streamsFor,
			stream,
			activeStreams: () => proc.eventStreams.filter((s) => !s.killed),
		};
	}

	test("a live remote pane opens its own host-scoped stream next to the local one and releases it independently", () => {
		const h = setup();
		h.addLocal();
		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.proc.eventStreams.map((s) => s.args)).toEqual([["events", "-s", LOCAL_SESSION, "--json"]]);

		h.addRemote();
		h.watcher.sync();
		expect(h.proc.eventStreams.map((s) => s.args)).toEqual([
			["events", "-s", LOCAL_SESSION, "--json"],
			["-S", HOST, "events", "-s", REMOTE_SESSION, "--json"],
		]);
		expect(h.watcher.status()).toBe("running");

		// A second pane on the same host and session shares the stream; syncing never duplicates it.
		h.addRemote("block:01a2-remot2");
		h.watcher.sync();
		expect(h.proc.eventStreams).toHaveLength(2);

		// Closing the remote panes one by one releases the remote stream with the last, local stays up.
		h.registry.remove(REMOTE_BLOCK);
		h.watcher.sync();
		expect(h.proc.eventStreams[1]!.killed).toBe(false);
		h.stream(HOST).emitLine(blockClosedLine("block:01a2-remot2"));
		expect(h.registry.has("block:01a2-remot2")).toBe(false);
		expect(h.proc.eventStreams[1]!.killed).toBe(true);
		expect(h.proc.eventStreams[0]!.killed).toBe(false);
		expect(h.watcher.status()).toBe("running");
		expect(h.persistCount()).toBe(1);

		h.registry.remove(LOCAL_BLOCK);
		h.watcher.sync();
		expect(h.proc.eventStreams[0]!.killed).toBe(true);
		expect(h.watcher.status()).toBe("idle");
		h.watcher.stop();
	});

	test("remote panes alone never open the local stream and do not need a local session id", () => {
		const h = setup();
		h.addRemote();
		h.watcher.sync();
		expect(h.activeStreams().map((s) => s.args)).toEqual([["-S", HOST, "events", "-s", REMOTE_SESSION, "--json"]]);
		expect(h.watcher.status()).toBe("running");

		// Learning the local session later changes nothing about which streams are needed.
		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.activeStreams().map((s) => s.args)).toEqual([["-S", HOST, "events", "-s", REMOTE_SESSION, "--json"]]);
		h.watcher.stop();
	});

	test("an exited local pane still holds the local stream, while a remote stream is held only by running panes", () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.activeStreams()).toHaveLength(2);

		h.stream().emitLine(blockEventLine(LOCAL_BLOCK, "child_exited", { exit_code: 0 }));
		h.stream(HOST).emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 0 }));
		expect(h.registry.get(LOCAL_BLOCK)?.state).toBe("exited");
		expect(h.registry.get(REMOTE_BLOCK)?.state).toBe("exited");
		h.watcher.sync();

		expect(h.stream().killed).toBe(false);
		expect(h.stream(HOST).killed).toBe(true);
		h.watcher.stop();
	});

	test("remote events update the registry, and wakes capture the pane's output through its host", async () => {
		const h = setup();
		h.addLocal(LOCAL_BLOCK, { wakeOnFail: true });
		h.addRemote(REMOTE_BLOCK, { wakeOnFail: true });
		h.watcher.setSessionId(LOCAL_SESSION);

		const remote = h.stream(HOST);
		remote.emitLine(
			blockEventLine(REMOTE_BLOCK, "ports_changed", {
				ports: [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }],
			}),
		);
		remote.emitLine(blockEventLine(REMOTE_BLOCK, "process_changed", { foreground: { pid: 9, name: "python" } }));
		expect(h.registry.get(REMOTE_BLOCK)).toMatchObject({
			ports: [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }],
			foreground: { name: "python" },
		});

		remote.emitLine(
			blockEventLine(REMOTE_BLOCK, "program_status_changed", { id: "", record: { state: "error", msg: "OOM" } }),
		);
		remote.emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 137 }));
		await flushAsync();
		expect(h.registry.get(REMOTE_BLOCK)).toMatchObject({ state: "exited", lastExit: { exitCode: 137 } });
		expect(h.wakes.map((w) => w.blockId)).toEqual([REMOTE_BLOCK, REMOTE_BLOCK]);
		for (const wake of h.wakes) expect(wake.content).toContain("remote tail");

		h.stream().emitLine(blockEventLine(LOCAL_BLOCK, "child_exited", { exit_code: 1 }));
		await flushAsync();
		expect(h.wakes.at(-1)?.blockId).toBe(LOCAL_BLOCK);
		expect(h.wakes.at(-1)?.content).toContain("local tail");

		const captured = h.execCalls
			.filter((args) => args.includes("capture"))
			.map((args) => ({ block: args[args.indexOf("-b") + 1], host: args[0] === "-S" ? args[1] : undefined }));
		expect(captured).toEqual([
			{ block: REMOTE_BLOCK, host: HOST },
			{ block: REMOTE_BLOCK, host: HOST },
			{ block: LOCAL_BLOCK, host: undefined },
		]);
		h.watcher.stop();
	});

	test("a stream only speaks for the panes of its own host and session", () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);

		// A remote server cannot exit, close, or reconfigure a local pane, nor the reverse.
		h.stream(HOST).emitLine(blockEventLine(LOCAL_BLOCK, "child_exited", { exit_code: 1 }));
		h.stream(HOST).emitLine(blockClosedLine(LOCAL_BLOCK));
		h.stream().emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 1 }));
		h.stream().emitLine(blockClosedLine(REMOTE_BLOCK));
		expect(h.registry.get(LOCAL_BLOCK)?.state).toBe("running");
		expect(h.registry.get(REMOTE_BLOCK)?.state).toBe("running");
		expect(h.notifications).toEqual([]);

		h.stream(HOST).emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 0 }));
		expect(h.registry.get(REMOTE_BLOCK)?.state).toBe("exited");
		h.watcher.stop();
	});

	test("a remote reconnect reconciles only that host's panes and leaves local panes alone", async () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.addRemote("block:01a2-gone01");
		// The remote listing does not (and must not) mention the local pane.
		h.listed.remote = [REMOTE_BLOCK];
		h.watcher.setSessionId(LOCAL_SESSION);

		h.stream(HOST).emitClose(1);
		expect(h.watcher.status()).toBe("reconnecting");
		expect(h.timers.map((t) => t.delay)).toEqual([500]);
		h.timers[0]!.fn();
		await flushAsync();

		expect(h.watcher.status()).toBe("running");
		expect(h.streamsFor(HOST)).toHaveLength(2);
		expect(h.streamsFor()).toHaveLength(1);
		expect(h.execCalls.filter((args) => args.includes("block") && args.includes("ls"))).toEqual([
			["-S", HOST, "block", "ls", "-s", REMOTE_SESSION, "--json", "--short=false"],
		]);
		expect(h.registry.has("block:01a2-gone01")).toBe(false);
		expect(h.registry.has(REMOTE_BLOCK)).toBe(true);
		expect(h.registry.has(LOCAL_BLOCK)).toBe(true);
		expect(h.persistCount()).toBe(1);
		// The local sibling topology only ever hears about the local session.
		expect(h.sessionBlocksListed).toEqual([]);
		h.watcher.stop();
	});

	test("a local reconnect reconciles only local panes and leaves remote panes alone", async () => {
		const h = setup();
		h.addLocal();
		h.addLocal("block:01a2-gone02");
		h.addRemote();
		// The local listing does not (and must not) mention the remote pane.
		h.listed.local = [LOCAL_BLOCK];
		h.watcher.setSessionId(LOCAL_SESSION);

		h.stream().emitClose(1);
		h.timers[0]!.fn();
		await flushAsync();

		expect(h.execCalls.filter((args) => args.includes("block") && args.includes("ls"))).toEqual([
			["block", "ls", "-s", LOCAL_SESSION, "--json", "--short=false"],
		]);
		expect(h.registry.has("block:01a2-gone02")).toBe(false);
		expect(h.registry.has(LOCAL_BLOCK)).toBe(true);
		expect(h.registry.has(REMOTE_BLOCK)).toBe(true);
		expect(h.streamsFor(HOST)).toHaveLength(1);
		expect(h.sessionBlocksListed.map((blocks) => blocks.map((b) => b.blockId))).toEqual([[LOCAL_BLOCK]]);
		h.watcher.stop();
	});

	test("a closed remote block is never reported for sibling pruning, since its ID may be a local sibling's", () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		// An untracked remote block that a status wait follows is just as remote.
		const waited = "block:01a2-wait01";
		h.watcher.subscribeBlockEvents(waited, () => {}, { host: HOST, sessionId: REMOTE_SESSION });

		h.stream(HOST).emitLine(blockClosedLine(REMOTE_BLOCK));
		h.stream(HOST).emitLine(blockClosedLine(waited));
		expect(h.registry.has(REMOTE_BLOCK)).toBe(false);
		expect(h.blocksClosed).toEqual([]);

		h.stream().emitLine(blockClosedLine(LOCAL_BLOCK));
		expect(h.registry.has(LOCAL_BLOCK)).toBe(false);
		expect(h.blocksClosed).toEqual([[LOCAL_BLOCK]]);
		h.watcher.stop();
	});

	test("status reports reconnecting while any stream reconnects, running while any runs, idle once none does", async () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.watcher.status()).toBe("running");

		h.stream(HOST).emitClose(1);
		expect(h.watcher.status()).toBe("reconnecting");
		h.stream().emitClose(1);
		expect(h.watcher.status()).toBe("reconnecting");
		h.timers[0]!.fn();
		expect(h.watcher.status()).toBe("reconnecting");
		h.timers[1]!.fn();
		expect(h.watcher.status()).toBe("running");
		expect(h.stateChanges).toEqual(["running", "reconnecting", "running"]);
		await flushAsync();

		h.registry.clear();
		h.watcher.sync();
		expect(h.watcher.status()).toBe("idle");
		h.watcher.stop();
	});

	test("each stream backs off on its own", () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);

		h.stream(HOST).emitClose(1);
		h.timers[0]!.fn();
		h.stream(HOST).emitClose(1);
		h.stream().emitClose(1);
		expect(h.timers.map((t) => t.delay)).toEqual([500, 1000, 500]);
		h.watcher.stop();
	});

	test("resetSession and stop close every stream, and sync reopens exactly what is still needed", () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.activeStreams()).toHaveLength(2);

		h.watcher.resetSession();
		expect(h.activeStreams()).toHaveLength(0);
		expect(h.watcher.status()).toBe("idle");

		h.watcher.sync();
		expect(h.activeStreams().map((s) => s.args)).toEqual([
			["events", "-s", LOCAL_SESSION, "--json"],
			["-S", HOST, "events", "-s", REMOTE_SESSION, "--json"],
		]);

		// A different local session replaces only the local stream: the remote one is the same stream, still open.
		const remoteStream = h.stream(HOST);
		h.watcher.setSessionId("session:s2");
		expect(h.stream(HOST)).toBe(remoteStream);
		expect(h.activeStreams().map((s) => s.args)).toEqual([
			["-S", HOST, "events", "-s", REMOTE_SESSION, "--json"],
			["events", "-s", "session:s2", "--json"],
		]);

		h.watcher.stop();
		expect(h.activeStreams()).toHaveLength(0);
		expect(h.watcher.status()).toBe("idle");
		h.watcher.sync();
		expect(h.activeStreams()).toHaveLength(0);
	});

	test("a block subscriber keeps its host's stream open without tracked panes, and unsubscribing releases it", () => {
		const h = setup();
		h.addRemote();
		h.watcher.sync();
		const received: string[] = [];
		const unsubscribe = h.watcher.subscribeBlockEvents(REMOTE_BLOCK, (event) => received.push(event.kind));

		// A status wait outlives `/rex unwatch`: the pane leaves the registry, the wait keeps listening.
		h.registry.remove(REMOTE_BLOCK);
		h.watcher.sync();
		expect(h.stream(HOST).killed).toBe(false);
		h.stream(HOST).emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 0 }));
		expect(received).toEqual(["child_exited"]);

		unsubscribe();
		expect(h.stream(HOST).killed).toBe(true);
		expect(h.watcher.status()).toBe("idle");
		h.watcher.stop();
	});

	test("an explicit scope puts a subscriber on that host's stream even for an untracked block", () => {
		const h = setup();
		const remoteEvents: string[] = [];
		const localEvents: string[] = [];
		h.watcher.setSessionId(LOCAL_SESSION);

		const unsubscribeRemote = h.watcher.subscribeBlockEvents(
			"block:01a2-untr01",
			(event) => remoteEvents.push(event.kind),
			{ host: HOST, sessionId: REMOTE_SESSION },
		);
		const unsubscribeLocal = h.watcher.subscribeBlockEvents("block:01a2-untr02", (event) => localEvents.push(event.kind));
		expect(h.activeStreams().map((s) => s.args)).toEqual([
			["-S", HOST, "events", "-s", REMOTE_SESSION, "--json"],
			["events", "-s", LOCAL_SESSION, "--json"],
		]);

		h.stream(HOST).emitLine(blockEventLine("block:01a2-untr01", "child_exited", { exit_code: 0 }));
		h.stream(HOST).emitLine(blockEventLine("block:01a2-untr02", "child_exited", { exit_code: 0 }));
		h.stream().emitLine(blockEventLine("block:01a2-untr02", "child_exited", { exit_code: 0 }));
		expect(remoteEvents).toEqual(["child_exited"]);
		expect(localEvents).toEqual(["child_exited"]);

		unsubscribeRemote();
		expect(h.stream(HOST).killed).toBe(true);
		expect(h.stream().killed).toBe(false);
		unsubscribeLocal();
		expect(h.watcher.status()).toBe("idle");
		h.watcher.stop();
	});

	test("a reconnect tells only the subscribers of that stream to re-read, and reconcile closes only their blocks", async () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		const local: string[] = [];
		const remote: string[] = [];
		h.watcher.subscribeBlockEvents(LOCAL_BLOCK, (event) => local.push(event.kind));
		h.watcher.subscribeBlockEvents(REMOTE_BLOCK, (event) => remote.push(event.kind));

		h.listed.remote = [];
		h.stream(HOST).emitClose(1);
		h.timers[0]!.fn();
		expect(remote).toEqual(["stream_resumed"]);
		expect(local).toEqual([]);
		await flushAsync();

		// The remote block vanished while disconnected: its subscriber learns, the local one hears nothing.
		expect(remote).toEqual(["stream_resumed", "block_closed"]);
		expect(local).toEqual([]);
		h.watcher.stop();
	});

	test("listeners that unsubscribe while their stream resumes leave no stream open for blocks nobody listens to", () => {
		const h = setup();
		h.watcher.setSessionId(LOCAL_SESSION);
		const unsubscribers: Array<() => void> = [];
		const unsubscribeAll = (): void => {
			for (const unsubscribe of unsubscribers) unsubscribe();
		};
		const remoteScope = { host: HOST, sessionId: REMOTE_SESSION };
		unsubscribers.push(
			h.watcher.subscribeBlockEvents("block:01a2-untr01", (event) => {
				if (event.kind === "stream_resumed") unsubscribeAll();
			}, remoteScope),
			h.watcher.subscribeBlockEvents("block:01a2-untr02", (event) => {
				if (event.kind === "stream_resumed") unsubscribeAll();
			}),
		);
		expect(h.activeStreams()).toHaveLength(2);

		// Reopening wakes the first listener, which drops every subscription before the next stream opens.
		h.watcher.resetSession();
		h.watcher.sync();
		expect(h.activeStreams()).toHaveLength(0);
		expect(h.watcher.status()).toBe("idle");
		h.watcher.stop();
	});

	test("changing the local session restarts only the local stream: a running remote stream is never closed or reopened", () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		const remoteStream = h.stream(HOST);
		expect(h.streamsFor(HOST)).toHaveLength(1);

		h.watcher.setSessionId("session:s2");
		expect(h.streamsFor(HOST)).toHaveLength(1);
		expect(remoteStream.killed).toBe(false);
		expect(h.streamsFor().map((s) => [s.args[2], s.killed])).toEqual([
			[LOCAL_SESSION, true],
			["session:s2", false],
		]);
		// The remote stream stayed up throughout, so the watcher never dropped to idle.
		expect(h.stateChanges).toEqual(["running"]);

		// Losing the local session closes the local stream and nothing else.
		h.watcher.setSessionId(null);
		expect(h.streamsFor(HOST)).toHaveLength(1);
		expect(h.activeStreams()).toHaveLength(1);
		expect(h.activeStreams()[0]).toBe(remoteStream);
		expect(h.watcher.status()).toBe("running");

		// The untouched stream still delivers events.
		remoteStream.emitLine(
			blockEventLine(REMOTE_BLOCK, "ports_changed", { ports: [{ address: "127.0.0.1", port: 8888, protocol: "tcp" }] }),
		);
		expect(h.registry.get(REMOTE_BLOCK)?.ports).toHaveLength(1);
		h.watcher.stop();
	});

	test("resolving the local session for the first time leaves a remote pane's stream and in-flight wake alone", async () => {
		const h = setup({ wakeOnFail: true, hold: ["capture"] });
		h.addRemote();
		h.watcher.sync();
		const remoteStream = h.stream(HOST);
		remoteStream.emitLine(errorStatusLine(REMOTE_BLOCK));
		await flushAsync();
		expect(h.held).toHaveLength(1);

		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.streamsFor(HOST)).toHaveLength(1);
		expect(remoteStream.killed).toBe(false);
		expect(h.held[0]!.signal?.aborted).toBe(false);

		h.held[0]!.finish();
		await flushAsync();
		expect(h.wakes.map((w) => w.blockId)).toEqual([REMOTE_BLOCK]);
		expect(h.wakes[0]!.content).toContain("remote tail");
		h.watcher.stop();
	});

	test("changing the local session cancels the wake in flight for a local pane but not the one for a remote pane", async () => {
		const h = setup({ wakeOnFail: true, hold: ["capture"] });
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		h.stream().emitLine(errorStatusLine(LOCAL_BLOCK));
		h.stream(HOST).emitLine(errorStatusLine(REMOTE_BLOCK));
		await flushAsync();
		const [local, remote] = h.held;
		expect([local?.kind, local?.host, remote?.kind, remote?.host]).toEqual(["capture", undefined, "capture", HOST]);

		h.watcher.setSessionId("session:s2");
		expect(local!.signal?.aborted).toBe(true);
		expect(remote!.signal?.aborted).toBe(false);

		local!.finish();
		remote!.finish();
		await flushAsync();
		expect(h.wakes.map((w) => w.blockId)).toEqual([REMOTE_BLOCK]);
		expect(h.wakes[0]!.content).toContain("remote tail");
		h.watcher.stop();
	});

	test("a remote reconcile in flight when the local session changes still prunes the panes that vanished", async () => {
		const h = setup({ hold: ["list"] });
		h.addLocal();
		h.addRemote();
		h.addRemote("block:01a2-gone01");
		h.listed.remote = [REMOTE_BLOCK];
		h.watcher.setSessionId(LOCAL_SESSION);

		h.stream(HOST).emitClose(1);
		h.timers[0]!.fn();
		await flushAsync();
		const listing = h.held.find((call) => call.kind === "list" && call.host === HOST)!;
		expect(listing.signal?.aborted).toBe(false);

		h.watcher.setSessionId("session:s2");
		expect(listing.signal?.aborted).toBe(false);
		listing.finish();
		await flushAsync();
		expect(h.registry.has("block:01a2-gone01")).toBe(false);
		expect(h.registry.has(REMOTE_BLOCK)).toBe(true);
		expect(h.persistCount()).toBe(1);
		h.watcher.stop();
	});

	test("changing the local session tells only local block subscribers to re-read", async () => {
		const h = setup();
		h.addLocal();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		const local: string[] = [];
		const remote: string[] = [];
		h.watcher.subscribeBlockEvents(LOCAL_BLOCK, (event) => local.push(event.kind));
		h.watcher.subscribeBlockEvents(REMOTE_BLOCK, (event) => remote.push(event.kind));

		h.watcher.setSessionId("session:s2");
		await flushAsync();
		expect(local).toEqual(["stream_resumed"]);
		expect(remote).toEqual([]);
		// Only the reopened local stream reconciled; the remote host was never asked.
		expect(h.execCalls.filter((args) => args.includes("block") && args.includes("ls"))).toEqual([
			["block", "ls", "-s", "session:s2", "--json", "--short=false"],
		]);
		h.watcher.stop();
	});

	test("a new local session keeps the wake cooldown of remote panes running", async () => {
		const h = setup({ wakeOnFail: true, wakeCooldownMs: 3000 });
		h.addRemote();
		h.watcher.sync();
		const fail = (): void => {
			// An identical error is only news again once the status was cleared.
			h.stream(HOST).emitLine(blockEventLine(REMOTE_BLOCK, "program_status_removed", { ids: [""] }));
			h.stream(HOST).emitLine(errorStatusLine(REMOTE_BLOCK));
		};
		fail();
		await flushAsync();
		expect(h.wakes).toHaveLength(1);

		h.watcher.setSessionId(LOCAL_SESSION);
		fail();
		await flushAsync();
		// Still inside the cooldown the first wake started.
		expect(h.wakes).toHaveLength(1);
		h.watcher.stop();
	});

	test("a new local session keeps an exit a wait already reported quiet for a remote pane", () => {
		const h = setup();
		h.addRemote();
		h.watcher.sync();
		// A wait observed this pane's exit itself, so the exit event that follows must not be announced again.
		h.watcher.suppressBlockEvents(REMOTE_BLOCK)({ exitHandled: true });

		h.watcher.setSessionId(LOCAL_SESSION);
		h.stream(HOST).emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 0 }));
		expect(h.notifications).toEqual([]);
		expect(h.registry.get(REMOTE_BLOCK)?.state).toBe("exited");
		expect(h.registry.drainUnreadEvents()).toEqual([]);
		h.watcher.stop();
	});

	test("a re-read still owed to remote subscribers after a full reset survives a later local session change", () => {
		const h = setup();
		h.addRemote();
		h.watcher.sync();
		const remote: string[] = [];
		h.watcher.subscribeBlockEvents(REMOTE_BLOCK, (event) => remote.push(event.kind));

		// The reset closes the remote stream and owes its subscriber a re-read when the stream reopens.
		h.watcher.resetSession();
		expect(remote).toEqual([]);
		h.watcher.setSessionId(LOCAL_SESSION);
		expect(h.streamsFor(HOST)).toHaveLength(2);
		expect(remote).toEqual(["stream_resumed"]);
		h.watcher.stop();
	});

	test("a local session change owes remote subscribers no re-read, not even when their stream is reopened later", () => {
		const h = setup();
		h.addRemote();
		h.watcher.setSessionId(LOCAL_SESSION);
		const unsubscribe = h.watcher.subscribeBlockEvents(REMOTE_BLOCK, () => {});
		h.watcher.setSessionId("session:s2");

		// The remote stream ends while nothing wants it, and a new pane later wants it again.
		unsubscribe();
		h.registry.remove(REMOTE_BLOCK);
		h.stream(HOST).emitClose(1);
		h.addRemote();
		const events: string[] = [];
		h.watcher.subscribeBlockEvents(REMOTE_BLOCK, (event) => events.push(event.kind));
		expect(h.streamsFor(HOST)).toHaveLength(2);
		expect(events).toEqual([]);
		h.watcher.stop();
	});

	test("resetSession and stop still cancel the wakes in flight for remote panes", async () => {
		for (const teardown of ["resetSession", "stop"] as const) {
			const h = setup({ wakeOnFail: true, hold: ["capture"] });
			h.addRemote();
			h.watcher.sync();
			h.stream(HOST).emitLine(errorStatusLine(REMOTE_BLOCK));
			await flushAsync();
			const [remote] = h.held;
			expect(remote?.signal?.aborted, teardown).toBe(false);

			h.watcher[teardown]();
			expect(remote?.signal?.aborted, teardown).toBe(true);
			remote?.finish();
			await flushAsync();
			expect(h.wakes, teardown).toEqual([]);
			h.watcher.stop();
		}
	});

	describe("panes that share a block ID across hosts", () => {
		// Block IDs are only unique within one Rex server: a pane on a host can carry the ID of a local pane, and
		// nothing the watcher keeps per block (suppression, cooldowns, subscribers) may be shared between them.
		const SHARED = "block:01a2-dup777";
		const OTHER_HOST = "other-box";
		const OTHER_SESSION = "session:o1";
		const PORT = { address: "127.0.0.1", port: 8888, protocol: "tcp" };
		const local = { host: undefined } as const;
		const remote = { host: HOST } as const;
		const exitLine = (code: number): string => blockEventLine(SHARED, "child_exited", { exit_code: code });
		const clearStatusLine = blockEventLine(SHARED, "program_status_removed", { ids: [""] });
		const errorLine = blockEventLine(SHARED, "program_status_changed", {
			id: "",
			record: { state: "error", msg: "boom" },
		});

		test("each pane follows only the stream of its own host", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			h.stream(HOST).emitLine(exitLine(3));
			expect(h.registry.get(SHARED, remote)).toMatchObject({ state: "exited", lastExit: { exitCode: 3 } });
			expect(h.registry.get(SHARED, local)?.state).toBe("running");

			h.stream().emitLine(blockEventLine(SHARED, "ports_changed", { ports: [PORT] }));
			h.stream().emitLine(blockEventLine(SHARED, "process_changed", { foreground: { pid: 9, name: "bun" } }));
			expect(h.registry.get(SHARED, local)).toMatchObject({ ports: [PORT], foreground: { name: "bun" } });
			expect(h.registry.get(SHARED, remote)?.ports).toEqual([]);
			expect(h.registry.get(SHARED, remote)?.foreground).toBeUndefined();
			h.watcher.stop();
		});

		test("a closed block drops only the pane of its stream's host, and only a local close is reported for sibling pruning", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			h.stream(HOST).emitLine(blockClosedLine(SHARED));
			expect(h.registry.has(SHARED, remote)).toBe(false);
			expect(h.registry.has(SHARED, local)).toBe(true);
			expect(h.blocksClosed).toEqual([]);
			expect(h.notifications).toHaveLength(1);

			h.stream().emitLine(blockClosedLine(SHARED));
			expect(h.registry.has(SHARED, local)).toBe(false);
			expect(h.blocksClosed).toEqual([[SHARED]]);
			expect(h.notifications).toHaveLength(2);
			h.watcher.stop();
		});

		test("suppressing a block's events on one host leaves the same block ID on another host announcing its exit", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			const release = h.watcher.suppressBlockEvents(SHARED, { host: HOST });
			h.stream(HOST).emitLine(exitLine(0));
			expect(h.notifications).toEqual([]);
			expect(h.registry.get(SHARED, remote)?.state).toBe("exited");

			h.stream().emitLine(exitLine(0));
			expect(h.notifications).toHaveLength(1);
			expect(h.notifications[0]!.msg).toContain("exited with code 0");
			release();
			h.watcher.stop();
		});

		test("an exit a wait already reported is remembered for the pane of its own host only", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			h.watcher.suppressBlockEvents(SHARED, { host: HOST })({ exitHandled: true });
			// The local pane's exit is news, whichever stream reports first.
			h.stream().emitLine(exitLine(0));
			expect(h.notifications).toHaveLength(1);
			h.stream(HOST).emitLine(exitLine(0));
			expect(h.notifications).toHaveLength(1);
			expect(h.registry.get(SHARED, remote)?.state).toBe("exited");
			h.watcher.stop();
		});

		test("the wake cooldown of one pane does not mute the pane of another host that shares its block ID", async () => {
			const h = setup({ wakeOnFail: true, wakeCooldownMs: 3000 });
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			h.stream().emitLine(exitLine(1));
			h.stream(HOST).emitLine(exitLine(1));
			await flushAsync();

			// Both wake, each with the output of its own pane.
			expect(h.wakes).toHaveLength(2);
			expect(h.wakes.map((wake) => (wake.content.includes("local tail") ? "local" : "remote")).sort()).toEqual([
				"local",
				"remote",
			]);
			h.watcher.stop();
		});

		test("a new local session restarts the cooldown of local panes only, even when a remote pane shares a block ID", async () => {
			const h = setup({ wakeOnFail: true, wakeCooldownMs: 3000 });
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);
			const fail = (host?: string): void => {
				// An identical error is only news again once the status was cleared.
				h.stream(host).emitLine(clearStatusLine);
				h.stream(host).emitLine(errorLine);
			};
			fail();
			fail(HOST);
			await flushAsync();
			expect(h.wakes).toHaveLength(2);

			h.watcher.setSessionId("session:s2");
			fail();
			fail(HOST);
			await flushAsync();
			// The local pane's cooldown ended with its session; the remote pane's is still running.
			expect(h.wakes).toHaveLength(3);
			expect(h.wakes.at(-1)!.content).toContain("local tail");
			h.watcher.stop();
		});

		test("block subscribers of one ID on two hosts each hear only their own host's events", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);
			const heard = { local: [] as string[], remote: [] as string[] };
			h.watcher.subscribeBlockEvents(SHARED, (event) => heard.local.push(event.kind));
			const unsubscribeRemote = h.watcher.subscribeBlockEvents(SHARED, (event) => heard.remote.push(event.kind), {
				host: HOST,
				sessionId: REMOTE_SESSION,
			});

			h.stream(HOST).emitLine(exitLine(0));
			expect(heard).toEqual({ local: [], remote: ["child_exited"] });
			h.stream().emitLine(exitLine(0));
			expect(heard).toEqual({ local: ["child_exited"], remote: ["child_exited"] });

			// Dropping the remote subscriber releases the remote stream and leaves the local subscriber listening.
			h.registry.remove(SHARED, remote);
			unsubscribeRemote();
			expect(h.stream(HOST).killed).toBe(true);
			expect(h.stream().killed).toBe(false);
			h.stream().emitLine(blockClosedLine(SHARED));
			expect(heard).toEqual({ local: ["child_exited", "block_closed"], remote: ["child_exited"] });
			h.watcher.stop();
		});

		test("a subscriber to a local block keeps hearing local events once its pane is dropped, though a remote pane shares the ID", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);
			const heard: string[] = [];
			h.watcher.subscribeBlockEvents(SHARED, (event) => heard.push(event.kind));
			// `/rex unwatch` during a wait: the pane leaves the registry, the wait keeps listening.
			h.registry.remove(SHARED, local);
			h.watcher.sync();

			h.stream(HOST).emitLine(exitLine(0));
			expect(heard).toEqual([]);
			h.stream().emitLine(exitLine(0));
			expect(heard).toEqual(["child_exited"]);
			expect(h.stream().killed).toBe(false);
			h.watcher.stop();
		});

		test("subscribers of one block ID on two remote hosts follow their own host's stream", () => {
			const h = setup();
			h.watcher.setSessionId(LOCAL_SESSION);
			const heard = { gpu: [] as string[], other: [] as string[] };
			h.watcher.subscribeBlockEvents(SHARED, (event) => heard.gpu.push(event.kind), {
				host: HOST,
				sessionId: REMOTE_SESSION,
			});
			h.watcher.subscribeBlockEvents(SHARED, (event) => heard.other.push(event.kind), {
				host: OTHER_HOST,
				sessionId: OTHER_SESSION,
			});
			expect(h.streamsFor(HOST)).toHaveLength(1);
			expect(h.streamsFor(OTHER_HOST)).toHaveLength(1);

			h.stream(HOST).emitLine(exitLine(0));
			expect(heard).toEqual({ gpu: ["child_exited"], other: [] });
			h.stream(OTHER_HOST).emitLine(exitLine(0));
			expect(heard).toEqual({ gpu: ["child_exited"], other: ["child_exited"] });
			h.watcher.stop();
		});

		test("a subscriber that names only the host follows the session its tracked pane lives in", () => {
			const h = setup();
			h.addRemote();
			const heard: string[] = [];
			h.watcher.subscribeBlockEvents(REMOTE_BLOCK, (event) => heard.push(event.kind), { host: HOST });
			h.registry.remove(REMOTE_BLOCK);
			h.watcher.sync();

			expect(h.stream(HOST).killed).toBe(false);
			h.stream(HOST).emitLine(blockEventLine(REMOTE_BLOCK, "child_exited", { exit_code: 0 }));
			expect(heard).toEqual(["child_exited"]);
			h.watcher.stop();
		});

		test("a reconnect prunes only the panes of its own host, even when panes of another host share their block ID", async () => {
			const remoteGone = setup();
			remoteGone.addLocal(SHARED);
			remoteGone.addRemote(SHARED);
			// The remote host no longer has the block; the local session still does.
			remoteGone.listed.local = [SHARED];
			remoteGone.listed.remote = [];
			remoteGone.watcher.setSessionId(LOCAL_SESSION);
			remoteGone.stream(HOST).emitClose(1);
			remoteGone.timers[0]!.fn();
			await flushAsync();
			expect(remoteGone.registry.has(SHARED, remote)).toBe(false);
			expect(remoteGone.registry.has(SHARED, local)).toBe(true);
			expect(remoteGone.persistCount()).toBe(1);
			remoteGone.watcher.stop();

			const localGone = setup();
			localGone.addLocal(SHARED);
			localGone.addRemote(SHARED);
			localGone.listed.local = [];
			localGone.listed.remote = [SHARED];
			localGone.watcher.setSessionId(LOCAL_SESSION);
			localGone.stream().emitClose(1);
			localGone.timers[0]!.fn();
			await flushAsync();
			expect(localGone.registry.has(SHARED, local)).toBe(false);
			expect(localGone.registry.has(SHARED, remote)).toBe(true);
			expect(localGone.persistCount()).toBe(1);
			localGone.watcher.stop();
		});

		test("a probed status lands on the pane of the host it was probed on", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			h.watcher.recordProbedStatus(SHARED, { state: "error", message: "OOM" }, remote);
			expect(h.registry.get(SHARED, remote)?.programStatus).toMatchObject({ state: "error" });
			expect(h.registry.get(SHARED, local)?.programStatus).toBeUndefined();
			expect(h.notifications).toHaveLength(1);

			// Without a scope the registry places the block: the local pane first.
			h.watcher.recordProbedStatus(SHARED, { state: "error", message: "OOM" });
			expect(h.registry.get(SHARED, local)?.programStatus).toMatchObject({ state: "error" });
			expect(h.notifications).toHaveLength(2);
			h.watcher.stop();
		});

		test("a pending wake checks the wake setting of the pane that triggered it, not that of a pane sharing its block ID", async () => {
			const h = setup({ wakeOnFail: true, hold: ["capture"] });
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);
			h.stream(HOST).emitLine(errorLine);
			await flushAsync();
			expect(h.held).toHaveLength(1);

			// Wakes are turned off for the local pane while the remote pane's output is still being captured.
			h.registry.upsertWatched({ blockId: SHARED, label: SHARED, wakeOnFail: false, createdAt: 3 });
			expect(h.registry.get(SHARED, local)?.wakeOnFail).toBe(false);
			expect(h.registry.get(SHARED, remote)?.wakeOnFail).toBe(true);
			h.held[0]!.finish();
			await flushAsync();

			expect(h.wakes.map((wake) => wake.blockId)).toEqual([SHARED]);
			expect(h.wakes[0]!.content).toContain("remote tail");
			h.watcher.stop();
		});
	});

	describe("notification toast cooldown", () => {
		const SHARED = "block:01a2-dup888";
		const local = { host: undefined } as const;
		const notificationLine = (body: string): string =>
			blockEventLine(SHARED, "desktop_notification", { title: "Build", body });

		test("is kept per host: a duplicate block ID on a remote host toasts independently of the local pane", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);

			h.stream().emitLine(notificationLine("local one"));
			expect(h.notifications).toHaveLength(1);
			h.stream(HOST).emitLine(notificationLine("remote one"));
			expect(h.notifications).toHaveLength(2);

			// Within the cooldown each pane stays quiet, though both are still recorded.
			h.stream().emitLine(notificationLine("local two"));
			h.stream(HOST).emitLine(notificationLine("remote two"));
			expect(h.notifications).toHaveLength(2);
			expect(h.registry.get(SHARED, local)?.unreadEvents).toHaveLength(2);
			expect(h.registry.get(SHARED, { host: HOST })?.unreadEvents).toHaveLength(2);
			h.watcher.stop();
		});

		test("a new local session restarts only the local cooldown, and resetting everything restarts the remote one too", () => {
			const h = setup();
			h.addLocal(SHARED);
			h.addRemote(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);
			h.stream().emitLine(notificationLine("local one"));
			h.stream(HOST).emitLine(notificationLine("remote one"));
			expect(h.notifications).toHaveLength(2);

			h.watcher.setSessionId("session:s2");
			h.stream().emitLine(notificationLine("local two"));
			h.stream(HOST).emitLine(notificationLine("remote two"));
			expect(h.notifications.map((n) => n.msg.split(": ").at(-1))).toEqual([
				"Build — local one",
				"Build — remote one",
				"Build — local two",
			]);

			h.watcher.resetSession();
			h.watcher.sync();
			h.stream().emitLine(notificationLine("local three"));
			h.stream(HOST).emitLine(notificationLine("remote three"));
			expect(h.notifications).toHaveLength(5);
			h.watcher.stop();
		});

		test("is forgotten for a pane that vanished while its stream was disconnected", async () => {
			const h = setup();
			h.addLocal(SHARED);
			h.watcher.setSessionId(LOCAL_SESSION);
			h.stream().emitLine(notificationLine("before"));
			expect(h.notifications).toHaveLength(1);

			// The block is gone from the server's listing when the stream reconnects.
			h.listed.local = [];
			h.stream().emitClose(1);
			h.timers[0]!.fn();
			await flushAsync();
			expect(h.registry.has(SHARED, local)).toBe(false);

			// The same ID shows up again later as a new pane: it must not inherit the old cooldown.
			h.addLocal(SHARED);
			h.watcher.sync();
			h.stream().emitLine(notificationLine("after"));
			expect(h.notifications).toHaveLength(2);
			h.watcher.stop();
		});

		test("survives a reconnect that finds the pane still listed", async () => {
			const h = setup();
			h.addLocal(SHARED);
			h.listed.local = [SHARED];
			h.watcher.setSessionId(LOCAL_SESSION);
			h.stream().emitLine(notificationLine("before"));

			h.stream().emitClose(1);
			h.timers[0]!.fn();
			await flushAsync();
			expect(h.registry.get(SHARED, local)?.state).toBe("running");
			h.stream().emitLine(notificationLine("after"));
			expect(h.notifications).toHaveLength(1);
			h.watcher.stop();
		});
	});

	describe("host spellings", () => {
		test("spellings of a host that differ only in case share one stream and one set of panes", () => {
			const h = setup();
			h.addRemote(REMOTE_BLOCK);
			h.registry.addOwned({
				blockId: "block:01a2-remot2",
				label: "second",
				placement: "window",
				host: HOST.toUpperCase(),
				sessionId: REMOTE_SESSION,
				createdAt: 3,
			});
			h.watcher.sync();

			expect(h.activeStreams()).toHaveLength(1);
			h.stream(HOST).emitLine(blockEventLine("block:01a2-remot2", "child_exited", { exit_code: 0 }));
			expect(h.registry.get("block:01a2-remot2", { host: HOST })?.state).toBe("exited");
			h.watcher.stop();
		});
	});

	describe("markUnverified", () => {
		const listings = (execCalls: readonly string[][]): string[][] =>
			execCalls.filter((args) => args.includes("block") && args.includes("ls"));

		test("a stream that first opens for panes restored unverified reconciles them against the host's listing", async () => {
			const h = setup();
			h.addRemote(REMOTE_BLOCK);
			h.addRemote("block:01a2-gone01");
			h.listed.remote = [REMOTE_BLOCK];

			h.watcher.markUnverified(HOST, REMOTE_SESSION);
			h.watcher.sync();
			await flushAsync();

			expect(listings(h.execCalls)).toEqual([["-S", HOST, "block", "ls", "-s", REMOTE_SESSION, "--json", "--short=false"]]);
			expect(h.registry.has("block:01a2-gone01")).toBe(false);
			expect(h.registry.has(REMOTE_BLOCK)).toBe(true);
			expect(h.persistCount()).toBe(1);
			h.watcher.stop();
		});

		test("without a mark the first open of a stream lists nothing", async () => {
			const h = setup();
			h.addRemote(REMOTE_BLOCK);
			h.addRemote("block:01a2-gone01");
			h.listed.remote = [REMOTE_BLOCK];

			h.watcher.sync();
			await flushAsync();

			expect(listings(h.execCalls)).toEqual([]);
			expect(h.registry.has("block:01a2-gone01")).toBe(true);
			h.watcher.stop();
		});

		test("the mark is used up by the first open, so a later reconnect reconciles once", async () => {
			const h = setup();
			h.addRemote();
			h.watcher.markUnverified(HOST, REMOTE_SESSION);
			h.watcher.sync();
			await flushAsync();
			expect(listings(h.execCalls)).toHaveLength(1);

			h.stream(HOST).emitClose(1);
			h.timers[0]!.fn();
			await flushAsync();
			expect(listings(h.execCalls)).toHaveLength(2);
			h.watcher.stop();
		});

		test("a mark applies to the session it names and is dropped by a reset", async () => {
			const h = setup();
			h.addRemote();
			h.watcher.markUnverified(HOST, "session:somewhere-else");
			h.watcher.markUnverified(HOST, REMOTE_SESSION);
			h.watcher.resetSession();
			h.watcher.sync();
			await flushAsync();
			expect(listings(h.execCalls)).toEqual([]);

			h.watcher.markUnverified(HOST, "session:somewhere-else");
			h.watcher.resetSession();
			h.watcher.sync();
			await flushAsync();
			expect(listings(h.execCalls)).toEqual([]);
			h.watcher.stop();
		});

		test("the local session can be marked too, and its listing is reported for sibling topology", async () => {
			const h = setup();
			h.addLocal();
			h.addLocal("block:01a2-gone02");
			h.listed.local = [LOCAL_BLOCK];

			h.watcher.markUnverified(undefined, LOCAL_SESSION);
			h.watcher.setSessionId(LOCAL_SESSION);
			await flushAsync();

			expect(listings(h.execCalls)).toEqual([["block", "ls", "-s", LOCAL_SESSION, "--json", "--short=false"]]);
			expect(h.registry.has("block:01a2-gone02")).toBe(false);
			expect(h.registry.has(LOCAL_BLOCK)).toBe(true);
			expect(h.sessionBlocksListed.map((blocks) => blocks.map((b) => b.blockId))).toEqual([[LOCAL_BLOCK]]);
			h.watcher.stop();
		});
	});
});

describe("PaneWatcher terminal events", () => {
	const HOST = "gpu-box";

	function setup(options: { onClientsChanged?: () => void } = {}) {
		const notifications: Array<{ msg: string; level: string }> = [];
		const wakes: PaneWakePayload[] = [];
		let stateChanges = 0;
		const clock = { now: 10_000 };
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) =>
				args[0] === "capture" ? { ok: true, stdout: "tail\n" } : { ok: true, stdout: "" },
		});
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: "block:o1",
			label: "dev",
			placement: "split-right",
			wakeOnFail: true,
			createdAt: 1,
		});
		const watcher = createPaneWatcher({
			rex: createRexClient({ processPort: proc }),
			registry,
			wakeCooldownMs: 0,
			nowMs: () => clock.now,
			setTimer: () => 1,
			clearTimer: () => {},
			notify: (msg, level) => notifications.push({ msg, level }),
			wake: (p) => wakes.push(p),
			persist: () => {},
			onStateChanged: () => {
				stateChanges++;
			},
			...(options.onClientsChanged ? { onClientsChanged: options.onClientsChanged } : {}),
		});
		watcher.setSessionId("session:s1");
		const local = () => proc.eventStreams.filter((s) => s.args[0] === "events").at(-1)!;
		const remote = () => proc.eventStreams.filter((s) => s.args[0] === "-S" && s.args[1] === HOST).at(-1)!;
		return {
			proc,
			registry,
			watcher,
			notifications,
			wakes,
			clock,
			local,
			remote,
			stateChanges: () => stateChanges,
		};
	}

	test("pwd_changed normalizes the path, updates cwd, and only notifies on change", () => {
		const h = setup();
		const before = h.stateChanges();
		h.local().emitLine(blockEventLine("block:o1", "pwd_changed", { pwd: "file://host/Users/me/my%20app" }));
		expect(h.registry.get("block:o1")?.cwd).toBe("/Users/me/my app");
		expect(h.stateChanges()).toBe(before + 1);

		h.local().emitLine(blockEventLine("block:o1", "pwd_changed", { pwd: "/Users/me/my app" }));
		expect(h.stateChanges()).toBe(before + 1);

		h.local().emitLine(blockEventLine("block:o1", "pwd_changed", { pwd: "file://host/bad%00path" }));
		h.local().emitLine(blockEventLine("block:o1", "pwd_changed", { pwd: "" }));
		expect(h.registry.get("block:o1")?.cwd).toBe("/Users/me/my app");
		expect(h.stateChanges()).toBe(before + 1);
		expect(h.registry.get("block:o1")?.unreadEvents).toEqual([]);
		h.watcher.stop();
	});

	test("title_changed and progress_report update the registry and notify only on change", () => {
		const h = setup();
		const before = h.stateChanges();
		h.local().emitLine(blockEventLine("block:o1", "title_changed", { title: "vim" }));
		expect(h.registry.get("block:o1")?.title).toBe("vim");
		h.local().emitLine(blockEventLine("block:o1", "title_changed", { title: "vim" }));
		expect(h.stateChanges()).toBe(before + 1);

		h.local().emitLine(blockEventLine("block:o1", "progress_report", { state: "set", progress: 42 }));
		expect(h.registry.get("block:o1")?.progress).toEqual({ state: "set", progress: 42 });
		h.local().emitLine(blockEventLine("block:o1", "progress_report", { state: "set", progress: 42 }));
		expect(h.stateChanges()).toBe(before + 2);
		h.local().emitLine(blockEventLine("block:o1", "progress_report", { state: "remove" }));
		expect(h.registry.get("block:o1")?.progress ?? null).toBeNull();
		expect(h.stateChanges()).toBe(before + 3);

		expect(h.registry.get("block:o1")?.unreadEvents).toEqual([]);
		expect(h.notifications).toEqual([]);
		expect(h.wakes).toEqual([]);
		h.watcher.stop();
	});

	test("a progress_report arriving after the exit does not resurrect progress on the exited pane", () => {
		const h = setup();
		h.local().emitLine(blockEventLine("block:o1", "progress_report", { state: "set", progress: 10 }));
		expect(h.registry.get("block:o1")?.progress).toEqual({ state: "set", progress: 10 });
		h.local().emitLine(blockEventLine("block:o1", "child_exited", { exit_code: 0 }));
		expect(h.registry.get("block:o1")).toMatchObject({ state: "exited", progress: null });

		const changesAfterExit = h.stateChanges();
		h.local().emitLine(blockEventLine("block:o1", "progress_report", { state: "set", progress: 90 }));
		h.local().emitLine(blockEventLine("block:o1", "progress_report", { state: "indeterminate" }));
		expect(h.registry.get("block:o1")?.progress ?? null).toBeNull();
		expect(h.stateChanges()).toBe(changesAfterExit);
		h.watcher.stop();
	});

	test("events for untracked panes are ignored", () => {
		const h = setup();
		const before = h.stateChanges();
		h.local().emitLine(blockEventLine("block:nope", "title_changed", { title: "x" }));
		h.local().emitLine(blockEventLine("block:nope", "bell", {}));
		h.local().emitLine(blockEventLine("block:nope", "desktop_notification", { title: "a", body: "b" }));
		expect(h.stateChanges()).toBe(before);
		expect(h.notifications).toEqual([]);
		h.watcher.stop();
	});

	test("bell records an unread event, is debounced per pane, and never toasts or wakes", async () => {
		const h = setup();
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		h.clock.now += 9_999;
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		expect(h.registry.get("block:o1")?.unreadEvents.map((e) => e.kind)).toEqual(["bell"]);

		h.clock.now += 1;
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		expect(h.registry.get("block:o1")?.unreadEvents.map((e) => e.kind)).toEqual(["bell", "bell"]);
		await flushAsync();
		expect(h.notifications).toEqual([]);
		expect(h.wakes).toEqual([]);
		h.watcher.stop();
	});

	test("the bell debounce is per pane: another host's pane with the same block ID is independent", () => {
		const h = setup();
		h.registry.addOwned({
			blockId: "block:o1",
			label: "far",
			placement: "window",
			host: HOST,
			sessionId: "session:r1",
			createdAt: 2,
		});
		h.watcher.sync();
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		h.remote().emitLine(blockEventLine("block:o1", "bell", {}));
		expect(h.registry.get("block:o1", {})?.unreadEvents).toHaveLength(1);
		expect(h.registry.get("block:o1", { host: HOST })?.unreadEvents).toHaveLength(1);
		h.watcher.stop();
	});

	test("the bell debounce is forgotten when the pane closes", () => {
		const h = setup();
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		h.local().emitLine(blockClosedLine("block:o1"));
		h.registry.addOwned({ blockId: "block:o1", label: "dev", placement: "split-right", createdAt: 3 });
		h.watcher.sync();
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		expect(h.registry.get("block:o1")?.unreadEvents.map((e) => e.kind)).toEqual(["bell"]);
		h.watcher.stop();
	});

	test("the bell debounce is forgotten when the local session changes or everything resets", () => {
		const h = setup();
		h.local().emitLine(blockEventLine("block:o1", "bell", {}));
		h.watcher.setSessionId("session:s2");
		const stream = h.proc.eventStreams.filter((s) => s.args[0] === "events").at(-1)!;
		stream.emitLine(blockEventLine("block:o1", "bell", {}));
		expect(h.registry.get("block:o1")?.unreadEvents).toHaveLength(2);

		h.watcher.resetSession();
		h.watcher.sync();
		h.proc.eventStreams.filter((s) => s.args[0] === "events").at(-1)!.emitLine(blockEventLine("block:o1", "bell", {}));
		expect(h.registry.get("block:o1")?.unreadEvents).toHaveLength(3);
		h.watcher.stop();
	});

	test("a local session change keeps a remote pane's bell debounce", () => {
		const h = setup();
		h.registry.addOwned({
			blockId: "block:r1",
			label: "far",
			placement: "window",
			host: HOST,
			sessionId: "session:r1",
			createdAt: 2,
		});
		h.watcher.sync();
		h.remote().emitLine(blockEventLine("block:r1", "bell", {}));
		h.watcher.setSessionId("session:s2");
		h.remote().emitLine(blockEventLine("block:r1", "bell", {}));
		expect(h.registry.get("block:r1", { host: HOST })?.unreadEvents).toHaveLength(1);
		h.watcher.stop();
	});

	test("desktop_notification records an unread event and toasts with a per-pane cooldown, never waking", async () => {
		const h = setup();
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "Build", body: "done" }));
		expect(h.notifications).toEqual([{ msg: "Rex pane \"dev\" [o1]: Build — done", level: "info" }]);
		expect(h.registry.get("block:o1")?.unreadEvents.map((e) => e.kind)).toEqual(["notification"]);

		h.clock.now += 4_999;
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "", body: "again" }));
		expect(h.notifications).toHaveLength(1);
		expect(h.registry.get("block:o1")?.unreadEvents).toHaveLength(2);

		h.clock.now += 1;
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "", body: "later" }));
		expect(h.notifications.map((n) => n.msg)).toEqual([
			'Rex pane "dev" [o1]: Build — done',
			'Rex pane "dev" [o1]: later',
		]);
		await flushAsync();
		expect(h.wakes).toEqual([]);
		h.watcher.stop();
	});

	test("desktop_notification text is sanitized and empty notifications are dropped", () => {
		const h = setup();
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "\u001b[31mRed\u001b[0m", body: "" }));
		expect(h.notifications.map((n) => n.msg)).toEqual(['Rex pane "dev" [o1]: Red']);
		h.clock.now += 10_000;
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "  ", body: "\n" }));
		expect(h.notifications).toHaveLength(1);
		expect(h.registry.get("block:o1")?.unreadEvents).toHaveLength(1);
		h.watcher.stop();
	});

	test("a suppressed pane still records the notification but shows no toast", () => {
		const h = setup();
		const release = h.watcher.suppressBlockEvents("block:o1");
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "a", body: "b" }));
		expect(h.notifications).toEqual([]);
		expect(h.registry.get("block:o1")?.unreadEvents.map((e) => e.kind)).toEqual(["notification"]);
		release();
		// A suppressed notification does not start the toast cooldown.
		h.local().emitLine(blockEventLine("block:o1", "desktop_notification", { title: "c", body: "d" }));
		expect(h.notifications).toHaveLength(1);
		h.watcher.stop();
	});

	test("clients_changed on the local stream fires onClientsChanged and swallows its errors", () => {
		let calls = 0;
		const h = setup({
			onClientsChanged: () => {
				calls++;
				throw new Error("boom");
			},
		});
		h.local().emitLine(JSON.stringify({ type: "client_attached" }));
		expect(calls).toBe(1);
		h.local().emitLine(
			sessionEventLine({ type: "client_detached", payload: {} }),
		);
		expect(calls).toBe(2);
		h.watcher.stop();
	});

	test("clients_changed on a remote stream is ignored; no callback is needed", () => {
		let calls = 0;
		const h = setup({ onClientsChanged: () => void calls++ });
		h.registry.addOwned({
			blockId: "block:r1",
			label: "far",
			placement: "window",
			host: HOST,
			sessionId: "session:r1",
			createdAt: 2,
		});
		h.watcher.sync();
		h.remote().emitLine(JSON.stringify({ type: "client_attached" }));
		expect(calls).toBe(0);

		const bare = setup();
		expect(() => bare.local().emitLine(JSON.stringify({ type: "client_attached" }))).not.toThrow();
		h.watcher.stop();
		bare.watcher.stop();
	});
});
