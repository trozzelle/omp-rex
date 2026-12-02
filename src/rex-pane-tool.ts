import path from "node:path";
import {
	MAX_CAPTURE_LINES,
	PANE_SPAWN_PLACEMENTS,
	clampInt,
	isValidPaneSpawnPlacement,
	type OmpRexConfig,
	type PaneSpawnPlacement,
} from "./config.ts";
import {
	WORKER_MODES,
	formatPaneRef,
	formatPaneSummary,
	formatSiblingTerminalSummary,
	getUntrackedSiblingTerminals,
	refreshPaneMetadata,
	shortBlockId,
	type PaneEntry,
	type PaneRegistry,
	type WorkerMode,
} from "./pane-registry.ts";
import {
	WAIT_FOR_MODES,
	applyWaitResult,
	autoClosePane,
	captureBoundedTail,
	removeClosedBlock,
	resolveWaitFor,
	runPaneWait,
	waitForPaneExit,
	type PaneWaitReport,
	type PaneWaitTimers,
	type WaitForMode,
} from "./pane-wait.ts";
import type {
	BlockEventListener,
	ReleaseBlockSuppression,
	SuppressBlockEventsOptions,
} from "./pane-watcher.ts";
import {
	AGENT_RADAR_SCOPES,
	AGENT_RADAR_STATES,
	WORKER_APPROVAL_MODES,
	WORKER_THINKING_LEVELS,
	buildOmpWorkerCommand,
	formatAgentRadar,
	isValidAgentRadarScope,
	isValidAgentRadarStateFilter,
	parseOmpWorkerOptions,
	scanAgents,
	type AgentRadarScope,
	type AgentRadarStateFilter,
	type WorkerApprovalMode,
	type WorkerThinkingLevel,
} from "./rex-agents.ts";
import { asRecord, resolveOmpBinPath, type RexBlockInfo, type RexClient } from "./rex.ts";
import { formatBoundedCapture, sanitizeSingleLine } from "./text.ts";

export type { WaitForMode } from "./pane-wait.ts";

const SHELL_MODES = ["login", "interactive", "none"] as const;
type ShellMode = (typeof SHELL_MODES)[number];
const VALID_SHELL_MODES: ReadonlySet<string> = new Set(SHELL_MODES);
const VALID_WAIT_FOR_MODES: ReadonlySet<string> = new Set(WAIT_FOR_MODES);

// Non-secret variables that select which omp profile and data dir a worker uses. Rex saves
// `--env` values with the terminal, so credentials must come from the login shell instead.
const WORKER_ENV_NAMES = ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"] as const;

export interface RexPaneToolParams {
	readonly action:
		| "spawn"
		| "list"
		| "read"
		| "send"
		| "close"
		| "handoff"
		| "wait"
		| "agents"
		| "worker";
	readonly command?: readonly string[];
	readonly prompt?: string;
	readonly label?: string;
	readonly cwd?: string;
	readonly placement?: PaneSpawnPlacement;
	readonly ratio?: number;
	readonly focus?: boolean;
	readonly keepOpen?: boolean;
	readonly shell?: ShellMode;
	readonly wakeOnFail?: boolean;
	readonly timeoutSeconds?: number;
	readonly closeOnExit?: boolean;
	readonly includeOutput?: boolean;
	readonly includeSessionBlocks?: boolean;
	readonly target?: string;
	readonly lines?: number;
	readonly includeMeta?: boolean;
	readonly text?: string;
	readonly keys?: readonly string[];
	readonly scope?: AgentRadarScope;
	readonly state?: AgentRadarStateFilter;
	readonly includeSelf?: boolean;
	readonly mode?: WorkerMode;
	readonly model?: string;
	readonly thinking?: WorkerThinkingLevel;
	readonly approvalMode?: WorkerApprovalMode;
	readonly noSession?: boolean;
	readonly maxTime?: string;
	readonly maxCost?: number;
	readonly wait?: boolean;
	readonly waitFor?: WaitForMode;
	readonly stopOnBlocked?: boolean;
}

export interface RexPaneToolResult {
	readonly content: Array<{ readonly type: "text"; readonly text: string }>;
	readonly details?: Record<string, unknown>;
	readonly isError?: boolean;
}

export interface RexPaneToolContext {
	readonly cwd?: string;
}

export interface RexPaneToolDefinition {
	readonly name: "rex_pane";
	readonly label: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	execute(
		toolCallId: string,
		params: RexPaneToolParams,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: RexPaneToolContext,
	): Promise<RexPaneToolResult>;
}

