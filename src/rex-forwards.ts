import { isValidRexBlock, isValidRexHost, type RexClient, type RexEventStreamHandle } from "./rex.ts";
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
const TRAILING_URL_PUNCT_RE = /[.,;:!?)\]}]+$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;

export interface ManagedForward {
	readonly id: string;
	readonly kind: "open" | "tunnel";
	readonly host?: string;
	readonly sessionId?: string;
	readonly serverForwardId?: string;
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
	/** Closes by managed id or by the server-side forward id. */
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
	/** Server-side forward block ids this process created; killing the process leaves them behind. */
	readonly serverIds: readonly string[];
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

type LaunchResult =
	| { readonly ok: true; readonly run: ForwardRun; readonly url?: string; readonly serverIds: readonly string[] }
	| { readonly ok: false; readonly error: string };

function extractUrl(line: string): string | undefined {
	const match = URL_RE.exec(line);
	if (!match) return undefined;
	const candidate = match[0].replace(TRAILING_URL_PUNCT_RE, "");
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
		for (const rec of records.values()) {
			if (rec.forward.host === host) for (const id of rec.serverIds) ids.add(id);
		}
		return ids;
	};

	const snapshotServerIds = async (
		scope: { readonly server?: string },
		signal: AbortSignal | undefined,
	): Promise<Set<string> | undefined> => {
		const res = await rex.listForwards({ ...scope, all: true }, signal);
		return res.ok ? new Set(res.forwards.map((f) => f.id)) : undefined;
	};

	/** Server forwards a start created: new since `baseline`, not owned by a registered forward, within the spec's bound. */
	const newServerIds = (spec: LaunchSpec, baseline: ReadonlySet<string>, after: ReadonlySet<string>): string[] => {
		const claimed = serverIdsOnHost(spec.host);
		const created = [...after].filter((id) => !baseline.has(id) && !claimed.has(id));
		return created.length > 0 && created.length <= spec.maxServerForwards ? created : [];
	};

	/** Bounds teardown work while `closeAll` runs; otherwise teardown is not tied to the aborted start's signal. */
	let teardownSignal: AbortSignal | undefined;

	/** Kills an aborted start's process and closes any server forward it already created. */
	const abandonStart = async (
		spec: LaunchSpec,
		run: ForwardRun,
		baseline: ReadonlySet<string> | undefined,
		known: ReadonlySet<string> | undefined,
	): Promise<void> => {
		run.phase = "done";
		run.handle.kill();
		if (baseline === undefined) return;
		const after = known ?? (await snapshotServerIds(spec.listScope, teardownSignal));
		if (after === undefined) return;
		const ids = newServerIds(spec, baseline, after);
		if (ids.length === 0) return;
		await rex.closeForwards(
			{ ...(spec.host !== undefined ? { server: spec.host } : {}), ids },
			teardownSignal,
		);
	};

	const launch = async (spec: LaunchSpec, signal: AbortSignal): Promise<LaunchResult> => {
		if (signal.aborted) return { ok: false, error: "aborted" };
		const baseline = await snapshotServerIds(spec.listScope, signal);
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
			await abandonStart(spec, run, baseline, undefined);
			return { ok: false, error: "aborted" };
		}
		run.phase = "running";
		if (run.exit !== undefined) {
			run.phase = "done";
			return { ok: false, error: run.exit };
		}

