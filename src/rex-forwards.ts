import { isIP } from "node:net";
import { isValidRexBlock, isValidRexHost, sameRexHost, type RexClient, type RexEventStreamHandle } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";
import { clearUnrefTimer, setUnrefTimer } from "./timers.ts";

/** How long `forward open` may run silently before it counts as listening (some builds print no line). */
export const FORWARD_OPEN_STARTUP_MS = 3000;
/** How long `forward new` must survive to be considered established (syntax and bind errors exit at once). */
export const FORWARD_TUNNEL_SETTLE_MS = 400;

const MAX_ARG_CHARS = 2048;
const MAX_TARGET_DISPLAY_CHARS = 200;
const MAX_ERROR_CHARS = 300;
const URL_RE = /https?:\/\/[^\s"'<>]+/;
/** Punctuation that prose puts after a URL. */
const TRAILING_URL_PUNCT_RE = /[.,;:!?)\]}]+$/;
/** The same for a URL with an IPv6 literal, whose host ends in a `]` that belongs to the URL. */
const TRAILING_IPV6_URL_PUNCT_RE = /[.,;:!?)}]+$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
/** Addresses that mean every interface, including the IPv4-mapped spellings of the IPv4 wildcard. */
const WILDCARD_ADDRESS_RE = /^(?:|\*|0\.0\.0\.0|[0:]+|(?:::|(?:0{1,4}:){5})ffff:(?:0\.0\.0\.0|0{1,4}:0{1,4}))$/i;

export interface ManagedForward {
	readonly id: string;
	readonly kind: "open" | "tunnel";
	readonly host?: string;
	/** The session the forward lives in, as the server reports it; the one the caller named when the server did not say. */
	readonly sessionId?: string;
	/** The session as the caller named it (a label, say), kept when it differs from the server's `sessionId`. */
	readonly sessionLabel?: string;
	/** The first of `serverForwardIds`. */
	readonly serverForwardId?: string;
	/** Server-side forwards this process created, one per `-L`/`-R` spec of a tunnel; killing the process leaves them behind. */
	readonly serverForwardIds: readonly string[];
	readonly target: string;
	readonly url?: string;
	readonly paneBlockId?: string;
	readonly createdAt: number;
}

export interface StartForwardOpenOptions {
	readonly host?: string;
	readonly sessionId?: string;
	readonly target: string;
	readonly bind?: string;
	readonly port?: number;
	readonly urlOnly?: boolean;
	readonly paneBlockId?: string;
}

export interface StartForwardTunnelOptions {
	readonly host?: string;
	readonly sessionId?: string;
	readonly local?: readonly string[];
	readonly remote?: readonly string[];
}

export type ForwardStartResult =
	| { readonly ok: true; readonly forward: ManagedForward }
	| { readonly ok: false; readonly error: string };

export type ForwardCloseResult =
	| { readonly ok: true; readonly closed: ManagedForward; readonly warning?: string }
	| { readonly ok: false; readonly error: string };

export interface ForwardCloseAllResult {
	readonly closedCount: number;
	readonly warnings: readonly string[];
}