export interface RexPaneToolDeps {
	readonly rex: Pick<
		RexClient,
		| "spawnBlock"
		| "focusBlock"
		| "waitBlock"
		| "listBlocks"
		| "listSessions"
		| "inspectSession"
		| "captureBlock"
		| "sendText"
		| "sendKeys"
		| "closeBlocks"
		| "queryBlockProcess"
		| "queryBlockPorts"
		| "queryBlockProgramStatus"
	>;
	readonly registry: PaneRegistry;
	readonly config: OmpRexConfig;
	readonly rexBlock: string;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly notify?: (message: string, level: "info" | "warning" | "error") => void;
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (
		blockId: string,
		options?: SuppressBlockEventsOptions,
	) => ReleaseBlockSuppression;
	/** The pane watcher's event tap; status waits depend on it. */
	readonly subscribeBlockEvents: (blockId: string, listener: BlockEventListener) => () => void;
	readonly ompBinPath?: string;
	/** Source for the omp profile variables forwarded to workers (defaults to process.env). */
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

const MAX_PANE_LABEL_CHARS = 64;
const MAX_HANDOFF_PROMPT_CHARS = 160;

function errorResult(message: string): RexPaneToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

function okResult(text: string, details?: Record<string, unknown>): RexPaneToolResult {
	return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

function reportResult(report: PaneWaitReport): RexPaneToolResult {
	return report.ok ? okResult(report.text, report.details) : errorResult(report.error);
}

function deriveLabel(
	requested: string | undefined,
	command: readonly string[],
	existingLabels: ReadonlySet<string>,
	fallbackBase?: string,
): string {
	const cleanedRequested =
		requested !== undefined ? sanitizeSingleLine(requested, MAX_PANE_LABEL_CHARS) : undefined;
	const base =
		cleanedRequested && cleanedRequested.length > 0
			? cleanedRequested
			: fallbackBase ??
				`omp-${path.basename(command[0] || "pane").replace(/[^A-Za-z0-9._-]/g, "") || "pane"}`;

	if (!existingLabels.has(base.toLowerCase())) return base;
	let suffix = 2;
	while (existingLabels.has(`${base}-${suffix}`.toLowerCase())) {
		suffix++;
	}
	return `${base}-${suffix}`;
}

function isValidShellMode(value: unknown): value is ShellMode {
	return typeof value === "string" && VALID_SHELL_MODES.has(value);
}

function isValidWaitForMode(value: unknown): value is WaitForMode {
	return typeof value === "string" && VALID_WAIT_FOR_MODES.has(value);
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
	return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
	return value === undefined || typeof value === "boolean";
}

type Validated<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly result: RexPaneToolResult };

function invalid<T>(message: string): Validated<T> {
	return { ok: false, result: errorResult(message) };
}

async function resolveSessionOrError(
	deps: Pick<RexPaneToolDeps, "resolveSessionId">,
	action: string,
	signal?: AbortSignal,
): Promise<
	| { readonly ok: true; readonly sessionId: string }
	| { readonly ok: false; readonly result: RexPaneToolResult }
> {
	const sessionId = await deps.resolveSessionId();
	if (signal?.aborted) {
		return { ok: false, result: errorResult(`rex_pane ${action} aborted.`) };
	}
	if (!sessionId) {
		return {
			ok: false,
			result: errorResult("Unable to resolve current Rex session for REX_BLOCK."),
		};
	}
	return { ok: true, sessionId };
}

interface LabelCwdArgs {
	readonly label?: string;
	readonly cwd?: string;
}

function validateLabelCwd(raw: Record<string, unknown>, action: string): Validated<LabelCwdArgs> {
	if (raw.label !== undefined && typeof raw.label !== "string") {
		return invalid(`${action} label must be a string.`);
	}
	if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
		return invalid(`${action} cwd must be a string.`);
	}
	return { ok: true, value: { label: raw.label, cwd: raw.cwd } };
}

interface CommonSpawnArgs extends LabelCwdArgs {
	readonly command: readonly string[];
	readonly shell: ShellMode;
}

function validateCommonSpawnArgs(
	raw: Record<string, unknown>,
	action: "spawn" | "handoff",
): Validated<CommonSpawnArgs> {
	if (!isStringArray(raw.command) || raw.command.length === 0 || raw.command[0].length === 0) {
		return invalid(`${action} requires a non-empty command array of strings.`);
	}
	const labelCwd = validateLabelCwd(raw, action);
	if (!labelCwd.ok) return labelCwd;
	if (raw.shell !== undefined && !isValidShellMode(raw.shell)) {
		return invalid(`${action} shell must be "login", "interactive", or "none".`);
	}
	return {
		ok: true,
		value: { ...labelCwd.value, command: raw.command, shell: raw.shell ?? "login" },
	};
}

interface PanePlacementArgs {
	readonly placement?: PaneSpawnPlacement;
	readonly ratio?: number;
	readonly focus?: boolean;
	readonly wakeOnFail?: boolean;
}

