import { describe, expect, test } from "bun:test";
import {
	compileOutputPattern,
	cursorFromLines,
	normalizeCaptureLines,
	type CompiledOutputPattern,
	type PaneReadCursor,
} from "../src/pane-output.ts";
import { createPaneRegistry, paneKey, type PaneEntry, type PaneRegistry } from "../src/pane-registry.ts";
import { runMultiPaneWait, type MultiPaneWaitRequest } from "../src/pane-wait-fanin.ts";
import {
	PATTERN_MAX_POLL_MS,
	PATTERN_POLL_MS,
	PORT_FALLBACK_POLL_MS,
	defaultWaitTimeoutSeconds,
	resolveWaitCondition,
	waitForPanePattern,
	waitForPanePort,
	waitForPaneStatus,
	type PaneWaitTimers,
	type WaitCondition,
} from "../src/pane-wait-primitives.ts";
import {
	applyWaitResult,
	captureBoundedTail,
	closeOwnedPanes,
	recordMatchCursor,
	runPaneWait,
	type PaneWaitDeps,
	type PaneWaitReport,
	type PaneWaitRequest,
} from "../src/pane-wait.ts";
import { createPaneWatcher, type BlockEventListener, type BlockStreamEvent } from "../src/pane-watcher.ts";
import type { RexBlockPortsResult, RexBlockProcessResult, RexCaptureResult, RexListeningPort } from "../src/rex.ts";
import { blockEventLine, flushAsync } from "./helpers.ts";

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
	/** What `rex block process` reports; defaults to a running foreground process. */
	readonly process?: () => RexBlockProcessResult | Promise<RexBlockProcessResult>;
	/** Wires suppressBlockEvents into the call log as `suppress` and `release:<exitHandled>`. */
	readonly trackSuppression?: boolean;
}

/** A pane whose process is still running: the exit probe must not end a wait. */
const RUNNING: RexBlockProcessResult = { ok: true, foreground: { pid: 1, name: "node" }, lastExit: null };

/** A pane that exited before the wait looked: a recorded exit and no foreground process. */
function exitedProcess(exitCode: number, error?: string): RexBlockProcessResult {
	return { ok: true, foreground: null, lastExit: { exitCode, ...(error !== undefined ? { error } : {}) } };
}

/** A promise that never settles: an in-flight probe/capture the test must abort or outlive. */
function hang<T>(): Promise<T> {
	return Promise.withResolvers<T>().promise;
}

/** The read cursor `rex_pane read` would leave behind after returning `text`. */
function cursorOf(text: string, truncated = false): PaneReadCursor {
	return cursorFromLines(normalizeCaptureLines(text), truncated);
}