export interface ForwardManagerDeps {
	readonly rex: Pick<RexClient, "spawnForward" | "listForwards" | "closeForwards">;
	readonly notify?: (message: string, level: "info" | "warning" | "error") => void;
	readonly onStateChanged?: () => void;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

export interface ForwardManager {
	/** Runs `rex forward open` in the background and registers it once it is listening. */
	startOpen(opts: StartForwardOpenOptions, signal?: AbortSignal): Promise<ForwardStartResult>;
	/** Runs `rex forward new -L/-R ...` in the background and registers it once it survives the settle window. */
	startTunnel(opts: StartForwardTunnelOptions, signal?: AbortSignal): Promise<ForwardStartResult>;
	list(): readonly ManagedForward[];
	/** Closes by managed id or by any of the forward's server-side forward ids. */
	close(id: string, signal?: AbortSignal): Promise<ForwardCloseResult>;
	/** Closes every managed forward and aborts forwards that are still starting. */
	closeAll(signal?: AbortSignal): Promise<ForwardCloseAllResult>;
}

type RunPhase = "starting" | "running" | "closing" | "done";

interface ForwardRun {
	readonly handle: RexEventStreamHandle;
	phase: RunPhase;
	/** First exit report, kept so a close during the post-startup window is never missed. */
	exit?: string;
	onUnexpectedExit?: (exit: string) => void;
}

interface ForwardRecord {
	readonly forward: ManagedForward;
	readonly run: ForwardRun;
}

type StartupOutcome =
	| { readonly kind: "ready"; readonly url?: string }
	| { readonly kind: "exited"; readonly error: string }
	| { readonly kind: "aborted" };

interface LaunchSpec {
	readonly label: string;
	readonly args: readonly string[];
	readonly host?: string;
	readonly startupMs: number;
	readonly detectUrl: boolean;
	/** Upper bound on how many new server forwards this process may have created. */
	readonly maxServerForwards: number;
	readonly listScope: { readonly server?: string };
}

/** A server forward a start created, with the session the server reports it in. */
interface ServerForwardRef {
	readonly id: string;
	readonly sessionId?: string;
}

/** The server's forwards by ID, each with the session it reports. */
type ServerForwardSnapshot = ReadonlyMap<string, string | undefined>;

type LaunchResult =
	| {
			readonly ok: true;
			readonly run: ForwardRun;
			readonly url?: string;
			readonly serverForwards: readonly ServerForwardRef[];
	  }
	| { readonly ok: false; readonly error: string };

function extractUrl(line: string): string | undefined {
	const match = URL_RE.exec(line);
	if (!match) return undefined;
	const trailing = match[0].includes("[") ? TRAILING_IPV6_URL_PUNCT_RE : TRAILING_URL_PUNCT_RE;
	const candidate = match[0].replace(trailing, "");
	try {
		new URL(candidate);
	} catch {
		return undefined;
	}
	return sanitizeSingleLine(candidate, MAX_ARG_CHARS);
}

function describeExit(label: string, code: number | null, error: string | undefined): string {
	const detail = error === undefined ? "" : sanitizeSingleLine(error, MAX_ERROR_CHARS);
	if (detail.length > 0) return detail;
	return code !== null ? `${label} exited with code ${code}` : `${label} exited immediately`;
}

function isSafeArg(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= MAX_ARG_CHARS &&
		!value.startsWith("-") &&
		!CONTROL_CHARS_RE.test(value)
	);
}

function validateScope(host: string | undefined, sessionId: string | undefined): string | undefined {
	if (host !== undefined && !isValidRexHost(host)) return "invalid_rex_host";
	if (sessionId !== undefined && !isValidRexBlock(sessionId)) return "invalid_rex_session";
	return undefined;
}

/**
 * The host for the URL of a forward to a listener bound to `address`, as Rex reports it: the address
 * itself (an IPv6 one in brackets, without its zone), or loopback for a wildcard or anything that is
 * not an IP address.
 */
export function forwardTargetHost(address: string): string {
	const host = address.trim().replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
	if (WILDCARD_ADDRESS_RE.test(host)) return "127.0.0.1";
	const family = isIP(host);
	if (family === 6) return `[${host}]`;
	return family === 4 ? host : "127.0.0.1";
}