function validatePlacementArgs(
	raw: Record<string, unknown>,
	action: "spawn" | "worker",
): Validated<PanePlacementArgs> {
	if (raw.placement !== undefined && !isValidPaneSpawnPlacement(raw.placement)) {
		return invalid(
			`Invalid ${action} placement "${String(raw.placement)}". Expected one of: ${PANE_SPAWN_PLACEMENTS.join(", ")}.`,
		);
	}
	if (!isOptionalFiniteNumber(raw.ratio)) {
		return invalid(`${action} ratio must be a finite number between 10 and 90.`);
	}
	if (!isOptionalBoolean(raw.focus)) return invalid(`${action} focus must be a boolean.`);
	if (!isOptionalBoolean(raw.wakeOnFail)) return invalid(`${action} wakeOnFail must be a boolean.`);
	return {
		ok: true,
		value: {
			placement: raw.placement,
			ratio: raw.ratio !== undefined ? clampInt(raw.ratio, 10, 90) : undefined,
			focus: raw.focus,
			wakeOnFail: raw.wakeOnFail,
		},
	};
}

interface WaitArgs {
	readonly waitFor: WaitForMode;
	readonly timeoutSeconds?: number;
	readonly lines?: number;
	readonly includeOutput: boolean;
	readonly stopOnBlocked: boolean;
	readonly closeOnExit?: boolean;
}

function validateWaitArgs(
	raw: Record<string, unknown>,
	action: "wait" | "worker" | "handoff",
): Validated<WaitArgs> {
	if (!isOptionalFiniteNumber(raw.timeoutSeconds)) {
		return invalid(`${action} timeoutSeconds must be a finite number.`);
	}
	if (!isOptionalFiniteNumber(raw.lines)) return invalid(`${action} lines must be a finite number.`);
	if (!isOptionalBoolean(raw.includeOutput)) {
		return invalid(`${action} includeOutput must be a boolean.`);
	}
	if (raw.waitFor !== undefined && !isValidWaitForMode(raw.waitFor)) {
		return invalid(
			`Invalid ${action} waitFor "${String(raw.waitFor)}". Expected one of: ${WAIT_FOR_MODES.join(", ")}.`,
		);
	}
	if (!isOptionalBoolean(raw.stopOnBlocked)) {
		return invalid(`${action} stopOnBlocked must be a boolean.`);
	}
	if (!isOptionalBoolean(raw.closeOnExit)) return invalid(`${action} closeOnExit must be a boolean.`);
	return {
		ok: true,
		value: {
			waitFor: raw.waitFor ?? "auto",
			timeoutSeconds: raw.timeoutSeconds,
			lines: raw.lines,
			includeOutput: raw.includeOutput !== false,
			stopOnBlocked: raw.stopOnBlocked === true,
			closeOnExit: raw.closeOnExit,
		},
	};
}

function resolveSpawnLabelAndCwd(
	args: { readonly command: readonly string[] } & LabelCwdArgs,
	registry: PaneRegistry,
	ctx?: RexPaneToolContext,
	fallbackBase?: string,
): { readonly label: string; readonly cwd: string } {
	const existingLabels = new Set(registry.list().map((p) => p.label.toLowerCase()));
	return {
		label: deriveLabel(args.label, args.command, existingLabels, fallbackBase),
		cwd: args.cwd || ctx?.cwd || process.cwd(),
	};
}

function resolveTrackedTarget(
	value: unknown,
	action: string,
	registry: PaneRegistry,
): { readonly ok: true; readonly entry: PaneEntry } | { readonly ok: false; readonly result: RexPaneToolResult } {
	if (typeof value !== "string" || value.trim().length === 0) {
		return {
			ok: false,
			result: errorResult(
				`${action} requires a non-empty string target (pane block ID, short ID, or label).`,
			),
		};
	}
	const resolved = registry.resolveTarget(value);
	if (!resolved.ok) {
		return { ok: false, result: errorResult(resolved.error) };
	}
	return { ok: true, entry: resolved.entry };
}

function workerEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const picked: Record<string, string> = {};
	for (const name of WORKER_ENV_NAMES) {
		const value = env[name];
		if (value !== undefined && value.length > 0) picked[name] = value;
	}
	return picked;
}