/** Lets a test observe, without awaiting, whether a wait has settled yet. */
function trackSettled<T>(promise: Promise<T>): { readonly settled: () => boolean } {
	let done = false;
	void promise.then(() => {
		done = true;
	});
	return { settled: () => done };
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
		queryBlockProcess: async () => {
			log.push("process");
			return options.process ? options.process() : RUNNING;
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
		...(options.trackSuppression
			? {
					suppressBlockEvents: () => {
						log.push("suppress");
						return (release?: { readonly exitHandled?: boolean }) => {
							log.push(`release:${release?.exitHandled === true}`);
						};
					},
				}
			: {}),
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

function patternCondition(
	pattern: CompiledOutputPattern,
	sinceLastRead = false,
): Extract<WaitCondition, { kind: "pattern" }> {
	return { kind: "pattern", pattern, sinceLastRead };
}

describe("resolveWaitCondition", () => {
	test("auto becomes a status wait for interactive workers, keeping stopOnBlocked", () => {
		expect(resolveWaitCondition({ kind: "auto", stopOnBlocked: true }, "interactive")).toEqual({
			kind: "status",
			stopOnBlocked: true,
		});
		expect(resolveWaitCondition({ kind: "auto", stopOnBlocked: false }, "interactive")).toEqual({
			kind: "status",
			stopOnBlocked: false,
		});
	});

	test("auto becomes an exit wait for print workers, plain commands, and unknown panes", () => {
		const auto = { kind: "auto", stopOnBlocked: true } as const;
		expect(resolveWaitCondition(auto, "print")).toEqual({ kind: "exit" });
		expect(resolveWaitCondition(auto, undefined)).toEqual({ kind: "exit" });
	});

	test("explicit conditions pass through unchanged, even for interactive workers", () => {
		const conditions: WaitCondition[] = [
			{ kind: "exit" },
			{ kind: "status", stopOnBlocked: false },
			{ kind: "port", port: 3000 },
			patternCondition(compile("ready"), true),
		];
		for (const condition of conditions) {
			expect(resolveWaitCondition(condition, "interactive")).toBe(condition);
		}
	});
});

describe("defaultWaitTimeoutSeconds", () => {
	test("status waits follow a whole agent turn, so any status wait raises the default to 300s", () => {
		const status: WaitCondition = { kind: "status", stopOnBlocked: false };
		expect(defaultWaitTimeoutSeconds([status])).toBe(300);
		expect(defaultWaitTimeoutSeconds([{ kind: "exit" }, status, { kind: "port" }])).toBe(300);
	});

	test("exit, port, and pattern waits default to 120s", () => {
		expect(defaultWaitTimeoutSeconds([{ kind: "exit" }])).toBe(120);
		expect(defaultWaitTimeoutSeconds([{ kind: "port", port: 80 }, patternCondition(compile("x"))])).toBe(120);
		expect(defaultWaitTimeoutSeconds([])).toBe(120);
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
		expect(h.log).toEqual(["subscribe", "ports", "process"]);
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

	test("an exit recorded before the wait subscribed settles exited on the start probe, with no event", async () => {
		const h = createHarness({ process: () => exitedProcess(2, "boom") });
		const result = await waitForPanePort(h.deps, h.entry(), portOptions(h));
		expect(result).toEqual({ outcome: "exited", exitCode: 2, error: "boom" });
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("a recorded exit with a foreground process (a new command in the shell) is not an exit", async () => {
		const probes = scripted<RexBlockPortsResult>([
			{ ok: true, ports: [] },
			{ ok: true, ports: [tcp(3000)] },
		]);
		const h = createHarness({
			ports: probes.next,
			process: () => ({ ok: true, foreground: { pid: 9, name: "zsh" }, lastExit: { exitCode: 1 } }),
		});
		const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
		await flushAsync();
		h.timers.fire(PORT_FALLBACK_POLL_MS);
		expect(await pending).toEqual({ outcome: "port_ready", ports: [tcp(3000)] });
	});

	test("failed and throwing process probes are ignored", async () => {
		const failures: Array<() => RexBlockProcessResult> = [
			() => {
				throw new Error("spawn failed");
			},
			() => ({ ok: false, error: "rex_unavailable" }),
		];
		for (const process of failures) {
			const probes = scripted<RexBlockPortsResult>([
				{ ok: true, ports: [] },
				{ ok: true, ports: [tcp(3000)] },
			]);
			const h = createHarness({ ports: probes.next, process });
			const pending = waitForPanePort(h.deps, h.entry(), portOptions(h));
			await flushAsync();
			h.timers.fire(PORT_FALLBACK_POLL_MS);
			expect(await pending).toMatchObject({ outcome: "port_ready" });
		}
	});
});

describe("waitForPanePattern", () => {
	const patternOptions = (
		h: Harness,
		pattern: CompiledOutputPattern,
		extra: { sinceLastRead?: boolean; signal?: AbortSignal; onCursorReset?: () => void } = {},
	) => {
		const { sinceLastRead, ...rest } = extra;
		return {
			condition: patternCondition(pattern, sinceLastRead),
			timeoutSeconds: TIMEOUT_SECONDS,
			timers: h.timers,
			...rest,
		};
	};

	test("settles on the immediate capture with the first matching line, sanitized and bounded", async () => {
		const long = `ready ${"x".repeat(400)}`;
		const h = createHarness({ capture: () => captureOk(`booting\n\u001b[32mready one\u001b[0m\n${long}\n`) });
		const result = await waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		expect(result.outcome).toBe("pattern_matched");
		if (result.outcome !== "pattern_matched") throw new Error("unreachable");
		expect(result.pattern).toBe("ready");
		expect(result.ignoreCase).toBe(false);
		expect(result.matchedLine).toBe("ready one");
		expect(h.log).toEqual(["subscribe", "capture", "process"]);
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
		h.registry.recordReadCursor(BLOCK, cursorOf("ready (old)\n"));
		const result = await waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("ready")));
		expect(result).toMatchObject({ outcome: "pattern_matched", matchedLine: "ready (old)" });
	});

	test("sinceLastRead ignores pre-cursor lines, matches newly appended ones, and returns the cursor after the match", async () => {
		const before = "ready (stale)\nline 2\nline 3\n";
		const captures = scripted([captureOk(before), captureOk(`${before}ready (fresh)\n`)]);
		const h = createHarness({ capture: captures.next });
		h.registry.recordReadCursor(BLOCK, cursorOf(before));
		let resets = 0;
		const pending = waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { sinceLastRead: true, onCursorReset: () => resets++ }),
		);
		await flushAsync();
		expect(h.timers.pending(PATTERN_POLL_MS)).toHaveLength(1);
		h.timers.fire(PATTERN_POLL_MS);
		expect(await pending).toMatchObject({
			outcome: "pattern_matched",
			matchedLine: "ready (fresh)",
			readCursor: cursorOf(`${before}ready (fresh)\n`),
		});
		expect(resets).toBe(0);
		// The primitive never writes the registry; the caller records the returned cursor.
		expect(h.entry().readCursor?.totalLines).toBe(3);
	});

	test("a sinceLastRead cursor stops right after the matched line, not at the end of the capture", async () => {
		const h = createHarness({ capture: () => captureOk("noise\nready\ntail one\ntail two\n") });
		const result = await waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("ready"), { sinceLastRead: true }),
		);
		if (result.outcome !== "pattern_matched") throw new Error("expected match");
		expect(result.readCursor).toEqual(cursorFromLines(["noise", "ready", "tail one", "tail two"], false, 2));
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

	test("a cursor that cannot be located becomes the new baseline: stale lines never match, later ones do", async () => {
		const before = "compile a\ncompile b\ncompile c\n";
		const replaced = "Build complete\nnew session\nprompt\n";
		const captures = scripted([captureOk(replaced), captureOk(replaced), captureOk(`${replaced}Build complete\n`)]);
		const h = createHarness({ capture: captures.next });
		h.registry.recordReadCursor(BLOCK, cursorOf(before));
		let resets = 0;
		const pending = waitForPanePattern(
			h.deps,
			h.entry(),
			patternOptions(h, compile("Build complete"), { sinceLastRead: true, onCursorReset: () => resets++ }),
		);
		const tracker = trackSettled(pending);
		await flushAsync();
		expect(resets).toBe(1);
		expect(tracker.settled()).toBe(false);

		// The replaced buffer is now the baseline, so re-reading it is unchanged rather than another reset.
		h.timers.fire(PATTERN_POLL_MS);
		await flushAsync();
		expect(resets).toBe(1);
		expect(tracker.settled()).toBe(false);

		h.timers.fire(2 * PATTERN_POLL_MS);
		expect(await pending).toMatchObject({
			outcome: "pattern_matched",
			matchedLine: "Build complete",
			readCursor: cursorOf(`${replaced}Build complete\n`),
		});
		expect(resets).toBe(1);
	});

	test("poll interval doubles while the output is unchanged, caps at PATTERN_MAX_POLL_MS, and resets on any change", async () => {
		let text = "booting\n";
		const h = createHarness({ capture: () => captureOk(text) });
		const pending = waitForPanePattern(h.deps, h.entry(), patternOptions(h, compile("never appears")));
		const nextDelay = (): number => {
			const polls = h.timers.pending().filter((t) => t.delayMs !== TIMEOUT_MS);
			expect(polls).toHaveLength(1);
			return polls[0]!.delayMs;
		};
		await flushAsync();
		const delays: number[] = [];
		for (let i = 0; i < 5; i++) {
			const delay = nextDelay();
			delays.push(delay);
			h.timers.fire(delay);
			await flushAsync();
		}
		expect(delays).toEqual([PATTERN_POLL_MS, 500, 1000, PATTERN_MAX_POLL_MS, PATTERN_MAX_POLL_MS]);

		text = "booting\nstill going\n";
		h.timers.fire(nextDelay());
		await flushAsync();
		expect(nextDelay()).toBe(PATTERN_POLL_MS);
		h.timers.fire(PATTERN_POLL_MS);
		await flushAsync();
		expect(nextDelay()).toBe(500);

		h.timers.fire(TIMEOUT_MS);
		expect(await pending).toEqual({ outcome: "timed_out" });
		expect(h.timers.pending()).toHaveLength(0);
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
		h.registry.recordReadCursor(BLOCK, cursorOf(before));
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
	test("reports each capture's lines and truncation flag to onCaptured and honors maxChars", async () => {
		const rex = { captureBlock: async () => captureOk("aaaa\nbbbb\ncccc\n", true) };
		const seen: Array<{ lines: readonly string[]; truncated: boolean }> = [];
		const out = await captureBoundedTail(rex, BLOCK, 50, undefined, 10, (lines, truncated) => {
			seen.push({ lines, truncated });
		});
		expect(seen).toEqual([{ lines: ["aaaa", "bbbb", "cccc"], truncated: true }]);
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

	test("captures through the given host scope, and without one for a local pane", async () => {
		const scopes: unknown[] = [];
		const rex = {
			captureBlock: async (_blockId: string, _signal?: AbortSignal, scope?: unknown) => {
				scopes.push(scope);
				return captureOk("a\n");
			},
		};
		await captureBoundedTail(rex, BLOCK, 50, undefined, undefined, undefined, { server: "gpu-box" });
		await captureBoundedTail(rex, BLOCK, 50);
		expect(scopes).toEqual([{ server: "gpu-box" }, undefined]);
	});
});

describe("exits that never reach the wait as an event", () => {
	const portWait = (h: Harness) =>
		waitForPanePort(h.deps, h.entry(), { timeoutSeconds: TIMEOUT_SECONDS, timers: h.timers });
	const statusWait = (h: Harness) =>
		waitForPaneStatus(h.deps, "session:s1", h.entry(), {
			timeoutSeconds: TIMEOUT_SECONDS,
			stopOnBlocked: false,
			timers: h.timers,
		});
	const patternWait = (h: Harness) =>
		waitForPanePattern(h.deps, h.entry(), {
			condition: patternCondition(compile("server ready")),
			timeoutSeconds: TIMEOUT_SECONDS,
			timers: h.timers,
		});

	test("port and status waits settle exited when the process was already gone at the start probe", async () => {
		for (const start of [portWait, statusWait]) {
			const h = createHarness({ process: () => exitedProcess(3, "boom") });
			expect(await start(h)).toEqual({ outcome: "exited", exitCode: 3, error: "boom" });
			expect(h.liveListeners()).toBe(0);
			expect(h.timers.pending()).toHaveLength(0);
		}
	});

	test("a pattern wait on an already-gone process runs a final capture: a match reports the exit alongside it", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\nserver ready\n")]);
		const h = createHarness({ capture: captures.next, process: () => exitedProcess(0) });
		expect(await patternWait(h)).toMatchObject({
			outcome: "pattern_matched",
			matchedLine: "server ready",
			exitedAfterMatch: { exitCode: 0 },
		});
		expect(h.liveListeners()).toBe(0);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("a pattern wait on an already-gone process without the line settles exited after the final capture", async () => {
		const h = createHarness({ capture: () => captureOk("booting\n"), process: () => exitedProcess(1, "boom") });
		expect(await patternWait(h)).toEqual({ outcome: "exited", exitCode: 1, error: "boom" });
		expect(h.log.filter((entry) => entry === "capture")).toHaveLength(2);
		expect(h.timers.pending()).toHaveLength(0);
	});

	test("an exit during an event-stream outage is found when the stream resumes", async () => {
		const waits = { port: portWait, status: statusWait, pattern: patternWait };
		for (const [kind, start] of Object.entries(waits)) {
			const probes = scripted<RexBlockProcessResult>([RUNNING, exitedProcess(5, "died")]);
			const h = createHarness({ capture: () => captureOk("booting\n"), process: probes.next });
			const pending = start(h);
			const tracker = trackSettled(pending);
			await flushAsync();
			expect(tracker.settled(), kind).toBe(false);
			h.emit({ kind: "stream_resumed", blockId: BLOCK });
			expect(await pending, kind).toEqual({ outcome: "exited", exitCode: 5, error: "died" });
			expect(h.liveListeners(), kind).toBe(0);
			expect(h.timers.pending(), kind).toHaveLength(0);
		}
	});
});

function okReport(report: PaneWaitReport): Extract<PaneWaitReport, { ok: true }> {
	if (!report.ok) throw new Error(report.error);
	return report;
}

describe("runPaneWait ready waits", () => {
	function request(h: Harness, condition: WaitCondition, extra: Partial<PaneWaitRequest> = {}): PaneWaitRequest {
		return {
			action: "wait",
			entry: h.entry(),
			condition,
			timeoutSeconds: TIMEOUT_SECONDS,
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
		const report = okReport(
			await runPaneWait(h.deps, request(h, { kind: "port", port: 3000 }, { closeOn: "clean", includeOutput: true })),
		);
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
		expect(h.entry().readCursor).toEqual(cursorOf("starting\nlistening on 3000\n"));
		expect(h.sessionResolutions()).toBe(0);
	});

	test("port_ready without a target port lists every listener", async () => {
		const h = createHarness({ ports: () => ({ ok: true, ports: [tcp(3000), tcp(3001)] }) });
		const report = okReport(await runPaneWait(h.deps, request(h, { kind: "port" }, { closeOn: "any_exit" })));
		expect(report.text).toContain("is listening on 127.0.0.1:3000, 127.0.0.1:3001.");
		expect(report.details).not.toHaveProperty("targetPort");
		expect(h.closed).toEqual([]);
	});

	test("pattern_matched never auto-closes, captures output, and advances the read cursor", async () => {
		for (const closeOn of ["clean", "any_exit"] as const) {
			const h = createHarness({ capture: () => captureOk("build ok\nready on :8080\n") });
			const report = okReport(
				await runPaneWait(
					h.deps,
					request(h, patternCondition(compile("READY ON", true)), { closeOn, includeOutput: true }),
				),
			);
			expect(report.text).toContain("matched /READY ON/i: ready on :8080");
			expect(report.details).toMatchObject({
				outcome: "pattern_matched",
				pattern: "READY ON",
				ignoreCase: true,
				matchedLine: "ready on :8080",
				closed: false,
			});
			expect(h.closed).toEqual([]);
			expect(h.entry().readCursor).toEqual(cursorOf("build ok\nready on :8080\n"));
		}
	});

	test("a plain pattern wait with includeOutput false leaves the read cursor untouched", async () => {
		const h = createHarness({ capture: () => captureOk("ready\n") });
		const report = okReport(await runPaneWait(h.deps, request(h, patternCondition(compile("ready")))));
		expect(report.details).not.toHaveProperty("cursor");
		expect(report.text).not.toContain("note:");
		expect(h.entry().readCursor).toBeUndefined();
	});

	test("a sinceLastRead match moves the read cursor past the matched line even with includeOutput false", async () => {
		const lines = ["old", "Build complete", "after the match"];
		const h = createHarness({ capture: () => captureOk(`${lines.join("\n")}\n`) });
		h.registry.recordReadCursor(BLOCK, cursorOf("old\n"));
		const report = okReport(
			await runPaneWait(h.deps, request(h, patternCondition(compile("Build complete"), true))),
		);
		expect(report.details).toMatchObject({ outcome: "pattern_matched", cursor: "found" });
		expect(report.details).not.toHaveProperty("output");
		// Not the end of the capture: the line after the match stays unread.
		expect(h.entry().readCursor).toEqual(cursorFromLines(lines, false, 2));
	});

	test("with includeOutput the returned output, not the match, decides where the cursor ends", async () => {
		const text = "old\nBuild complete\nafter the match\n";
		const h = createHarness({ capture: () => captureOk(text) });
		h.registry.recordReadCursor(BLOCK, cursorOf("old\n"));
		const report = okReport(
			await runPaneWait(h.deps, request(h, patternCondition(compile("Build complete"), true), { includeOutput: true })),
		);
		expect(report.details).toMatchObject({ outcome: "pattern_matched" });
		expect(h.entry().readCursor).toEqual(cursorOf(text));
	});

	test("chained sinceLastRead waits with includeOutput false never rematch the line an earlier wait matched", async () => {
		let text = "step 0\nstep 1\nBuild complete\nlogs\n";
		const h = createHarness({ capture: () => captureOk(text) });
		h.registry.recordReadCursor(BLOCK, cursorOf("step 0\nstep 1\n"));
		const condition = patternCondition(compile("Build complete"), true);

		const first = okReport(await runPaneWait(h.deps, request(h, condition)));
		expect(first.details).toMatchObject({ outcome: "pattern_matched", cursor: "found" });
		expect(h.entry().readCursor?.totalLines).toBe(3);

		// Same unchanged capture: the matched line is behind the cursor now, so this wait must run out its timeout.
		const second = runPaneWait(h.deps, request(h, condition));
		const tracker = trackSettled(second);
		await flushAsync();
		expect(tracker.settled()).toBe(false);
		h.timers.fire(TIMEOUT_MS);
		expect(okReport(await second).details).toMatchObject({ outcome: "timed_out" });
		expect(h.entry().readCursor?.totalLines).toBe(3);

		text += "Build complete\n";
		const third = okReport(await runPaneWait(h.deps, request(h, condition)));
		expect(third.details).toMatchObject({ outcome: "pattern_matched", cursor: "found" });
		expect(h.entry().readCursor?.totalLines).toBe(5);
	});

	test("sinceLastRead pattern waits ignore output before the cursor", async () => {
		const before = "ready (stale)\n";
		const h = createHarness({ capture: () => captureOk(before) });
		h.registry.recordReadCursor(BLOCK, cursorOf(before));
		const pending = runPaneWait(h.deps, request(h, patternCondition(compile("ready"), true)));
		await flushAsync();
		h.timers.fire(TIMEOUT_MS);
		const report = okReport(await pending);
		expect(report.details).toMatchObject({ outcome: "timed_out", cursor: "found" });
	});

	test("a redrawn multi-line progress block above the cursor neither hides new output nor revives old matches", async () => {
		const before = ["Build complete", "compile ok", "[#  ] 1/3", "[## ] 2/3", "[###] 3/3"];
		// The last two lines of the cursor's anchor are redrawn in place, as a status block repaints.
		const redrawn = ["Build complete", "compile ok", "[#  ] 1/3", "[###] finalizing", "[###] 3/3 (0.4s)"];
		const appended = [...redrawn, "Build complete"];
		const captures = scripted([captureOk(`${redrawn.join("\n")}\n`), captureOk(`${appended.join("\n")}\n`)]);
		const h = createHarness({ capture: captures.next });
		h.registry.recordReadCursor(BLOCK, cursorOf(`${before.join("\n")}\n`));
		const pending = runPaneWait(h.deps, request(h, patternCondition(compile("Build complete"), true)));
		const tracker = trackSettled(pending);
		await flushAsync();
		// The previous run's "Build complete" sits above the cursor and must not match.
		expect(captures.calls()).toBe(1);
		expect(tracker.settled()).toBe(false);

		h.timers.fire(PATTERN_POLL_MS);
		const report = okReport(await pending);
		expect(report.details).toMatchObject({ outcome: "pattern_matched", matchedLine: "Build complete", cursor: "found" });
		expect(report.text).not.toContain("note:");
		expect(h.entry().readCursor).toEqual(cursorFromLines(appended, false));
	});

	test("a cursor that cannot be located reports reset, ignores the stale match, and finds later output", async () => {
		const replaced = ["Build complete", "new session", "prompt"];
		const appended = [...replaced, "Build complete"];
		const captures = scripted([captureOk(`${replaced.join("\n")}\n`), captureOk(`${appended.join("\n")}\n`)]);
		const h = createHarness({ capture: captures.next });
		h.registry.recordReadCursor(BLOCK, cursorOf("compile a\ncompile b\ncompile c\n"));
		const pending = runPaneWait(h.deps, request(h, patternCondition(compile("Build complete"), true)));
		const tracker = trackSettled(pending);
		await flushAsync();
		expect(captures.calls()).toBe(1);
		expect(tracker.settled()).toBe(false);

		h.timers.fire(PATTERN_POLL_MS);
		const report = okReport(await pending);
		expect(report.details).toMatchObject({ outcome: "pattern_matched", cursor: "reset" });
		expect(report.text).toContain("note: the read cursor was not found in the pane output");
		expect(h.entry().readCursor).toEqual(cursorFromLines(appended, false));
	});

	test("a sinceLastRead wait on a pane with no read cursor searches the whole buffer and says so", async () => {
		const h = createHarness({ capture: () => captureOk("old output\nBuild complete\n") });
		const report = okReport(await runPaneWait(h.deps, request(h, patternCondition(compile("Build complete"), true))));
		expect(report.details).toMatchObject({ outcome: "pattern_matched", cursor: "none" });
		expect(report.text).toContain("note: the pane had no read cursor, so its whole buffer was searched");
	});

	test("a pattern wait on a pane that already exited still checks its output first", async () => {
		const h = createHarness({ capture: () => captureOk("compiled\nserver ready\n") });
		h.registry.hydrateExit(BLOCK, { exitCode: 0, at: 5 });
		expect(h.entry().state).toBe("exited");
		const report = okReport(
			await runPaneWait(
				h.deps,
				request(h, patternCondition(compile("server ready")), { action: "spawn", closeOn: "clean" }),
			),
		);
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
		const report = okReport(await runPaneWait(h.deps, request(h, patternCondition(compile("server ready")))));
		expect(report.details).toMatchObject({ outcome: "exited", exitCode: 3, alreadyExited: true });
		expect(report.text).toContain("already exited with code 3");
	});

	test("a pattern wait that exits after printing the line reports the match and the clean exit", async () => {
		const captures = scripted([captureOk("booting\n"), captureOk("booting\nserver ready\n")]);
		const h = createHarness({ capture: captures.next });
		const pending = runPaneWait(
			h.deps,
			request(h, patternCondition(compile("server ready")), { closeOn: "any_exit" }),
		);
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 0 });
		const report = okReport(await pending);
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
			request(h, patternCondition(compile("server ready")), { closeOn: "clean" }),
		);
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 139, error: "segfault" });
		const report = okReport(await pending);
		expect(report.details).toMatchObject({ outcome: "pattern_matched", exitCode: 139, exitedAfterMatch: true });
		expect(report.text).toContain("(pane exited with code 139: segfault)");
		expect(h.entry().lastExit).toMatchObject({ exitCode: 139, error: "segfault" });
		expect(h.closed).toEqual([]);
		expect(suppressions).toEqual([{ exitHandled: true }]);
	});

	test("port waits fail fast on exit and still honor closeOn for the exit", async () => {
		const h = createHarness();
		const pending = runPaneWait(h.deps, request(h, { kind: "port" }, { closeOn: "any_exit" }));
		await flushAsync();
		h.emit({ kind: "child_exited", blockId: BLOCK, exitCode: 1 });
		const report = okReport(await pending);
		expect(report.details).toMatchObject({ outcome: "exited", exitCode: 1, closed: true });
		expect(h.closed).toEqual([[BLOCK]]);
	});

	test("watched panes are never auto-closed", async () => {
		const h = createHarness({ waitBlock: async () => ({ ok: true, outcome: "exited", exitCode: 0 }) });
		h.registry.upsertWatched({ blockId: "block:01a2-watch01", label: "watched", createdAt: 2 });
		const watched = h.registry.get("block:01a2-watch01")!;
		const report = okReport(
			await runPaneWait(h.deps, {
				...request(h, { kind: "exit" }, { closeOn: "any_exit" }),
				entry: watched,
				sessionId: "session:s1",
			}),
		);
		expect(report.details).toMatchObject({ outcome: "exited", closed: false });
		expect(h.closed).toEqual([]);
	});

	test("timed-out port and pattern waits say what they were waiting for", async () => {
		const port = createHarness();
		const portPending = runPaneWait(port.deps, request(port, { kind: "port", port: 3000 }));
		await flushAsync();
		port.timers.fire(TIMEOUT_MS);
		expect(okReport(await portPending).text).toContain("to listen on port 3000 after 120s.");

		const anyPort = createHarness();
		const anyPending = runPaneWait(anyPort.deps, request(anyPort, { kind: "port" }));
		await flushAsync();
		anyPort.timers.fire(TIMEOUT_MS);
		expect(okReport(await anyPending).text).toContain("to listen on any port after 120s.");

		const pattern = createHarness({ capture: () => captureOk("nope\n") });
		const patternPending = runPaneWait(
			pattern.deps,
			request(pattern, patternCondition(compile("server ready", true))),
		);
		await flushAsync();
		pattern.timers.fire(TIMEOUT_MS);
		const patternReport = okReport(await patternPending);
		expect(patternReport.text).toContain("output to match /server ready/i after 120s.");
		expect(patternReport.details).toMatchObject({ outcome: "timed_out", waitFor: "pattern" });
	});

	test("spawn waits abort with the spawn-specific message", async () => {
		const h = createHarness();
		const controller = new AbortController();
		const pending = runPaneWait(h.deps, request(h, { kind: "port" }, { action: "spawn", signal: controller.signal }));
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
			request(h, patternCondition(compile("x")), { action: "wait", signal: controller.signal }),
		);
		await flushAsync();
		controller.abort();
		expect(await pending).toEqual({ ok: false, error: "rex_pane wait aborted." });
	});

	test("a ready result releases event suppression before the output capture, so an exit during it is news", async () => {
		const gate = Promise.withResolvers<RexCaptureResult>();
		const h = createHarness({
			ports: () => ({ ok: true, ports: [tcp(3000)] }),
			capture: () => gate.promise,
			trackSuppression: true,
		});
		const pending = runPaneWait(h.deps, request(h, { kind: "port" }, { includeOutput: true }));
		const tracker = trackSettled(pending);
		await flushAsync();
		expect(tracker.settled()).toBe(false);
		expect(h.log).toEqual(["suppress", "subscribe", "ports", "process", "release:false", "capture"]);

		gate.resolve(captureOk("listening\n"));
		const report = okReport(await pending);
		expect(report.details).toMatchObject({ outcome: "port_ready", output: "listening" });
		// Released exactly once: the finally block must not release a second time.
		expect(h.log.filter((entry) => entry.startsWith("release"))).toEqual(["release:false"]);
	});

	test("a timed-out wait releases suppression before capturing, but a pane about to be auto-closed stays suppressed through it", async () => {
		const timedOut = createHarness({ trackSuppression: true });
		const timedOutPending = runPaneWait(
			timedOut.deps,
			request(timedOut, { kind: "status", stopOnBlocked: false }, { includeOutput: true, closeOn: "clean" }),
		);
		await flushAsync();
		timedOut.timers.fire(TIMEOUT_MS);
		okReport(await timedOutPending);
		expect(timedOut.log).toEqual(["suppress", "subscribe", "process", "release:false", "capture"]);
		expect(timedOut.closed).toEqual([]);

		const done = createHarness({ trackSuppression: true });
		const donePending = runPaneWait(
			done.deps,
			request(done, { kind: "status", stopOnBlocked: false }, { includeOutput: true, closeOn: "clean" }),
		);
		await flushAsync();
		done.emit({ kind: "program_status_changed", blockId: BLOCK, root: true, status: { state: "done" } });
		expect(okReport(await donePending).details).toMatchObject({ outcome: "status_done", closed: true });
		expect(done.closed).toEqual([[BLOCK]]);
		expect(done.log).toEqual(["suppress", "subscribe", "process", "capture", "release:false"]);
	});
});

describe("runPaneWait with the real pane watcher", () => {
	interface WatcherHarnessOptions {
		readonly capture?: () => RexCaptureResult | Promise<RexCaptureResult>;
		readonly process?: () => RexBlockProcessResult;
		readonly ports?: RexListeningPort[];
	}

	function createWatcherHarness(options: WatcherHarnessOptions) {
		const timers = createFakeTimers();
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: BLOCK, label: "dev", placement: "split-right", createdAt: 1 });
		const lineHandlers: Array<(line: string) => void> = [];
		const notifications: Array<{ message: string; level: string }> = [];
		const rex = {
			subscribeSessionEvents: () => ({
				onLine(cb: (line: string) => void) {
					lineHandlers.push(cb);
				},
				onClose() {},
				kill() {},
			}),
			listBlocks: async () => ({ ok: true as const, blocks: [] }),
			captureBlock: async () => (options.capture ? options.capture() : captureOk("")),
			queryBlockProcess: async () => options.process?.() ?? RUNNING,
			queryBlockPorts: async () => ({ ok: true, ports: options.ports ?? [] }),
			queryBlockProgramStatus: async () => ({ ok: true, root: null }),
			waitBlock: async () => ({ ok: true, outcome: "timed_out" }),
			closeBlocks: async () => ({ ok: true }),
		};
		const watcher = createPaneWatcher({
			rex: rex as unknown as Parameters<typeof createPaneWatcher>[0]["rex"],
			registry,
			wakeCooldownMs: 0,
			nowMs: () => 10_000,
			notify: (message, level) => notifications.push({ message, level }),
			wake: () => {},
			persist: () => {},
		});
		watcher.setSessionId("session:s1");
		watcher.sync();
		const deps: PaneWaitDeps = {
			rex: rex as unknown as PaneWaitDeps["rex"],
			registry,
			resolveSessionId: async () => "session:s1",
			onRegistryChanged: () => {},
			subscribeBlockEvents: (blockId, listener) => watcher.subscribeBlockEvents(blockId, listener),
			suppressBlockEvents: (blockId, suppressOptions) => watcher.suppressBlockEvents(blockId, suppressOptions),
			recordProbedStatus: (blockId, status) => watcher.recordProbedStatus(blockId, status),
		};
		const waitRequest = (condition: WaitCondition, extra: Partial<PaneWaitRequest> = {}): PaneWaitRequest => ({
			action: "wait",
			entry: registry.get(BLOCK)!,
			condition,
			timeoutSeconds: TIMEOUT_SECONDS,
			closeOn: "never",
			includeOutput: false,
			maxLines: 50,
			timers,
			...extra,
		});
		return {
			timers,
			registry,
			deps,
			notifications,
			watcher,
			waitRequest,
			emitLine: (line: string) => lineHandlers.at(-1)!(line),
		};
	}

	test("a wait that starts after the child exited still ends with the exit instead of timing out", async () => {
		// The child_exited event never reaches these waits: it went out before they subscribed, so
		// only Rex's process state still knows about the exit.
		const conditions = [
			{ kind: "port" },
			{ kind: "status", stopOnBlocked: false },
			patternCondition(compile("server ready")),
		] satisfies WaitCondition[];
		for (const condition of conditions) {
			const h = createWatcherHarness({ process: () => exitedProcess(7, "exit status 7") });
			const report = okReport(await runPaneWait(h.deps, h.waitRequest(condition)));
			expect(report.details, condition.kind).toMatchObject({ outcome: "exited", exitCode: 7, closed: false });
			expect(h.registry.get(BLOCK), condition.kind).toMatchObject({ state: "exited", lastExit: { exitCode: 7 } });
			// The wait reported the exit itself, so the watcher must not announce or queue it again.
			expect(h.notifications, condition.kind).toEqual([]);
			expect(h.registry.drainUnreadEvents(), condition.kind).toEqual([]);
			expect(h.timers.pending(), condition.kind).toHaveLength(0);
			h.watcher.stop();
		}
	});

	test("an exit while a ready wait captures its output is announced and queued, not silently absorbed", async () => {
		const gate = Promise.withResolvers<RexCaptureResult>();
		const h = createWatcherHarness({ ports: [tcp(3000)], capture: () => gate.promise });
		const pending = runPaneWait(h.deps, h.waitRequest({ kind: "port", port: 3000 }, { includeOutput: true }));
		const tracker = trackSettled(pending);
		await flushAsync();
		// The wait already settled port_ready and is only capturing output.
		expect(tracker.settled()).toBe(false);
		expect(h.registry.get(BLOCK)?.ports).toEqual([tcp(3000)]);

		h.emitLine(blockEventLine(BLOCK, "child_exited", { exit_code: 1, error: "exit status 1" }));
		gate.resolve(captureOk("listening on 3000\n"));
		const report = okReport(await pending);

		expect(report.details).toMatchObject({ outcome: "port_ready", output: "listening on 3000" });
		expect(h.notifications).toHaveLength(1);
		expect(h.notifications[0]).toMatchObject({ level: "warning" });
		expect(h.notifications[0]!.message).toContain("exited with code 1");
		expect(h.registry.get(BLOCK)).toMatchObject({ state: "exited", lastExit: { exitCode: 1 } });
		expect(h.registry.drainUnreadEvents().map((e) => e.event.kind)).toEqual(["exited"]);
		h.watcher.stop();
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
		/** Registered as a pane of this remote host (and session). */
		readonly host?: string;
		readonly sessionId?: string;
	}

	/** One Rex call a wait made, with the host it was routed to (`undefined`: the local server). */
	interface RexCall {
		readonly method:
			| "waitBlock"
			| "captureBlock"
			| "queryBlockPorts"
			| "queryBlockProcess"
			| "queryBlockProgramStatus"
			| "closeBlocks";
		/** A close batch joins its block ids with commas. */
		readonly blockId: string;
		readonly server: string | undefined;
		readonly sessionId?: string;
	}

	interface FanInControls {
		/** Returns an error message to fail that `rex block close` call; undefined lets it succeed. */
		closeError: (ids: readonly string[], server?: string) => string | undefined;
		/** While set, every output capture waits on it. */
		captureGate: Promise<void> | undefined;
		/** Most output captures that were ever in flight at once. */
		peakCaptures: number;
	}

	interface FanInHarness {
		readonly timers: FakeTimers;
		readonly deps: PaneWaitDeps;
		readonly registry: PaneRegistry;
		readonly closed: string[][];
		/** Block ids reported through onBlocksClosed, one entry per call. */
		readonly closedNotified: string[][];
		readonly captureText: Record<string, string>;
		readonly listeningPorts: Record<string, readonly RexListeningPort[]>;
		readonly processResults: Record<string, RexBlockProcessResult>;
		readonly suppressed: Array<{ blockId: string; options: unknown }>;
		readonly released: Array<{ blockId: string; exitHandled: boolean | undefined }>;
		/** Every status a wait probed, with the location it handed the watcher. */
		readonly probed: Array<{ blockId: string; status: unknown; scope: unknown }>;
		readonly waitSignals: Record<string, AbortSignal | undefined>;
		readonly portSignals: Record<string, AbortSignal | undefined>;
		/** Every Rex call the waits made, in order. */
		readonly calls: RexCall[];
		/** The location each block subscription handed the watcher. */
		readonly subscribeScopes: Array<{ blockId: string; scope: unknown }>;
		readonly controls: FanInControls;
		sessionResolutions(): number;
		liveListeners(): number;
		entries(...blockIds: string[]): PaneEntry[];
		emit(blockId: string, event: BlockStreamEvent): void;
		/** Settles the pane's `rex wait` (exit waits) with this raw result. */
		settleWait(blockId: string, result: unknown): void;
		fireTimeouts(): void;
	}

	function createFanInHarness(specs: readonly PaneSpec[]): FanInHarness {
		const calls: RexCall[] = [];
		const subscribeScopes: Array<{ blockId: string; scope: unknown }> = [];
		const timers = createFakeTimers();
		const registry: PaneRegistry = createPaneRegistry("block:self");
		const listeners = new Map<string, Set<BlockEventListener>>();
		const gates = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>();
		const closed: string[][] = [];
		const closedNotified: string[][] = [];
		const captureText: Record<string, string> = {};
		const listeningPorts: Record<string, readonly RexListeningPort[]> = {};
		const processResults: Record<string, RexBlockProcessResult> = {};
		const suppressed: Array<{ blockId: string; options: unknown }> = [];
		const released: Array<{ blockId: string; exitHandled: boolean | undefined }> = [];
		const probed: Array<{ blockId: string; status: unknown; scope: unknown }> = [];
		const waitSignals: Record<string, AbortSignal | undefined> = {};
		const portSignals: Record<string, AbortSignal | undefined> = {};
		const controls: FanInControls = { closeError: () => undefined, captureGate: undefined, peakCaptures: 0 };
		let capturesInFlight = 0;
		let sessionResolutions = 0;

		for (const spec of specs) {
			const location = spec.host !== undefined ? { host: spec.host, sessionId: spec.sessionId } : {};
			if (spec.watched) {
				registry.upsertWatched({ blockId: spec.blockId, label: spec.label, ...location, createdAt: 1 });
			} else {
				registry.addOwned({
					blockId: spec.blockId,
					label: spec.label,
					placement: "split-right",
					...location,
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
			waitBlock: async (
				sessionId: string,
				blockId: string,
				options?: { signal?: AbortSignal; server?: string },
			) => {
				calls.push({ method: "waitBlock", blockId, sessionId, server: options?.server });
				waitSignals[blockId] = options?.signal;
				const aborted = new Promise<unknown>((resolve) => {
					const resolveAborted = () => resolve({ ok: false, error: "aborted" });
					if (options?.signal?.aborted) resolveAborted();
					else options?.signal?.addEventListener("abort", resolveAborted, { once: true });
				});
				return Promise.race([gateFor(blockId).promise, aborted]);
			},
			captureBlock: async (blockId: string, _signal?: AbortSignal, scope?: { server?: string }) => {
				calls.push({ method: "captureBlock", blockId, server: scope?.server });
				capturesInFlight++;
				controls.peakCaptures = Math.max(controls.peakCaptures, capturesInFlight);
				try {
					await controls.captureGate;
					return captureOk(captureText[blockId] ?? "");
				} finally {
					capturesInFlight--;
				}
			},
			queryBlockPorts: async (blockId: string, signal?: AbortSignal, scope?: { server?: string }) => {
				calls.push({ method: "queryBlockPorts", blockId, server: scope?.server });
				portSignals[blockId] = signal;
				return { ok: true, ports: listeningPorts[blockId] ?? [] } as RexBlockPortsResult;
			},
			queryBlockProcess: async (blockId: string, _signal?: AbortSignal, scope?: { server?: string }) => {
				calls.push({ method: "queryBlockProcess", blockId, server: scope?.server });
				return processResults[blockId] ?? RUNNING;
			},
			queryBlockProgramStatus: async (
				sessionId: string,
				blockId: string,
				_signal?: AbortSignal,
				scope?: { server?: string },
			) => {
				calls.push({ method: "queryBlockProgramStatus", blockId, sessionId, server: scope?.server });
				return { ok: true, root: null };
			},
			closeBlocks: async (
				ids: readonly string[],
				_signal?: AbortSignal,
				_timeoutMs?: number,
				scope?: { server?: string },
			) => {
				calls.push({ method: "closeBlocks", blockId: ids.join(","), server: scope?.server });
				closed.push([...ids]);
				const error = controls.closeError(ids, scope?.server);
				return error === undefined ? { ok: true } : { ok: false, error };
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
			onBlocksClosed: (blockIds) => {
				closedNotified.push([...blockIds]);
			},
			suppressBlockEvents: (blockId, options) => {
				suppressed.push({ blockId, options });
				return (release) => {
					released.push({ blockId, exitHandled: release?.exitHandled });
				};
			},
			subscribeBlockEvents: (blockId, listener, scope) => {
				subscribeScopes.push({ blockId, scope });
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
			recordProbedStatus: (blockId, status, scope) => {
				probed.push({ blockId, status, scope });
			},
		};

		return {
			timers,
			deps,
			registry,
			closed,
			closedNotified,
			captureText,
			listeningPorts,
			processResults,
			suppressed,
			released,
			probed,
			waitSignals,
			portSignals,
			calls,
			subscribeScopes,
			controls,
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
			spec: { kind: "auto", stopOnBlocked: false },
			returnWhen: "all",
			timeoutSeconds: TIMEOUT_SECONDS,
			closeOn: "never",
			includeOutput: false,
			maxLines: 50,
			timers: h.timers,
			...extra,
		};
	}

	const resultsOf = (report: Extract<PaneWaitReport, { ok: true }>): Array<Record<string, unknown>> =>
		report.details.results as Array<Record<string, unknown>>;

	describe("returnWhen all", () => {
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
			expect(report.details).toMatchObject({ returnWhen: "all", timedOut: false, settledCount: 2, totalCount: 2 });
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, waitFor: "status", outcome: "status_done", output: "agent output" },
				{ blockId: CMD_A, waitFor: "exit", outcome: "exited", exitCode: 0, output: "build output" },
			]);
			expect(h.registry.get(WORKER)?.readCursor).toEqual(cursorOf("agent output\n"));
			expect(h.registry.get(CMD_A)?.readCursor).toEqual(cursorOf("build output\n"));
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
			expect(report.details).toMatchObject({ returnWhen: "all", timedOut: false, settledCount: 3, totalCount: 3 });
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
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { spec: { kind: "port" } }));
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

			expect(report.details).toMatchObject({ returnWhen: "all", timedOut: true, settledCount: 1, totalCount: 2 });
			expect(resultsOf(report)).toMatchObject([
				{ blockId: WORKER, outcome: "timed_out", lastStatus: null },
				{ blockId: CMD_A, outcome: "exited", exitCode: 0 },
			]);
			expect(report.text).toContain("Waited on 2 panes (all): 1 settled, 1 timed out after 120s.");
			expect(report.text).toContain(`Timed out waiting for pane "agent"`);
			expect(h.liveListeners()).toBe(0);
		});

		test("splits the output character budget evenly across the panes that return output", async () => {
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

			const many = Array.from({ length: 16 }, (_, i) => `block:01a2-many${String(i).padStart(2, "0")}`);
			const sixteen = await run(many, (h) => {
				for (const id of many) h.settleWait(id, exitedWait(0));
			});
			for (const r of sixteen) {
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

		test("captures pane output at most six panes at a time", async () => {
			const ids = Array.from({ length: 8 }, (_, i) => `block:01a2-conc${i}`);
			const h = createFanInHarness(ids.map((blockId, i) => ({ blockId, label: `p${i}` })));
			for (const id of ids) h.captureText[id] = "out\n";
			const gate = Promise.withResolvers<void>();
			h.controls.captureGate = gate.promise;
			const pending = runMultiPaneWait(h.deps, multiRequest(h, ids, { includeOutput: true }));
			await flushAsync();
			for (const id of ids) h.settleWait(id, exitedWait(0));
			await flushAsync();
			expect(h.controls.peakCaptures).toBe(6);

			gate.resolve();
			const report = okReport(await pending);
			expect(resultsOf(report).map((r) => r.output)).toEqual(ids.map(() => "out"));
			expect(h.controls.peakCaptures).toBe(6);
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

			// One `rex block close` for every eligible pane, not one per pane.
			expect(h.closed).toEqual([[WORKER, CMD_A]]);
			expect(h.closedNotified).toEqual([[WORKER, CMD_A]]);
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
			expect(exits.closed).toEqual([[CMD_A, CMD_B]]);

			const ready = createFanInHarness([
				{ blockId: CMD_A, label: "api" },
				{ blockId: CMD_B, label: "web" },
			]);
			ready.listeningPorts[CMD_A] = [tcp(3000)];
			ready.listeningPorts[CMD_B] = [tcp(4000)];
			const readyReport = okReport(
				await runMultiPaneWait(
					ready.deps,
					multiRequest(ready, [CMD_A, CMD_B], { spec: { kind: "port" }, closeOn: "any_exit" }),
				),
			);
			expect(resultsOf(readyReport).map((r) => [r.outcome, r.closed])).toEqual([
				["port_ready", false],
				["port_ready", false],
			]);
			expect(ready.closed).toEqual([]);
			expect(ready.registry.get(CMD_A)?.ports).toEqual([tcp(3000)]);
		});

		test("a failing wait is reported for that pane without crashing the batch, and is counted as failed, not settled", async () => {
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
			expect(report.text).toContain("Waited on 2 panes (all): 1 settled, 1 failed.");
			expect(report.text).toContain("failed: rex exploded");
			expect(report.details).toMatchObject({
				returnWhen: "all",
				timedOut: false,
				settledCount: 1,
				failedCount: 1,
				timedOutCount: 0,
				totalCount: 2,
			});
			expect(h.closed).toEqual([[CMD_B]]);
		});

		test("the header counts settled, failed, and timed-out panes separately", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B, WORKER]));
			await flushAsync();
			h.settleWait(CMD_A, { ok: false, error: "rex exploded" });
			h.settleWait(CMD_B, exitedWait(0));
			await flushAsync();
			h.fireTimeouts();
			const report = okReport(await pending);

			expect(report.text).toContain("Waited on 3 panes (all): 1 settled, 1 failed, 1 timed out after 120s.");
			expect(report.details).toMatchObject({
				timedOut: true,
				settledCount: 1,
				failedCount: 1,
				timedOutCount: 1,
				totalCount: 3,
			});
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

		test("clean owned exits close in one batched call and every closed pane is announced once", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { closeOn: "clean" }));
			await flushAsync();
			h.settleWait(CMD_A, exitedWait(0));
			h.settleWait(CMD_B, exitedWait(0));
			const report = okReport(await pending);

			expect(h.closed).toEqual([[CMD_A, CMD_B]]);
			expect(h.closedNotified).toEqual([[CMD_A, CMD_B]]);
			expect(resultsOf(report)).toMatchObject([
				{ blockId: CMD_A, outcome: "exited", closed: true },
				{ blockId: CMD_B, outcome: "exited", closed: true },
			]);
			expect(h.registry.has(CMD_A)).toBe(false);
			expect(h.registry.has(CMD_B)).toBe(false);
			// Each pane is re-suppressed just for the close, so the watcher does not announce it as news.
			expect(h.suppressed.map((s) => s.blockId)).toEqual([CMD_A, CMD_B, CMD_A, CMD_B]);
			expect(h.released.slice(2)).toEqual([
				{ blockId: CMD_A, exitHandled: undefined },
				{ blockId: CMD_B, exitHandled: undefined },
			]);
		});

		test("when the batched close fails, each pane is retried alone and only a pane that still fails gets a warning", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			h.controls.closeError = (ids) => {
				if (ids.length > 1) return "block gone";
				return ids[0] === CMD_B ? "no such block" : undefined;
			};
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { closeOn: "clean" }));
			await flushAsync();
			h.settleWait(CMD_A, exitedWait(0));
			h.settleWait(CMD_B, exitedWait(0));
			const report = okReport(await pending);

			expect(h.closed).toEqual([[CMD_A, CMD_B], [CMD_A], [CMD_B]]);
			const [first, second] = resultsOf(report);
			expect(first).toMatchObject({ blockId: CMD_A, closed: true });
			expect(first).not.toHaveProperty("closeWarning");
			expect(second).toMatchObject({ blockId: CMD_B, closed: false });
			expect(second!.closeWarning).toBe("Could not auto-close pane (no such block); pane remains tracked.");
			expect(report.text.match(/warning:/g)).toHaveLength(1);
			expect(h.registry.has(CMD_A)).toBe(false);
			expect(h.registry.has(CMD_B)).toBe(true);
			expect(h.closedNotified).toEqual([[CMD_A]]);
		});

		test("a sinceLastRead pattern match records the cursor after the matched line even without includeOutput", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const lines = ["old", "Build complete", "after"];
			h.captureText[CMD_A] = `${lines.join("\n")}\n`;
			h.captureText[CMD_B] = "Build complete\n";
			h.registry.recordReadCursor(CMD_A, cursorOf("old\n"));
			const report = okReport(
				await runMultiPaneWait(
					h.deps,
					multiRequest(h, [CMD_A, CMD_B], { spec: patternCondition(compile("Build complete"), true) }),
				),
			);

			expect(resultsOf(report)).toMatchObject([
				{ blockId: CMD_A, outcome: "pattern_matched", cursor: "found" },
				{ blockId: CMD_B, outcome: "pattern_matched", cursor: "none" },
			]);
			expect(resultsOf(report)[0]).not.toHaveProperty("output");
			expect(h.registry.get(CMD_A)?.readCursor).toEqual(cursorFromLines(lines, false, 2));
			expect(h.registry.get(CMD_B)?.readCursor).toEqual(cursorOf("Build complete\n"));
			expect(report.text).toContain("note: the pane had no read cursor");
		});
	});

	describe("returnWhen any", () => {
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
				multiRequest(h, [WORKER, CMD_A, CMD_B], {
					returnWhen: "any",
					spec: { kind: "auto", stopOnBlocked: true },
					includeOutput: true,
				}),
			);
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "blocked"));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({
				returnWhen: "any",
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
			expect(h.registry.get(WORKER)?.readCursor).toEqual(cursorOf("needs approval\n"));
			expect(h.registry.get(CMD_A)?.readCursor).toBeUndefined();
		});

		test("a winning exit is recorded, auto-closes when clean, and is marked handled", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint" },
			]);
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [CMD_A, CMD_B], { returnWhen: "any", closeOn: "clean" }),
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
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A, CMD_B], { returnWhen: "any" }));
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
			const timedPending = runMultiPaneWait(timed.deps, multiRequest(timed, [CMD_A, CMD_B], { returnWhen: "any" }));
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
					multiRequest(h, [CMD_A, CMD_B], { returnWhen: "any", spec: { kind: "port" }, closeOn: "any_exit" }),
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
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, CMD_B], { returnWhen: "any" }));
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
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [WORKER, CMD_A], { returnWhen: "any" }));
			await flushAsync();
			h.emit(WORKER, statusEvent(WORKER, "working"));
			h.registry.recordProgramStatus(WORKER, { state: "working" }, 1, { suppressUnread: true });
			h.fireTimeouts();
			h.settleWait(CMD_A, { ok: true, outcome: "timed_out" });
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ returnWhen: "any", timedOut: true, settledCount: 0, totalCount: 2 });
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

		test("reports every pane that had already finished, winner first, instead of calling them pending", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: CMD_B, label: "lint", exited: 0 },
				{ blockId: WORKER2, label: "docs", exited: 3 },
			]);
			const report = okReport(
				await runMultiPaneWait(
					h.deps,
					multiRequest(h, [CMD_A, CMD_B, WORKER2], { returnWhen: "any", spec: { kind: "exit" } }),
				),
			);

			expect(report.details).toMatchObject({
				returnWhen: "any",
				timedOut: false,
				winnerBlockId: CMD_B,
				settledCount: 2,
				totalCount: 3,
			});
			expect(resultsOf(report)).toMatchObject([
				{ blockId: CMD_A, outcome: "pending", state: "running" },
				{ blockId: CMD_B, outcome: "exited", exitCode: 0, alreadyExited: true },
				{ blockId: WORKER2, outcome: "exited", exitCode: 3, alreadyExited: true },
			]);
			expect(report.text.indexOf("already exited with code 0")).toBeGreaterThan(-1);
			expect(report.text.indexOf("already exited with code 0")).toBeLessThan(
				report.text.indexOf("already exited with code 3"),
			);
			const remaining = report.text.split("Remaining panes:")[1] ?? "";
			expect(remaining).toContain("build [cmda01]");
			expect(remaining).not.toContain("lint");
			expect(remaining).not.toContain("docs");
		});

		test("an exit found by the start probe settles the wait, is recorded, and is marked handled", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "api" },
				{ blockId: CMD_B, label: "web" },
			]);
			h.processResults[CMD_B] = exitedProcess(4, "boom");
			const report = okReport(
				await runMultiPaneWait(
					h.deps,
					multiRequest(h, [CMD_A, CMD_B], { returnWhen: "any", spec: { kind: "port" } }),
				),
			);

			expect(report.details).toMatchObject({ winnerBlockId: CMD_B, settledCount: 1 });
			expect(resultsOf(report)[1]).toMatchObject({ outcome: "exited", exitCode: 4, alreadyExited: false });
			expect(h.registry.get(CMD_B)).toMatchObject({ state: "exited", lastExit: { exitCode: 4, error: "boom" } });
			expect(h.released[0]).toEqual({ blockId: CMD_B, exitHandled: true });
			expect(h.liveListeners()).toBe(0);
		});
	});

	describe("panes on remote hosts", () => {
		const HOST = "gpu-box";
		const SESSION = "session:01a2-remote1";
		const REMOTE_A = "block:01a2-rmta01";
		const REMOTE_B = "block:01a2-rmtb01";
		const OTHER = "block:01a2-othr01";
		const remote = { host: HOST, sessionId: SESSION } as const;

		function waitRequest(
			h: FanInHarness,
			blockId: string,
			condition: WaitCondition,
			extra: Partial<PaneWaitRequest> = {},
		): PaneWaitRequest {
			return {
				action: "wait",
				entry: h.entries(blockId)[0]!,
				condition,
				timeoutSeconds: TIMEOUT_SECONDS,
				closeOn: "never",
				includeOutput: false,
				maxLines: 50,
				timers: h.timers,
				...extra,
			};
		}

		const callsTo = (h: FanInHarness, method: RexCall["method"]): RexCall[] =>
			h.calls.filter((call) => call.method === method);

		test("an exit wait runs on the pane's own host and session and never resolves the local session", async () => {
			const h = createFanInHarness([{ blockId: REMOTE_A, label: "train", ...remote }]);
			h.captureText[REMOTE_A] = "epoch 3\n";
			const pending = runPaneWait(
				h.deps,
				waitRequest(h, REMOTE_A, { kind: "exit" }, { includeOutput: true, sessionId: "session:local" }),
			);
			await flushAsync();
			h.settleWait(REMOTE_A, exitedWait(0));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ outcome: "exited", exitCode: 0, output: "epoch 3" });
			expect(h.calls).toEqual([
				{ method: "waitBlock", blockId: REMOTE_A, sessionId: SESSION, server: HOST },
				{ method: "captureBlock", blockId: REMOTE_A, server: HOST },
			]);
			expect(h.sessionResolutions()).toBe(0);
		});

		test("a status wait probes through the host, subscribes with the pane's location, and exit-probes through the host", async () => {
			const h = createFanInHarness([{ blockId: REMOTE_A, label: "agent", workerMode: "interactive", ...remote }]);
			const pending = runPaneWait(h.deps, waitRequest(h, REMOTE_A, { kind: "status", stopOnBlocked: false }));
			await flushAsync();
			h.emit(REMOTE_A, statusEvent(REMOTE_A, "done"));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ outcome: "status_done" });
			expect(h.calls).toEqual([
				{ method: "queryBlockProgramStatus", blockId: REMOTE_A, sessionId: SESSION, server: HOST },
				{ method: "queryBlockProcess", blockId: REMOTE_A, server: HOST },
			]);
			expect(h.subscribeScopes).toEqual([{ blockId: REMOTE_A, scope: { host: HOST, sessionId: SESSION } }]);
			expect(h.sessionResolutions()).toBe(0);
		});

		test("a port wait probes ports and the process through the host", async () => {
			const h = createFanInHarness([{ blockId: REMOTE_A, label: "notebook", ...remote }]);
			h.listeningPorts[REMOTE_A] = [tcp(8888)];
			const report = okReport(await runPaneWait(h.deps, waitRequest(h, REMOTE_A, { kind: "port", port: 8888 })));

			expect(report.details).toMatchObject({ outcome: "port_ready", targetPort: 8888 });
			expect(h.calls).toEqual([
				{ method: "queryBlockPorts", blockId: REMOTE_A, server: HOST },
				{ method: "queryBlockProcess", blockId: REMOTE_A, server: HOST },
			]);
			expect(h.subscribeScopes).toEqual([{ blockId: REMOTE_A, scope: { host: HOST, sessionId: SESSION } }]);
		});

		test("a pattern wait captures through the host, also for a pane already known to have exited", async () => {
			const live = createFanInHarness([{ blockId: REMOTE_A, label: "train", ...remote }]);
			live.captureText[REMOTE_A] = "model ready\n";
			const report = okReport(
				await runPaneWait(live.deps, waitRequest(live, REMOTE_A, patternCondition(compile("ready")))),
			);
			expect(report.details).toMatchObject({ outcome: "pattern_matched", matchedLine: "model ready" });
			expect(live.calls).toEqual([
				{ method: "captureBlock", blockId: REMOTE_A, server: HOST },
				{ method: "queryBlockProcess", blockId: REMOTE_A, server: HOST },
			]);

			const gone = createFanInHarness([{ blockId: REMOTE_A, label: "train", exited: 1, ...remote }]);
			gone.captureText[REMOTE_A] = "model ready\n";
			okReport(await runPaneWait(gone.deps, waitRequest(gone, REMOTE_A, patternCondition(compile("ready")))));
			expect(gone.calls).toEqual([{ method: "captureBlock", blockId: REMOTE_A, server: HOST }]);
			expect(gone.sessionResolutions()).toBe(0);
		});

		test("a pattern wait's final capture after the pane exits also goes through the host", async () => {
			const h = createFanInHarness([{ blockId: REMOTE_A, label: "train", ...remote }]);
			h.captureText[REMOTE_A] = "booting\n";
			const pending = runPaneWait(h.deps, waitRequest(h, REMOTE_A, patternCondition(compile("never printed"))));
			await flushAsync();
			h.emit(REMOTE_A, { kind: "child_exited", blockId: REMOTE_A, exitCode: 3 });
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ outcome: "exited", exitCode: 3 });
			const captures = callsTo(h, "captureBlock");
			// The poll before the exit and the final capture after it.
			expect(captures).toHaveLength(2);
			expect(captures.every((call) => call.server === HOST)).toBe(true);
		});

		test("auto-closing a finished remote pane runs `rex block close` on its host", async () => {
			const h = createFanInHarness([{ blockId: REMOTE_A, label: "train", ...remote }]);
			const pending = runPaneWait(h.deps, waitRequest(h, REMOTE_A, { kind: "exit" }, { closeOn: "clean" }));
			await flushAsync();
			h.settleWait(REMOTE_A, exitedWait(0));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ outcome: "exited", closed: true });
			expect(callsTo(h, "closeBlocks")).toEqual([{ method: "closeBlocks", blockId: REMOTE_A, server: HOST }]);
			expect(h.registry.has(REMOTE_A)).toBe(false);
		});

		test("a local pane's waits carry no host scope and still use the local session", async () => {
			const h = createFanInHarness([{ blockId: CMD_A, label: "build" }]);
			h.captureText[CMD_A] = "built\n";
			const pending = runPaneWait(
				h.deps,
				waitRequest(h, CMD_A, { kind: "exit" }, { includeOutput: true, closeOn: "clean" }),
			);
			await flushAsync();
			h.settleWait(CMD_A, exitedWait(0));
			okReport(await pending);

			expect(h.calls.map((call) => call.method)).toEqual(["waitBlock", "captureBlock", "closeBlocks"]);
			expect(h.calls.every((call) => call.server === undefined)).toBe(true);
			expect(h.calls[0]).toMatchObject({ sessionId: "session:s1" });
			expect(h.sessionResolutions()).toBe(1);

			const status = createFanInHarness([{ blockId: WORKER, label: "agent", workerMode: "interactive" }]);
			const statusPending = runPaneWait(
				status.deps,
				waitRequest(status, WORKER, { kind: "status", stopOnBlocked: false }),
			);
			await flushAsync();
			status.emit(WORKER, statusEvent(WORKER, "done"));
			okReport(await statusPending);
			expect(status.subscribeScopes).toEqual([{ blockId: WORKER, scope: undefined }]);
		});

		test("exit and status waits on a remote pane without a recorded session fail clearly; other waits still run", async () => {
			const h = createFanInHarness([{ blockId: REMOTE_A, label: "train", host: HOST }]);
			for (const condition of [
				{ kind: "exit" },
				{ kind: "status", stopOnBlocked: false },
			] as const) {
				const report = await runPaneWait(h.deps, waitRequest(h, REMOTE_A, condition));
				if (report.ok) throw new Error(`${condition.kind} wait should have failed`);
				expect(report.error).toContain(HOST);
				expect(report.error).toContain("no recorded Rex session");
			}
			expect(h.calls).toEqual([]);
			expect(h.sessionResolutions()).toBe(0);

			h.listeningPorts[REMOTE_A] = [tcp(8888)];
			okReport(await runPaneWait(h.deps, waitRequest(h, REMOTE_A, { kind: "port" })));
			expect(callsTo(h, "queryBlockPorts")).toEqual([{ method: "queryBlockPorts", blockId: REMOTE_A, server: HOST }]);
		});

		test("a fan-in mixing local and remote panes waits on each pane's own server and session", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: REMOTE_A, label: "train", ...remote },
			]);
			h.captureText[CMD_A] = "local out\n";
			h.captureText[REMOTE_A] = "remote out\n";
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [CMD_A, REMOTE_A], { includeOutput: true }));
			await flushAsync();
			h.settleWait(REMOTE_A, exitedWait(0));
			h.settleWait(CMD_A, exitedWait(2));
			const report = okReport(await pending);

			expect(report.text).toContain("Waited on 2 panes (all): 2 settled.");
			expect(resultsOf(report)).toMatchObject([
				{ blockId: CMD_A, outcome: "exited", exitCode: 2, output: "local out" },
				{ blockId: REMOTE_A, outcome: "exited", exitCode: 0, output: "remote out" },
			]);
			expect(callsTo(h, "waitBlock")).toEqual([
				{ method: "waitBlock", blockId: CMD_A, sessionId: "session:s1", server: undefined },
				{ method: "waitBlock", blockId: REMOTE_A, sessionId: SESSION, server: HOST },
			]);
			const captures = callsTo(h, "captureBlock");
			expect(captures).toHaveLength(2);
			expect(captures).toContainEqual({ method: "captureBlock", blockId: CMD_A, server: undefined });
			expect(captures).toContainEqual({ method: "captureBlock", blockId: REMOTE_A, server: HOST });
			expect(h.sessionResolutions()).toBe(1);
		});

		test("a fan-in of remote panes only never resolves the local session, and mixes every wait kind", async () => {
			const h = createFanInHarness([
				{ blockId: REMOTE_A, label: "agent", workerMode: "interactive", ...remote },
				{ blockId: REMOTE_B, label: "train", ...remote },
				{ blockId: OTHER, label: "other", host: "other-box", sessionId: "session:o1" },
			]);
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [REMOTE_A, REMOTE_B, OTHER]));
			await flushAsync();
			h.emit(REMOTE_A, statusEvent(REMOTE_A, "done"));
			h.settleWait(REMOTE_B, exitedWait(0));
			h.settleWait(OTHER, exitedWait(1));
			const report = okReport(await pending);

			expect(resultsOf(report).map((r) => r.outcome)).toEqual(["status_done", "exited", "exited"]);
			expect(callsTo(h, "waitBlock")).toEqual([
				{ method: "waitBlock", blockId: REMOTE_B, sessionId: SESSION, server: HOST },
				{ method: "waitBlock", blockId: OTHER, sessionId: "session:o1", server: "other-box" },
			]);
			expect(callsTo(h, "queryBlockProgramStatus")).toEqual([
				{ method: "queryBlockProgramStatus", blockId: REMOTE_A, sessionId: SESSION, server: HOST },
			]);
			expect(h.sessionResolutions()).toBe(0);
		});

		test("auto-closing finished panes of several servers issues one close per server, each on its own host", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: REMOTE_A, label: "train-a", ...remote },
				{ blockId: REMOTE_B, label: "train-b", ...remote },
				{ blockId: OTHER, label: "other", host: "other-box", sessionId: "session:o1" },
			]);
			const ids = [CMD_A, REMOTE_A, REMOTE_B, OTHER];
			const pending = runMultiPaneWait(h.deps, multiRequest(h, ids, { closeOn: "clean" }));
			await flushAsync();
			for (const id of ids) h.settleWait(id, exitedWait(0));
			const report = okReport(await pending);

			expect(callsTo(h, "closeBlocks")).toEqual([
				{ method: "closeBlocks", blockId: CMD_A, server: undefined },
				{ method: "closeBlocks", blockId: `${REMOTE_A},${REMOTE_B}`, server: HOST },
				{ method: "closeBlocks", blockId: OTHER, server: "other-box" },
			]);
			expect(resultsOf(report).every((r) => r.closed === true)).toBe(true);
			expect(h.registry.list()).toEqual([]);
		});

		test("a failed close on one server leaves only that server's pane open and tracked", async () => {
			const h = createFanInHarness([
				{ blockId: CMD_A, label: "build" },
				{ blockId: REMOTE_A, label: "train-a", ...remote },
				{ blockId: REMOTE_B, label: "train-b", ...remote },
			]);
			h.controls.closeError = (closeIds) => (closeIds.includes(REMOTE_A) ? "host unreachable" : undefined);
			const ids = [CMD_A, REMOTE_A, REMOTE_B];
			const pending = runMultiPaneWait(h.deps, multiRequest(h, ids, { closeOn: "clean" }));
			await flushAsync();
			for (const id of ids) h.settleWait(id, exitedWait(0));
			const report = okReport(await pending);

			// The remote batch failed, so its panes were retried one by one; the local close was unaffected.
			expect(callsTo(h, "closeBlocks")).toEqual([
				{ method: "closeBlocks", blockId: CMD_A, server: undefined },
				{ method: "closeBlocks", blockId: `${REMOTE_A},${REMOTE_B}`, server: HOST },
				{ method: "closeBlocks", blockId: REMOTE_A, server: HOST },
				{ method: "closeBlocks", blockId: REMOTE_B, server: HOST },
			]);
			expect(resultsOf(report)).toMatchObject([
				{ blockId: CMD_A, closed: true },
				{ blockId: REMOTE_A, closed: false, closeWarning: "Could not auto-close pane (host unreachable); pane remains tracked." },
				{ blockId: REMOTE_B, closed: true },
			]);
			expect(h.registry.has(CMD_A)).toBe(false);
			expect(h.registry.has(REMOTE_A)).toBe(true);
			expect(h.registry.has(REMOTE_B)).toBe(false);
		});
	});

	describe("panes that share a block ID across hosts", () => {
		// Block IDs are only unique within one Rex server: a host's pane can carry the ID of a local pane, and a
		// wait must record, suppress, subscribe to and close exactly the pane it was started for.
		const HOST = "gpu-box";
		const SESSION = "session:01a2-remote1";
		const SHARED = "block:01a2-dup777";
		const local = { host: undefined } as const;
		const remote = { host: HOST } as const;

		type PaneTweaks = Partial<Pick<PaneSpec, "label" | "workerMode">>;

		function sharedPanes(localPane: PaneTweaks, remotePane: PaneTweaks): FanInHarness {
			return createFanInHarness([
				{ blockId: SHARED, label: "build", ...localPane },
				{ blockId: SHARED, label: "train", host: HOST, sessionId: SESSION, ...remotePane },
			]);
		}

		const closes = (h: FanInHarness): RexCall[] => h.calls.filter((call) => call.method === "closeBlocks");

		function singleWait(h: FanInHarness, entry: PaneEntry, extra: Partial<PaneWaitRequest> = {}): PaneWaitRequest {
			return {
				action: "wait",
				entry,
				condition: { kind: "exit" },
				timeoutSeconds: TIMEOUT_SECONDS,
				closeOn: "never",
				includeOutput: false,
				maxLines: 50,
				timers: h.timers,
				...extra,
			};
		}

		test("auto-closing finished panes closes, forgets and reports each pane by its own host, even when only one close fails", async () => {
			const h = sharedPanes({}, {});
			h.controls.closeError = (_ids, server) => (server === HOST ? "host unreachable" : undefined);
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [], { entries: h.registry.list(), closeOn: "clean" }),
			);
			await flushAsync();
			h.settleWait(SHARED, exitedWait(0));
			const report = okReport(await pending);

			expect(closes(h)).toEqual([
				{ method: "closeBlocks", blockId: SHARED, server: undefined },
				{ method: "closeBlocks", blockId: SHARED, server: HOST },
			]);
			const [localResult, remoteResult] = resultsOf(report);
			expect(localResult).toMatchObject({ blockId: SHARED, label: "build", closed: true });
			expect(localResult).not.toHaveProperty("closeWarning");
			expect(remoteResult).toMatchObject({
				blockId: SHARED,
				label: "train",
				closed: false,
				closeWarning: "Could not auto-close pane (host unreachable); pane remains tracked.",
			});
			expect(h.registry.has(SHARED, local)).toBe(false);
			expect(h.registry.has(SHARED, remote)).toBe(true);
			expect(h.closedNotified).toEqual([[SHARED]]);
		});

		test("each wait's event suppression and block subscription carry the host of its own pane", async () => {
			const h = sharedPanes({}, { workerMode: "interactive" });
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [], { entries: h.registry.list() }));
			await flushAsync();
			h.emit(SHARED, statusEvent(SHARED, "done"));
			h.settleWait(SHARED, exitedWait(0));
			okReport(await pending);

			expect(h.suppressed).toEqual([
				{ blockId: SHARED, options: undefined },
				{ blockId: SHARED, options: { muteStatus: true, keepBlockedNotifications: true, host: HOST } },
			]);
			expect(h.subscribeScopes).toEqual([{ blockId: SHARED, scope: { host: HOST, sessionId: SESSION } }]);
		});

		test("the close of a finished remote pane is covered by a suppression that names its host", async () => {
			const h = sharedPanes({}, {});
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [], { entries: h.registry.list(), closeOn: "clean" }),
			);
			await flushAsync();
			h.settleWait(SHARED, exitedWait(0));
			okReport(await pending);

			// The wait's own suppressions, then the one that keeps the watcher from announcing each pane's close.
			expect(h.suppressed).toEqual([
				{ blockId: SHARED, options: undefined },
				{ blockId: SHARED, options: { host: HOST } },
				{ blockId: SHARED, options: undefined },
				{ blockId: SHARED, options: { host: HOST } },
			]);
		});

		test("a status wait hands the watcher the status it probed, scoped to its own pane's host", async () => {
			const h = sharedPanes({ workerMode: "interactive" }, { workerMode: "interactive" });
			const pending = runMultiPaneWait(h.deps, multiRequest(h, [], { entries: h.registry.list() }));
			await flushAsync();
			h.emit(SHARED, statusEvent(SHARED, "done"));
			okReport(await pending);

			expect(h.probed).toEqual([
				{ blockId: SHARED, status: null, scope: { host: undefined } },
				{ blockId: SHARED, status: null, scope: { host: HOST } },
			]);
		});

		test("a port wait on a remote pane without a recorded session still subscribes on its host", async () => {
			const h = createFanInHarness([
				{ blockId: SHARED, label: "build" },
				{ blockId: SHARED, label: "train", host: HOST },
			]);
			h.listeningPorts[SHARED] = [tcp(8888)];
			okReport(await runPaneWait(h.deps, singleWait(h, h.registry.get(SHARED, remote)!, { condition: { kind: "port" } })));

			expect(h.subscribeScopes).toEqual([{ blockId: SHARED, scope: { host: HOST } }]);
		});

		test("a pane still pending is summarized from the registry entry of its own host", async () => {
			const h = sharedPanes({}, { label: "agent", workerMode: "interactive" });
			h.registry.recordPorts(SHARED, [tcp(8888)], remote);
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [], { entries: h.registry.list(), returnWhen: "any" }),
			);
			await flushAsync();
			// The local exit wait settles first; the remote agent is still going.
			h.settleWait(SHARED, exitedWait(0));
			const report = okReport(await pending);

			expect(report.text).toContain("Remaining panes:");
			expect(report.text).toContain("agent [dup777]");
			expect(report.text).toContain("host=gpu-box");
			expect(resultsOf(report)).toMatchObject([
				{ label: "build", outcome: "exited" },
				{ label: "agent", outcome: "pending", state: "running", ports: [{ port: 8888 }] },
			]);
		});

		test("a single wait records its exit and read cursor on the pane of its own host", async () => {
			const h = sharedPanes({}, {});
			h.captureText[SHARED] = "epoch 3\n";
			const pending = runPaneWait(
				h.deps,
				singleWait(h, h.registry.get(SHARED, remote)!, { includeOutput: true }),
			);
			await flushAsync();
			h.settleWait(SHARED, exitedWait(0));
			okReport(await pending);

			expect(h.registry.get(SHARED, remote)).toMatchObject({
				state: "exited",
				lastExit: { exitCode: 0 },
				readCursor: cursorOf("epoch 3\n"),
			});
			const untouched = h.registry.get(SHARED, local)!;
			expect(untouched.state).toBe("running");
			expect(untouched.readCursor).toBeUndefined();
		});

		test("auto-closing a finished remote pane leaves the local pane with the same ID tracked and unreported", async () => {
			const h = sharedPanes({}, {});
			const pending = runPaneWait(h.deps, singleWait(h, h.registry.get(SHARED, remote)!, { closeOn: "clean" }));
			await flushAsync();
			h.settleWait(SHARED, exitedWait(0));
			const report = okReport(await pending);

			expect(report.details).toMatchObject({ closed: true });
			expect(closes(h)).toEqual([{ method: "closeBlocks", blockId: SHARED, server: HOST }]);
			expect(h.registry.has(SHARED, remote)).toBe(false);
			expect(h.registry.has(SHARED, local)).toBe(true);
			expect(h.closedNotified).toEqual([]);
		});
	});

	test("an outer abort unwinds every target in both modes and releases all suppressions and listeners", async () => {
		for (const returnWhen of ["all", "any"] as const) {
			const h = createFanInHarness([
				{ blockId: WORKER, label: "agent", workerMode: "interactive" },
				{ blockId: CMD_A, label: "build" },
			]);
			const controller = new AbortController();
			const pending = runMultiPaneWait(
				h.deps,
				multiRequest(h, [WORKER, CMD_A], { returnWhen, signal: controller.signal, includeOutput: true }),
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
			multiRequest(h, [CMD_A], { returnWhen: "any", signal: controller.signal }),
		);
		expect(report).toEqual({ ok: false, error: "rex_pane wait aborted." });
		expect(h.suppressed.length).toBe(h.released.length);
	});
});