export function createForwardManager(deps: ForwardManagerDeps): ForwardManager {
	const { rex } = deps;
	const nowMs = deps.nowMs ?? Date.now;
	const setTimer = deps.setTimer ?? setUnrefTimer;
	const clearTimer = deps.clearTimer ?? clearUnrefTimer;
	const records = new Map<string, ForwardRecord>();
	const pendingStarts = new Set<AbortController>();
	let nextId = 1;
	/** Starts run one at a time so a before/after `listForwards` diff can only see this start's forwards. */
	let startQueue: Promise<unknown> = Promise.resolve();

	const serverIdsOnHost = (host: string | undefined): Set<string> => {
		const ids = new Set<string>();
		for (const { forward } of records.values()) {
			if (sameRexHost(forward.host, host)) for (const id of forward.serverForwardIds) ids.add(id);
		}
		return ids;
	};

	const snapshotServerForwards = async (
		scope: { readonly server?: string },
		signal: AbortSignal | undefined,
	): Promise<ServerForwardSnapshot | undefined> => {
		const res = await rex.listForwards({ ...scope, all: true }, signal);
		return res.ok ? new Map(res.forwards.map((f) => [f.id, f.sessionId] as const)) : undefined;
	};

	/** Server forwards a start created: new since `baseline`, not owned by a registered forward, within the spec's bound. */
	const newServerForwards = (
		spec: LaunchSpec,
		baseline: ServerForwardSnapshot,
		after: ServerForwardSnapshot,
	): ServerForwardRef[] => {
		const claimed = serverIdsOnHost(spec.host);
		const created = [...after].filter(([id]) => !baseline.has(id) && !claimed.has(id));
		return created.length > 0 && created.length <= spec.maxServerForwards
			? created.map(([id, sessionId]) => ({ id, ...(sessionId !== undefined ? { sessionId } : {}) }))
			: [];
	};

	/**
	 * The `closeAll` signal that bounds each pending start's teardown, set by the call that aborts it. A start
	 * aborted any other way is torn down without a signal: its own is already aborted.
	 */
	const teardownSignals = new Map<AbortController, AbortSignal | undefined>();

	/** Kills an aborted or dead start's process and closes any server forward it already created. */
	const abandonStart = async (
		spec: LaunchSpec,
		run: ForwardRun,
		baseline: ServerForwardSnapshot | undefined,
		known: ServerForwardSnapshot | undefined,
		teardown: () => AbortSignal | undefined,
	): Promise<void> => {
		run.phase = "done";
		run.handle.kill();
		if (baseline === undefined) return;
		const after = known ?? (await snapshotServerForwards(spec.listScope, teardown()));
		if (after === undefined) return;
		const ids = newServerForwards(spec, baseline, after).map((forward) => forward.id);
		if (ids.length === 0) return;
		await rex.closeForwards({ ...(spec.host !== undefined ? { server: spec.host } : {}), ids }, teardown());
	};

	const launch = async (
		spec: LaunchSpec,
		signal: AbortSignal,
		teardown: () => AbortSignal | undefined,
	): Promise<LaunchResult> => {
		if (signal.aborted) return { ok: false, error: "aborted" };
		const baseline = await snapshotServerForwards(spec.listScope, signal);
		if (signal.aborted) return { ok: false, error: "aborted" };

		const spawned = rex.spawnForward(spec.args, spec.host !== undefined ? { server: spec.host } : undefined);
		if (!spawned.ok) return { ok: false, error: sanitizeSingleLine(spawned.error, MAX_ERROR_CHARS) };

		const run: ForwardRun = { handle: spawned.handle, phase: "starting" };
		const { promise: startup, resolve: settle } = Promise.withResolvers<StartupOutcome>();
		run.handle.onLine((line) => {
			if (run.phase !== "starting" || !spec.detectUrl) return;
			const url = extractUrl(line);
			if (url !== undefined) settle({ kind: "ready", url });
		});
		run.handle.onClose((code, error) => {
			const exit = describeExit(spec.label, code, error);
			run.exit ??= exit;
			if (run.phase === "starting") settle({ kind: "exited", error: exit });
			else if (run.phase === "running") run.onUnexpectedExit?.(exit);
		});

		const onAbort = (): void => settle({ kind: "aborted" });
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		const timer = setTimer(() => settle({ kind: "ready" }), spec.startupMs);
		const outcome = await startup;
		clearTimer(timer);
		signal.removeEventListener("abort", onAbort);

		if (outcome.kind === "exited") {
			run.phase = "done";
			return { ok: false, error: outcome.error };
		}
		if (outcome.kind === "aborted") {
			await abandonStart(spec, run, baseline, undefined, teardown);
			return { ok: false, error: "aborted" };
		}
		run.phase = "running";
		if (run.exit !== undefined) {
			// The process died as startup settled; a server forward it created would be orphaned unless closed here.
			await abandonStart(spec, run, baseline, undefined, teardown);
			return { ok: false, error: run.exit };
		}

		let serverForwards: readonly ServerForwardRef[] = [];
		let after: ServerForwardSnapshot | undefined;
		if (baseline !== undefined) {
			after = await snapshotServerForwards(spec.listScope, signal);
			if (after !== undefined) serverForwards = newServerForwards(spec, baseline, after);
		}
		if (signal.aborted) {
			await abandonStart(spec, run, baseline, after, teardown);
			return { ok: false, error: "aborted" };
		}
		if (run.exit !== undefined) {
			await abandonStart(spec, run, baseline, after, teardown);
			return { ok: false, error: run.exit };
		}
		return { ok: true, run, ...(outcome.url !== undefined ? { url: outcome.url } : {}), serverForwards };
	};

	const register = (
		launched: Extract<LaunchResult, { ok: true }>,
		fields: Omit<
			ManagedForward,
			"id" | "createdAt" | "sessionId" | "sessionLabel" | "serverForwardId" | "serverForwardIds"
		>,
		requestedSession: string | undefined,
	): ManagedForward => {
		const id = `fwd-${nextId++}`;
		const serverForwardIds = launched.serverForwards.map((serverForward) => serverForward.id);
		// The server's session ID is canonical, so a session-scoped close finds the forward whether the caller
		// named its session by ID or by label, or named none; the caller's own name stays as `sessionLabel`.
		const sessionId =
			launched.serverForwards.find((serverForward) => serverForward.sessionId !== undefined)?.sessionId ??
			requestedSession;
		const forward: ManagedForward = {
			id,
			...fields,
			...(sessionId !== undefined ? { sessionId } : {}),
			...(requestedSession !== undefined && requestedSession !== sessionId ? { sessionLabel: requestedSession } : {}),
			...(serverForwardIds[0] !== undefined ? { serverForwardId: serverForwardIds[0] } : {}),
			serverForwardIds,
			createdAt: nowMs(),
		};
		records.set(id, { forward, run: launched.run });
		launched.run.onUnexpectedExit = (exit) => {
			if (launched.run.phase !== "running" || records.get(id)?.run !== launched.run) return;
			launched.run.phase = "done";
			records.delete(id);
			deps.onStateChanged?.();
			deps.notify?.(`Port forward ${id} (${forward.target}) stopped unexpectedly: ${exit}`, "warning");
		};
		deps.onStateChanged?.();
		return forward;
	};

	const enqueueStart = <T>(
		external: AbortSignal | undefined,
		body: (signal: AbortSignal, teardown: () => AbortSignal | undefined) => Promise<T>,
	): Promise<T> => {
		const controller = new AbortController();
		pendingStarts.add(controller);
		const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
		const teardown = (): AbortSignal | undefined => teardownSignals.get(controller);
		const result = startQueue.then(() => body(signal, teardown));
		startQueue = result.catch(() => {});
		return result.finally(() => {
			pendingStarts.delete(controller);
			teardownSignals.delete(controller);
		});
	};

	const closeRecord = async (rec: ForwardRecord, signal?: AbortSignal): Promise<ForwardCloseResult> => {
		const { forward } = rec;
		rec.run.phase = "closing";
		records.delete(forward.id);
		rec.run.handle.kill();
		deps.onStateChanged?.();
		if (forward.serverForwardIds.length === 0) return { ok: true, closed: forward };
		const res = await rex.closeForwards(
			{
				...(forward.host !== undefined ? { server: forward.host } : {}),
				ids: forward.serverForwardIds,
			},
			signal,
		);
		if (res.ok) return { ok: true, closed: forward };
		return {
			ok: true,
			closed: forward,
			warning: `Server forward cleanup failed: ${sanitizeSingleLine(res.error, MAX_ERROR_CHARS)}`,
		};
	};

	return {
		startOpen(opts, signal) {
			const scopeError = validateScope(opts.host, opts.sessionId);
			if (scopeError) return Promise.resolve({ ok: false, error: scopeError });
			if (!isSafeArg(opts.target)) return Promise.resolve({ ok: false, error: "invalid_forward_target" });
			if (opts.bind !== undefined && !isSafeArg(opts.bind)) {
				return Promise.resolve({ ok: false, error: "invalid_forward_bind" });
			}
			if (opts.paneBlockId !== undefined && !isValidRexBlock(opts.paneBlockId)) {
				return Promise.resolve({ ok: false, error: "invalid_pane_block" });
			}
			if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535)) {
				return Promise.resolve({ ok: false, error: "invalid_forward_port" });
			}
			const args = [
				"open",
				...(opts.sessionId !== undefined ? ["-s", opts.sessionId] : []),
				...(opts.bind !== undefined ? ["-b", opts.bind] : []),
				...(opts.port !== undefined ? ["-p", String(opts.port)] : []),
				...(opts.urlOnly === true ? ["--url-only"] : []),
				"--",
				opts.target,
			];
			return enqueueStart(signal, async (startSignal, teardown): Promise<ForwardStartResult> => {
				const launched = await launch(
					{
						label: "rex forward open",
						args,
						...(opts.host !== undefined ? { host: opts.host } : {}),
						startupMs: FORWARD_OPEN_STARTUP_MS,
						detectUrl: true,
						maxServerForwards: 1,
						listScope: opts.host !== undefined ? { server: opts.host } : {},
					},
					startSignal,
					teardown,
				);
				if (!launched.ok) return launched;
				const forward = register(
					launched,
					{
						kind: "open",
						...(opts.host !== undefined ? { host: opts.host } : {}),
						target: sanitizeSingleLine(opts.target, MAX_TARGET_DISPLAY_CHARS),
						...(launched.url !== undefined ? { url: launched.url } : {}),
						...(opts.paneBlockId !== undefined ? { paneBlockId: opts.paneBlockId } : {}),
					},
					opts.sessionId,
				);
				return { ok: true, forward };
			});
		},

		startTunnel(opts, signal) {
			const scopeError = validateScope(opts.host, opts.sessionId);
			if (scopeError) return Promise.resolve({ ok: false, error: scopeError });
			const local = opts.local ?? [];
			const remote = opts.remote ?? [];
			if (local.length + remote.length === 0) return Promise.resolve({ ok: false, error: "forward_spec_required" });
			if (![...local, ...remote].every(isSafeArg)) {
				return Promise.resolve({ ok: false, error: "invalid_forward_spec" });
			}
			const args = [
				"new",
				...(opts.sessionId !== undefined ? ["-s", opts.sessionId] : []),
				...local.flatMap((spec) => ["-L", spec]),
				...remote.flatMap((spec) => ["-R", spec]),
			];
			const target = sanitizeSingleLine(
				[...local.map((s) => `-L ${s}`), ...remote.map((s) => `-R ${s}`)].join(" "),
				MAX_TARGET_DISPLAY_CHARS,
			);
			return enqueueStart(signal, async (startSignal, teardown): Promise<ForwardStartResult> => {
				const launched = await launch(
					{
						label: "rex forward new",
						args,
						...(opts.host !== undefined ? { host: opts.host } : {}),
						startupMs: FORWARD_TUNNEL_SETTLE_MS,
						detectUrl: false,
						maxServerForwards: local.length + remote.length,
						listScope: opts.host !== undefined ? { server: opts.host } : {},
					},
					startSignal,
					teardown,
				);
				if (!launched.ok) return launched;
				const forward = register(
					launched,
					{
						kind: "tunnel",
						...(opts.host !== undefined ? { host: opts.host } : {}),
						target,
					},
					opts.sessionId,
				);
				return { ok: true, forward };
			});
		},

		list() {
			return [...records.values()].map((rec) => rec.forward);
		},

		async close(id, signal) {
			const rec =
				records.get(id) ??
				[...records.values()].find((candidate) => candidate.forward.serverForwardIds.includes(id));
			if (!rec) return { ok: false, error: `unknown managed forward: ${sanitizeSingleLine(id, 80)}` };
			return closeRecord(rec, signal);
		},

		async closeAll(signal) {
			// A start is torn down under the signal of the call that aborts it. One an overlapping call already
			// aborted keeps that call's signal, so concurrent calls never swap each other's.
			for (const controller of pendingStarts) {
				if (controller.signal.aborted) continue;
				teardownSignals.set(controller, signal);
				controller.abort();
			}
			// Only the starts in flight now: a start enqueued later is not this call's to wait for.
			const inFlightQueue = startQueue;
			const recs = [...records.values()];
			const [results] = await Promise.all([
				Promise.all(recs.map((rec) => closeRecord(rec, signal))),
				inFlightQueue,
			]);
			const warnings: string[] = [];
			for (const res of results) {
				if (res.ok && res.warning) warnings.push(`${res.closed.id}: ${res.warning}`);
			}
			return { closedCount: recs.length, warnings };
		},
	};
}