async function handleSpawn(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	const common = validateCommonSpawnArgs(raw, "spawn");
	if (!common.ok) return common.result;
	const layout = validatePlacementArgs(raw, "spawn");
	if (!layout.ok) return layout.result;
	if (!isOptionalBoolean(raw.keepOpen)) return errorResult("spawn keepOpen must be a boolean.");

	const session = await resolveSessionOrError(deps, "spawn", signal);
	if (!session.ok) return session.result;

	const placement: PaneSpawnPlacement = layout.value.placement ?? deps.config.defaultPlacement;
	const { label, cwd } = resolveSpawnLabelAndCwd(common.value, deps.registry, ctx);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			anchorBlockId: deps.rexBlock,
			command: common.value.command,
			cwd,
			label,
			placement,
			ratio: layout.value.ratio,
			focus: layout.value.focus ?? false,
			keepOpen: raw.keepOpen ?? true,
			shell: common.value.shell,
		},
		signal,
	);
	if (!spawned.ok) {
		return errorResult(`Failed to spawn Rex pane: ${spawned.error}`);
	}

	const entry = deps.registry.addOwned({
		blockId: spawned.blockId,
		label,
		placement: spawned.placement,
		command: common.value.command,
		cwd,
		wakeOnFail: layout.value.wakeOnFail ?? false,
		createdAt: nowMs(),
	});
	deps.onRegistryChanged();

	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (signal?.aborted) {
		return errorResult(
			`rex_pane spawn aborted after creating ${paneRef}; pane remains open and tracked.`,
		);
	}

	const lines = [
		`Spawned owned Rex pane ${paneRef} (${entry.blockId})`,
		`  placement: ${entry.placement}`,
		`  command: ${common.value.command.join(" ")}`,
		`  cwd: ${cwd}`,
	];
	if (spawned.warning) lines.push(`  warning: ${spawned.warning}`);
	return okResult(lines.join("\n"), {
		blockId: entry.blockId,
		label: entry.label,
		placement: entry.placement,
		command: [...common.value.command],
		cwd,
	});
}

async function handleList(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (!isOptionalBoolean(raw.includeSessionBlocks)) {
		return errorResult("list includeSessionBlocks must be a boolean.");
	}
	const tracked = deps.registry.list();
	await Promise.all(
		tracked.map((entry) =>
			refreshPaneMetadata(deps.rex, deps.registry, entry.blockId, nowMs(), signal),
		),
	);
	if (signal?.aborted) {
		return errorResult("rex_pane list aborted.");
	}
	const refreshed = deps.registry.list();
	const out: string[] = [];
	if (refreshed.length === 0) {
		out.push("No tracked Rex panes.");
	} else {
		out.push("Tracked Rex panes:");
		for (const entry of refreshed) {
			out.push(formatPaneSummary(entry));
		}
	}

	if (raw.includeSessionBlocks) {
		const sessionId = await deps.resolveSessionId();
		if (signal?.aborted) {
			return errorResult("rex_pane list aborted.");
		}
		if (sessionId) {
			const listed = await deps.rex.listBlocks(sessionId, signal);
			if (signal?.aborted) {
				return errorResult("rex_pane list aborted.");
			}
			if (listed.ok) {
				deps.onSessionBlocksListed?.(listed.blocks);
				const siblings = getUntrackedSiblingTerminals(listed.blocks, deps.rexBlock, deps.registry);
				if (siblings.length > 0) {
					out.push("", "Untracked sibling terminal blocks (attach with /rex watch <id>):");
					for (const b of siblings) {
						out.push(formatSiblingTerminalSummary(b));
					}
				}
			}
		}
	}
	return okResult(out.join("\n"));
}

async function handleRead(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (!isOptionalFiniteNumber(raw.lines)) {
		return errorResult("read lines must be a finite number.");
	}
	if (!isOptionalBoolean(raw.includeMeta)) {
		return errorResult("read includeMeta must be a boolean.");
	}

	const target = resolveTrackedTarget(raw.target, "read", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canRead(entry.blockId)) {
		return errorResult(`Pane ${paneRef} cannot be read.`);
	}

	const captured = await deps.rex.captureBlock(entry.blockId, signal);
	if (!captured.ok) {
		return errorResult(`Failed to capture pane ${paneRef}: ${captured.error}`);
	}

	const maxLines = clampInt(raw.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES);
	const formatted = formatBoundedCapture(captured, maxLines);

	const parts: string[] = [];
	if (raw.includeMeta !== false) {
		await refreshPaneMetadata(deps.rex, deps.registry, entry.blockId, nowMs(), signal);
		if (signal?.aborted) {
			return errorResult("rex_pane read aborted.");
		}
		const fresh = deps.registry.get(entry.blockId) ?? entry;
		parts.push(formatPaneSummary(fresh));
		if (fresh.cwd) parts.push(`cwd: ${fresh.cwd}`);
	}
	if (formatted.banner) parts.push(formatted.banner);
	parts.push(formatted.text);
	return okResult(parts.join("\n"));
}