describe("panes closed on different Rex hosts", () => {
	// Block IDs are only unique within one Rex server: a pane closed on a remote host can share its ID with a
	// block of this session, so only local closes may prune the sibling topology.
	const SHARED = "block:01a2-dup777";
	const LOCAL = "block:01a2-loc001";

	function setup() {
		const registry = createPaneRegistry("block:self");
		registry.addOwned({
			blockId: SHARED,
			label: "train",
			placement: "window",
			host: "gpu-box",
			sessionId: "session:r1",
			createdAt: 1,
		});
		registry.addOwned({ blockId: LOCAL, label: "dev", placement: "split-right", createdAt: 2 });
		const notified: string[][] = [];
		const closeCalls: Array<{ ids: readonly string[]; server: string | undefined }> = [];
		let changed = 0;
		const rex = {
			closeBlocks: async (
				ids: readonly string[],
				_signal?: AbortSignal,
				_timeoutMs?: number,
				scope?: { server?: string },
			) => {
				closeCalls.push({ ids: [...ids], server: scope?.server });
				return { ok: true };
			},
		} as unknown as PaneWaitDeps["rex"];
		const deps = {
			rex,
			registry,
			onBlocksClosed: (blockIds: readonly string[]) => void notified.push([...blockIds]),
			onRegistryChanged: () => void changed++,
		};
		return { registry, notified, closeCalls, deps, changed: () => changed };
	}

	test("a pane that closed during a wait is reported for sibling pruning only when it is local", () => {
		const h = setup();
		applyWaitResult(h.deps, SHARED, { outcome: "closed" }, () => 1);
		applyWaitResult(h.deps, LOCAL, { outcome: "closed" }, () => 1);

		expect(h.registry.list()).toEqual([]);
		expect(h.notified).toEqual([[LOCAL]]);
		expect(h.changed()).toBe(2);
	});

	test("auto-closing panes on several hosts reports only the local ones for sibling pruning", async () => {
		const h = setup();
		const warnings = await closeOwnedPanes(h.deps, h.registry.list(), "pane");

		expect([...warnings]).toEqual([]);
		expect(h.closeCalls).toEqual([
			{ ids: [SHARED], server: "gpu-box" },
			{ ids: [LOCAL], server: undefined },
		]);
		expect(h.registry.list()).toEqual([]);
		expect(h.notified).toEqual([[LOCAL]]);
		expect(h.changed()).toBe(2);
	});
});

