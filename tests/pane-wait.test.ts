import { describe, expect, test } from "bun:test";
import { buildReadCursor, compileOutputPattern, type CompiledOutputPattern } from "../src/pane-output.ts";
import { createPaneRegistry, type PaneEntry, type PaneRegistry } from "../src/pane-registry.ts";
import {
	PATTERN_POLL_MS,
	PORT_FALLBACK_POLL_MS,
	WAIT_FOR_MODES,
	WAIT_MODES,
	captureBoundedTail,
	resolveWaitFor,
	runMultiPaneWait,
	runPaneWait,
	waitForPanePattern,
	waitForPanePort,
	type MultiPaneWaitRequest,
	type PaneWaitDeps,
	type PaneWaitReport,
	type PaneWaitRequest,
	type PaneWaitTimers,
} from "../src/pane-wait.ts";
import type { BlockEventListener, BlockStreamEvent } from "../src/pane-watcher.ts";
import type { RexBlockPortsResult, RexCaptureResult, RexListeningPort } from "../src/rex.ts";
import { flushAsync } from "./helpers.ts";

const BLOCK = "block:01a2-dev001";
const TIMEOUT_SECONDS = 120;
const TIMEOUT_MS = TIMEOUT_SECONDS * 1000;

interface FakeTimer {
	readonly fn: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

interface FakeTimers extends PaneWaitTimers {
	pending(delayMs?: number): FakeTimer[];
	fire(delayMs: number): void;
}

function createFakeTimers(): FakeTimers {
	const all: FakeTimer[] = [];
	const pending = (delayMs?: number): FakeTimer[] =>
		all.filter((t) => !t.cleared && (delayMs === undefined || t.delayMs === delayMs));
	return {
		nowMs: () => 1_000_000,
		setTimer(fn: () => void, delayMs: number): unknown {
			all.push({ fn, delayMs, cleared: false });
			return all.length - 1;
		},
		clearTimer(handle: unknown): void {
			const timer = all[handle as number];
			if (timer) timer.cleared = true;
		},
		pending,
		fire(delayMs: number): void {
			const timer = pending(delayMs)[0];
			if (!timer) throw new Error(`no pending ${delayMs}ms timer`);
			timer.cleared = true;
			timer.fn();
		},
	};
}

function tcp(port: number): RexListeningPort {
	return { address: "127.0.0.1", port, protocol: "tcp" };
}

/** Scripted replies: the last one repeats once the script is exhausted. */
function scripted<T>(replies: readonly T[]): { next: () => T; calls: () => number } {
	let i = 0;
	return {
		next: () => replies[Math.min(i++, replies.length - 1)],
		calls: () => i,
	};
}

function captureOk(text: string, truncated?: boolean): RexCaptureResult {
	return { ok: true, text, ...(truncated ? { truncated } : {}) };
}

interface HarnessOptions {
	readonly ports?: () => RexBlockPortsResult | Promise<RexBlockPortsResult>;
	readonly capture?: (signal: AbortSignal | undefined) => RexCaptureResult | Promise<RexCaptureResult>;
	readonly waitBlock?: () => Promise<unknown>;
}

/** A promise that never settles: an in-flight probe/capture the test must abort or outlive. */
function hang<T>(): Promise<T> {
	return Promise.withResolvers<T>().promise;
}

interface Harness {
	readonly timers: FakeTimers;
	readonly deps: PaneWaitDeps;
	readonly registry: PaneRegistry;
	readonly log: string[];
	readonly portSignals: Array<AbortSignal | undefined>;
	readonly captureSignals: Array<AbortSignal | undefined>;
	readonly closed: string[][];
	sessionResolutions(): number;
	liveListeners(): number;
	emit(event: BlockStreamEvent): void;
	entry(): PaneEntry;
}

function createHarness(options: HarnessOptions = {}): Harness {
	const timers = createFakeTimers();
	const listeners = new Set<BlockEventListener>();
	const log: string[] = [];
	const portSignals: Array<AbortSignal | undefined> = [];
	const captureSignals: Array<AbortSignal | undefined> = [];
	const closed: string[][] = [];
	let sessionResolutions = 0;
	const registry: PaneRegistry = createPaneRegistry("block:self");
	registry.addOwned({ blockId: BLOCK, label: "dev", placement: "split-right", createdAt: 1 });

	const rex = {
		queryBlockPorts: async (_blockId: string, signal?: AbortSignal) => {
			log.push("ports");
			portSignals.push(signal);
			return options.ports ? options.ports() : ({ ok: true, ports: [] } as RexBlockPortsResult);
		},
		captureBlock: async (_blockId: string, signal?: AbortSignal) => {
			log.push("capture");
			captureSignals.push(signal);
			return options.capture ? options.capture(signal) : captureOk("");
		},
		waitBlock: async () => options.waitBlock?.() ?? { ok: true, outcome: "timed_out" },
		queryBlockProgramStatus: async () => ({ ok: true, root: null }),
		closeBlocks: async (ids: readonly string[]) => {
			closed.push([...ids]);
			return { ok: true };
		},
	} as unknown as PaneWaitDeps["rex"];

	const deps: PaneWaitDeps = {
		rex,
		registry,
		resolveSessionId: async () => {
			sessionResolutions++;
			return "session:s1";
		},
		onRegistryChanged: () => {},
		subscribeBlockEvents: (_blockId, listener) => {
			log.push("subscribe");
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		recordProbedStatus: () => {},
	};

	return {
		timers,
		deps,
		registry,
		log,
		portSignals,
		captureSignals,
		closed,
		sessionResolutions: () => sessionResolutions,
		liveListeners: () => listeners.size,
		emit(event: BlockStreamEvent): void {
			for (const listener of [...listeners]) listener(event);
		},
		entry: (): PaneEntry => registry.get(BLOCK)!,
	};
}

function compile(pattern: string, ignoreCase = false): CompiledOutputPattern {
	const res = compileOutputPattern(pattern, ignoreCase);
	if (!res.ok) throw new Error(res.error);
	return res.compiled;
}

describe("resolveWaitFor", () => {
	test("exposes port and pattern modes", () => {
		expect(WAIT_FOR_MODES).toEqual(["auto", "exit", "status", "port", "pattern"]);
	});

	test("explicit modes win over every hint", () => {
		expect(resolveWaitFor("exit", { workerMode: "interactive", port: 3000, pattern: "x" })).toBe("exit");
		expect(resolveWaitFor("status", { port: 3000 })).toBe("status");
		expect(resolveWaitFor("port")).toBe("port");
		expect(resolveWaitFor("pattern", "interactive")).toBe("pattern");
	});

	test("auto infers port, then pattern, then status for interactive workers, else exit", () => {
		expect(resolveWaitFor("auto", { port: 3000 })).toBe("port");
		expect(resolveWaitFor("auto", { pattern: "ready" })).toBe("pattern");
		expect(resolveWaitFor("auto", { workerMode: "interactive", port: 3000 })).toBe("port");
		expect(resolveWaitFor("auto", { workerMode: "interactive", pattern: "ready" })).toBe("pattern");
		expect(resolveWaitFor("auto", { workerMode: "interactive" })).toBe("status");
		expect(resolveWaitFor("auto", { workerMode: "print" })).toBe("exit");
		expect(resolveWaitFor("auto", {})).toBe("exit");
		expect(resolveWaitFor("auto")).toBe("exit");
	});

	test("legacy bare worker mode still resolves", () => {
		expect(resolveWaitFor("auto", "interactive")).toBe("status");
		expect(resolveWaitFor("auto", "print")).toBe("exit");
		expect(resolveWaitFor("auto", undefined)).toBe("exit");
	});
});

describe("waitForPanePort", () => {
	const portOptions = (h: Harness, extra: { targetPort?: number; signal?: AbortSignal } = {}) => ({
		timeoutSeconds: TIMEOUT_SECONDS,
		timers: h.timers,
		...extra,
	});

	test("settles on the immediate probe for any port and subscribes before probing", async () => {
		const h = createHarness({ ports: () => ({ ok: true, ports: [tcp(3000)] }) });
		const result = await waitForPanePort(h.deps, h.entry(), portOptions(h));
		expect(result).toEqual({ outcome: "port_ready", ports: [tcp(3000)] });
		expect(h.log).toEqual(["subscribe", "ports"]);
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
		expect(h.portSignals[0]?.aborted).toBe(true);
	});

	test("a specific port settles only on that port and reports the full listening set", async () => {
		const probes = scripted<RexBlockPortsResult>([
			{ ok: true, ports: [tcp(5432)] },
			{ ok: true, ports: [tcp(5432), tcp(3000)] },
		]);
		const h = createHarness({ ports: probes.next });
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h, { targetPort: 3000 }));
		await flushAsync();
		expect(h.timers.pending(PORT_FALLBACK_POLL_MS)).toHaveLength(1);
		h.timers.fire(PORT_FALLBACK_POLL_MS);
		expect(await pending).toEqual({
			outcome: "port_ready",
			ports: [tcp(5432), tcp(3000)],
			targetPort: 3000,
		});
	});

	test("a matching ports_changed event settles with the event ports", async () => {
		const h = createHarness();
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h, { targetPort: 3000 }));
		await flushAsync();
		h.emit({ kind: "ports_changed", blockId: BLOCK, ports: [tcp(8080)] });
		await flushAsync();
		expect(h.liveListeners()).toBe(1); // 8080 does not satisfy a 3000 wait
		h.emit({ kind: "ports_changed", blockId: BLOCK, ports: [tcp(8080), tcp(3000)] });
		expect(await pending).toEqual({
			outcome: "port_ready",
			ports: [tcp(8080), tcp(3000)],
			targetPort: 3000,
		});
		expect(h.liveListeners()).toBe(0);
	});

	test("any-port waits ignore an empty ports_changed event", async () => {
		const h = createHarness();
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.emit({ kind: "ports_changed", blockId: BLOCK, ports: [] });
		await flushAsync();
		expect(h.liveListeners()).toBe(1);
		h.emit({ kind: "ports_changed", blockId: BLOCK, ports: [tcp(3000)] });
		expect(await pending).toEqual({ outcome: "port_ready", ports: [tcp(3000)] });
	});

	test("falls back to a serialized probe every PORT_FALLBACK_POLL_MS on a quiet terminal", async () => {
		const probes = scripted<RexBlockPortsResult>([
			{ ok: true, ports: [] },
			{ ok: false, error: "rex_unavailable" },
			{ ok: true, ports: [tcp(4000)] },
		]);
		const h = createHarness({ ports: probes.next });
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		expect(probes.calls()).toBe(1);
		expect(h.timers.pending(PORT_FALLBACK_POLL_MS)).toHaveLength(1);
		h.timers.fire(PORT_FALLBACK_POLL_MS);
		await flushAsync();
		expect(probes.calls()).toBe(2);
		expect(h.timers.pending(PORT_FALLBACK_POLL_MS)).toHaveLength(1);
		h.timers.fire(PORT_FALLBACK_POLL_MS);
		expect(await pending).toEqual({ outcome: "port_ready", ports: [tcp(4000)] });
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("a throwing probe does not end the wait", async () => {
		let n = 0;
		const h = createHarness({
			ports: () => {
				if (n++ === 0) throw new Error("spawn failed");
				return { ok: true, ports: [tcp(3000)] };
			},
		});
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.timers.fire(PORT_FALLBACK_POLL_MS);
		expect(await pending).toMatchObject({ outcome: "port_ready" });
	});

	test("never overlaps probes; stream_resumed during a probe re-probes once it finishes", async () => {
		const gates: Array<(res: RexBlockPortsResult) => void> = [];
		const h = createHarness({
			ports: () => {
				const gate = Promise.withResolvers<RexBlockPortsResult>();
				gates.push(gate.resolve);
				return gate.promise;
			},
		});
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		expect(gates).toHaveLength(1);
		h.emit({ kind: "stream_resumed", blockId: BLOCK });
		h.emit({ kind: "stream_resumed", blockId: BLOCK });
		await flushAsync();
		expect(gates).toHaveLength(1);
		expect(h.timers.pending(PORT_FALLBACK_POLL_MS)).toHaveLength(0);
		gates[0]({ ok: true, ports: [] });
		await flushAsync();
		expect(gates).toHaveLength(2);
		gates[1]({ ok: true, ports: [tcp(3000)] });
		expect(await pending).toEqual({ outcome: "port_ready", ports: [tcp(3000)] });
	});

	test("stream_resumed re-probes immediately instead of waiting for the fallback poll", async () => {
		const probes = scripted<RexBlockPortsResult>([
			{ ok: true, ports: [] },
			{ ok: true, ports: [tcp(3000)] },
		]);
		const h = createHarness({ ports: probes.next });
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.emit({ kind: "stream_resumed", blockId: BLOCK });
		expect(await pending).toEqual({ outcome: "port_ready", ports: [tcp(3000)] });
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("fails fast on child_exited", async () => {
		const h = createHarness();
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 1, error: "boom" });
		expect(await pending).toEqual({ outcome: "exited", exitCode: 1, error: "boom" });
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("fails fast on block_closed", async () => {
		const h = createHarness();
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.emit({ kind: "block_closed", blockId: BLOCK });
		expect(await pending).toEqual({ outcome: "closed" });
		expect(h.liveListeners()).toBe(0);
	});

	test("times out and cleans up timers, listener, and in-flight probe", async () => {
		const h = createHarness({ ports: () => hang<RexBlockPortsResult>() });
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.timers.fire(TIMEOUT_MS);
		expect(await pending).toEqual({ outcome: "timed_out" });
		expect(h.portSignals[0]?.aborted).toBe(true);
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("timeout between probes leaves no fallback timer behind", async () => {
		const h = createHarness();
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		expect(h.timers.pending(PORT_FALLBACK_POLL_MS)).toHaveLength(1);
		h.timers.fire(TIMEOUT_MS);
		expect(await pending).toEqual({ outcome: "timed_out" });
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("abort settles aborted and cleans up", async () => {
		const h = createHarness({ ports: () => hang<RexBlockPortsResult>() });
		const controller = new AbortController();
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h, { signal: controller.signal }));
		await flushAsync();
		controller.abort();
		expect(await pending).toEqual({ outcome: "aborted" });
		expect(h.portSignals[0]?.aborted).toBe(true);
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("an already-aborted signal returns aborted without subscribing or probing", async () => {
		const h = createHarness();
		const controller = new AbortController();
		controller.abort();
		const result = await waitForPanePort(h.deps, h.entry(), portOptions(h, { signal: controller.signal }));
		expect(result).toEqual({ outcome: "aborted" });
		expect(h.log).toEqual([]);
	});
});

describe("waitForPanePattern", () => {
	const patternOptions = (
		h: Harness,
		pattern: CompiledOutputPattern,
		extra: { sinceLastRead?: boolean; signal?: AbortSignal } = {},
	) => ({ pattern, timeoutSeconds: TIMEOUT_SECONDS, timers: h.timers, ...extra });

	test("settles on the immediate capture with the first matching line, sanitized and bounded", async () => {
		const long = `ready ${"x".repeat(400)}`;
		const h = createHarness({ capture: () => captureOk(`booting\n\u001b[32mready one\u001b[0m\n${long}\n`) });
		const result = await waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		expect(result.outcome).toBe("pattern_matched");
		if (result.outcome !== "pattern_matched") throw new Error("unreachable");
		expect(result.pattern).toBe("ready");
		expect(result.ignoreCase).toBe(false);
		expect(result.matchedLine).toBe("ready one");
		expect(h.log).toEqual(["subscribe", "capture"]);
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("bounds a long matched line to 200 characters", async () => {
		const h = createHarness({ capture: () => captureOk(`ready ${"x".repeat(400)}\n`) });
		const result = await waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("^ready")));
		if (result.outcome !== "pattern_matched") throw new Error("expected match");
		expect(result.matchedLine.length).toBeLessThanOrEqual(200);
		expect(result.matchedLine.startsWith("ready xxx")).toBe(true);
	});

	test("matches on a later PATTERN_POLL_MS poll", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\nlistening on :3000\n")]);
		const h = createHarness({ capture: captures.next });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("listening on")));
		await flushAsync();
		expect(captures.calls()).toBe(1);
		expect(h.timers.pending(PATTERN_POLL_MS)).toHaveLength(1);
		h.timers.fire(PATTERN_POLL_MS);
		const result = await pending;
		expect(result).toMatchObject({ outcome: "pattern_matched", matchedLine: "listening on :3000" });
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("keeps polling through failed captures", async () => {
		const captures = scripted<RexCaptureResult>([{ ok: false, error: "rex_unavailable" }, captureOk("ready\n")]);
		const h = createHarness({ capture: captures.next });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		await flushAsync();
		h.timers.fire(PATTERN_POLL_MS);
		expect(await pending).toMatchObject({ outcome: "pattern_matched" });
	});

	test("is case-sensitive unless ignoreCase is set", async () => {
		const sensitive = createHarness({ capture: () => captureOk("READY\n") });
		const pending = waitForPanePattern(sensitive.deps, sensitive.entry(), patternOptions(sensitive, compile("ready")));
		await flushAsync();
		expect(sensitive.timers.pending(PATTERN_POLL_MS)).toHaveLength(1);
		sensitive.timers.fire(TIMEOUT_MS);
		expect(await pending).toEqual({ outcome: "timed_out" });

		const insensitive = createHarness({ capture: () => captureOk("READY\n") });
		const result = await waitForPanePattern(
			insensitive.deps,
			insensitive.entry(),
			patternOptions(insensitive, compile("ready", true)),
		);
		expect(result).toEqual({
			outcome: "pattern_matched",
			pattern: "ready",
			ignoreCase: true,
			matchedLine: "READY",
		});
	});

	test("without sinceLastRead, scrollback from before the wait matches", async () => {
		const h = createHarness({ capture: () => captureOk("ready (old)\n") });
		h.registry.recordReadCursor(BLOCK, buildReadCursor({ text: "ready (old)\n" }));
		const result = await waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		expect(result).toMatchObject({ outcome: "pattern_matched", matchedLine: "ready (old)" });
	});

	test("sinceLastRead ignores pre-cursor lines and matches newly appended ones", async () => {
		const before = "ready (stale)\nline 2\nline 3\n";
		const captures = scripted([captureOk(before), captureOk(`${before}ready (fresh)\n`)]);
		const h = createHarness({ capture: captures.next });
		h.registry.recordReadCursor(BLOCK, buildReadCursor({ text: before }));
		const pending = waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { sinceLastRead: true }),
		);
		await flushAsync();
		expect(h.timers.pending(PATTERN_POLL_MS)).toHaveLength(1);
		h.timers.fire(PATTERN_POLL_MS);
		expect(await pending).toMatchObject({ outcome: "pattern_matched", matchedLine: "ready (fresh)" });
		// The wait must not move the cursor; the caller advances it with the output it returns.
		expect(h.entry().readCursor?.totalLines).toBe(3);
	});

	test("sinceLastRead with no prior cursor scans the whole capture", async () => {
		const h = createHarness({ capture: () => captureOk("ready\n") });
		const result = await waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { sinceLastRead: true }),
		);
		expect(result.outcome).toBe("pattern_matched");
	});

	test("child_exited runs one final capture so a print-then-exit command still matches", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\nserver ready\n")]);
		const h = createHarness({ capture: captures.next });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("server ready")));
		await flushAsync();
		expect(captures.calls()).toBe(1);
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 0 });
		const result = await pending;
		expect(result).toMatchObject({
			outcome: "pattern_matched",
			matchedLine: "server ready",
			exitedAfterMatch: { exitCode: 0 },
		});
		expect(captures.calls()).toBe(2);
		expect(h.timers.pending()).toHaveLength(0);
		expect(h.liveListeners()).toBe(0);
	});

	test("child_exited without the pattern settles exited after the final capture", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\ncrashed\n")]);
		const h = createHarness({ capture: captures.next });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("server ready")));
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 2, error: "boom" });
		expect(await pending).toEqual({ outcome: "exited", exitCode: 2, error: "boom" });
		expect(captures.calls()).toBe(2);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("a timeout during the final exit capture settles the known exit, not timed_out", async () => {
		const captures = scripted<Promise<RexCaptureResult> | RexCaptureResult>([
			captureOk("booting\n"),
			hang<RexCaptureResult>(),
		]);
		const h = createHarness({ capture: captures.next });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 4, error: "boom" });
		await flushAsync();
		h.timers.fire(TIMEOUT_MS);
		expect(await pending).toEqual({ outcome: "exited", exitCode: 4, error: "boom" });
		expect(h.captureSignals[1]?.aborted).toBe(true);
	});

	test("child_exited honors sinceLastRead in the final capture", async () => {
		const before = "ready (stale)\n";
		const h = createHarness({ capture: () => captureOk(before) });
		h.registry.recordReadCursor(BLOCK, buildReadCursor({ text: before }));
		const pending = waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { sinceLastRead: true }),
		);
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 0 });
		expect(await pending).toEqual({ outcome: "exited", exitCode: 0 });
	});

	test("a failed final capture still settles exited", async () => {
		const captures = scripted<RexCaptureResult>([captureOk("booting\n"), { ok: false, error: "gone" }]);
		const h = createHarness({ capture: captures.next });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 0 });
		expect(await pending).toEqual({ outcome: "exited", exitCode: 0 });
	});

	test("fails fast on block_closed", async () => {
		const h = createHarness({ capture: () => captureOk("booting\n") });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		await flushAsync();
		h.emit({ kind: "block_closed", blockId: BLOCK });
		expect(await pending).toEqual({ outcome: "closed" });
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("times out and aborts the in-flight capture", async () => {
		const h = createHarness({ capture: () => hang<RexCaptureResult>() });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		await flushAsync();
		h.timers.fire(TIMEOUT_MS);
		expect(await pending).toEqual({ outcome: "timed_out" });
		expect(h.captureSignals[0]?.aborted).toBe(true);
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("abort settles aborted and cleans up", async () => {
		const h = createHarness({ capture: () => captureOk("booting\n") });
		const controller = new AbortController();
		const pending = waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { signal: controller.signal }),
		);
		await flushAsync();
		expect(h.timers.pending(PATTERN_POLL_MS)).toHaveLength(1);
		controller.abort();
		expect(await pending).toEqual({ outcome: "aborted" });
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("abort during the final exit capture aborts that capture", async () => {
		const captures = scripted<Promise<RexCaptureResult> | RexCaptureResult>([
			captureOk("booting\n"),
			hang<RexCaptureResult>(),
		]);
		const h = createHarness({ capture: captures.next });
		const controller = new AbortController();
		const pending = waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { signal: controller.signal }),
		);
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 0 });
		await flushAsync();
		controller.abort();
		expect(await pending).toEqual({ outcome: "aborted" });
		expect(h.captureSignals[1]?.aborted).toBe(true);
	});

	test("an already-aborted signal returns aborted without subscribing", async () => {
		const h = createHarness();
		const controller = new AbortController();
		controller.abort();
		const result = await waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { signal: controller.signal }),
		);
		expect(result).toEqual({ outcome: "aborted" });
		expect(h.log).toEqual([]);
	});
});