async function handleSend(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (raw.text !== undefined && typeof raw.text !== "string") {
		return errorResult("send text must be a string.");
	}
	if (
		raw.keys !== undefined &&
		(!isStringArray(raw.keys) || raw.keys.some((k) => k.length === 0))
	) {
		return errorResult("send keys must be an array of non-empty strings.");
	}

	const target = resolveTrackedTarget(raw.target, "send", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canWrite(entry.blockId)) {
		const shortId = shortBlockId(entry.blockId);
		return errorResult(
			`Pane ${paneRef} is read-only. Run /rex watch ${shortId} --writable to allow input.`,
		);
	}

	const text = raw.text && raw.text.length > 0 ? raw.text : undefined;
	const keys = raw.keys && raw.keys.length > 0 ? raw.keys : undefined;
	if (!text && !keys) {
		return errorResult("send requires non-empty text and/or keys.");
	}
	if (text) {
		const res = await deps.rex.sendText(entry.blockId, text, signal);
		if (!res.ok) return errorResult(`Failed to send text: ${res.error}`);
	}
	if (keys) {
		const res = signal?.aborted ? null : await deps.rex.sendKeys(entry.blockId, keys, signal);
		if (!res?.ok) {
			// Text that already went through still counts as a dispatch.
			if (text) deps.registry.recordDispatched(entry.blockId, nowMs());
			return errorResult(res ? `Failed to send keys: ${res.error}` : "rex_pane send aborted.");
		}
	}
	deps.registry.recordDispatched(entry.blockId, nowMs());
	return okResult(`Sent input to ${paneRef}.`);
}

async function handleClose(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	const target = resolveTrackedTarget(raw.target, "close", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canClose(entry.blockId)) {
		return errorResult(
			`Refusing to close ${paneRef}: only owned companion panes can be closed by the agent.`,
		);
	}
	const releaseSuppression = deps.suppressBlockEvents?.(entry.blockId);
	try {
		const closed = await deps.rex.closeBlocks([entry.blockId], signal);
		if (!closed.ok) {
			return errorResult(`Failed to close pane ${paneRef}: ${closed.error}`);
		}
		removeClosedBlock(deps, entry.blockId);
		return okResult(`Closed owned Rex pane ${paneRef}.`);
	} finally {
		releaseSuppression?.();
	}
}

async function handleHandoff(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	const common = validateCommonSpawnArgs(raw, "handoff");
	if (!common.ok) return common.result;
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
		return errorResult("handoff prompt must be a string.");
	}
	const waitArgs = validateWaitArgs(raw, "handoff");
	if (!waitArgs.ok) return waitArgs.result;

	const session = await resolveSessionOrError(deps, "handoff", signal);
	if (!session.ok) return session.result;

	const { label, cwd } = resolveSpawnLabelAndCwd(common.value, deps.registry, ctx);
	const timeoutSeconds = clampInt(waitArgs.value.timeoutSeconds ?? 300, 5, 3600);
	const maxLines = clampInt(waitArgs.value.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			anchorBlockId: deps.rexBlock,
			command: common.value.command,
			cwd,
			label,
			placement: "float",
			focus: true,
			keepOpen: true,
			shell: common.value.shell,
		},
		signal,
	);
	if (!spawned.ok) {
		return errorResult(`Failed to spawn handoff pane: ${spawned.error}`);
	}

	const entry = deps.registry.addOwned({
		blockId: spawned.blockId,
		label,
		placement: spawned.placement,
		command: common.value.command,
		cwd,
		wakeOnFail: false,
		createdAt: nowMs(),
	});
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const releaseSuppression = deps.suppressBlockEvents?.(entry.blockId);
	let exitHandled = false;
	try {
		deps.onRegistryChanged();

		if (signal?.aborted) {
			return errorResult(
				`Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`,
			);
		}

		const promptText =
			raw.prompt !== undefined ? sanitizeSingleLine(raw.prompt, MAX_HANDOFF_PROMPT_CHARS) : "";
		deps.notify?.(
			`Interactive handoff opened in Rex ${entry.placement} pane ${paneRef}.${promptText ? ` ${promptText}` : ""}`,
			"info",
		);

		const waited = await waitForPaneExit(
			deps.rex,
			session.sessionId,
			entry.blockId,
			timeoutSeconds,
			signal,
		);
		if (waited.outcome === "aborted") {
			return errorResult(
				`Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`,
			);
		}
		if (waited.outcome === "error") {
			return errorResult(
				`Interactive handoff wait failed for ${paneRef}: ${waited.error} (pane remains tracked).`,
			);
		}

		exitHandled = waited.outcome === "exited";
		applyWaitResult(deps, entry.blockId, waited, nowMs);

		const output =
			waited.outcome !== "closed"
				? await captureBoundedTail(deps.rex, entry.blockId, maxLines, signal)
				: "";
		if (signal?.aborted) {
			return errorResult(
				waited.outcome === "closed"
					? `Interactive handoff in ${paneRef} was aborted.`
					: `Interactive handoff in ${paneRef} was aborted while capturing output; pane remains open and tracked.`,
			);
		}

		let closed = waited.outcome === "closed";
		let closeWarning: string | undefined;
		if (
			waited.outcome === "exited" &&
			(waitArgs.value.closeOnExit ?? waited.exitCode === 0)
		) {
			const closeRes = await autoClosePane(deps, entry.blockId, "handoff pane");
			closed = closeRes.closed;
			closeWarning = closeRes.warning;
		}

		if (waited.outcome === "exited" || waited.outcome === "closed") {
			await deps.rex.focusBlock(deps.rexBlock);
		}

		const headerLines: string[] = [];
		if (waited.outcome === "exited") {
			const errPart = waited.error ? ` (${waited.error})` : "";
			headerLines.push(
				`Handoff pane ${paneRef} exited with code ${waited.exitCode}${errPart} (${closed ? "closed" : "kept open"}).`,
			);
		} else if (waited.outcome === "closed") {
			headerLines.push(`Handoff pane ${paneRef} was closed.`);
		} else {
			headerLines.push(
				`Handoff pane ${paneRef} timed out after ${timeoutSeconds}s (kept open and focused).`,
			);
		}
		if (spawned.warning) headerLines.push(`warning: ${spawned.warning}`);
		if (closeWarning) headerLines.push(`warning: ${closeWarning}`);
		if (output.length > 0) headerLines.push("", output);
		return okResult(headerLines.join("\n"), {
			blockId: entry.blockId,
			label: entry.label,
			placement: entry.placement,
			outcome: waited.outcome,
			...(waited.outcome === "exited" ? { exitCode: waited.exitCode } : {}),
			closed,
		});
	} finally {
		releaseSuppression?.({ exitHandled });
	}
}