		let serverIds: string[] = [];
		let after: Set<string> | undefined;
		if (baseline !== undefined) {
			after = await snapshotServerIds(spec.listScope, signal);
			if (after !== undefined) serverIds = newServerIds(spec, baseline, after);
		}
		if (signal.aborted) {
			await abandonStart(spec, run, baseline, after);
			return { ok: false, error: "aborted" };
		}
		if (run.exit !== undefined) {
			run.phase = "done";
			return { ok: false, error: run.exit };
		}
		return { ok: true, run, ...(outcome.url !== undefined ? { url: outcome.url } : {}), serverIds };
	};

	const register = (
		launched: Extract<LaunchResult, { ok: true }>,
		fields: Omit<ManagedForward, "id" | "createdAt" | "serverForwardId">,
	): ManagedForward => {
		const id = `fwd-${nextId++}`;
		const forward: ManagedForward = {
			id,
			...fields,
			...(launched.serverIds[0] !== undefined ? { serverForwardId: launched.serverIds[0] } : {}),
			createdAt: nowMs(),
		};
		records.set(id, { forward, serverIds: launched.serverIds, run: launched.run });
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

	const enqueueStart = <T>(external: AbortSignal | undefined, body: (signal: AbortSignal) => Promise<T>): Promise<T> => {
		const controller = new AbortController();
		pendingStarts.add(controller);
		const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
		const result = startQueue.then(() => body(signal));
		startQueue = result.catch(() => {});
		return result.finally(() => {
			pendingStarts.delete(controller);
		});
	};

	const closeRecord = async (rec: ForwardRecord, signal?: AbortSignal): Promise<ForwardCloseResult> => {
		const { forward } = rec;
		rec.run.phase = "closing";
		records.delete(forward.id);
		rec.run.handle.kill();
		deps.onStateChanged?.();
		if (rec.serverIds.length === 0) return { ok: true, closed: forward };
		const res = await rex.closeForwards(
			{
				...(forward.host !== undefined ? { server: forward.host } : {}),
				ids: rec.serverIds,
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
			return enqueueStart(signal, async (startSignal): Promise<ForwardStartResult> => {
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
				);
				if (!launched.ok) return launched;
				const forward = register(launched, {
					kind: "open",
					...(opts.host !== undefined ? { host: opts.host } : {}),
					...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
					target: sanitizeSingleLine(opts.target, MAX_TARGET_DISPLAY_CHARS),
					...(launched.url !== undefined ? { url: launched.url } : {}),
					...(opts.paneBlockId !== undefined ? { paneBlockId: opts.paneBlockId } : {}),
				});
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
			return enqueueStart(signal, async (startSignal): Promise<ForwardStartResult> => {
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
				);
				if (!launched.ok) return launched;
				const forward = register(launched, {
					kind: "tunnel",
					...(opts.host !== undefined ? { host: opts.host } : {}),
					...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
					target,
				});
				return { ok: true, forward };
			});
		},

		list() {
			return [...records.values()].map((rec) => rec.forward);
		},

		async close(id, signal) {
			const rec =
				records.get(id) ?? [...records.values()].find((candidate) => candidate.serverIds.includes(id));
			if (!rec) return { ok: false, error: `unknown managed forward: ${sanitizeSingleLine(id, 80)}` };
			return closeRecord(rec, signal);
		},

		async closeAll(signal) {
			const previousTeardown = teardownSignal;
			teardownSignal = signal;
			try {
				for (const controller of pendingStarts) controller.abort();
				const recs = [...records.values()];
				const [results] = await Promise.all([
					Promise.all(recs.map((rec) => closeRecord(rec, signal))),
					startQueue,
				]);
				const warnings: string[] = [];
				for (const res of results) {
					if (res.ok && res.warning) warnings.push(`${res.closed.id}: ${res.warning}`);
				}
				return { closedCount: recs.length, warnings };
			} finally {
				teardownSignal = previousTeardown;
			}
		},
	};
}

export function formatManagedForwardSummary(fwd: ManagedForward, indent = ""): string {
	const parts = [`${sanitizeSingleLine(fwd.id, 40)} [${fwd.kind}] ${sanitizeSingleLine(fwd.target, MAX_TARGET_DISPLAY_CHARS)}`];
	if (fwd.url !== undefined) parts[0] += ` -> ${sanitizeSingleLine(fwd.url, MAX_TARGET_DISPLAY_CHARS)}`;
	const details: string[] = [];
	if (fwd.host !== undefined) details.push(`host: ${sanitizeSingleLine(fwd.host, 128)}`);
	if (fwd.sessionId !== undefined) details.push(`session: ${sanitizeSingleLine(fwd.sessionId, 128)}`);
	if (fwd.serverForwardId !== undefined) details.push(`server id: ${sanitizeSingleLine(fwd.serverForwardId, 128)}`);
	if (fwd.paneBlockId !== undefined) details.push(`pane: ${sanitizeSingleLine(fwd.paneBlockId, 128)}`);
	if (details.length > 0) parts.push(`(${details.join(", ")})`);
	return `${indent}${parts.join(" ")}`;
}