describe("wait results for panes that share a block ID across hosts", () => {
	const HOST = "gpu-box";
	const SHARED = "block:01a2-dup777";
	const local = { host: undefined } as const;
	const remote = { host: HOST } as const;

	function setup(options: { readonly failHost?: string } = {}) {
		const registry = createPaneRegistry("block:self");
		registry.addOwned({ blockId: SHARED, label: "dev", placement: "split-right", createdAt: 1 });
		registry.addOwned({
			blockId: SHARED,
			label: "train",
			placement: "window",
			host: HOST,
			sessionId: "session:r1",
			createdAt: 2,
		});
		const notified: string[][] = [];
		let changed = 0;
		const rex = {
			closeBlocks: async (
				_ids: readonly string[],
				_signal?: AbortSignal,
				_timeoutMs?: number,
				scope?: { server?: string },
			) =>
				scope?.server !== undefined && scope.server === options.failHost
					? { ok: false, error: "host unreachable" }
					: { ok: true },
		} as unknown as PaneWaitDeps["rex"];
		const deps = {
			rex,
			registry,
			onBlocksClosed: (blockIds: readonly string[]) => void notified.push([...blockIds]),
			onRegistryChanged: () => void changed++,
		};
		return { registry, notified, deps, changed: () => changed };
	}

	test("applyWaitResult records every outcome on the pane of the host it names", () => {
		const h = setup();
		applyWaitResult(h.deps, SHARED, { outcome: "port_ready", ports: [tcp(8888)] }, () => 5, remote);
		applyWaitResult(h.deps, SHARED, { outcome: "status_blocked", status: { state: "blocked" } }, () => 6, local);
		applyWaitResult(h.deps, SHARED, { outcome: "exited", exitCode: 2, error: "boom" }, () => 7, remote);

		expect(h.registry.get(SHARED, remote)).toMatchObject({
			ports: [tcp(8888)],
			state: "exited",
			lastExit: { exitCode: 2, error: "boom", at: 7 },
		});
		expect(h.registry.get(SHARED, local)).toMatchObject({
			ports: [],
			state: "running",
			programStatus: { state: "blocked" },
		});

		const matched = {
			outcome: "pattern_matched",
			pattern: "ok",
			ignoreCase: false,
			matchedLine: "ok",
			exitedAfterMatch: { exitCode: 0 },
		} as const;
		applyWaitResult(h.deps, SHARED, matched, () => 8, local);
		expect(h.registry.get(SHARED, local)).toMatchObject({ state: "exited", lastExit: { exitCode: 0, at: 8 } });
		expect(h.registry.get(SHARED, remote)).toMatchObject({ lastExit: { exitCode: 2, at: 7 } });
	});

	test("a closed outcome forgets only the pane of the host it names, and only a local close is reported for sibling pruning", () => {
		const h = setup();
		applyWaitResult(h.deps, SHARED, { outcome: "closed" }, () => 1, remote);
		expect(h.registry.has(SHARED, remote)).toBe(false);
		expect(h.registry.has(SHARED, local)).toBe(true);
		expect(h.notified).toEqual([]);

		applyWaitResult(h.deps, SHARED, { outcome: "closed" }, () => 2, local);
		expect(h.registry.list()).toEqual([]);
		expect(h.notified).toEqual([[SHARED]]);
		expect(h.changed()).toBe(2);
	});

	test("recordMatchCursor moves the read cursor of the pane of the host it names", () => {
		const h = setup();
		const readCursor = cursorOf("a\nb\n");
		const matched = { outcome: "pattern_matched", pattern: "b", ignoreCase: false, matchedLine: "b", readCursor } as const;
		recordMatchCursor(h.deps, SHARED, matched, remote);
		expect(h.registry.get(SHARED, remote)?.readCursor).toEqual(readCursor);
		expect(h.registry.get(SHARED, local)?.readCursor).toBeUndefined();
	});

	test("closeOwnedPanes forgets only the panes that closed and keys each warning by pane", async () => {
		const h = setup({ failHost: HOST });
		const warnings = await closeOwnedPanes(h.deps, h.registry.list(), "pane");

		expect([...warnings.keys()]).toEqual([paneKey(SHARED, HOST)]);
		expect(warnings.get(paneKey(SHARED, HOST))).toBe(
			"Could not auto-close pane (host unreachable); pane remains tracked.",
		);
		expect(h.registry.has(SHARED, local)).toBe(false);
		expect(h.registry.has(SHARED, remote)).toBe(true);
		expect(h.notified).toEqual([[SHARED]]);
	});
});