async function handleWait(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	const waitArgs = validateWaitArgs(raw, "wait");
	if (!waitArgs.ok) return waitArgs.result;

	const target = resolveTrackedTarget(raw.target, "wait", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canRead(entry.blockId)) {
		return errorResult(`Pane ${paneRef} cannot be waited on.`);
	}
	if (waitArgs.value.closeOnExit === true && !deps.registry.canClose(entry.blockId)) {
		return errorResult(
			`Refusing closeOnExit on ${paneRef}: only owned companion panes can be closed by the agent.`,
		);
	}

	const waitFor = resolveWaitFor(waitArgs.value.waitFor, entry.workerMode);
	const defaultTimeout = waitFor === "status" ? 300 : 120;
	return reportResult(
		await runPaneWait(deps, {
			action: "wait",
			entry,
			waitFor,
			timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? defaultTimeout, 1, 3600),
			stopOnBlocked: waitArgs.value.stopOnBlocked,
			closeOnExit: waitArgs.value.closeOnExit === true,
			includeOutput: waitArgs.value.includeOutput,
			maxLines: clampInt(waitArgs.value.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
			timers,
			signal,
		}),
	);
}

async function handleAgents(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (raw.scope !== undefined && !isValidAgentRadarScope(raw.scope)) {
		return errorResult(
			`Invalid agents scope "${String(raw.scope)}". Expected one of: ${AGENT_RADAR_SCOPES.join(", ")}.`,
		);
	}
	if (raw.state !== undefined && !isValidAgentRadarStateFilter(raw.state)) {
		return errorResult(
			`Invalid agents state "${String(raw.state)}". Expected one of: ${AGENT_RADAR_STATES.join(", ")}.`,
		);
	}
	if (!isOptionalBoolean(raw.includeSelf)) {
		return errorResult("agents includeSelf must be a boolean.");
	}

	const scope: AgentRadarScope = raw.scope ?? "session";
	const state: AgentRadarStateFilter = raw.state ?? "all";
	const includeSelf = raw.includeSelf === true;

	let currentSessionId: string | null = null;
	if (scope === "session") {
		const session = await resolveSessionOrError(deps, "agents", signal);
		if (!session.ok) return session.result;
		currentSessionId = session.sessionId;
	} else {
		currentSessionId = await deps.resolveSessionId();
		if (signal?.aborted) {
			return errorResult("rex_pane agents aborted.");
		}
	}

	const res = await scanAgents(
		{
			rex: deps.rex,
			registry: deps.registry,
			currentSessionId,
			currentBlockId: deps.rexBlock,
		},
		{ scope, state, includeSelf, redactForeignText: true, signal },
	);
	if (!res.ok) {
		return errorResult(`Failed to scan Rex agents: ${res.error}`);
	}

	return okResult(formatAgentRadar(res, nowMs()), {
		action: "agents",
		scope: res.scope,
		state: res.stateFilter,
		agents: res.agents,
		scannedBlocks: res.scannedBlocks,
		truncated: res.truncated,
		skippedBlocks: res.skippedBlocks,
		warnings: res.warnings,
	});
}