describe("captureBoundedTail", () => {
	test("reports each raw capture to onCaptured and honors maxChars", async () => {
		const rex = { captureBlock: async () => captureOk("aaaa\nbbbb\ncccc\n", true) };
		const seen: Array<{ text: string; truncated?: boolean }> = [];
		const out = await captureBoundedTail(rex, BLOCK, 50, undefined, 10, (captured) =>
			seen.push({ text: captured.text, truncated: captured.truncated }),
		);
		expect(seen).toEqual([{ text: "aaaa\nbbbb\ncccc\n", truncated: true }]);
		expect(out).toContain("[output truncated to last 10 chars");
	});

	test("does not call onCaptured when the capture fails", async () => {
		const rex = { captureBlock: async (): Promise<RexCaptureResult> => ({ ok: false, error: "gone" }) };
		let called = false;
		const out = await captureBoundedTail(rex, BLOCK, 50, undefined, undefined, () => {
			called = true;
		});
		expect(out).toBe("");
		expect(called).toBe(false);
	});
});

describe("runPaneWait ready waits", () => {
	function request(
		h: Harness,
		extra: Partial<PaneWaitRequest> & Pick<PaneWaitRequest, "waitFor">,
	): PaneWaitRequest {
		return {
			action: "wait",
			entry: h.entry(),
			timeoutSeconds: TIMEOUT_SECONDS,
			stopOnBlocked: false,
			closeOn: "never",
			includeOutput: false,
			maxLines: 50,
			timers: h.timers,
			...extra,
		};
	}

	test("port_ready records ports, never auto-closes, captures output, and advances the read cursor", async () => {
		const h = createHarness({
			ports: () => ({ ok: true, ports: [tcp(3000)] }),
			capture: () => captureOk("starting\nlistening on 3000\n"),
		});
		const report = await runPaneWait(
			h.deps,
			request(h, { waitFor: "port", port: 3000, closeOn: "clean", includeOutput: true }),
		);
		if (!report.ok) throw new Error(report.error);
		expect(report.text).toContain("is listening on port 3000 (127.0.0.1:3000)");
		expect(report.text).toContain("listening on 3000");
		expect(report.details).toMatchObject({
			outcome: "port_ready",
			waitFor: "port",
			targetPort: 3000,
			ports: [tcp(3000)],
			closed: false,
			alreadyExited: false,
		});
		expect(h.closed).toEqual([]);
		expect(h.entry().ports).toEqual([tcp(3000)]);
		expect(h.entry().readCursor).toEqual(buildReadCursor({ text: "starting\nlistening on 3000\n" }));
		expect(h.sessionResolutions()).toBe(0);
	});

	test("port_ready without a target port lists every listener", async () => {
		const h = createHarness({ ports: () => ({ ok: true, ports: [tcp(3000), tcp(3001)] }) });
		const report = await runPaneWait(h.deps, request(h, { waitFor: "port", closeOn: "any_exit" }));
		if (!report.ok) throw new Error(report.error);
		expect(report.text).toContain("is listening on 127.0.0.1:3000, 127.0.0.1:3001.");
		expect(report.details).not.toHaveProperty("targetPort");
		expect(h.closed).toEqual([]);
	});

	test("pattern_matched never auto-closes, captures output, and advances the read cursor", async () => {
		for (const closeOn of ["clean", "any_exit"] as const) {
			const h = createHarness({ capture: () => captureOk("build ok\nready on :8080\n") });
			const report = await runPaneWait(
				h.deps,
				request(h, {
					waitFor: "pattern",
					pattern: compile("READY ON", true),
					closeOn,
					includeOutput: true,
				}),
			);
			if (!report.ok) throw new Error(report.error);
			expect(report.text).toContain("matched /READY ON/i: ready on :8080");
			expect(report.details).toMatchObject({
				outcome: "pattern_matched",
				pattern: "READY ON",
				ignoreCase: true,
				matchedLine: "ready on :8080",
				closed: false,
			});
			expect(h.closed).toEqual([]);
			expect(h.entry().readCursor).toEqual(buildReadCursor({ text: "build ok\nready on :8080\n" }));
		}
	});

	test("includeOutput false leaves the read cursor untouched", async () => {
		const h = createHarness({ capture: () => captureOk("ready\n") });
		const report = await runPaneWait(h.deps, request(h, { waitFor: "pattern", pattern: compile("ready") }));
		expect(report.ok).toBe(true);
		expect(h.entry().readCursor).toBeUndefined();
	});

	test("sinceLastRead pattern waits ignore output before the cursor", async () => {
		const before = "ready (stale)\n";
		const h = createHarness({ capture: () => captureOk(before) });
		h.registry.recordReadCursor(BLOCK, buildReadCursor({ text: before }));
		const pending = runPaneWait(
			h.deps,
			request(h, { waitFor: "pattern", pattern: compile("ready"), sinceLastRead: true }),
		);
		await flushAsync();
		h.timers.fire(TIMEOUT_MS);
		const report = await pending;
		if (!report.ok) throw new Error(report.error);
		expect(report.details.outcome).toBe("timed_out");
	});

	test("a pattern wait on a pane that already exited still checks its output first", async () => {
		const h = createHarness({ capture: () => captureOk("compiled\nserver ready\n") });
		h.registry.hydrateExit(BLOCK, { exitCode: 0, at: 5 });
		expect(h.entry().state).toBe("exited");
		const report = await runPaneWait(
			h.deps,
			request(h, { action: "spawn", waitFor: "pattern", pattern: compile("server ready"), closeOn: "clean" }),
		);
		if (!report.ok) throw new Error(report.error);
		expect(report.details).toMatchObject({
			outcome: "pattern_matched",
			matchedLine: "server ready",
			alreadyExited: true,
			closed: false,
		});
		expect(report.text).toContain("matched /server ready/ (pane had already exited with code 0): server ready");
		expect(report.details).toMatchObject({ exitCode: 0, exitedAfterMatch: true });
		expect(h.closed).toEqual([]);
		expect(h.log).toEqual(["capture"]);
	});

	test("a pattern wait on an already-exited pane without the pattern reports the exit", async () => {
		const h = createHarness({ capture: () => captureOk("nothing useful\n") });
		h.registry.hydrateExit(BLOCK, { exitCode: 3, at: 5 });
		const report = await runPaneWait(
			h.deps,
			request(h, { waitFor: "pattern", pattern: compile("server ready") }),
		);
		if (!report.ok) throw new Error(report.error);
		expect(report.details).toMatchObject({ outcome: "exited", exitCode: 3, alreadyExited: true });
		expect(report.text).toContain("already exited with code 3");
	});

	test("a pattern wait that exits after printing the line reports the match and the clean exit", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\nserver ready\n")]);
		const h = createHarness({ capture: captures.next });
		const pending = runPaneWait(
			h.deps,
			request(h, { waitFor: "pattern", pattern: compile("server ready"), closeOn: "any_exit" }),
		);
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 0 });
		const report = await pending;
		if (!report.ok) throw new Error(report.error);
		expect(report.details).toMatchObject({ outcome: "pattern_matched", exitCode: 0, exitedAfterMatch: true });
		expect(report.text).toContain("matched /server ready/ (pane exited with code 0): server ready");
		expect(h.closed).toEqual([]);
		expect(h.entry().state).toBe("exited");
		expect(h.entry().lastExit).toMatchObject({ exitCode: 0 });
	});

	test("a non-zero exit after the match is recorded and surfaced, not hidden", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\nserver ready\ncrash\n")]);
		const h = createHarness({ capture: captures.next });
		const suppressions: Array<{ exitHandled?: boolean } | undefined> = [];
		const deps: PaneWaitDeps = {
			...h.deps,
			suppressBlockEvents: () => (opts) => {
				suppressions.push(opts);
			},
		};
		const pending = runPaneWait(
			deps,
			request(h, { waitFor: "pattern", pattern: compile("server ready"), closeOn: "clean" }),
		);
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 139, error: "segfault" });
		const report = await pending;
		if (!report.ok) throw new Error(report.error);
		expect(report.details).toMatchObject({ outcome: "pattern_matched", exitCode: 139, exitedAfterMatch: true });
		expect(report.text).toContain("(pane exited with code 139: segfault)");
		expect(h.entry().lastExit).toMatchObject({ exitCode: 139, error: "segfault" });
		expect(h.closed).toEqual([]);
		expect(suppressions).toEqual([{ exitHandled: true }]);
	});

	test("port waits fail fast on exit and still honor closeOn for the exit", async () => {
		const h = createHarness();
		const pending = runPaneWait(h.deps, request(h, { waitFor: "port", closeOn: "any_exit" }));
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 1 });
		const report = await pending;
		if (!report.ok) throw new Error(report.error);
		expect(report.details).toMatchObject({ outcome: "exited", exitCode: 1, closed: true });
		expect(h.closed).toEqual([[BLOCK]]);
	});

	test("watched panes are never auto-closed", async () => {
		const h = createHarness({ waitBlock: async () => ({ ok: true, outcome: "exited", exitCode: 0 }) });
		h.registry.upsertWatched({ blockId: "block:01a2-watch01", label: "watched", createdAt: 2 });
		const watched = h.registry.get("block:01a2-watch01")!;
		const report = await runPaneWait(h.deps, {
			...request(h, { waitFor: "exit", closeOn: "any_exit" }),
			entry: watched,
			sessionId: "session:s1",
		});
		if (!report.ok) throw new Error(report.error);
		expect(report.details).toMatchObject({ outcome: "exited", closed: false });
		expect(h.closed).toEqual([]);
	});

	test("timed-out port and pattern waits say what they were waiting for", async () => {
		const port = createHarness();
		const portPending = runPaneWait(port.deps, request(port, { waitFor: "port", port: 3000 }));
		await flushAsync();
		port.timers.fire(TIMEOUT_MS);
		const portReport = await portPending;
		if (!portReport.ok) throw new Error(portReport.error);
		expect(portReport.text).toContain("to listen on port 3000 after 120s.");

		const anyPort = createHarness();
		const anyPending = runPaneWait(anyPort.deps, request(anyPort, { waitFor: "port" }));
		await flushAsync();
		anyPort.timers.fire(TIMEOUT_MS);
		const anyReport = await anyPending;
		if (!anyReport.ok) throw new Error(anyReport.error);
		expect(anyReport.text).toContain("to listen on any port after 120s.");

		const pattern = createHarness({ capture: () => captureOk("nope\n") });
		const patternPending = runPaneWait(
			pattern.deps,
			request(pattern, { waitFor: "pattern", pattern: compile("server ready", true) }),
		);
		await flushAsync();
		pattern.timers.fire(TIMEOUT_MS);
		const patternReport = await patternPending;
		if (!patternReport.ok) throw new Error(patternReport.error);
		expect(patternReport.text).toContain("output to match /server ready/i after 120s.");
		expect(patternReport.details).toMatchObject({ outcome: "timed_out", waitFor: "pattern" });
	});

	test("a pattern wait without a compiled pattern is an error rather than a hang", async () => {
		const h = createHarness();
		const report = await runPaneWait(h.deps, request(h, { waitFor: "pattern" }));
		expect(report.ok).toBe(false);
		expect(h.log).toEqual([]);
	});

	test("spawn waits abort with the spawn-specific message", async () => {
		const h = createHarness();
		const controller = new AbortController();
		const pending = runPaneWait(
			h.deps,
			request(h, { action: "spawn", waitFor: "port", signal: controller.signal }),
		);
		await flushAsync();
		controller.abort();
		const report = await pending;
		expect(report.ok).toBe(false);
		if (report.ok) throw new Error("expected abort");
		expect(report.error).toContain("rex_pane spawn aborted while waiting on");
		expect(report.error).toContain("dev001");
		expect(report.error).toContain("(pane remains open and tracked).");
	});

	test("wait aborts keep the generic message", async () => {
		const h = createHarness();
		const controller = new AbortController();
		const pending = runPaneWait(
			h.deps,
			request(h, { action: "wait", waitFor: "pattern", pattern: compile("x"), signal: controller.signal }),
		);
		await flushAsync();
		controller.abort();
		expect(await pending).toEqual({ ok: false, error: "rex_pane wait aborted." });
	});
});

