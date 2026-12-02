import { describe, expect, test } from "bun:test";
import { createPaneRegistry } from "../src/pane-registry.ts";
import { createPaneWatcher } from "../src/pane-watcher.ts";
import { createRexClient } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

function makeSessionEvent(inner: unknown): string {
	return JSON.stringify({
		type: "session_event",
		payload: { session_id: "session:s1", event: inner },
	});
}

async function flushAsync(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i++) {
		await Promise.resolve();
	}
}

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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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

		const errorLine = makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
		proc.eventStreams[2].emitLine(makeSessionEvent({ type: "session_heartbeat" }));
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
			makeSessionEvent({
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
});
