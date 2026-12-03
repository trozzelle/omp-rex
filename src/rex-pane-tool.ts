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
	buildReadCursor,
	compileOutputPattern,
	computeIncrementalCapture,
	formatPaneLines,
	normalizeCaptureLines,
	type CompiledOutputPattern,
} from "./pane-output.ts";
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
	WAIT_MODES,
	removeClosedBlock,
	resolveWaitFor,
	runMultiPaneWait,
	runPaneWait,
	type PaneWaitReport,
	type PaneWaitTimers,
	type WaitForMode,
	type WaitMode,
} from "./pane-wait.ts";
import type {
	BlockEventListener,
	ReleaseBlockSuppression,
	SuppressBlockEventsOptions,
} from "./pane-watcher.ts";
import {
	WORKER_APPROVAL_MODES,
	WORKER_THINKING_LEVELS,
	buildOmpWorkerCommand,
	parseOmpWorkerOptions,
	pickWorkerEnv,
	type WorkerApprovalMode,
	type WorkerThinkingLevel,
} from "./omp-worker.ts";
import {
	AGENT_RADAR_SCOPES,
	AGENT_RADAR_STATES,
	formatAgentRadar,
	isValidAgentRadarScope,
	isValidAgentRadarStateFilter,
	scanAgents,
	type AgentRadarScope,
	type AgentRadarStateFilter,
} from "./rex-agents.ts";
import {
	asRecord,
	resolveOmpBinPath,
	supportsSpawnEnv,
	type RexBlockInfo,
	type RexClient,
	type RexProgramStatus,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";
import { clearUnrefTimer, setUnrefTimer } from "./timers.ts";

const SHELL_MODES = ["login", "interactive", "none"] as const;
type ShellMode = (typeof SHELL_MODES)[number];
const VALID_SHELL_MODES: ReadonlySet<string> = new Set(SHELL_MODES);
const VALID_WAIT_FOR_MODES: ReadonlySet<string> = new Set(WAIT_FOR_MODES);
const VALID_WAIT_MODES: ReadonlySet<string> = new Set(WAIT_MODES);
const MAX_WAIT_TARGETS = 64;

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
	readonly targets?: readonly string[];
	readonly waitMode?: WaitMode;
	readonly port?: number;
	readonly pattern?: string;
	readonly ignoreCase?: boolean;
	readonly sinceLastRead?: boolean;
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
		| "queryServerStatus"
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
	/** The pane watcher's status sink for statuses a status wait probes. */
	readonly recordProbedStatus: (blockId: string, status: RexProgramStatus | null) => void;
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

function isValidWaitMode(value: unknown): value is WaitMode {
	return typeof value === "string" && VALID_WAIT_MODES.has(value);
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

interface WaitOutputArgs {
	readonly timeoutSeconds?: number;
	readonly lines?: number;
	readonly includeOutput: boolean;
	readonly closeOnExit?: boolean;
}

interface WaitArgs extends WaitOutputArgs {
	readonly waitFor: WaitForMode;
	readonly stopOnBlocked: boolean;
	readonly port?: number;
	readonly pattern?: CompiledOutputPattern;
	readonly sinceLastRead: boolean;
}

function validateWaitOutputArgs(
	raw: Record<string, unknown>,
	action: "spawn" | "wait" | "worker" | "handoff",
): Validated<WaitOutputArgs> {
	if (!isOptionalFiniteNumber(raw.timeoutSeconds)) {
		return invalid(`${action} timeoutSeconds must be a finite number.`);
	}
	if (!isOptionalFiniteNumber(raw.lines)) return invalid(`${action} lines must be a finite number.`);
	if (!isOptionalBoolean(raw.includeOutput)) {
		return invalid(`${action} includeOutput must be a boolean.`);
	}
	if (!isOptionalBoolean(raw.closeOnExit)) return invalid(`${action} closeOnExit must be a boolean.`);
	return {
		ok: true,
		value: {
			timeoutSeconds: raw.timeoutSeconds,
			lines: raw.lines,
			includeOutput: raw.includeOutput !== false,
			closeOnExit: raw.closeOnExit,
		},
	};
}

function validateWaitArgs(
	raw: Record<string, unknown>,
	action: "spawn" | "wait" | "worker",
): Validated<WaitArgs> {
	const output = validateWaitOutputArgs(raw, action);
	if (!output.ok) return output;
	if (raw.waitFor !== undefined && !isValidWaitForMode(raw.waitFor)) {
		return invalid(
			`Invalid ${action} waitFor "${String(raw.waitFor)}". Expected one of: ${WAIT_FOR_MODES.join(", ")}.`,
		);
	}
	if (!isOptionalBoolean(raw.stopOnBlocked)) {
		return invalid(`${action} stopOnBlocked must be a boolean.`);
	}
	if (!isOptionalBoolean(raw.ignoreCase)) return invalid(`${action} ignoreCase must be a boolean.`);
	if (!isOptionalBoolean(raw.sinceLastRead)) return invalid(`${action} sinceLastRead must be a boolean.`);

	let port: number | undefined;
	if (raw.port !== undefined) {
		if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
			return invalid(`${action} port must be an integer between 1 and 65535.`);
		}
		port = raw.port;
	}

	if (raw.pattern === undefined && raw.ignoreCase !== undefined) {
		return invalid(`${action} ignoreCase requires a pattern.`);
	}
	let pattern: CompiledOutputPattern | undefined;
	if (raw.pattern !== undefined) {
		const compiled = compileOutputPattern(raw.pattern, raw.ignoreCase === true);
		if (!compiled.ok) return invalid(`Invalid ${action} pattern: ${compiled.error}`);
		pattern = compiled.compiled;
	}

	if (port !== undefined && pattern !== undefined) {
		return invalid(`${action} accepts either port or pattern, not both.`);
	}
	const explicit = raw.waitFor;
	if (port !== undefined && (explicit === "exit" || explicit === "status" || explicit === "pattern")) {
		return invalid(`${action} port conflicts with waitFor "${explicit}"; use waitFor "port" or "auto".`);
	}
	if (pattern !== undefined && (explicit === "exit" || explicit === "status" || explicit === "port")) {
		return invalid(`${action} pattern conflicts with waitFor "${explicit}"; use waitFor "pattern" or "auto".`);
	}
	if (explicit === "pattern" && pattern === undefined) {
		return invalid(`${action} waitFor "pattern" requires a pattern.`);
	}

	if (raw.sinceLastRead !== undefined && !(action === "wait" && pattern !== undefined)) {
		return invalid(
			action === "wait"
				? "wait sinceLastRead applies only to pattern waits; pass pattern."
				: `${action} does not support sinceLastRead.`,
		);
	}

	return {
		ok: true,
		value: {
			...output.value,
			waitFor: raw.waitFor ?? "auto",
			stopOnBlocked: raw.stopOnBlocked === true,
			port,
			pattern,
			sinceLastRead: raw.sinceLastRead === true,
		},
	};
}

/** Returns an error result naming the `keys` that are set, or null when none are. */
function rejectParamsWithoutWait(
	raw: Record<string, unknown>,
	action: "spawn" | "worker",
	keys: readonly string[],
): RexPaneToolResult | null {
	const present = keys.filter((key) => raw[key] !== undefined);
	if (present.length === 0) return null;
	return errorResult(`${action} ${present.join(", ")} ${present.length === 1 ? "only applies" : "only apply"} when wait is true.`);
}

const SPAWN_WAIT_ONLY_PARAMS = [
	"waitFor",
	"port",
	"pattern",
	"ignoreCase",
	"timeoutSeconds",
	"stopOnBlocked",
	"closeOnExit",
	"includeOutput",
	"lines",
] as const;
const WORKER_READY_ONLY_PARAMS = ["port", "pattern", "ignoreCase"] as const;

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

async function handleSpawn(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	const common = validateCommonSpawnArgs(raw, "spawn");
	if (!common.ok) return common.result;
	const layout = validatePlacementArgs(raw, "spawn");
	if (!layout.ok) return layout.result;
	if (!isOptionalBoolean(raw.keepOpen)) return errorResult("spawn keepOpen must be a boolean.");
	if (!isOptionalBoolean(raw.wait)) return errorResult("spawn wait must be a boolean.");

	// sinceLastRead has no meaning for spawn, with or without wait.
	if (raw.sinceLastRead !== undefined) return errorResult("spawn does not support sinceLastRead.");

	// Wait arguments are validated before anything is spawned.
	let waitArgs: WaitArgs | undefined;
	if (raw.wait === true) {
		const validated = validateWaitArgs(raw, "spawn");
		if (!validated.ok) return validated.result;
		waitArgs = validated.value;
	} else {
		const rejected = rejectParamsWithoutWait(raw, "spawn", SPAWN_WAIT_ONLY_PARAMS);
		if (rejected) return rejected;
	}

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
		createdAt: timers.nowMs(),
	});
	deps.onRegistryChanged();

	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (signal?.aborted) {
		return errorResult(
			`rex_pane spawn aborted after creating ${paneRef}; pane remains open and tracked.`,
		);
	}

	if (waitArgs) {
		const waitFor = resolveWaitFor(waitArgs.waitFor, {
			port: waitArgs.port,
			pattern: waitArgs.pattern?.source,
		});
		return reportResult(
			await runPaneWait(deps, {
				action: "spawn",
				entry,
				sessionId: session.sessionId,
				waitFor,
				port: waitArgs.port,
				pattern: waitArgs.pattern,
				timeoutSeconds: clampInt(waitArgs.timeoutSeconds ?? (waitFor === "status" ? 300 : 120), 1, 3600),
				stopOnBlocked: waitArgs.stopOnBlocked,
				closeOn: waitArgs.closeOnExit === true ? "clean" : "never",
				includeOutput: waitArgs.includeOutput,
				maxLines: clampInt(waitArgs.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
				warnings: spawned.warning ? [spawned.warning] : [],
				extraDetails: { placement: entry.placement, command: [...common.value.command], cwd },
				timers,
				signal,
			}),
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
	if (!isOptionalBoolean(raw.sinceLastRead)) {
		return errorResult("read sinceLastRead must be a boolean.");
	}
	if (!isOptionalBoolean(raw.ignoreCase)) {
		return errorResult("read ignoreCase must be a boolean.");
	}
	if (raw.pattern === undefined && raw.ignoreCase !== undefined) {
		return errorResult("read ignoreCase requires a pattern.");
	}
	let pattern: CompiledOutputPattern | undefined;
	if (raw.pattern !== undefined) {
		const compiled = compileOutputPattern(raw.pattern, raw.ignoreCase === true);
		if (!compiled.ok) return errorResult(`Invalid read pattern: ${compiled.error}`);
		pattern = compiled.compiled;
	}
	const sinceLastRead = raw.sinceLastRead === true;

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
	const incremental = sinceLastRead
		? computeIncrementalCapture((deps.registry.get(entry.blockId) ?? entry).readCursor, captured)
		: undefined;
	const formatted = formatPaneLines(incremental ? incremental.lines : normalizeCaptureLines(captured.text), {
		maxLines,
		scrollbackTruncated: captured.truncated,
		incrementalKind: incremental?.kind,
		pattern,
	});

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

	// A filtered full-buffer peek must not move the cursor past output the caller never saw.
	if (sinceLastRead || !pattern) {
		deps.registry.recordReadCursor(
			entry.blockId,
			incremental ? incremental.nextCursor : buildReadCursor(captured),
		);
	}

	return okResult(parts.join("\n"), {
		blockId: entry.blockId,
		label: entry.label,
		sinceLastRead,
		...(incremental ? { cursorKind: incremental.kind } : {}),
		...(pattern
			? {
					pattern: pattern.source,
					ignoreCase: pattern.ignoreCase,
					matchCount: formatted.matchCount ?? 0,
				}
			: {}),
	});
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
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	const common = validateCommonSpawnArgs(raw, "handoff");
	if (!common.ok) return common.result;
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
		return errorResult("handoff prompt must be a string.");
	}
	if (
		raw.waitFor !== undefined ||
		raw.stopOnBlocked !== undefined ||
		raw.port !== undefined ||
		raw.pattern !== undefined ||
		raw.ignoreCase !== undefined ||
		raw.sinceLastRead !== undefined ||
		raw.targets !== undefined ||
		raw.waitMode !== undefined
	) {
		return errorResult(
			"handoff always waits for the pane to exit; waitFor, stopOnBlocked, port, pattern, ignoreCase, sinceLastRead, targets, and waitMode do not apply to handoff.",
		);
	}
	const waitArgs = validateWaitOutputArgs(raw, "handoff");
	if (!waitArgs.ok) return waitArgs.result;

	const session = await resolveSessionOrError(deps, "handoff", signal);
	if (!session.ok) return session.result;

	const { label, cwd } = resolveSpawnLabelAndCwd(common.value, deps.registry, ctx);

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
		createdAt: timers.nowMs(),
	});
	deps.onRegistryChanged();

	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (signal?.aborted) {
		return errorResult(`Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`);
	}

	const promptText =
		raw.prompt !== undefined ? sanitizeSingleLine(raw.prompt, MAX_HANDOFF_PROMPT_CHARS) : "";
	deps.notify?.(
		`Interactive handoff opened in Rex ${entry.placement} pane ${paneRef}.${promptText ? ` ${promptText}` : ""}`,
		"info",
	);

	const report = await runPaneWait(deps, {
		action: "handoff",
		entry,
		sessionId: session.sessionId,
		waitFor: "exit",
		timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? 300, 5, 3600),
		stopOnBlocked: false,
		closeOn: waitArgs.value.closeOnExit === undefined ? "clean" : waitArgs.value.closeOnExit ? "any_exit" : "never",
		includeOutput: waitArgs.value.includeOutput,
		maxLines: clampInt(waitArgs.value.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
		warnings: spawned.warning ? [spawned.warning] : [],
		extraDetails: { action: "handoff", placement: entry.placement },
		timers,
		signal,
	});
	// Give focus back once the human is done; a timed-out handoff keeps the floating pane focused.
	if (report.ok && (report.details.outcome === "exited" || report.details.outcome === "closed")) {
		await deps.rex.focusBlock(deps.rexBlock);
	}
	return reportResult(report);
}