describe("runMultiPaneWait", () => {
	const WORKER = "block:01a2-work01";
	const WORKER2 = "block:01a2-work02";
	const CMD_A = "block:01a2-cmda01";
	const CMD_B = "block:01a2-cmdb01";
	const WATCHED = "block:01a2-watc01";

	interface PaneSpec {
		readonly blockId: string;
		readonly label: string;
		readonly workerMode?: "interactive" | "print";
		readonly watched?: boolean;
		/** Registered as already exited with this code. */
		readonly exited?: number;
	}

	interface FanInHarness {
		readonly timers: FakeTimers;
		readonly deps: PaneWaitDeps;
		readonly registry: PaneRegistry;
		readonly closed: string[][];
		readonly captureText: Record<string, string>;
		readonly listeningPorts: Record<string, readonly RexListeningPort[]>;
		readonly suppressed: Array<{ blockId: string; options: unknown }>;
		readonly released: Array<{ blockId: string; exitHandled: boolean | undefined }>;
		readonly waitSignals: Record<string, AbortSignal | undefined>;
		readonly portSignals: Record<string, AbortSignal | undefined>;
		sessionResolutions(): number;
		liveListeners(): number;
		entries(...blockIds: string[]): PaneEntry[];
		emit(blockId: string, event: BlockStreamEvent): void;
		/** Settles the pane's `rex wait` (exit waits) with this raw result. */
		settleWait(blockId: string, result: unknown): void;
		fireTimeouts(): void;
	}

	function createFanInHarness(specs: readonly PaneSpec[]): FanInHarness {
		const timers = createFakeTimers();
		const registry: PaneRegistry = createPaneRegistry("block:self");
		const listeners = new Map<string, Set<BlockEventListener>>();
		const gates = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>();
		const closed: string[][] = [];
		const captureText: Record<string, string> = {};
		const listeningPorts: Record<string, readonly RexListeningPort[]> = {};
		const suppressed: Array<{ blockId: string; options: unknown }> = [];
		const released: Array<{ blockId: string; exitHandled: boolean | undefined }> = [];
		const waitSignals: Record<string, AbortSignal | undefined> = {};
		const portSignals: Record<string, AbortSignal | undefined> = {};
		let sessionResolutions = 0;

		for (const spec of specs) {
			if (spec.watched) {
				registry.upsertWatched({ blockId: spec.blockId, label: spec.label, createdAt: 1 });
			} else {
				registry.addOwned({
					blockId: spec.blockId,
					label: spec.label,
					placement: "split-right",
					...(spec.workerMode ? { workerMode: spec.workerMode } : {}),
					createdAt: 1,
				});
			}
			if (spec.exited !== undefined) registry.hydrateExit(spec.blockId, { exitCode: spec.exited, at: 1 });
		}

		const gateFor = (blockId: string): ReturnType<typeof Promise.withResolvers<unknown>> => {
			let gate = gates.get(blockId);
			if (!gate) {
				gate = Promise.withResolvers<unknown>();
				gates.set(blockId, gate);
			}
			return gate;
		};

		const rex = {
			waitBlock: async (_sessionId: string, blockId: string, options?: { signal?: AbortSignal }) => {
				waitSignals[blockId] = options?.signal;
				const aborted = new Promise<unknown>((resolve) => {
					const resolveAborted = () => resolve({ ok: false, error: "aborted" });
					if (options?.signal?.aborted) resolveAborted();
					else options?.signal?.addEventListener("abort", resolveAborted, { once: true });
				});
				return Promise.race([gateFor(blockId).promise, aborted]);
			},
			captureBlock: async (blockId: string) => captureOk(captureText[blockId] ?? ""),
			queryBlockPorts: async (blockId: string, signal?: AbortSignal) => {
				portSignals[blockId] = signal;
				return { ok: true, ports: listeningPorts[blockId] ?? [] } as RexBlockPortsResult;
			},
			queryBlockProgramStatus: async () => ({ ok: true, root: null }),
			closeBlocks: async (ids: readonly string[]) => {
				closed.push([...ids]);
				return { ok: true };
			},
		} as unknown as PaneWaitDeps["rex"];

		const deps: PaneWaitDeps = {
			rex,
			registry,
			resolveSessionId: async () => {
				sessionResolutions++;
				return "session:s1";
			},
			onRegistryChanged: () => {},
			suppressBlockEvents: (blockId, options) => {
				suppressed.push({ blockId, options });
				return (release) => {
					released.push({ blockId, exitHandled: release?.exitHandled });
				};
			},
			subscribeBlockEvents: (blockId, listener) => {
				let set = listeners.get(blockId);
				if (!set) {
					set = new Set();
					listeners.set(blockId, set);
				}
				set.add(listener);
				return () => {
					set.delete(listener);
				};
			},
			recordProbedStatus: () => {},
		};

		return {
			timers,
			deps,
			registry,
			closed,
			captureText,
			listeningPorts,
			suppressed,
			released,
			waitSignals,
			portSignals,
			sessionResolutions: () => sessionResolutions,
			liveListeners: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
			entries: (...blockIds) => blockIds.map((id) => registry.get(id)!),
			emit(blockId, event) {
				for (const listener of [...(listeners.get(blockId) ?? [])]) listener(event);
			},
			settleWait(blockId, result) {
				gateFor(blockId).resolve(result);
			},
			fireTimeouts() {
				while (timers.pending(TIMEOUT_MS).length > 0) timers.fire(TIMEOUT_MS);
			},
		};
	}

	const statusEvent = (blockId: string, state: string): BlockStreamEvent => ({
		kind: "program_status_changed",
		blockId,
		root: true,
		status: { state },
	});
	const exitedWait = (exitCode: number) => ({ ok: true, outcome: "exited", exitCode });

	function multiRequest(
		h: FanInHarness,
		blockIds: readonly string[],
		extra: Partial<MultiPaneWaitRequest> = {},
	): MultiPaneWaitRequest {
		return {
			entries: h.entries(...blockIds),
			waitFor: "auto",
			waitMode: "all",
			timeoutSeconds: TIMEOUT_SECONDS,
			stopOnBlocked: false,
			closeOn: "never",
			includeOutput: false,
			maxLines: 50,
			timers: h.timers,
			...extra,
		};
	}

	function okReport(report: PaneWaitReport): Extract<PaneWaitReport, { ok: true }> {
		if (!report.ok) throw new Error(report.error);
		return report;
	}

	const resultsOf = (report: Extract<PaneWaitReport, { ok: true }>): Array<Record<string, unknown>> =>
		report.details.results as Array<Record<string, unknown>>;

	function trackSettled<T>(promise: Promise<T>): { readonly settled: () => boolean } {
		let done = false;
		void promise.then(() => {
			done = true;
		});
		return { settled: () => done };
	}

	test("exposes the wait modes", () => {
		expect(WAIT_MODES).toEqual(["all", "any"]);
	});

	describe("waitMode all", () => {
		test("mixes an interactive worker (status) and a command (exit) under waitFor auto and returns every output", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
			]);
			h.captureText[WORKER] = "agent output\n";
			h.captureText[CMD_A] = "build output\n";
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A], { includeOutput: true }));
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "done"));
			h.settleWait(CMD_A, exitedWait(0));
			const report = okReport(await pending);

			expect(report.text).toContain("Waited on 2 panes (all): 2 settled.");
			expect(report.text).toContain("reported status=done");
			expect(report.text).toContain("exited with code 0");
			expect(report.text).toContain("agent output");
			expect(report.text).toContain("build output");
			expect(report.details).toMatchObject({ waitMode: "all", timedOut: false, settledCount: 2, totalCount: 2 });
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, waitFor: "status", outcome: "status_done", output: "agent output" },
				{ blockId: CMD_A, waitFor: "exit", outcome: "exited", exitCode: 0, output: "build output" },
			]);
			expect(h.registry.get(WORKER)?.readCursor).toEqual(buildReadCursor({ text: "agent output\n" }));
			expect(h.registry.get(CMD_A)?.readCursor).toEqual(buildReadCursor({ text: "build output\n" }));
			expect(h.registry.get(CMD_A)?.state).toBe("exited");
			expect(h.sessionResolutions()).toBe(1);
			expect(h.suppressed).toEqual([
				{ blockId: WORKER, options: { muteStatus: true, keepBlockedNotifications: true } },
				{ blockId: CMD_A, options: undefined },
			]);
			expect(h.released).toEqual([
				{ blockId: WORKER, exitHandled: false },
				{ blockId: CMD_A, exitHandled: true },
			]);
			expect(h.liveListeners()).toBe(0);
			expect(h.closed).toEqual([]);
		});

		test("an early status error or exit does not cancel the remaining panes", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A, CMD_B]));
			const tracker = trackSettled(pending);
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "error"));
			h.settleWait(CMD_A, exitedWait(2));
			await flushAsync();
			expect(tracker.settled()).toBe(false);
			expect(h.waitSignals[CMD_B]?.aborted).toBe(false);

			h.settleWait(CMD_B, exitedWait(0));
			const report = okReport(await pending);
			expect(report.details).toMatchObject({ waitMode: "all", timedOut: false, settledCount: 3, totalCount: 3 });
			expect(resultsOf(report).map((r) => r.outcome)).toEqual(["status_error", "exited", "exited"]);
			expect(resultsOf(report).map((r) => r.exitCode)).toEqual([undefined, 2, 0]);
			expect(report.text).toContain("reported status=error");
			expect(report.text).toContain("exited with code 2");
		});

		test("a pane's suppression is released and its ports recorded as soon as its own wait settles", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "api" },
				{ blockId: CMD_B, label: "web" },
			]);
			h.listeningPorts[CMD_A] = [tcp(3000)];
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { waitFor: "port" }));
			const tracker = trackSettled(pending);
			await flushAsync();

			expect(tracker.settled()).toBe(false);
			expect(h.released).toEqual([{ blockId: CMD_A, exitHandled: false }]);
			expect(h.registry.get(CMD_A)?.ports).toEqual([tcp(3000)]);
			expect(h.registry.get(CMD_B)?.ports).toEqual([]);

			h.fireTimeouts();
			const report = okReport(await pending);
			expect(resultsOf(report).map((r) => r.outcome)).toEqual(["port_ready", "timed_out"]);
			expect(h.released.map((r) => r.blockId)).toEqual([CMD_A, CMD_B]);
		});

		test("a pane that times out reports timed_out next to the real outcome of the others", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A]));
			await flushAsync();
			h.settleWait(CMD_A, exitedWait(0));
			await flushAsync();
			h.fireTimeouts();
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ waitMode: "all", timedOut: true, settledCount: 1, totalCount: 2 });
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, outcome: "timed_out", lastStatus: null },
				{ blockId: CMD_A, outcome: "exited", exitCode: 0 },
			]);
			expect(report.text).toContain("Waited on 2 panes (all): 1 settled, 1 timed out after 120s.");
			expect(report.text).toContain(`Timed out waiting for pane "agent"`);
			expect(h.liveListeners()).toBe(0);
		});

		test("splits the output character budget across panes that return output, with a 4 KiB floor", async () => {
			const bigLines = `${"x".repeat(99)}\n`.repeat(1000);
			const run = async (ids: string[], settle: (h: FanInHarness) => void) => {
				const h = createFanInHarness(ids.map((blockId, i) => ({ blockId, label: `p${i}` })));
				for (const id of ids) h.captureText[id] = bigLines;
				const pending = runMultiPaneWait(
					h.deps,
					multiRequest(h, ids, { includeOutput: true, maxLines: 5000 }),
				);
				await flushAsync();
				settle(h);
				return resultsOf(okReport(await pending));
			};

			const two = await run([CMD_A, CMD_B], (h) => {
				h.settleWait(CMD_A, exitedWait(0));
				h.settleWait(CMD_B, exitedWait(0));
			});
			for (const r of two) {
				expect(r.output as string).toContain("[output truncated to last 32768 chars");
				expect((r.output as string).length).toBeLessThan(32768 + 200);
				expect((r.output as string).length).toBeGreaterThan(30000);
			}

			const many = Array.from({ length: 20 }, (_, i) => `block:01a2-many${String(i).padStart(2, "0")}`);
			const twenty = await run(many, (h) => {
				for (const id of many) h.settleWait(id, exitedWait(0));
			});
			for (const r of twenty) {
				expect(r.output as string).toContain("[output truncated to last 4096 chars");
				expect((r.output as string).length).toBeLessThan(4096 + 200);
			}

			// A pane that closed returns no output, so it does not take a share of the budget.
			const closedRun = await run([CMD_A, CMD_B, WORKER], (h) => {
				h.settleWait(CMD_A, exitedWait(0));
				h.settleWait(CMD_B, exitedWait(0));
				h.settleWait(WORKER, { ok: true, outcome: "closed" });
			});
			expect(closedRun[2]).toMatchObject({ outcome: "closed", closed: true });
			expect(closedRun[2]).not.toHaveProperty("output");
			expect(closedRun[0]?.output as string).toContain("[output truncated to last 32768 chars");
		});

		test("closeOn clean closes eligible owned panes and leaves failed, watched and timed-out panes open", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "done-agent", workerMode: "interactive" },
				{ blockId: WORKER2, label: "slow-agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "ok" },
				{ blockId: CMD_B, label: "fails" },
				{ blockId: WATCHED, label: "watched", watched: true },
			]);
			const ids = [WORKER, WORKER2, CMD_A, CMD_B, WATCHED];
			const pending = runMultiPaneWait(h.deps, multiRequest(h, ids, { closeOn: "clean" }));
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "done"));
			h.settleWait(CMD_A, exitedWait(0));
			h.settleWait(CMD_B, exitedWait(1));
			h.settleWait(WATCHED, exitedWait(0));
			await flushAsync();
			h.fireTimeouts();
			const report = okReport(await pending);

			expect(h.closed.flat().sort()).toEqual([CMD_A, WORKER].sort());
			expect(resultsOf(report).map((r) => [r.blockId, r.outcome, r.closed])).toEqual([
				[WORKER, "status_done", true],
				[WORKER2, "timed_out", false],
				[CMD_A, "exited", true],
				[CMD_B, "exited", false],
				[WATCHED, "exited", false],
			]);
			expect(h.registry.has(WORKER2)).toBe(true);
			expect(h.registry.has(CMD_B)).toBe(true);
			expect(h.registry.has(WATCHED)).toBe(true);
			expect(h.registry.has(CMD_A)).toBe(false);
		});

		test("any_exit also closes failed owned panes, but ready outcomes never close", async () => {
			const exits = createFanInHarness([
				{ blockId: CMD_A, label: "ok" },
				{ blockId: CMD_B, label: "fails" },
			]);
			const exitPending = runMultiPaneWait(exits.deps, multiRequest(exits, [CMD_A, CMD_B], { closeOn: "any_exit" }));
			await flushAsync();
			exits.settleWait(CMD_A, exitedWait(0));
			exits.settleWait(CMD_B, exitedWait(1));
			okReport(await exitPending);
			expect(exits.closed.flat().sort()).toEqual([CMD_A, CMD_B]);

			const ready = createFanInHarness([
				{ blockId: CMD_A, label: "api" },
				{ blockId: CMD_B, label: "web" },
			]);
			ready.listeningPorts[CMD_A] = [tcp(3000)];
			ready.listeningPorts[CMD_B] = [tcp(4000)];
			const readyReport = okReport(
				await runMultiPaneWait(
					ready.deps,
					multiRequest(ready, [CMD_A, CMD_B], { waitFor: "port", closeOn: "any_exit" }),
				),
			);
			expect(resultsOf(readyReport).map((r) => [r.outcome, r.closed])).toEqual([
				["port_ready", false],
				["port_ready", false],
			]);
			expect(ready.closed).toEqual([]);
			expect(ready.registry.get(CMD_A)?.ports).toEqual([tcp(3000)]);
		});

		test("a failing wait is reported for that pane without crashing the batch", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { closeOn: "any_exit" }));
			await flushAsync();
			h.settleWait(CMD_A, { ok: false, error: "rex exploded" });
			h.settleWait(CMD_B, exitedWait(0));
			const report = okReport(await pending);

			expect(resultsOf(report)).toMatchObject([
				{ blockId: CMD_A, outcome: "error", error: "rex exploded", closed: false },
				{ blockId: CMD_B, outcome: "exited", closed: true },
			]);
			expect(report.text).toContain("failed: rex exploded");
			expect(h.closed).toEqual([[CMD_B]]);
		});

		test("panes that already exited need no session and report alreadyExited", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build", exited: 0 },
				{ blockId: CMD_B, label: "lint", exited: 3 },
			]);
			const report = okReport(await runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B])));
			expect(h.sessionResolutions()).toBe(0);
			expect(resultsOf(report)).toMatchObject([
				{ outcome: "exited", exitCode: 0, alreadyExited: true },
				{ outcome: "exited", exitCode: 3, alreadyExited: true },
			]);
			expect(report.text).toContain("already exited with code 3");
			expect(h.released).toEqual([
				{ blockId: CMD_A, exitHandled: false },
				{ blockId: CMD_B, exitHandled: false },
			]);
		});
	});

	describe("waitMode any", () => {
		test("returns on the first settled pane, aborts the rest, and lists the remaining panes", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			h.captureText[WORKER] = "needs approval\n";
			h.captureText[CMD_A] = "should not be read\n";
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [WORKER, CMD_A, CMD_B], { waitMode: "any", stopOnBlocked: true, includeOutput: true }),
			);
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "blocked"));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({
				waitMode: "any",
				timedOut: false,
				winnerBlockId: WORKER,
				settledCount: 1,
				totalCount: 3,
			});
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, outcome: "status_blocked", output: "needs approval" },
				{ blockId: CMD_A, outcome: "pending", state: "running" },
				{ blockId: CMD_B, outcome: "pending", state: "running" },
			]);
			expect(report.text).toContain("Waited on 3 panes (any): ");
			expect(report.text).toContain("needs approval");
			expect(report.text).not.toContain("should not be read");
			expect(report.text).toContain("Remaining panes:");
			expect(report.text).toContain("  - build [cmda01]");
			expect(report.text).toContain("  - lint [cmdb01]");
			expect(h.waitSignals[CMD_A]?.aborted).toBe(true);
			expect(h.waitSignals[CMD_B]?.aborted).toBe(true);
			expect(h.liveListeners()).toBe(0);
			expect(h.suppressed[0]).toEqual({
				blockId: WORKER,
				options: { muteStatus: true, keepBlockedNotifications: false },
			});
			expect(h.released).toEqual([
				{ blockId: WORKER, exitHandled: false },
				{ blockId: CMD_A, exitHandled: false },
				{ blockId: CMD_B, exitHandled: false },
			]);
			expect(h.registry.get(WORKER)?.readCursor).toEqual(buildReadCursor({ text: "needs approval\n" }));
			expect(h.registry.get(CMD_A)?.readCursor).toBeUndefined();
		});

		test("a winning exit is recorded, auto-closes when clean, and is marked handled", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [CMD_A, CMD_B], { waitMode: "any", closeOn: "clean" }),
			);
			await flushAsync();
			h.settleWait(CMD_B, exitedWait(0));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ winnerBlockId: CMD_B });
			expect(resultsOf(report)[1]).toMatchObject({ outcome: "exited", exitCode: 0, closed: true });
			expect(h.closed).toEqual([[CMD_B]]);
			expect(h.registry.has(CMD_B)).toBe(false);
			// The winner's own suppression releases as it settles (exit handled), the loser's once
			// the fan-in completes, and the auto-close runs under its own short-lived suppression.
			expect(h.suppressed.map((s) => s.blockId)).toEqual([CMD_A, CMD_B, CMD_B]);
			expect(h.released).toEqual([
				{ blockId: CMD_B, exitHandled: true },
				{ blockId: CMD_A, exitHandled: false },
				{ blockId: CMD_B, exitHandled: undefined },
			]);
			expect(report.text).toContain("Remaining panes:");
			expect(report.text).toContain("  - build [cmda01]");
		});

		test("a losing pane that left the registry is reported as closed, on a win and on a timeout", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A, CMD_B], { waitMode: "any" }));
			await flushAsync();
			h.registry.remove(CMD_A);
			h.emit(WORKER, statusEvent(WORKER, "done"));
			const report = okReport(await pending);

			expect(report.text).toContain("  - build [cmda01] (closed)");
			expect(report.text).toContain("  - lint [cmdb01]");
			expect(report.text).not.toContain("  - lint [cmdb01] (closed)");
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, outcome: "status_done" },
				{ blockId: CMD_A, outcome: "closed", state: "closed" },
				{ blockId: CMD_B, outcome: "pending", state: "running" },
			]);

			const timed = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const timedPending = runMultiPaneWait(timed.deps, multiRequest(timed, [CMD_A, CMD_B], { waitMode: "any" }));
			await flushAsync();
			timed.registry.remove(CMD_B);
			timed.settleWait(CMD_A, { ok: true, outcome: "timed_out" });
			timed.settleWait(CMD_B, { ok: true, outcome: "timed_out" });
			const timedReport = okReport(await timedPending);

			expect(timedReport.text).toContain("  - lint [cmdb01] (closed)");
			expect(resultsOf(timedReport)).toMatchObject([
				{ blockId: CMD_A, outcome: "timed_out", state: "running" },
				{ blockId: CMD_B, outcome: "closed", state: "closed" },
			]);
		});

		test("a ready port wins without closing and stops the other probes", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "api" },
				{ blockId: CMD_B, label: "web" },
			]);
			h.listeningPorts[CMD_B] = [tcp(5173)];
			const report = okReport(
				await runMultiPaneWait(
					h.deps,
					multiRequest(h, [CMD_A, CMD_B], { waitMode: "any", waitFor: "port", closeOn: "any_exit" }),
				),
			);
			expect(report.details).toMatchObject({ winnerBlockId: CMD_B, settledCount: 1 });
			expect(resultsOf(report)[1]).toMatchObject({ outcome: "port_ready", closed: false });
			expect(h.closed).toEqual([]);
			expect(h.registry.get(CMD_B)?.ports).toEqual([tcp(5173)]);
			expect(h.portSignals[CMD_A]?.aborted).toBe(true);
			expect(h.liveListeners()).toBe(0);
			expect(h.timers.pending()).toHaveLength(0);
		});

		test("a pane that errors settles the wait instead of being ignored", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { waitMode: "any" }));
			await flushAsync();
			h.settleWait(CMD_A, { ok: false, error: "rex exploded" });
			const report = okReport(await pending);
			expect(report.details).toMatchObject({ winnerBlockId: CMD_A });
			expect(resultsOf(report)[0]).toMatchObject({ outcome: "error", error: "rex exploded" });
		});

		test("a shared timeout with no winner reports timed out with every pane's live state", async () => {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A], { waitMode: "any" }));
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "working"));
			h.registry.recordProgramStatus(WORKER, { state: "working" }, 1, { suppressUnread: true });
			h.fireTimeouts();
			h.settleWait(CMD_A, { ok: true, outcome: "timed_out" });
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ waitMode: "any", timedOut: true, settledCount: 0, totalCount: 2 });
			expect(report.details).not.toHaveProperty("winnerBlockId");
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, outcome: "timed_out", state: "running", status: { state: "working" } },
				{ blockId: CMD_A, outcome: "timed_out", state: "running" },
			]);
			expect(report.text).toContain("Timed out after 120s waiting for any of 2 panes.");
			expect(report.text).toContain("  - agent [work01]");
			expect(report.text).toContain("  - build [cmda01]");
			expect(h.liveListeners()).toBe(0);
			expect(h.closed).toEqual([]);
		});
	});

	test("an outer abort unwinds every target in both modes and releases all suppressions and listeners", async () => {
		for (const waitMode of ["all", "any"] as const) {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
			]);
			const controller = new AbortController();
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [WORKER, CMD_A], { waitMode, signal: controller.signal, includeOutput: true }),
			);
			await flushAsync();
			expect(h.liveListeners()).toBe(1);
			controller.abort();
			expect(await pending).toEqual({ ok: false, error: "rex_pane wait aborted." });
			expect(h.liveListeners()).toBe(0);
			expect(h.waitSignals[CMD_A]?.aborted).toBe(true);
			expect(h.timers.pending()).toHaveLength(0);
			expect(h.released).toHaveLength(2);
			expect(h.released.every((r) => r.exitHandled === false)).toBe(true);
			expect(h.registry.get(WORKER)?.readCursor).toBeUndefined();
			expect(h.registry.get(CMD_A)?.state).toBe("running");
		}
	});

	test("an already-aborted signal returns the abort error without leaving suppressions behind", async () => {
		const h = createFanInHarness([{ blockId: CMD_A, label: "build" }]);
		const controller = new AbortController();
		controller.abort();
		const report = await runMultiPaneWait(
			h.deps,
			multiRequest(h, [CMD_A], { waitMode: "any", signal: controller.signal }),
		);
		expect(report).toEqual({ ok: false, error: "rex_pane wait aborted." });
		expect(h.suppressed.length).toBe(h.released.length);
	});
});