async function handleWorker(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	const worker = parseOmpWorkerOptions(raw);
	if (!worker.ok) return errorResult(worker.error);
	const labelCwd = validateLabelCwd(raw, "worker");
	if (!labelCwd.ok) return labelCwd.result;
	const layout = validatePlacementArgs(raw, "worker");
	if (!layout.ok) return layout.result;
	if (!isOptionalBoolean(raw.wait)) return errorResult("worker wait must be a boolean.");
	const waitArgs = validateWaitArgs(raw, "worker");
	if (!waitArgs.ok) return waitArgs.result;

	const { mode } = worker.options;
	const command = buildOmpWorkerCommand(deps.ompBinPath ?? resolveOmpBinPath(), worker.options);

	const session = await resolveSessionOrError(deps, "worker", signal);
	if (!session.ok) return session.result;

	const placement: PaneSpawnPlacement = layout.value.placement ?? deps.config.defaultPlacement;
	const { label, cwd } = resolveSpawnLabelAndCwd(
		{ command, ...labelCwd.value },
		deps.registry,
		ctx,
		"omp-worker",
	);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			anchorBlockId: deps.rexBlock,
			command,
			cwd,
			label,
			placement,
			ratio: layout.value.ratio,
			focus: layout.value.focus === true,
			keepOpen: mode === "print",
			// The login environment carries PATH and provider credentials; argv stays intact.
			shell: "login",
			env: workerEnv(deps.env ?? process.env),
		},
		signal,
	);
	if (!spawned.ok) {
		return errorResult(`Failed to spawn omp worker pane: ${spawned.error}`);
	}

	const entry = deps.registry.addOwned({
		blockId: spawned.blockId,
		label,
		placement: spawned.placement,
		command,
		cwd,
		wakeOnFail: layout.value.wakeOnFail === true,
		workerMode: mode,
		createdAt: timers.nowMs(),
	});
	deps.onRegistryChanged();

	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (signal?.aborted) {
		return errorResult(
			`rex_pane worker aborted after creating ${paneRef}; pane remains open and tracked.`,
		);
	}

	if (raw.wait !== true) {
		const lines = [
			`Spawned visible omp worker ${paneRef} (mode=${mode}, placement=${entry.placement})`,
			`  blockId: ${entry.blockId}`,
			`  cwd: ${cwd}`,
			`Use rex_pane wait/read/send/close with target "${entry.label}" to manage it.`,
		];
		if (spawned.warning) lines.push(`  warning: ${spawned.warning}`);
		return okResult(lines.join("\n"), {
			action: "worker",
			blockId: entry.blockId,
			label: entry.label,
			mode,
			placement: entry.placement,
			waited: false,
		});
	}

	return reportResult(
		await runPaneWait(deps, {
			action: "worker",
			entry,
			sessionId: session.sessionId,
			waitFor: resolveWaitFor(waitArgs.value.waitFor, mode),
			timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? 300, 1, 3600),
			stopOnBlocked: waitArgs.value.stopOnBlocked,
			closeOnExit: waitArgs.value.closeOnExit === true,
			includeOutput: waitArgs.value.includeOutput,
			maxLines: clampInt(waitArgs.value.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
			spawnWarning: spawned.warning,
			extraDetails: {
				action: "worker",
				mode,
				placement: entry.placement,
				waited: true,
			},
			timers,
			signal,
		}),
	);
}