async function handleWait(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	const waitArgs = validateWaitArgs(raw, "wait");
	if (!waitArgs.ok) return waitArgs.result;

	if (raw.target !== undefined && raw.targets !== undefined) {
		return errorResult("wait accepts either target or targets, not both.");
	}
	if (raw.targets !== undefined) {
		return handleMultiWait(raw, waitArgs.value, deps, timers, signal);
	}
	if (raw.target === undefined) {
		return errorResult("wait requires target (one pane) or targets (several panes).");
	}
	if (raw.waitMode !== undefined) {
		return errorResult("wait waitMode applies only with targets.");
	}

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

	const waitFor = resolveWaitFor(waitArgs.value.waitFor, {
		workerMode: entry.workerMode,
		port: waitArgs.value.port,
		pattern: waitArgs.value.pattern?.source,
	});
	const defaultTimeout = waitFor === "status" ? 300 : 120;
	return reportResult(
		await runPaneWait(deps, {
			action: "wait",
			entry,
			waitFor,
			port: waitArgs.value.port,
			pattern: waitArgs.value.pattern,
			sinceLastRead: waitArgs.value.sinceLastRead,
			timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? defaultTimeout, 1, 3600),
			stopOnBlocked: waitArgs.value.stopOnBlocked,
			closeOn: waitArgs.value.closeOnExit === true ? "clean" : "never",
			includeOutput: waitArgs.value.includeOutput,
			maxLines: clampInt(waitArgs.value.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
			timers,
			signal,
		}),
	);
}