export function formatManagedForwardSummary(fwd: ManagedForward, indent = ""): string {
	const parts = [`${sanitizeSingleLine(fwd.id, 40)} [${fwd.kind}] ${sanitizeSingleLine(fwd.target, MAX_TARGET_DISPLAY_CHARS)}`];
	if (fwd.url !== undefined) parts[0] += ` -> ${sanitizeSingleLine(fwd.url, MAX_TARGET_DISPLAY_CHARS)}`;
	const details: string[] = [];
	if (fwd.host !== undefined) details.push(`host: ${sanitizeSingleLine(fwd.host, 128)}`);
	if (fwd.sessionId !== undefined) details.push(`session: ${sanitizeSingleLine(fwd.sessionId, 128)}`);
	if (fwd.serverForwardIds.length > 0) {
		const label = fwd.serverForwardIds.length > 1 ? "server ids" : "server id";
		details.push(`${label}: ${fwd.serverForwardIds.map((id) => sanitizeSingleLine(id, 128)).join(", ")}`);
	}
	if (fwd.paneBlockId !== undefined) details.push(`pane: ${sanitizeSingleLine(fwd.paneBlockId, 128)}`);
	if (details.length > 0) parts.push(`(${details.join(", ")})`);
	return `${indent}${parts.join(" ")}`;
}