export function createRexPaneTool(deps: RexPaneToolDeps): RexPaneToolDefinition {
	const nowMs = deps.nowMs ?? (() => Date.now());
	const setTimer =
		deps.setTimer ??
		((fn, delayMs) => {
			const handle = setTimeout(fn, delayMs);
			handle.unref?.();
			return handle;
		});
	const clearTimer =
		deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const timers: PaneWaitTimers = { nowMs, setTimer, clearTimer };

	return {
		name: "rex_pane",
		label: "Rex Pane",
		description:
			"Manage visible companion Rex terminal panes owned by this OMP session, scan active Rex agents, spawn visible omp workers, and read user-watched Rex panes. Supports spawn/list/read/send/close, blocking floating handoff, status-aware wait, agents radar, and visible omp worker orchestration.",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["spawn", "list", "read", "send", "close", "handoff", "wait", "agents", "worker"],
					description: "Operation to perform on Rex panes and agents.",
				},
				command: {
					type: "array",
					items: { type: "string" },
					description: "For spawn/handoff: argv array to run in the companion pane.",
				},
				prompt: {
					type: "string",
					description:
						"For handoff: short instructions shown to the user when opening the floating pane. For worker: task prompt passed to the visible omp worker.",
				},
				label: {
					type: "string",
					description: "For spawn/handoff/worker: short human-readable label for the pane.",
				},
				cwd: {
					type: "string",
					description: "For spawn/handoff/worker: working directory (defaults to OMP session cwd).",
				},
				placement: {
					type: "string",
					enum: [...PANE_SPAWN_PLACEMENTS],
					description:
						"For spawn/worker: split-right, split-below, split-left, split-above, window, or float.",
				},
				ratio: {
					type: "number",
					description: "For split placements: new pane size percentage (10-90).",
				},
				focus: {
					type: "boolean",
					description: "For spawn/worker: whether to focus the new pane (default false).",
				},
				keepOpen: {
					type: "boolean",
					description: "For spawn: keep pane open after command exits so output stays readable (default true).",
				},
				shell: {
					type: "string",
					enum: [...SHELL_MODES],
					description: "For spawn/handoff: login (default), interactive, or none.",
				},
				wakeOnFail: {
					type: "boolean",
					description:
						"For spawn/worker: queue a follow-up turn if the pane exits non-zero or reports error status (default false).",
				},
				timeoutSeconds: {
					type: "number",
					description:
						"For handoff (5-3600, default 300), worker with wait=true (1-3600, default 300), or wait (1-3600, default 120 for exit, 300 for status): max seconds to wait.",
				},
				closeOnExit: {
					type: "boolean",
					description:
						"For handoff (default closes on exit 0), wait (owned panes only, default false), or worker with wait=true (default false): auto-close the owned pane on clean completion (exit 0 or status=done).",
				},
				includeOutput: {
					type: "boolean",
					description:
						"For wait or worker with wait=true: include trailing captured output when done (default true).",
				},
				includeSessionBlocks: {
					type: "boolean",
					description: "For list: also list untracked sibling terminal blocks in this Rex session.",
				},
				target: {
					type: "string",
					description: "For read/send/close/wait: full block ID, short ID suffix, or unique pane label.",
				},
				lines: {
					type: "number",
					description:
						"For read/handoff/wait/worker: maximum trailing lines to return (default from config, max 2000).",
				},
				includeMeta: {
					type: "boolean",
					description: "For read: prepend refreshed state/process/ports summary (default true).",
				},
				text: {
					type: "string",
					description: "For send: literal text to send to the pane.",
				},
				keys: {
					type: "array",
					items: { type: "string" },
					description: "For send: Rex key names to press (e.g. ['ctrl+c'], ['enter']).",
				},
				scope: {
					type: "string",
					enum: [...AGENT_RADAR_SCOPES],
					description: "For agents: scan scope ('session' default or 'server' across all Rex sessions).",
				},
				state: {
					type: "string",
					enum: [...AGENT_RADAR_STATES],
					description:
						"For agents: filter by normalized program status ('all' default, 'blocked', 'working', 'done', 'error', or 'idle').",
				},
				includeSelf: {
					type: "boolean",
					description: "For agents: include the current OMP pane in the radar results (default false).",
				},
				mode: {
					type: "string",
					enum: [...WORKER_MODES],
					description:
						"For worker: 'interactive' (default, stays open for follow-ups and status waits) or 'print' (runs omp -p and exits).",
				},
				model: {
					type: "string",
					description: "For worker: optional --model value passed to the omp worker.",
				},
				thinking: {
					type: "string",
					enum: [...WORKER_THINKING_LEVELS],
					description: "For worker: optional --thinking level passed to the omp worker.",
				},
				approvalMode: {
					type: "string",
					enum: [...WORKER_APPROVAL_MODES],
					description: "For worker: optional --approval-mode passed to the omp worker.",
				},
				noSession: {
					type: "boolean",
					description: "For worker: pass --no-session to the omp worker.",
				},
				maxTime: {
					type: "string",
					description: "For worker: optional --max-time duration passed to the omp worker (e.g. '10m').",
				},
				maxCost: {
					type: "number",
					description: "For worker: optional --max-cost limit (> 0) passed to the omp worker.",
				},
				wait: {
					type: "boolean",
					description:
						"For worker: wait for worker completion before returning (default false; awaits status for interactive, exit for print).",
				},
				waitFor: {
					type: "string",
					enum: [...WAIT_FOR_MODES],
					description:
						"For wait/worker: 'auto' (default: status for interactive workers, exit otherwise), 'exit', or 'status'. Status waits end on status=done/error, exit, close, or outcome='status_idle' when a working pane goes idle (e.g. interrupted) for 15s; timeouts report the last status.",
				},
				stopOnBlocked: {
					type: "boolean",
					description:
						"For wait/worker (status waits): return immediately with outcome='status_blocked' when the pane reports blocked status (default false).",
				},
			},
			required: ["action"],
		},

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return errorResult("rex_pane operation aborted.");
			}
			const raw = asRecord(params);
			if (!raw) {
				return errorResult("rex_pane requires an object parameter payload.");
			}

			switch (raw.action) {
				case "spawn":
					return handleSpawn(raw, deps, nowMs, signal, ctx);
				case "list":
					return handleList(raw, deps, nowMs, signal);
				case "read":
					return handleRead(raw, deps, nowMs, signal);
				case "send":
					return handleSend(raw, deps, nowMs, signal);
				case "close":
					return handleClose(raw, deps, signal);
				case "handoff":
					return handleHandoff(raw, deps, nowMs, signal, ctx);
				case "wait":
					return handleWait(raw, deps, timers, signal);
				case "agents":
					return handleAgents(raw, deps, nowMs, signal);
				case "worker":
					return handleWorker(raw, deps, timers, signal, ctx);
				default:
					return errorResult(
						`Unknown rex_pane action "${String(raw.action)}". Expected spawn, list, read, send, close, handoff, wait, agents, or worker.`,
					);
			}
		},
	};
}