async function handleMultiWait(
	raw: Record<string, unknown>,
	args: WaitArgs,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	const { targets } = raw;
	if (
		!isStringArray(targets) ||
		targets.length < 1 ||
		targets.length > MAX_WAIT_TARGETS ||
		targets.some((t) => t.trim().length === 0)
	) {
		return errorResult(`wait targets must be an array of 1-${MAX_WAIT_TARGETS} non-empty strings.`);
	}
	if (raw.waitMode !== undefined && !isValidWaitMode(raw.waitMode)) {
		return errorResult(
			`Invalid wait waitMode "${String(raw.waitMode)}". Expected one of: ${WAIT_MODES.join(", ")}.`,
		);
	}
	const waitMode: WaitMode = raw.waitMode ?? "all";

	// Every target is resolved and checked before any wait starts.
	const entries: PaneEntry[] = [];
	const seen = new Set<string>();
	for (const value of targets) {
		const target = resolveTrackedTarget(value, "wait", deps.registry);
		if (!target.ok) return target.result;
		const entry = target.entry;
		const paneRef = formatPaneRef(entry.label, entry.blockId);
		if (!deps.registry.canRead(entry.blockId)) {
			return errorResult(`Pane ${paneRef} cannot be waited on.`);
		}
		if (seen.has(entry.blockId)) {
			return errorResult(`wait targets must name distinct panes; ${paneRef} appears more than once.`);
		}
		seen.add(entry.blockId);
		if (args.closeOnExit === true && !deps.registry.canClose(entry.blockId)) {
			return errorResult(
				`Refusing closeOnExit on ${paneRef}: only owned companion panes can be closed by the agent.`,
			);
		}
		entries.push(entry);
	}

	const patternSource = args.pattern?.source;
	const anyStatus = entries.some(
		(entry) =>
			resolveWaitFor(args.waitFor, { workerMode: entry.workerMode, port: args.port, pattern: patternSource }) ===
			"status",
	);
	return reportResult(
		await runMultiPaneWait(deps, {
			entries,
			waitFor: args.waitFor,
			waitMode,
			port: args.port,
			pattern: args.pattern,
			sinceLastRead: args.sinceLastRead,
			timeoutSeconds: clampInt(args.timeoutSeconds ?? (anyStatus ? 300 : 120), 1, 3600),
			stopOnBlocked: args.stopOnBlocked,
			closeOn: args.closeOnExit === true ? "clean" : "never",
			includeOutput: args.includeOutput,
			maxLines: clampInt(args.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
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
	if (raw.sinceLastRead !== undefined) return errorResult("worker does not support sinceLastRead.");
	if (raw.wait !== true) {
		const rejected = rejectParamsWithoutWait(raw, "worker", WORKER_READY_ONLY_PARAMS);
		if (rejected) return rejected;
	}
	const waitArgs = validateWaitArgs(raw, "worker");
	if (!waitArgs.ok) return waitArgs.result;

	const { mode } = worker.options;
	const command = buildOmpWorkerCommand(deps.ompBinPath ?? resolveOmpBinPath(), worker.options);

	const session = await resolveSessionOrError(deps, "worker", signal);
	if (!session.ok) return session.result;

	const warnings: string[] = [];
	const spawnEnv = await resolveWorkerSpawnEnv(deps, warnings, signal);
	if (signal?.aborted) return errorResult("rex_pane worker aborted.");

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
			...(spawnEnv ? { env: spawnEnv } : {}),
		},
		signal,
	);
	if (!spawned.ok) {
		return errorResult(`Failed to spawn omp worker pane: ${spawned.error}`);
	}
	if (spawned.warning) warnings.push(spawned.warning);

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
		for (const warning of warnings) lines.push(`  warning: ${warning}`);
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
			waitFor: resolveWaitFor(waitArgs.value.waitFor, {
				workerMode: mode,
				port: waitArgs.value.port,
				pattern: waitArgs.value.pattern?.source,
			}),
			port: waitArgs.value.port,
			pattern: waitArgs.value.pattern,
			timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? 300, 1, 3600),
			stopOnBlocked: waitArgs.value.stopOnBlocked,
			closeOn: waitArgs.value.closeOnExit === true ? "clean" : "never",
			includeOutput: waitArgs.value.includeOutput,
			maxLines: clampInt(waitArgs.value.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES),
			warnings,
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

/**
 * The omp profile variables to pass with `--env`, or undefined when there are none or the Rex CLI
 * predates the flag (0.1.0-preview.26); a dropped set is reported through `warnings`.
 */
async function resolveWorkerSpawnEnv(
	deps: Pick<RexPaneToolDeps, "rex" | "env">,
	warnings: string[],
	signal?: AbortSignal,
): Promise<Record<string, string> | undefined> {
	const env = pickWorkerEnv(deps.env ?? process.env);
	const names = Object.keys(env);
	if (names.length === 0) return undefined;
	const server = await deps.rex.queryServerStatus(signal);
	if (server.ok && supportsSpawnEnv(server.status)) return env;
	const reason = server.ok
		? `Rex ${sanitizeSingleLine(server.status.rexVersion, 40)} does not support --env (needs 0.1.0-preview.26 or newer)`
		: `could not check the Rex version (${sanitizeSingleLine(server.error, 120)})`;
	warnings.push(`${names.join(", ")} not forwarded: ${reason}; the worker uses its login shell's omp profile.`);
	return undefined;
}

export function createRexPaneTool(deps: RexPaneToolDeps): RexPaneToolDefinition {
	const nowMs = deps.nowMs ?? (() => Date.now());
	const timers: PaneWaitTimers = {
		nowMs,
		setTimer: deps.setTimer ?? setUnrefTimer,
		clearTimer: deps.clearTimer ?? clearUnrefTimer,
	};

	return {
		name: "rex_pane",
		label: "Rex Pane",
		description:
			"Manage visible companion Rex terminal panes owned by this OMP session, scan active Rex agents, spawn visible omp workers, and read user-watched Rex panes. Supports spawn/list/read/send/close, blocking floating handoff, wait (exit, status, listening port, or output pattern; one pane or a fan-in over several), incremental or regex-filtered read, agents radar, and visible omp worker orchestration.",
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
						"For handoff (5-3600, default 300), spawn/worker with wait=true (1-3600; default 120, or 300 for status waits and workers), or wait (1-3600, default 120 for exit/port/pattern, 300 for status): max seconds to wait. With targets, the timeout is shared by every pane.",
				},
				closeOnExit: {
					type: "boolean",
					description:
						"For handoff (default closes on exit 0; true closes after any exit, false keeps it open), wait, or spawn/worker with wait=true (owned panes only, default false): auto-close owned panes on clean completion (exit 0 or status=done). Port and pattern matches never close a pane. Rejected for watched panes.",
				},
				includeOutput: {
					type: "boolean",
					description:
						"For wait, handoff, or spawn/worker with wait=true: include trailing captured output when done (default true).",
				},
				includeSessionBlocks: {
					type: "boolean",
					description: "For list: also list untracked sibling terminal blocks in this Rex session.",
				},
				target: {
					type: "string",
					description:
						"For read/send/close/wait: full block ID, short ID suffix, or unique pane label. For wait, pass either target or targets.",
				},
				targets: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					maxItems: 64,
					description:
						"For wait: wait on 1-64 distinct panes at once (block IDs, short IDs, or labels) instead of target. All panes share waitFor, timeout, and options; see waitMode.",
				},
				lines: {
					type: "number",
					description:
						"For read/handoff/wait/spawn/worker: maximum trailing lines to return (default from config, max 2000).",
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
						"For spawn/worker: wait before returning (default false). Worker waits status for interactive, exit for print; spawn waits for exit unless port/pattern/waitFor says otherwise.",
				},
				waitFor: {
					type: "string",
					enum: [...WAIT_FOR_MODES],
					description:
						"For wait, or spawn/worker with wait=true: 'auto' (default: port if port is set, pattern if pattern is set, else status for interactive workers and exit otherwise), 'exit', 'status', 'port' (a listening port; any port unless port is set), or 'pattern' (output matching pattern). Status waits end on status=done/error, exit, close, or outcome='status_idle' when a working pane goes idle (e.g. interrupted) for 15s; timeouts report the last status. Port and pattern waits end with outcome='port_ready' or 'pattern_matched', or early on exit/close; they never auto-close.",
				},
				stopOnBlocked: {
					type: "boolean",
					description:
						"For wait/worker/spawn with wait=true (status waits): return immediately with outcome='status_blocked' when the pane reports blocked status (default false).",
				},
				waitMode: {
					type: "string",
					enum: [...WAIT_MODES],
					description:
						"For wait with targets: 'all' (default) waits for every pane to settle or the shared timeout; 'any' returns when the first pane settles and reports the rest.",
				},
				port: {
					type: "number",
					description:
						"For wait or spawn/worker with wait=true: TCP port (1-65535) the pane must listen on; implies waitFor 'port'. Omit with waitFor 'port' to accept any listening port. Not combinable with pattern.",
				},
				pattern: {
					type: "string",
					description:
						"For read: only return lines matching this JavaScript regex (max 512 chars). For wait or spawn/worker with wait=true: wait until an output line matches; implies waitFor 'pattern'. Not combinable with port.",
				},
				ignoreCase: {
					type: "boolean",
					description: "For read/wait/spawn/worker: match pattern case-insensitively (default false). Requires pattern.",
				},
				sinceLastRead: {
					type: "boolean",
					description:
						"For read: return only output added since this pane's previous read or wait (the first read returns everything and sets the cursor). With pattern, only that new output is filtered and the cursor advances; a pattern read without sinceLastRead filters the full buffer and leaves the cursor alone. For wait (pattern waits only): ignore output at or before the cursor.",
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
					return handleSpawn(raw, deps, timers, signal, ctx);
				case "list":
					return handleList(raw, deps, nowMs, signal);
				case "read":
					return handleRead(raw, deps, nowMs, signal);
				case "send":
					return handleSend(raw, deps, nowMs, signal);
				case "close":
					return handleClose(raw, deps, signal);
				case "handoff":
					return handleHandoff(raw, deps, timers, signal, ctx);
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
