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
		await new Promise((r) => setTimeout(r, 10));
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

	test("respects per-pane wakeCooldownMs and reconnects with backoff on unexpected EOF", async () => {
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
		await new Promise((r) => setTimeout(r, 10));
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
		await new Promise((r) => setTimeout(r, 10));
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
		await new Promise((r) => setTimeout(r, 10));
		expect(wakes).toHaveLength(2);
		// Unexpected EOF triggers reconnect timer
		proc.eventStreams[0].emitClose(1);
		expect(watcher.status()).toBe("reconnecting");
		expect(timers[0].delay).toBe(500);
		timers[0].fn();
		await new Promise((r) => setTimeout(r, 10));
		expect(proc.eventStreams).toHaveLength(2);
		expect(watcher.status()).toBe("running");
		watcher.stop();
	});

	test("cancels in-flight wake on stop(), guards stale stream lines, caps huge wake tails, and uses safe fences", async () => {
		let resolveCapture!: (val: { ok: true; stdout: string }) => void;
		const wakes: string[] = [];
		const notifications: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") {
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

		// Trigger wake, then stop watcher before captureBlock resolves -> wake must not fire
		proc.eventStreams[0].emitLine(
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
		watcher.stop();
		resolveCapture({ ok: true, stdout: "late output\n" });
		await Promise.resolve();
		await Promise.resolve();
		expect(wakes).toHaveLength(0);

		// Verify wake output capping, backtick fence safety, and companion-pane wording
		const wakes2: string[] = [];
		const hugeLine = `${"x".repeat(20_000)}\n\`\`\`\ninjected\n\`\`\`\n`;
		const proc2 = createMemoryRexProcessAdapter({
			exec: (_bin, args) => (args[0] === "capture" ? { ok: true, stdout: hugeLine } : { ok: true, stdout: "" }),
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
		await new Promise((r) => setTimeout(r, 10));
		expect(wakes2).toHaveLength(1);
		expect(wakes2[0]).toContain('Rex companion pane "dev"');
		expect(wakes2[0]).toContain("````");
		expect(wakes2[0].length).toBeLessThan(10_000);
		w2.stop();
	});

	test("reconcileAfterReconnect prunes dead panes without pruning concurrently spawned panes", async () => {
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
		await new Promise((r) => setTimeout(r, 10));

		expect(registry.has("block:dead1")).toBe(false);
		expect(registry.has("block:fresh2")).toBe(true);
		watcher.stop();
	});
});
