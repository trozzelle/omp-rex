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
	compileOutputPattern,
	computeIncrementalCapture,
	cursorFromLines,
	formatPaneLines,
	normalizeCaptureLines,
	type CompiledOutputPattern,
} from "./pane-output.ts";
import {
	checkSendSafety,
	formatPaneInspection,
	getActiveNonDefaultModes,
	isPasswordPrompt,
	type PaneInspectionProbe,
} from "./pane-introspection.ts";
import {
	WORKER_MODES,
	formatPaneRef,
	formatPaneSummary,
	formatSiblingTerminalSummary,
	getUntrackedSiblingTerminals,
	paneKey,
	paneServerScope,
	refreshPaneMetadata,
	shortBlockId,
	type PaneEntry,
	type PaneHostScope,
	type PaneRegistry,
	type WorkerMode,
} from "./pane-registry.ts";
import {
	MAX_WAIT_TARGETS,
	RETURN_WHEN_MODES,
	runMultiPaneWait,
	type ReturnWhen,
} from "./pane-wait-fanin.ts";
import {
	WAIT_FOR_MODES,
	defaultWaitTimeoutSeconds,
	resolveWaitCondition,
	type PaneWaitTimers,
	type WaitConditionSpec,
	type WaitForMode,
} from "./pane-wait-primitives.ts";
import type { PaneWaitProgressCallback } from "./pane-wait-progress.ts";
import { removeClosedBlock, runPaneWait, type CloseOn, type PaneWaitReport } from "./pane-wait.ts";
import type {
	BlockEventListener,
	BlockEventScope,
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
import type { SessionClientSummary } from "./rex-clients.ts";
import {
	LAYOUT_DIRECTIONS,
	LAYOUT_OPS,
	LAYOUT_SIDES,
	formatPresetsList,
	isValidLayoutDirection,
	isValidLayoutOp,
	isValidLayoutSide,
	loadProjectPresets,
	type LayoutOp,
} from "./rex-layout.ts";
import {
	DEFAULT_CLIPBOARD_READ_BYTES,
	MAX_CLIPBOARD_READ_BYTES,
	asRecord,
	isValidRexBlock,
	isValidRexHost,
	resolveOmpBinPath,
	sameRexHost,
	supportsSpawnEnv,
	type RexBlockInfo,
	type RexClient,
	type RexLayoutDirection,
	type RexLayoutSide,
	type RexProgramStatus,
	type RexSessionSummary,
} from "./rex.ts";
import {
	renderRexPaneCall,
	renderRexPaneResult,
	type RexUiComponent,
	type RexUiTheme,
	type ToolRenderOptions,
} from "./rex-ui.ts";
import {
	createDefaultGitProcessPort,
	createWorkerWorktree,
	rollbackWorkerWorktree,
	updateWorkerWorktreeLeaseState,
	type CreatedWorkerWorktree,
	type GitProcessPort,
} from "./rex-worktrees.ts";
import { sanitizeSingleLine } from "./text.ts";
import { clearUnrefTimer, setUnrefTimer } from "./timers.ts";

export const CLOSE_ON_EXIT_MODES = ["on_success", "always", "never"] as const;
export type CloseOnExitMode = (typeof CLOSE_ON_EXIT_MODES)[number];
export type CloseOnExitOption = boolean | CloseOnExitMode;

const SHELL_MODES = ["login", "interactive", "none"] as const;
type ShellMode = (typeof SHELL_MODES)[number];
const VALID_SHELL_MODES: ReadonlySet<string> = new Set(SHELL_MODES);
const VALID_WAIT_FOR_MODES: ReadonlySet<string> = new Set(WAIT_FOR_MODES);
const VALID_RETURN_WHEN_MODES: ReadonlySet<string> = new Set(RETURN_WHEN_MODES);
const VALID_CLOSE_ON_EXIT_MODES: ReadonlySet<string> = new Set(CLOSE_ON_EXIT_MODES);

const REX_PANE_ACTIONS = [
	"spawn",
	"list",
	"read",
	"send",
	"close",
	"handoff",
	"wait",
	"agents",
	"worker",
	"layout",
	"inspect",
	"reset",
	"clipboard",
] as const;
type RexPaneAction = (typeof REX_PANE_ACTIONS)[number];
const VALID_ACTIONS: ReadonlySet<string> = new Set(REX_PANE_ACTIONS);
/** Actions that take `host`/`session` themselves (handoff rejects them); every other action follows a tracked pane to its host. */
const HOST_OPTION_ACTIONS: Readonly<Record<string, true>> = { spawn: true, worker: true, agents: true, handoff: true };
const CLIPBOARD_ONLY_PARAMS = ["clipboardId", "offset", "maxBytes"] as const;
const WORKER_WORKTREE_ONLY_PARAMS = ["worktree", "worktreeBase"] as const;

export interface RexPaneToolParams {
	readonly action: RexPaneAction;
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
	readonly closeOnExit?: CloseOnExitOption;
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
	/** For worker (local only): run in an isolated Git worktree (true for auto-named branch, or a branch suffix). */
	readonly worktree?: boolean | string;
	/** For worker with worktree: Git ref/commit to branch from (default HEAD). */
	readonly worktreeBase?: string;
	readonly wait?: boolean;
	readonly waitFor?: WaitForMode;
	readonly stopOnBlocked?: boolean;
	readonly targets?: readonly string[];
	readonly returnWhen?: ReturnWhen;
	readonly port?: number;
	readonly pattern?: string;
	readonly ignoreCase?: boolean;
	readonly sinceLastRead?: boolean;
	readonly host?: string;
	/** For handoff: skip the check that an interactive Rex app client is attached to the session. */
	readonly allowDetached?: boolean;
	readonly session?: string;
	/** For layout: the arrangement to perform. */
	readonly op?: LayoutOp;
	/** For layout resize/dock/move/swap: the pane the target is arranged against (dock defaults to "self" for a local target). */
	readonly anchor?: string;
	/** For layout resize/dock/move: the split direction. */
	readonly direction?: RexLayoutDirection;
	/** For layout dock/move: which side of the anchor the target lands on. */
	readonly side?: RexLayoutSide;
	/** For layout zoom: force zoom on or off (omit to toggle). */
	readonly zoom?: boolean;
	/** For send: override the password-prompt guard when terminal echo is disabled in canonical mode. */
	readonly allowHiddenInput?: boolean;
	/** For clipboard: specific clipboard copy ID (omit or 0 for newest copy). */
	readonly clipboardId?: number;
	/** For clipboard: byte offset to start reading from. */
	readonly offset?: number;
	/** For clipboard: max bytes to return (default 49152, max 983040). */
	readonly maxBytes?: number;
}

export interface RexPaneToolResult {
	readonly content: Array<{ readonly type: "text"; readonly text: string }>;
	readonly details?: Record<string, unknown>;
	readonly isError?: boolean;
}

export interface RexPaneToolContext {
	readonly cwd?: string;
}

export type RexPaneToolUpdateCallback = (partial: RexPaneToolResult) => void;

export interface RexPaneToolDefinition {
	readonly name: "rex_pane";
	readonly label: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	execute(
		toolCallId: string,
		params: RexPaneToolParams,
		signal?: AbortSignal,
		onUpdate?: RexPaneToolUpdateCallback,
		ctx?: RexPaneToolContext,
	): Promise<RexPaneToolResult>;
	renderCall?: (
		args: RexPaneToolParams,
		options: ToolRenderOptions | undefined,
		theme?: RexUiTheme,
	) => RexUiComponent | undefined;
	renderResult?: (
		result: RexPaneToolResult,
		options: ToolRenderOptions | undefined,
		theme?: RexUiTheme,
		args?: RexPaneToolParams,
	) => RexUiComponent | undefined;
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
		| "createSession"
	> &
		Partial<
			Pick<
				RexClient,
				| "zoomBlock"
				| "resizePane"
				| "floatBlock"
				| "moveBlock"
				| "swapBlocks"
				| "detachBlock"
				| "queryBlockInputMode"
				| "queryBlockModes"
				| "resetBlock"
				| "readBlockClipboard"
			>
		>;
	readonly registry: PaneRegistry;
	readonly config: OmpRexConfig;
	readonly rexBlock: string;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly notify?: (message: string, level: "info" | "warning" | "error") => void;
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	/** Blocks of the local session that closed; a closed remote pane is never reported, as its ID may be a local sibling's. */
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (
		blockId: string,
		options?: SuppressBlockEventsOptions,
	) => ReleaseBlockSuppression;
	/** The pane watcher's event tap; status waits depend on it. A remote pane's wait passes its host and session as `scope`. */
	readonly subscribeBlockEvents: (blockId: string, listener: BlockEventListener, scope?: BlockEventScope) => () => void;
	/** The pane watcher's status sink for statuses a status wait probes. */
	readonly recordProbedStatus: (blockId: string, status: RexProgramStatus | null, scope?: PaneHostScope) => void;
	/**
	 * The Rex clients attached to a session. `force` bypasses any cache; null means they could not be determined,
	 * in which case callers proceed as if nothing were known.
	 */
	readonly getSessionClients?: (
		sessionId: string,
		options?: { readonly force?: boolean; readonly signal?: AbortSignal },
	) => Promise<SessionClientSummary | null>;
	readonly ompBinPath?: string;
	/** Source for the omp profile variables forwarded to workers (defaults to process.env). */
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly git?: GitProcessPort;
	readonly homeDir?: string;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

const MAX_PANE_LABEL_CHARS = 64;
const MAX_HANDOFF_PROMPT_CHARS = 160;
/** Bounds on the one display line made of CLI output, and of a directory name. */
const MAX_ERROR_CHARS = 300;
const MAX_CWD_DISPLAY_CHARS = 4096;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;

function errorResult(message: string, details?: Record<string, unknown>): RexPaneToolResult {
	return { content: [{ type: "text", text: message }], ...(details ? { details } : {}), isError: true };
}

function okResult(text: string, details?: Record<string, unknown>): RexPaneToolResult {
	return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

/** Untrusted text (CLI output, a directory name) as one safe display line. */
function display(value: string, maxChars = MAX_ERROR_CHARS): string {
	return sanitizeSingleLine(value, maxChars);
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

function isValidReturnWhen(value: unknown): value is ReturnWhen {
	return typeof value === "string" && VALID_RETURN_WHEN_MODES.has(value);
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

/**
 * Values a parameter takes when omitted. Sending one explicitly is a no-op, so it is accepted even
 * where the parameter does not apply (LLM callers often spell defaults out).
 */
const PARAM_DEFAULTS: Readonly<Record<string, unknown>> = {
	waitFor: "auto",
	ignoreCase: false,
	stopOnBlocked: false,
	closeOnExit: false,
	includeOutput: true,
	sinceLastRead: false,
	returnWhen: "all",
	allowDetached: false,
	allowHiddenInput: false,
};

function makeProgressEmitter(
	onUpdate: RexPaneToolUpdateCallback | undefined,
): PaneWaitProgressCallback | undefined {
	if (typeof onUpdate !== "function") return undefined;
	return (update) => {
		try {
			onUpdate({
				content: [{ type: "text", text: update.text }],
				details: update.details as unknown as Record<string, unknown>,
			});
		} catch {
			// Streaming progress is best-effort; never interrupt a wait.
		}
	};
}

function isOptionalCloseOnExit(value: unknown): value is CloseOnExitOption | undefined {
	return (
		value === undefined ||
		typeof value === "boolean" ||
		(typeof value === "string" && VALID_CLOSE_ON_EXIT_MODES.has(value))
	);
}

function resolveCloseOn(
	option: CloseOnExitOption | undefined,
	defaults: { readonly omitted: CloseOn; readonly whenTrue: CloseOn },
): CloseOn {
	if (option === undefined) return defaults.omitted;
	if (option === false || option === "never") return "never";
	if (option === "on_success") return "clean";
	if (option === "always") return "any_exit";
	return defaults.whenTrue;
}

/** True when `key` is set to something other than its no-op default. */
function isExplicit(raw: Record<string, unknown>, key: string): boolean {
	const value = raw[key];
	if (value === undefined || value === PARAM_DEFAULTS[key]) return false;
	if (key === "closeOnExit" && value === "never") return false;
	return true;
}

function resolveMaxLines(lines: number | undefined, config: OmpRexConfig): number {
	return clampInt(lines ?? config.captureMaxLines, 1, MAX_CAPTURE_LINES);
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

/**
 * Where a pane with no explicit placement opens in this OMP session's own Rex session: the configured default,
 * except that a session only iOS apps are attached to gets a window, as a split there would be cramped.
 * Clients that cannot be determined leave the configured default.
 */
async function resolveDefaultLocalPlacement(
	deps: Pick<RexPaneToolDeps, "getSessionClients" | "config">,
	sessionId: string,
	signal?: AbortSignal,
): Promise<PaneSpawnPlacement> {
	const clients = await deps.getSessionClients?.(sessionId, { force: false, signal });
	return clients?.isMobileOnly ? "window" : deps.config.defaultPlacement;
}

/** The placement of a new pane: explicit, else "window" on a remote host, else the local default. Null when aborted while deciding. */
async function resolveSpawnPlacement(
	deps: Pick<RexPaneToolDeps, "getSessionClients" | "config">,
	explicit: PaneSpawnPlacement | undefined,
	host: string | undefined,
	sessionId: string,
	signal?: AbortSignal,
): Promise<PaneSpawnPlacement | null> {
	if (explicit !== undefined) return explicit;
	if (host !== undefined) return "window";
	const placement = await resolveDefaultLocalPlacement(deps, sessionId, signal);
	return signal?.aborted ? null : placement;
}

/** Where a spawn or an agent scan runs when it is not in this OMP session. */
interface RemoteArgs {
	readonly host?: string;
	readonly session?: string;
}

const MAX_SESSION_REF_CHARS = 128;
const REMOTE_SESSION_LABEL = "omp-remote";

function validateRemoteArgs(
	raw: Record<string, unknown>,
	action: "spawn" | "worker" | "agents",
): Validated<RemoteArgs> {
	const { host, session } = raw;
	if (host !== undefined && !isValidRexHost(host)) {
		return invalid(
			`${action} host must be a Rex host label (from rex_remote hosts) or server address: 1-128 characters, no whitespace or control characters, not starting with "-".`,
		);
	}
	if (
		session !== undefined &&
		(typeof session !== "string" ||
			session.trim().length === 0 ||
			session.length > MAX_SESSION_REF_CHARS ||
			session.startsWith("-") ||
			CONTROL_CHARS_RE.test(session))
	) {
		return invalid(
			`${action} session must be a Rex session ID or label: up to ${MAX_SESSION_REF_CHARS} characters, no control characters, not starting with "-".`,
		);
	}
	if (session !== undefined && host === undefined) {
		return invalid(`${action} session requires host; without host, panes always use this OMP session.`);
	}
	return { ok: true, value: { ...(host !== undefined ? { host } : {}), ...(session !== undefined ? { session } : {}) } };
}

type SessionResolution =
	| { readonly ok: true; readonly sessionId: string }
	| { readonly ok: false; readonly result: RexPaneToolResult };

async function listRemoteSessions(
	deps: Pick<RexPaneToolDeps, "rex">,
	action: string,
	host: string,
	signal?: AbortSignal,
): Promise<
	| { readonly ok: true; readonly sessions: readonly RexSessionSummary[] }
	| { readonly ok: false; readonly result: RexPaneToolResult }
> {
	const listed = await deps.rex.listSessions(signal, { server: host });
	if (signal?.aborted) return { ok: false, result: errorResult(`rex_pane ${action} aborted.`) };
	if (!listed.ok) {
		return {
			ok: false,
			result: errorResult(
				`Failed to list Rex sessions on host ${sanitizeSingleLine(host, 128)}: ${sanitizeSingleLine(listed.error, 160)}`,
			),
		};
	}
	return { ok: true, sessions: listed.sessions };
}

/** The session on `host` that `session` names: a `session:` ID is used as given, anything else is looked up among the host's sessions by ID or label. */
async function findRemoteSession(
	deps: Pick<RexPaneToolDeps, "rex">,
	action: string,
	host: string,
	session: string,
	signal?: AbortSignal,
): Promise<SessionResolution> {
	if (session.startsWith("session:") && isValidRexBlock(session)) return { ok: true, sessionId: session };
	const listed = await listRemoteSessions(deps, action, host, signal);
	if (!listed.ok) return listed;
	const wanted = session.toLowerCase();
	const matches = listed.sessions.filter((s) => s.sessionId === session || s.label.toLowerCase() === wanted);
	if (matches.length === 1) return { ok: true, sessionId: matches[0].sessionId };
	const hostRef = sanitizeSingleLine(host, 128);
	const sessionRef = sanitizeSingleLine(session, 80);
	const known = listed.sessions.map((s) => sanitizeSingleLine(s.label, 64) || sanitizeSingleLine(s.sessionId, 64));
	return {
		ok: false,
		result: errorResult(
			matches.length === 0
				? `Rex host ${hostRef} has no session "${sessionRef}" (${known.length > 0 ? `sessions: ${known.join(", ")}` : "it has no sessions"}).`
				: `Session "${sessionRef}" matches ${matches.length} sessions on Rex host ${hostRef}; pass the session ID.`,
		),
	};
}

/** Where a new remote pane goes: the named session, else the host's first one, else a new "omp-remote" session. */
async function resolveRemoteSession(
	deps: Pick<RexPaneToolDeps, "rex">,
	action: string,
	host: string,
	session: string | undefined,
	signal?: AbortSignal,
): Promise<SessionResolution> {
	if (session !== undefined) return findRemoteSession(deps, action, host, session, signal);
	const listed = await listRemoteSessions(deps, action, host, signal);
	if (!listed.ok) return listed;
	const first = listed.sessions[0];
	if (first) return { ok: true, sessionId: first.sessionId };
	const created = await deps.rex.createSession(REMOTE_SESSION_LABEL, { server: host }, signal);
	if (signal?.aborted) return { ok: false, result: errorResult(`rex_pane ${action} aborted.`) };
	if (!created.ok) {
		return {
			ok: false,
			result: errorResult(
				`Failed to create a Rex session on host ${sanitizeSingleLine(host, 128)}: ${sanitizeSingleLine(created.error, 160)}`,
			),
		};
	}
	return { ok: true, sessionId: created.sessionId };
}

/** The session a spawn goes into: this OMP session, or one on the remote host. */
function resolveSpawnSession(
	deps: Pick<RexPaneToolDeps, "rex" | "resolveSessionId">,
	action: "spawn" | "worker",
	remote: RemoteArgs,
	signal?: AbortSignal,
): Promise<SessionResolution> {
	return remote.host === undefined
		? resolveSessionOrError(deps, action, signal)
		: resolveRemoteSession(deps, action, remote.host, remote.session, signal);
}

/** A remote pane's location for the registry and result details; nothing for a local pane. */
function paneLocation(host: string | undefined, sessionId: string): { readonly host?: string; readonly sessionId?: string } {
	return host !== undefined ? { host, sessionId } : {};
}

/** Result lines naming where a remote pane lives. */
function describeLocation(host: string | undefined, sessionId: string): string[] {
	return host !== undefined
		? [`  host: ${sanitizeSingleLine(host, 128)}`, `  session: ${sanitizeSingleLine(sessionId, 128)}`]
		: [];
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
	if (raw.cwd !== undefined && CONTROL_CHARS_RE.test(raw.cwd)) {
		return invalid(`${action} cwd must not contain control characters.`);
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
	readonly closeOnExit?: CloseOnExitOption;
}

interface WaitArgs extends WaitOutputArgs {
	readonly spec: WaitConditionSpec;
}

function validatePatternArgs(
	raw: Record<string, unknown>,
	action: "read" | "spawn" | "wait" | "worker",
): Validated<CompiledOutputPattern | undefined> {
	if (!isOptionalBoolean(raw.ignoreCase)) return invalid(`${action} ignoreCase must be a boolean.`);
	if (raw.pattern === undefined) {
		return raw.ignoreCase === true ? invalid(`${action} ignoreCase requires a pattern.`) : { ok: true, value: undefined };
	}
	const compiled = compileOutputPattern(raw.pattern, raw.ignoreCase === true);
	return compiled.ok ? { ok: true, value: compiled.compiled } : invalid(`Invalid ${action} pattern: ${compiled.error}`);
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
	if (!isOptionalCloseOnExit(raw.closeOnExit)) {
		return invalid(
			`${action} closeOnExit must be a boolean or one of: ${CLOSE_ON_EXIT_MODES.join(", ")}.`,
		);
	}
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
	if (!isOptionalBoolean(raw.sinceLastRead)) return invalid(`${action} sinceLastRead must be a boolean.`);

	let port: number | undefined;
	if (raw.port !== undefined) {
		if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
			return invalid(`${action} port must be an integer between 1 and 65535.`);
		}
		port = raw.port;
	}
	const patternArgs = validatePatternArgs(raw, action);
	if (!patternArgs.ok) return patternArgs;
	const pattern = patternArgs.value;

	if (port !== undefined && pattern !== undefined) {
		return invalid(`${action} accepts either port or pattern, not both.`);
	}
	const waitFor: WaitForMode = raw.waitFor ?? "auto";
	if (port !== undefined && waitFor !== "auto" && waitFor !== "port") {
		return invalid(`${action} port conflicts with waitFor "${waitFor}"; use waitFor "port" or "auto".`);
	}
	if (pattern !== undefined && waitFor !== "auto" && waitFor !== "pattern") {
		return invalid(`${action} pattern conflicts with waitFor "${waitFor}"; use waitFor "pattern" or "auto".`);
	}
	if (waitFor === "pattern" && pattern === undefined) {
		return invalid(`${action} waitFor "pattern" requires a pattern.`);
	}

	const sinceLastRead = raw.sinceLastRead === true;
	if (sinceLastRead && !(action === "wait" && pattern !== undefined)) {
		return invalid(
			action === "wait"
				? "wait sinceLastRead applies only to pattern waits; pass pattern."
				: `${action} does not support sinceLastRead.`,
		);
	}

	const stopOnBlocked = raw.stopOnBlocked === true;
	let spec: WaitConditionSpec;
	if (pattern !== undefined) spec = { kind: "pattern", pattern, sinceLastRead };
	else if (port !== undefined) spec = { kind: "port", port };
	else if (waitFor === "port") spec = { kind: "port" };
	else if (waitFor === "exit") spec = { kind: "exit" };
	else if (waitFor === "status") spec = { kind: "status", stopOnBlocked };
	else spec = { kind: "auto", stopOnBlocked };
	return { ok: true, value: { ...output.value, spec } };
}

/** Parameters `spawn` and `worker` accept only with `wait: true`. */
const WAIT_ONLY_PARAMS = [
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

function validateNoWaitOnlyParams(raw: Record<string, unknown>, action: "spawn" | "worker"): Validated<undefined> {
	const present = WAIT_ONLY_PARAMS.filter((key) => isExplicit(raw, key));
	if (present.length === 0) return { ok: true, value: undefined };
	return invalid(`${action} ${present.join(", ")} ${present.length === 1 ? "only applies" : "only apply"} when wait is true.`);
}

/** Validated wait arguments for `spawn`/`worker`, or undefined when they do not wait. */
function validateSpawnWaitArgs(raw: Record<string, unknown>, action: "spawn" | "worker"): Validated<WaitArgs | undefined> {
	if (!isOptionalBoolean(raw.wait)) return invalid(`${action} wait must be a boolean.`);
	if (isExplicit(raw, "sinceLastRead")) return invalid(`${action} does not support sinceLastRead.`);
	if (raw.wait === true) return validateWaitArgs(raw, action);
	const rejected = validateNoWaitOnlyParams(raw, action);
	return rejected.ok ? { ok: true, value: undefined } : rejected;
}

function resolveSpawnLabelAndCwd(
	args: { readonly command: readonly string[] } & LabelCwdArgs,
	registry: PaneRegistry,
	ctx?: RexPaneToolContext,
	fallbackBase?: string,
	remote = false,
): { readonly label: string; readonly cwd: string | undefined } {
	const existingLabels = new Set(registry.list().map((p) => p.label.toLowerCase()));
	return {
		label: deriveLabel(args.label, args.command, existingLabels, fallbackBase),
		// This machine's directory means nothing on another host: without an explicit cwd, a remote pane starts in the host's default one.
		cwd: args.cwd || (remote ? undefined : ctx?.cwd || process.cwd()),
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

/** A tracked pane the agent may wait on, and close when `closeOnExit` is requested. */
function resolveWaitTarget(
	value: unknown,
	closeOnExit: boolean,
	registry: PaneRegistry,
): { readonly ok: true; readonly entry: PaneEntry } | { readonly ok: false; readonly result: RexPaneToolResult } {
	const target = resolveTrackedTarget(value, "wait", registry);
	if (!target.ok) return target;
	const { entry } = target;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!registry.canRead(entry.blockId, { host: entry.host })) {
		return { ok: false, result: errorResult(`Pane ${paneRef} cannot be waited on.`) };
	}
	if (closeOnExit && !registry.canClose(entry.blockId, { host: entry.host })) {
		return {
			ok: false,
			result: errorResult(
				`Refusing closeOnExit on ${paneRef}: only owned companion panes can be closed by the agent.`,
			),
		};
	}
	return target;
}

async function handleSpawn(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
	onProgress?: PaneWaitProgressCallback,
): Promise<RexPaneToolResult> {
	const common = validateCommonSpawnArgs(raw, "spawn");
	if (!common.ok) return common.result;
	const layout = validatePlacementArgs(raw, "spawn");
	if (!layout.ok) return layout.result;
	if (!isOptionalBoolean(raw.keepOpen)) return errorResult("spawn keepOpen must be a boolean.");

	// Wait arguments are validated before anything is spawned.
	const waitValidated = validateSpawnWaitArgs(raw, "spawn");
	if (!waitValidated.ok) return waitValidated.result;
	const waitArgs = waitValidated.value;
	const remote = validateRemoteArgs(raw, "spawn");
	if (!remote.ok) return remote.result;
	const { host } = remote.value;

	const session = await resolveSpawnSession(deps, "spawn", remote.value, signal);
	if (!session.ok) return session.result;
	const location = paneLocation(host, session.sessionId);

	const placement = await resolveSpawnPlacement(deps, layout.value.placement, host, session.sessionId, signal);
	if (placement === null) return errorResult("rex_pane spawn aborted.");
	const { label, cwd } = resolveSpawnLabelAndCwd(common.value, deps.registry, ctx, undefined, host !== undefined);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			...(host !== undefined ? { server: host } : { anchorBlockId: deps.rexBlock }),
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
		return errorResult(`Failed to spawn Rex pane: ${display(spawned.error)}`);
	}
	const spawnWarning = spawned.warning ? display(spawned.warning) : undefined;

	const entry = deps.registry.addOwned({
		blockId: spawned.blockId,
		label,
		placement: spawned.placement,
		command: common.value.command,
		cwd,
		...location,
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
		const condition = resolveWaitCondition(waitArgs.spec, undefined);
		return reportResult(
			await runPaneWait(deps, {
				action: "spawn",
				entry,
				sessionId: session.sessionId,
				condition,
				timeoutSeconds: clampInt(waitArgs.timeoutSeconds ?? defaultWaitTimeoutSeconds([condition]), 1, 3600),
				closeOn: resolveCloseOn(waitArgs.closeOnExit, { omitted: "never", whenTrue: "clean" }),
				includeOutput: waitArgs.includeOutput,
				maxLines: resolveMaxLines(waitArgs.lines, deps.config),
				warnings: spawnWarning ? [spawnWarning] : [],
				extraDetails: {
					placement: entry.placement,
					command: [...common.value.command],
					...(cwd !== undefined ? { cwd } : {}),
					...location,
				},
				timers,
				signal,
				onProgress,
			}),
		);
	}

	const lines = [
		`Spawned owned Rex pane ${paneRef} (${entry.blockId})`,
		...describeLocation(host, session.sessionId),
		`  placement: ${entry.placement}`,
		`  command: ${common.value.command.join(" ")}`,
		...(cwd !== undefined ? [`  cwd: ${display(cwd, MAX_CWD_DISPLAY_CHARS)}`] : []),
	];
	if (spawnWarning) lines.push(`  warning: ${spawnWarning}`);
	return okResult(lines.join("\n"), {
		blockId: entry.blockId,
		label: entry.label,
		placement: entry.placement,
		command: [...common.value.command],
		...(cwd !== undefined ? { cwd } : {}),
		...location,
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
			refreshPaneMetadata(deps.rex, deps.registry, entry.blockId, nowMs(), signal, { host: entry.host }),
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
	const patternArgs = validatePatternArgs(raw, "read");
	if (!patternArgs.ok) return patternArgs.result;
	const pattern = patternArgs.value;
	const sinceLastRead = raw.sinceLastRead === true;

	const target = resolveTrackedTarget(raw.target, "read", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const where: PaneHostScope = { host: entry.host };
	if (!deps.registry.canRead(entry.blockId, where)) {
		return errorResult(`Pane ${paneRef} cannot be read.`);
	}

	const captured = await deps.rex.captureBlock(entry.blockId, signal, paneServerScope(entry));
	if (!captured.ok) {
		return errorResult(`Failed to capture pane ${paneRef}: ${display(captured.error)}`);
	}

	const incremental = sinceLastRead
		? computeIncrementalCapture((deps.registry.get(entry.blockId, where) ?? entry).readCursor, captured)
		: undefined;
	const allLines = incremental ? incremental.allLines : normalizeCaptureLines(captured.text);
	const formatted = formatPaneLines(incremental ? incremental.lines : allLines, {
		maxLines: resolveMaxLines(raw.lines, deps.config),
		scrollbackTruncated: captured.truncated,
		incrementalKind: incremental?.kind,
		pattern,
	});

	const parts: string[] = [];
	if (raw.includeMeta !== false) {
		await refreshPaneMetadata(deps.rex, deps.registry, entry.blockId, nowMs(), signal, where);
		if (signal?.aborted) {
			return errorResult("rex_pane read aborted.");
		}
		const fresh = deps.registry.get(entry.blockId, where) ?? entry;
		parts.push(formatPaneSummary(fresh));
		if (fresh.cwd) parts.push(`cwd: ${display(fresh.cwd, MAX_CWD_DISPLAY_CHARS)}`);
	}
	if (formatted.banner) parts.push(formatted.banner);
	parts.push(formatted.text);

	// A filtered full-buffer peek must not move the cursor past output the caller never saw.
	if (sinceLastRead || !pattern) {
		deps.registry.recordReadCursor(
			entry.blockId,
			incremental ? incremental.nextCursor : cursorFromLines(allLines, captured.truncated === true),
			where,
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
	if (!isOptionalBoolean(raw.allowHiddenInput)) {
		return errorResult("send allowHiddenInput must be a boolean.");
	}

	const target = resolveTrackedTarget(raw.target, "send", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const where: PaneHostScope = { host: entry.host };
	if (!deps.registry.canWrite(entry.blockId, where)) {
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

	let screen: string | undefined;
	let safetyWarning: string | undefined;
	if (deps.rex.queryBlockInputMode && deps.rex.queryBlockModes) {
		const safety = await checkSendSafety(
			{
				rex: {
					queryBlockInputMode: deps.rex.queryBlockInputMode.bind(deps.rex),
					queryBlockModes: deps.rex.queryBlockModes.bind(deps.rex),
				},
				resolveSessionId: deps.resolveSessionId,
			},
			entry,
			{
				hasText: Boolean(text),
				allowHiddenInput: raw.allowHiddenInput === true,
				signal,
			},
		);
		if (signal?.aborted) return errorResult("rex_pane send aborted.");
		if (!safety.allowed) {
			return errorResult(safety.message, {
				action: "send",
				blockId: entry.blockId,
				label: entry.label,
				reason: safety.reason,
				inputMode: safety.inputMode,
				...(safety.screen ? { screen: safety.screen } : {}),
			});
		}
		screen = safety.screen;
		safetyWarning = safety.warning;
	}

	if (text) {
		const res = await deps.rex.sendText(entry.blockId, text, signal, paneServerScope(entry));
		if (!res.ok) return errorResult(`Failed to send text: ${display(res.error)}`);
	}
	if (keys) {
		const res = signal?.aborted ? null : await deps.rex.sendKeys(entry.blockId, keys, signal, paneServerScope(entry));
		if (!res?.ok) {
			// Text that already went through still counts as a dispatch.
			if (text) deps.registry.recordDispatched(entry.blockId, nowMs(), where);
			return errorResult(res ? `Failed to send keys: ${display(res.error)}` : "rex_pane send aborted.");
		}
	}
	deps.registry.recordDispatched(entry.blockId, nowMs(), where);
	const confirmation = safetyWarning ? `Sent input to ${paneRef}.\n${safetyWarning}` : `Sent input to ${paneRef}.`;
	const details =
		screen || safetyWarning
			? {
					blockId: entry.blockId,
					label: entry.label,
					...(screen ? { screen } : {}),
					...(safetyWarning ? { warning: safetyWarning } : {}),
				}
			: undefined;
	return okResult(confirmation, details);
}

function isOptionalNonNegInt(value: unknown): value is number | undefined {
	return value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= 0);
}

async function handleInspect(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	const target = resolveTrackedTarget(raw.target, "inspect", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const where: PaneHostScope = { host: entry.host };
	if (!deps.registry.canRead(entry.blockId, where)) {
		return errorResult(`Pane ${paneRef} cannot be inspected.`);
	}

	const scope = paneServerScope(entry);
	const missingRemoteSession = entry.host !== undefined && entry.sessionId === undefined;
	const sessionId =
		entry.host !== undefined ? (entry.sessionId ?? null) : (await deps.resolveSessionId());
	if (signal?.aborted) return errorResult("rex_pane inspect aborted.");

	const [, statusRes, inputModeRes, modesRes] = await Promise.all([
		refreshPaneMetadata(deps.rex, deps.registry, entry.blockId, nowMs(), signal, where),
		sessionId
			? deps.rex.queryBlockProgramStatus(sessionId, entry.blockId, signal, scope)
			: Promise.resolve(null),
		sessionId && deps.rex.queryBlockInputMode
			? deps.rex.queryBlockInputMode(sessionId, entry.blockId, signal, scope)
			: Promise.resolve(null),
		sessionId && deps.rex.queryBlockModes
			? deps.rex.queryBlockModes(sessionId, entry.blockId, signal, scope)
			: Promise.resolve(null),
	]);
	if (signal?.aborted) return errorResult("rex_pane inspect aborted.");

	if (statusRes?.ok) {
		deps.recordProbedStatus?.(entry.blockId, statusRes.root, where);
	}

	const fresh = deps.registry.get(entry.blockId, where) ?? entry;
	const inputMode = inputModeRes?.ok ? inputModeRes.inputMode : undefined;
	const modes = modesRes?.ok ? modesRes.modes : undefined;
	const activeModes = modes ? getActiveNonDefaultModes(modes) : undefined;
	const missingSessionReason = missingRemoteSession
		? `no recorded Rex session on host ${display(entry.host!)}`
		: undefined;
	const probe: PaneInspectionProbe = {
		...(inputMode
			? { inputMode }
			: inputModeRes && !inputModeRes.ok
				? { inputModeError: inputModeRes.error }
				: missingSessionReason
					? { inputModeError: missingSessionReason }
					: {}),
		...(modes
			? { modes, activeModes }
			: modesRes && !modesRes.ok
				? { modesError: modesRes.error }
				: missingSessionReason
					? { modesError: missingSessionReason }
					: {}),
	};
	return okResult(formatPaneInspection(fresh, probe), {
		action: "inspect",
		blockId: fresh.blockId,
		label: fresh.label,
		role: fresh.role,
		...(fresh.host ? { host: fresh.host } : {}),
		state: fresh.state,
		...(fresh.cwd ? { cwd: fresh.cwd } : {}),
		...(fresh.foreground ? { foreground: fresh.foreground } : {}),
		ports: fresh.ports,
		...(fresh.programStatus ? { programStatus: fresh.programStatus } : {}),
		...(inputMode ? { inputMode, passwordPrompt: isPasswordPrompt(inputMode) } : {}),
		...(modes ? { screen: modes.screen, activeModes } : {}),
	});
}

async function handleReset(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	const target = resolveTrackedTarget(raw.target, "reset", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const where: PaneHostScope = { host: entry.host };
	if (!deps.registry.canWrite(entry.blockId, where)) {
		const shortId = shortBlockId(entry.blockId);
		return errorResult(
			`Pane ${paneRef} is read-only. Run /rex watch ${shortId} --writable to allow reset.`,
		);
	}
	if (!deps.rex.resetBlock) {
		return errorResult("Rex terminal reset is unavailable.");
	}
	if (entry.host !== undefined && entry.sessionId === undefined) {
		return errorResult(
			`Pane ${paneRef} runs on Rex host ${display(entry.host)} and has no recorded Rex session; cannot reset it.`,
		);
	}
	const sessionId =
		entry.host !== undefined ? entry.sessionId! : (await deps.resolveSessionId());
	if (signal?.aborted) return errorResult("rex_pane reset aborted.");
	if (!sessionId) {
		return errorResult("Could not resolve Rex session ID for reset.");
	}
	const res = await deps.rex.resetBlock(sessionId, entry.blockId, signal, paneServerScope(entry));
	if (!res.ok) {
		return errorResult(`Failed to reset pane ${paneRef}: ${display(res.error)}`);
	}
	deps.registry.clearReadCursor(entry.blockId, where);
	return okResult(`Reset terminal screen and scrollback for ${paneRef}.`, {
		action: "reset",
		blockId: entry.blockId,
		label: entry.label,
		...(entry.host ? { host: entry.host } : {}),
	});
}

async function handleClipboard(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (!isOptionalNonNegInt(raw.clipboardId)) {
		return errorResult("clipboard clipboardId must be a non-negative integer.");
	}
	if (!isOptionalNonNegInt(raw.offset)) {
		return errorResult("clipboard offset must be a non-negative integer.");
	}
	if (
		raw.maxBytes !== undefined &&
		(typeof raw.maxBytes !== "number" || !Number.isInteger(raw.maxBytes) || raw.maxBytes < 1)
	) {
		return errorResult("clipboard maxBytes must be a positive integer.");
	}
	const target = resolveTrackedTarget(raw.target, "clipboard", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const where: PaneHostScope = { host: entry.host };
	if (!deps.registry.canRead(entry.blockId, where)) {
		return errorResult(`Pane ${paneRef} cannot be read.`);
	}
	if (!deps.rex.readBlockClipboard) {
		return errorResult("Rex clipboard read is unavailable.");
	}
	if (entry.host !== undefined && entry.sessionId === undefined) {
		return errorResult(
			`Pane ${paneRef} runs on Rex host ${display(entry.host)} and has no recorded Rex session; cannot read its clipboard.`,
		);
	}
	const sessionId =
		entry.host !== undefined ? entry.sessionId! : (await deps.resolveSessionId());
	if (signal?.aborted) return errorResult("rex_pane clipboard aborted.");
	if (!sessionId) {
		return errorResult("Could not resolve Rex session ID for clipboard read.");
	}
	const res = await deps.rex.readBlockClipboard(
		sessionId,
		entry.blockId,
		{
			...(raw.clipboardId !== undefined ? { id: raw.clipboardId } : {}),
			...(raw.offset !== undefined ? { offset: raw.offset } : {}),
			...(raw.maxBytes !== undefined ? { maxBytes: raw.maxBytes } : {}),
		},
		signal,
		paneServerScope(entry),
	);
	if (!res.ok) {
		if (/not found:\s*(?:no clipboard write|clipboard write\b)/i.test(res.error)) {
			return errorResult(`No recent clipboard copy available for pane ${paneRef}.`, {
				action: "clipboard",
				blockId: entry.blockId,
				label: entry.label,
				reason: "not_found",
			});
		}
		return errorResult(`Failed to read clipboard for pane ${paneRef}: ${display(res.error)}`);
	}
	const { id, data, total, eof } = res.clipboard;
	const bytesRead = Buffer.byteLength(data, "utf8");
	const effectiveOffset = raw.offset ?? 0;
	const truncated = !eof;
	const offsetNote = effectiveOffset > 0 ? `, offset ${effectiveOffset}` : "";
	const moreNote = truncated ? ", more available" : "";
	const header = `Clipboard copy #${id} from ${paneRef} (${bytesRead}/${total} bytes${offsetNote}${moreNote}):`;
	return okResult(data.length > 0 ? `${header}\n${data}` : header, {
		action: "clipboard",
		blockId: entry.blockId,
		label: entry.label,
		...(entry.host ? { host: entry.host } : {}),
		id,
		total,
		offset: effectiveOffset,
		bytesRead,
		eof,
		truncated,
	});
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
	if (!deps.registry.canClose(entry.blockId, { host: entry.host })) {
		return errorResult(
			`Refusing to close ${paneRef}: only owned companion panes can be closed by the agent.`,
		);
	}
	const releaseSuppression = deps.suppressBlockEvents?.(entry.blockId, { host: entry.host });
	try {
		const closed = await deps.rex.closeBlocks([entry.blockId], signal, undefined, paneServerScope(entry));
		if (!closed.ok) {
			return errorResult(`Failed to close pane ${paneRef}: ${display(closed.error)}`);
		}
		removeClosedBlock(deps, entry);
		return okResult(`Closed owned Rex pane ${paneRef}.`);
	} finally {
		releaseSuppression?.();
	}
}

/** Parameters only `layout` takes; every other action rejects them. */
const LAYOUT_ONLY_PARAMS = ["op", "anchor", "direction", "side", "zoom"] as const;
/** Pane-targeting parameters a layout op may take; one it does not take is rejected rather than ignored. */
const LAYOUT_PANE_PARAMS = ["target", "anchor", "direction", "side", "ratio", "zoom"] as const;
const LAYOUT_PLACEMENT_PARAMS = ["target", "anchor", "direction", "side", "ratio"] as const;
const LAYOUT_OP_PARAMS: Readonly<Record<LayoutOp, readonly string[]>> = {
	zoom: ["target", "zoom"],
	resize: ["target", "anchor", "direction", "ratio"],
	float: ["target"],
	dock: LAYOUT_PLACEMENT_PARAMS,
	move: LAYOUT_PLACEMENT_PARAMS,
	swap: ["target", "anchor"],
	park: ["target"],
	presets: [],
};
const DEFAULT_LAYOUT_RATIO_PERCENT = 50;

/** A pane a layout op acts on: this OMP pane, or a tracked one, with where it lives. */
interface LayoutBlock {
	readonly blockId: string;
	readonly label: string;
	readonly isSelf: boolean;
	readonly host: string | undefined;
	readonly sessionId: string;
}

type LayoutBlockResolution =
	| { readonly ok: true; readonly block: LayoutBlock }
	| { readonly ok: false; readonly result: RexPaneToolResult };

/** The local Rex session, resolved only when a local pane needs it. */
type LocalSessionResolver = () => Promise<SessionResolution>;

/**
 * The pane a layout op names: "self" (or REX_BLOCK) when `allowSelf`, otherwise a tracked pane. An untracked
 * sibling pane never resolves, so the agent can only rearrange panes it owns or the user chose to watch.
 */
async function resolveLayoutBlock(
	deps: Pick<RexPaneToolDeps, "registry" | "rexBlock">,
	op: LayoutOp,
	rawValue: unknown,
	opts: { readonly fieldName: string; readonly allowSelf: boolean; readonly localSession: LocalSessionResolver },
): Promise<LayoutBlockResolution> {
	const { fieldName, allowSelf, localSession } = opts;
	const fail = (message: string): LayoutBlockResolution => ({ ok: false, result: errorResult(message) });
	if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
		return fail(
			`layout ${op} requires ${fieldName}: a tracked pane (block ID, short ID, or label)${allowSelf ? ' or "self"' : ""}.`,
		);
	}
	const trimmed = rawValue.trim();
	if (trimmed.toLowerCase() === "self" || trimmed === deps.rexBlock) {
		if (!allowSelf) {
			return fail(`Cannot ${op} the current OMP pane (self); pass a tracked pane as ${fieldName}.`);
		}
		const session = await localSession();
		if (!session.ok) return session;
		return {
			ok: true,
			block: { blockId: deps.rexBlock, label: "self", isSelf: true, host: undefined, sessionId: session.sessionId },
		};
	}
	const resolved = deps.registry.resolveTarget(trimmed);
	if (!resolved.ok) return fail(resolved.error);
	const { entry } = resolved;
	let sessionId: string;
	if (entry.host !== undefined) {
		if (entry.sessionId === undefined) {
			return fail(
				`Pane ${formatPaneRef(entry.label, entry.blockId)} on host ${display(entry.host)} has no recorded Rex session, so its layout cannot be changed.`,
			);
		}
		sessionId = entry.sessionId;
	} else {
		const session = await localSession();
		if (!session.ok) return session;
		sessionId = session.sessionId;
	}
	return {
		ok: true,
		block: { blockId: entry.blockId, label: entry.label, isSelf: false, host: entry.host, sessionId },
	};
}

/** An error unless both panes are in one Rex host and session, and are two different panes. */
function checkSameLayoutPlace(op: LayoutOp, target: LayoutBlock, anchor: LayoutBlock): RexPaneToolResult | undefined {
	if (!sameRexHost(target.host, anchor.host) || target.sessionId !== anchor.sessionId) {
		return errorResult(`layout ${op} needs target and anchor in the same Rex host and session.`);
	}
	if (target.blockId === anchor.blockId) {
		return errorResult(`layout ${op} needs target and anchor to be different panes.`);
	}
	return undefined;
}

function layoutBlockRef(block: LayoutBlock): string {
	return formatPaneRef(block.label, block.blockId);
}

function layoutDetails(op: LayoutOp, block: LayoutBlock, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { action: "layout", op, blockId: block.blockId, label: block.label, ...paneLocation(block.host, block.sessionId), ...extra };
}

/** Records a tracked pane as parked or docked; this OMP pane is not tracked, so it has no such state. */
function recordLayoutParked(deps: Pick<RexPaneToolDeps, "registry" | "onRegistryChanged">, block: LayoutBlock, parked: boolean): void {
	if (block.isSelf) return;
	if (deps.registry.recordParked(block.blockId, parked, { host: block.host })) deps.onRegistryChanged();
}

function handleLayoutPresets(ctx?: RexPaneToolContext): RexPaneToolResult {
	const loaded = loadProjectPresets(ctx?.cwd || process.cwd());
	const where = display(loaded.path, MAX_CWD_DISPLAY_CHARS);
	if (!loaded.ok) {
		return errorResult(`Cannot load layout presets from ${where}: ${display(loaded.error)}`);
	}
	if (!loaded.found || loaded.presets.length === 0) {
		return okResult(`No project layout presets found at ${where}.`, {
			action: "layout",
			op: "presets",
			found: loaded.found,
			presets: [],
		});
	}
	return okResult(formatPresetsList(loaded.presets, loaded.path), {
		action: "layout",
		op: "presets",
		found: true,
		presets: loaded.presets.map((p) => ({
			name: p.name,
			description: p.description,
			paneCount: p.paneCount,
			paneLabels: [...p.paneLabels],
			readyCount: p.readyCount,
		})),
	});
}

async function handleLayout(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	if (!isValidLayoutOp(raw.op)) {
		return errorResult(`layout requires op: one of ${LAYOUT_OPS.join(", ")}.`);
	}
	const op = raw.op;
	const misplaced = LAYOUT_PANE_PARAMS.filter((key) => raw[key] !== undefined && !LAYOUT_OP_PARAMS[op].includes(key));
	if (misplaced.length > 0) {
		return errorResult(`layout ${op} does not accept ${misplaced.join(", ")}.`);
	}
	if (op === "presets") return handleLayoutPresets(ctx);

	if (!isOptionalBoolean(raw.zoom)) return errorResult("layout zoom must be a boolean.");
	if (raw.direction !== undefined && !isValidLayoutDirection(raw.direction)) {
		return errorResult(`layout direction must be one of: ${LAYOUT_DIRECTIONS.join(", ")}.`);
	}
	if (raw.side !== undefined && !isValidLayoutSide(raw.side)) {
		return errorResult(`layout side must be one of: ${LAYOUT_SIDES.join(", ")}.`);
	}
	if (!isOptionalFiniteNumber(raw.ratio)) {
		return errorResult("layout ratio must be a finite number between 10 and 90.");
	}
	const direction = raw.direction;
	const side = raw.side;
	const ratioPercent = raw.ratio !== undefined ? clampInt(raw.ratio, 10, 90) : undefined;

	let localSession: Promise<SessionResolution> | undefined;
	const resolveLocalSession: LocalSessionResolver = () =>
		(localSession ??= resolveSessionOrError(deps, `layout ${op}`, signal));
	const resolve = (value: unknown, fieldName: string, allowSelf = true) =>
		resolveLayoutBlock(deps, op, value, { fieldName, allowSelf, localSession: resolveLocalSession });
	const unsupported = (): RexPaneToolResult => errorResult(`This Rex client does not support layout ${op}.`);
	const failed = (block: LayoutBlock, error: string): RexPaneToolResult =>
		errorResult(`Failed to ${op} pane ${layoutBlockRef(block)}: ${display(error)}`);

	/** The target and anchor of a two-pane op; with `defaultSelfAnchor`, a local target's missing anchor is this OMP pane. */
	const resolvePair = async (
		defaultSelfAnchor: boolean,
	): Promise<
		| { readonly ok: true; readonly target: LayoutBlock; readonly anchor: LayoutBlock }
		| { readonly ok: false; readonly result: RexPaneToolResult }
	> => {
		const target = await resolve(raw.target, "target");
		if (!target.ok) return target;
		let anchorValue = raw.anchor;
		if (anchorValue === undefined && defaultSelfAnchor) {
			if (target.block.host !== undefined) {
				return {
					ok: false,
					result: errorResult(`layout ${op} requires anchor for a pane on a remote host: a pane of the same Rex session.`),
				};
			}
			anchorValue = "self";
		}
		const anchor = await resolve(anchorValue, "anchor");
		if (!anchor.ok) return anchor;
		const mismatch = checkSameLayoutPlace(op, target.block, anchor.block);
		if (mismatch) return { ok: false, result: mismatch };
		return { ok: true, target: target.block, anchor: anchor.block };
	};

	switch (op) {
		case "zoom": {
			if (!deps.rex.zoomBlock) return unsupported();
			const target = await resolve(raw.target ?? "self", "target");
			if (!target.ok) return target.result;
			const block = target.block;
			const res = await deps.rex.zoomBlock(block.sessionId, block.blockId, raw.zoom, signal, paneServerScope(block));
			if (!res.ok) return failed(block, res.error);
			return okResult(`${res.zoomed ? "Zoomed" : "Unzoomed"} ${layoutBlockRef(block)}.`, layoutDetails(op, block, { zoomed: res.zoomed }));
		}
		case "resize": {
			if (!deps.rex.resizePane) return unsupported();
			if (direction === undefined) return errorResult("layout resize requires direction (horizontal or vertical).");
			if (ratioPercent === undefined) {
				return errorResult("layout resize requires ratio: the target's size percentage (10-90).");
			}
			const pair = await resolvePair(false);
			if (!pair.ok) return pair.result;
			const { target, anchor } = pair;
			const res = await deps.rex.resizePane(
				target.sessionId,
				{
					direction,
					beforeBlockId: target.blockId,
					afterBlockId: anchor.blockId,
					ratio: ratioPercent / 100,
				},
				signal,
				paneServerScope(target),
			);
			if (!res.ok) return failed(target, res.error);
			return okResult(
				`Resized ${layoutBlockRef(target)} to ${ratioPercent}% against ${layoutBlockRef(anchor)} (${direction}).`,
				layoutDetails(op, target, { anchorBlockId: anchor.blockId, direction, ratio: ratioPercent }),
			);
		}
		case "float": {
			if (!deps.rex.floatBlock) return unsupported();
			const target = await resolve(raw.target, "target");
			if (!target.ok) return target.result;
			const block = target.block;
			const res = await deps.rex.floatBlock(block.sessionId, block.blockId, undefined, signal, paneServerScope(block));
			if (!res.ok) return failed(block, res.error);
			recordLayoutParked(deps, block, false);
			return okResult(`Floated ${layoutBlockRef(block)}.`, layoutDetails(op, block));
		}
		case "dock":
		case "move": {
			if (!deps.rex.moveBlock) return unsupported();
			const pair = await resolvePair(op === "dock");
			if (!pair.ok) return pair.result;
			const { target, anchor } = pair;
			const placement = { direction: direction ?? "horizontal", side: side ?? "after" };
			const percent = ratioPercent ?? DEFAULT_LAYOUT_RATIO_PERCENT;
			const res = await deps.rex.moveBlock(
				target.sessionId,
				{ blockId: target.blockId, anchorBlockId: anchor.blockId, ...placement, ratio: percent / 100 },
				signal,
				paneServerScope(target),
			);
			if (!res.ok) return failed(target, res.error);
			recordLayoutParked(deps, target, false);
			return okResult(
				`${op === "dock" ? "Docked" : "Moved"} ${layoutBlockRef(target)} ${placement.side} ${layoutBlockRef(anchor)} (${placement.direction}, ${percent}%).`,
				layoutDetails(op, target, { anchorBlockId: anchor.blockId, ...placement, ratio: percent }),
			);
		}
		case "swap": {
			if (!deps.rex.swapBlocks) return unsupported();
			const pair = await resolvePair(false);
			if (!pair.ok) return pair.result;
			const { target, anchor } = pair;
			const res = await deps.rex.swapBlocks(target.sessionId, target.blockId, anchor.blockId, signal, paneServerScope(target));
			if (!res.ok) return failed(target, res.error);
			return okResult(
				`Swapped ${layoutBlockRef(target)} with ${layoutBlockRef(anchor)}.`,
				layoutDetails(op, target, { anchorBlockId: anchor.blockId }),
			);
		}
		case "park": {
			if (!deps.rex.detachBlock) return unsupported();
			const target = await resolve(raw.target, "target", false);
			if (!target.ok) return target.result;
			const block = target.block;
			const res = await deps.rex.detachBlock(block.sessionId, block.blockId, signal, paneServerScope(block));
			if (!res.ok) return failed(block, res.error);
			recordLayoutParked(deps, block, true);
			return okResult(
				`Parked ${layoutBlockRef(block)}: detached from the window layout and still running. Use layout dock or float to bring it back.`,
				layoutDetails(op, block),
			);
		}
	}
}

async function handleHandoff(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
	onProgress?: PaneWaitProgressCallback,
): Promise<RexPaneToolResult> {
	if (raw.host !== undefined || raw.session !== undefined) {
		return errorResult("handoff runs in the local Rex session; host and session do not apply.");
	}
	const common = validateCommonSpawnArgs(raw, "handoff");
	if (!common.ok) return common.result;
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
		return errorResult("handoff prompt must be a string.");
	}
	const rejectedForHandoff = ["waitFor", "stopOnBlocked", "port", "pattern", "ignoreCase", "sinceLastRead"];
	if (rejectedForHandoff.some((key) => isExplicit(raw, key))) {
		return errorResult(
			"handoff always waits for the pane to exit; waitFor, stopOnBlocked, port, pattern, ignoreCase, and sinceLastRead do not apply to handoff.",
		);
	}
	const waitArgs = validateWaitOutputArgs(raw, "handoff");
	if (!waitArgs.ok) return waitArgs.result;
	if (!isOptionalBoolean(raw.allowDetached)) return errorResult("handoff allowDetached must be a boolean.");

	const session = await resolveSessionOrError(deps, "handoff", signal);
	if (!session.ok) return session.result;

	if (raw.allowDetached !== true && deps.getSessionClients) {
		// A fresh answer: a handoff that opens where nobody can see it would wait out its whole timeout.
		const clients = await deps.getSessionClients(session.sessionId, { force: true, signal });
		if (signal?.aborted) return errorResult("rex_pane handoff aborted.");
		if (clients !== null && !clients.hasInteractiveApp) {
			return {
				content: [
					{
						type: "text",
						text: "Cannot start interactive handoff: no interactive Rex app client is attached to this session. Attach a Rex app first, or retry with allowDetached: true to wait for a client to attach.",
					},
				],
				isError: true,
				details: { error: "no_interactive_client" },
			};
		}
	}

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
		return errorResult(`Failed to spawn handoff pane: ${display(spawned.error)}`);
	}
	const spawnWarning = spawned.warning ? display(spawned.warning) : undefined;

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
		condition: { kind: "exit" },
		timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? 300, 5, 3600),
		closeOn: resolveCloseOn(waitArgs.value.closeOnExit, { omitted: "clean", whenTrue: "any_exit" }),
		includeOutput: waitArgs.value.includeOutput,
		maxLines: resolveMaxLines(waitArgs.value.lines, deps.config),
		warnings: spawnWarning ? [spawnWarning] : [],
		extraDetails: { action: "handoff", placement: entry.placement },
		timers,
		signal,
		onProgress,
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
	onProgress?: PaneWaitProgressCallback,
): Promise<RexPaneToolResult> {
	const waitArgs = validateWaitArgs(raw, "wait");
	if (!waitArgs.ok) return waitArgs.result;

	if (raw.target !== undefined && raw.targets !== undefined) {
		return errorResult("wait accepts either target or targets, not both.");
	}
	if (raw.targets !== undefined) {
		return handleMultiWait(raw, waitArgs.value, deps, timers, signal, onProgress);
	}
	if (raw.target === undefined) {
		return errorResult("wait requires target (one pane) or targets (several panes).");
	}
	if (isExplicit(raw, "returnWhen")) {
		return errorResult("wait returnWhen applies only with targets.");
	}

	const closeOn = resolveCloseOn(waitArgs.value.closeOnExit, { omitted: "never", whenTrue: "clean" });
	const target = resolveWaitTarget(raw.target, closeOn !== "never", deps.registry);
	if (!target.ok) return target.result;
	const { entry } = target;
	const condition = resolveWaitCondition(waitArgs.value.spec, entry.workerMode);
	return reportResult(
		await runPaneWait(deps, {
			action: "wait",
			entry,
			condition,
			timeoutSeconds: clampInt(waitArgs.value.timeoutSeconds ?? defaultWaitTimeoutSeconds([condition]), 1, 3600),
			closeOn,
			includeOutput: waitArgs.value.includeOutput,
			maxLines: resolveMaxLines(waitArgs.value.lines, deps.config),
			timers,
			signal,
			onProgress,
		}),
	);
}

async function handleMultiWait(
	raw: Record<string, unknown>,
	args: WaitArgs,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	onProgress?: PaneWaitProgressCallback,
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
	if (raw.returnWhen !== undefined && !isValidReturnWhen(raw.returnWhen)) {
		return errorResult(
			`Invalid wait returnWhen "${String(raw.returnWhen)}". Expected one of: ${RETURN_WHEN_MODES.join(", ")}.`,
		);
	}

	const closeOn = resolveCloseOn(args.closeOnExit, { omitted: "never", whenTrue: "clean" });
	// Every target is resolved and checked before any wait starts.
	const entries: PaneEntry[] = [];
	const seen = new Set<string>();
	for (const value of targets) {
		const target = resolveWaitTarget(value, closeOn !== "never", deps.registry);
		if (!target.ok) return target.result;
		const { entry } = target;
		const key = paneKey(entry.blockId, entry.host);
		if (seen.has(key)) {
			return errorResult(
				`wait targets must name distinct panes; ${formatPaneRef(entry.label, entry.blockId)} appears more than once.`,
			);
		}
		seen.add(key);
		entries.push(entry);
	}

	const conditions = entries.map((entry) => resolveWaitCondition(args.spec, entry.workerMode));
	return reportResult(
		await runMultiPaneWait(deps, {
			entries,
			spec: args.spec,
			returnWhen: raw.returnWhen ?? "all",
			timeoutSeconds: clampInt(args.timeoutSeconds ?? defaultWaitTimeoutSeconds(conditions), 1, 3600),
			closeOn,
			includeOutput: args.includeOutput,
			maxLines: resolveMaxLines(args.lines, deps.config),
			timers,
			signal,
			onProgress,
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

	const remote = validateRemoteArgs(raw, "agents");
	if (!remote.ok) return remote.result;
	const { host, session } = remote.value;
	// A remote host's sessions are its own: its whole server is scanned unless one session is named.
	const scope: AgentRadarScope = raw.scope ?? (host !== undefined ? "server" : "session");
	const state: AgentRadarStateFilter = raw.state ?? "all";
	const includeSelf = raw.includeSelf === true;

	let currentSessionId: string | null = null;
	let remoteSessionId: string | undefined;
	if (host !== undefined) {
		if (session !== undefined) {
			const found = await findRemoteSession(deps, "agents", host, session, signal);
			if (!found.ok) return found.result;
			remoteSessionId = found.sessionId;
		} else if (scope === "session") {
			return errorResult(
				'agents scope "session" on a host needs session (an ID or label on that host); omit scope to scan its whole server.',
			);
		}
	} else if (scope === "session") {
		const local = await resolveSessionOrError(deps, "agents", signal);
		if (!local.ok) return local.result;
		currentSessionId = local.sessionId;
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
		{
			scope,
			state,
			includeSelf,
			redactForeignText: true,
			...(host !== undefined ? { host } : {}),
			...(remoteSessionId !== undefined ? { sessionId: remoteSessionId } : {}),
			signal,
		},
	);
	if (!res.ok) {
		return errorResult(`Failed to scan Rex agents: ${display(res.error)}`);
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
		...(host !== undefined ? { host } : {}),
	});
}

function isAmbiguousSpawnFailure(error: string, signal?: AbortSignal): boolean {
	if (signal?.aborted === true) return true;
	if (
		error === "aborted" ||
		error === "rex_timeout" ||
		error === "rex_output_too_large" ||
		error === "invalid_rex_json"
	) {
		return true;
	}
	return /timed?\s*out|context deadline exceeded|context canceled|broken pipe|connection reset|\bEOF\b|exited with signal/i.test(
		error,
	);
}

async function handleWorker(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	timers: PaneWaitTimers,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
	onProgress?: PaneWaitProgressCallback,
): Promise<RexPaneToolResult> {
	const worker = parseOmpWorkerOptions(raw);
	if (!worker.ok) return errorResult(worker.error);
	const labelCwd = validateLabelCwd(raw, "worker");
	if (!labelCwd.ok) return labelCwd.result;
	const layout = validatePlacementArgs(raw, "worker");
	if (!layout.ok) return layout.result;
	const waitValidated = validateSpawnWaitArgs(raw, "worker");
	if (!waitValidated.ok) return waitValidated.result;
	const waitArgs = waitValidated.value;
	const remote = validateRemoteArgs(raw, "worker");
	if (!remote.ok) return remote.result;
	const { host } = remote.value;
	if (worker.options.worktree !== undefined && host !== undefined) {
		return errorResult("worker worktree isolation is supported only for local workers, not remote hosts.");
	}

	const { mode } = worker.options;
	// A remote host runs omp from its own PATH, never this machine's path.
	const command = buildOmpWorkerCommand(
		host !== undefined ? "omp" : (deps.ompBinPath ?? resolveOmpBinPath()),
		worker.options,
	);

	const session = await resolveSpawnSession(deps, "worker", remote.value, signal);
	if (!session.ok) return session.result;
	const location = paneLocation(host, session.sessionId);

	const warnings: string[] = [];
	const spawnEnv = await resolveWorkerSpawnEnv(deps, warnings, signal, host);
	if (signal?.aborted) return errorResult("rex_pane worker aborted.");

	const placement = await resolveSpawnPlacement(deps, layout.value.placement, host, session.sessionId, signal);
	if (placement === null) return errorResult("rex_pane worker aborted.");
	const { label, cwd: resolvedCwd } = resolveSpawnLabelAndCwd(
		{ command, ...labelCwd.value },
		deps.registry,
		ctx,
		"omp-worker",
		host !== undefined,
	);

	let cwd = resolvedCwd;
	let createdWorktree: CreatedWorkerWorktree | undefined;
	const git =
		worker.options.worktree !== undefined
			? (deps.git ?? createDefaultGitProcessPort())
			: undefined;
	if (worker.options.worktree !== undefined && git) {
		const sourceCwd = resolvedCwd ?? ctx?.cwd ?? process.cwd();
		const created = await createWorkerWorktree(git, {
			sourceCwd,
			worktree: worker.options.worktree,
			label,
			baseRef: worker.options.worktreeBase,
			initialLeaseState: "pending",
			env: deps.env,
			homeDir: deps.homeDir,
			signal,
		});
		if (!created.ok) {
			return errorResult(created.error);
		}
		createdWorktree = created.worktree;
		cwd = createdWorktree.path;
		if (signal?.aborted) {
			try {
				await rollbackWorkerWorktree(git, createdWorktree, {
					env: deps.env,
					homeDir: deps.homeDir,
				});
			} catch {
				// Best-effort rollback on abort.
			}
			return errorResult("rex_pane worker aborted.");
		}
	}

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			...(host !== undefined ? { server: host } : { anchorBlockId: deps.rexBlock }),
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
		let worktreeNote = "";
		if (createdWorktree && git) {
			// Retain the checkout whenever server-side pane creation cannot be ruled out.
			const ambiguous = isAmbiguousSpawnFailure(spawned.error, signal);
			if (ambiguous) {
				updateWorkerWorktreeLeaseState(createdWorktree, "ambiguous", {
					env: deps.env,
					homeDir: deps.homeDir,
				});
				worktreeNote = ` Retained worktree ${display(createdWorktree.path, MAX_CWD_DISPLAY_CHARS)} (branch ${createdWorktree.branch}) because spawn outcome was ambiguous; clean up via /rex worktrees if unused.`;
			} else {
				try {
					const rolled = await rollbackWorkerWorktree(git, createdWorktree, {
						env: deps.env,
						homeDir: deps.homeDir,
					});
					if (!rolled.ok) {
						updateWorkerWorktreeLeaseState(createdWorktree, "ambiguous", {
							env: deps.env,
							homeDir: deps.homeDir,
						});
						worktreeNote = ` Worktree ${display(createdWorktree.path, MAX_CWD_DISPLAY_CHARS)} (branch ${createdWorktree.branch}) was retained (${display(rolled.error)}).`;
					} else if (!rolled.branchDeleted) {
						worktreeNote = ` Worktree was rolled back, but branch ${createdWorktree.branch} could not be deleted.`;
					}
				} catch (err) {
					updateWorkerWorktreeLeaseState(createdWorktree, "ambiguous", {
						env: deps.env,
						homeDir: deps.homeDir,
					});
					const msg = err instanceof Error ? err.message : String(err);
					worktreeNote = ` Worktree ${display(createdWorktree.path, MAX_CWD_DISPLAY_CHARS)} (branch ${createdWorktree.branch}) was retained (${display(msg)}).`;
				}
			}
		}
		return errorResult(`Failed to spawn omp worker pane: ${display(spawned.error)}${worktreeNote}`);
	}
	if (spawned.warning) warnings.push(display(spawned.warning));

	const worktreeInfo = createdWorktree
		? {
				path: createdWorktree.path,
				branch: createdWorktree.branch,
				repoRoot: createdWorktree.repoRoot,
			}
		: undefined;

	const entry = deps.registry.addOwned({
		blockId: spawned.blockId,
		label,
		placement: spawned.placement,
		command,
		cwd,
		...(worktreeInfo ? { worktree: worktreeInfo } : {}),
		...location,
		wakeOnFail: layout.value.wakeOnFail === true,
		workerMode: mode,
		createdAt: timers.nowMs(),
	});
	if (createdWorktree) {
		updateWorkerWorktreeLeaseState(createdWorktree, "registered", {
			env: deps.env,
			homeDir: deps.homeDir,
		});
	}
	deps.onRegistryChanged();

	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (signal?.aborted) {
		return errorResult(
			`rex_pane worker aborted after creating ${paneRef}; pane remains open and tracked.`,
		);
	}

	if (!waitArgs) {
		const lines = [
			`Spawned visible omp worker ${paneRef} (mode=${mode}, placement=${entry.placement})`,
			`  blockId: ${entry.blockId}`,
			...describeLocation(host, session.sessionId),
			...(cwd !== undefined ? [`  cwd: ${display(cwd, MAX_CWD_DISPLAY_CHARS)}`] : []),
			...(worktreeInfo
				? [
						`  worktree: ${display(worktreeInfo.path, MAX_CWD_DISPLAY_CHARS)} (branch ${display(worktreeInfo.branch, 128)})`,
					]
				: []),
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
			...(worktreeInfo ? { worktree: worktreeInfo } : {}),
			...location,
		});
	}

	return reportResult(
		await runPaneWait(deps, {
			action: "worker",
			entry,
			sessionId: session.sessionId,
			condition: resolveWaitCondition(waitArgs.spec, mode),
			timeoutSeconds: clampInt(waitArgs.timeoutSeconds ?? 300, 1, 3600),
			closeOn: resolveCloseOn(waitArgs.closeOnExit, { omitted: "never", whenTrue: "clean" }),
			includeOutput: waitArgs.includeOutput,
			maxLines: resolveMaxLines(waitArgs.lines, deps.config),
			warnings,
			extraDetails: {
				action: "worker",
				mode,
				placement: entry.placement,
				waited: true,
				...(worktreeInfo ? { worktree: worktreeInfo } : {}),
				...location,
			},
			timers,
			signal,
			onProgress,
		}),
	);
}

/**
 * The omp profile variables to pass with `--env`, or undefined when there are none or the Rex CLI
 * (on `host`, when given) predates the flag (0.1.0-preview.26); a dropped set is reported through
 * `warnings`.
 */
async function resolveWorkerSpawnEnv(
	deps: Pick<RexPaneToolDeps, "rex" | "env">,
	warnings: string[],
	signal?: AbortSignal,
	host?: string,
): Promise<Record<string, string> | undefined> {
	const env = pickWorkerEnv(deps.env ?? process.env);
	// PI_CODING_AGENT_DIR is a path on this machine; a remote omp keeps its own data directory.
	if (host !== undefined) delete env.PI_CODING_AGENT_DIR;
	const names = Object.keys(env);
	if (names.length === 0) return undefined;
	const server = await deps.rex.queryServerStatus(signal, paneServerScope({ host }));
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
			"Manage visible companion Rex terminal panes owned by this OMP session (or on a configured remote Rex host), scan active Rex agents, spawn visible omp workers, and read user-watched Rex panes. Supports spawn/list/read/send/close/inspect/reset/clipboard, blocking floating handoff, wait (exit, status, listening port, or output pattern; one pane or a fan-in over several), incremental or regex-filtered read, agents radar, and visible omp worker orchestration. Send guards against typing text into password prompts (canonical mode with echo off) unless allowHiddenInput=true. Pass host to spawn, worker, or agents to work on a remote host; its panes are then read, inspected, sent to, reset, waited on, and closed like local ones. The layout action arranges tracked panes and this OMP pane (zoom, resize, float, dock, move, swap, park) and lists the project's layout presets (presets; a user launches one with /rex layout <name>).",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [...REX_PANE_ACTIONS],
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
						"For spawn/worker: split-right, split-below, split-left, split-above, window, or float. When omitted, the configured default applies, except that a session with only iOS Rex apps attached gets 'window'.",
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
					anyOf: [
						{ type: "boolean" },
						{ type: "string", enum: [...CLOSE_ON_EXIT_MODES] },
					],
					description:
						"For handoff (default 'on_success'; true/'always' closes after any exit, false/'never' keeps it open), wait, or spawn/worker with wait=true (owned panes only, default 'never'): 'on_success' (or true) closes on exit 0 or status=done, 'always' closes after any exit, 'never' (or false) keeps the pane open. Port and pattern matches never close a pane. Rejected for watched panes except 'never'/false.",
				},
				includeOutput: {
					type: "boolean",
					description:
						"For wait, handoff, or spawn/worker with wait=true: include trailing captured output when done (default true); the read cursor moves past the output returned.",
				},
				includeSessionBlocks: {
					type: "boolean",
					description: "For list: also list untracked sibling terminal blocks in this OMP session's local Rex session.",
				},
				target: {
					type: "string",
					description:
						"For read/send/close/wait/inspect/reset/clipboard: full block ID, short ID suffix, or unique pane label. For wait, pass either target or targets.",
				},
				targets: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					maxItems: MAX_WAIT_TARGETS,
					description: `For wait: wait on 1-${MAX_WAIT_TARGETS} distinct panes at once (block IDs, short IDs, or labels) instead of target. All panes share waitFor, timeout, and options; see returnWhen.`,
				},
				lines: {
					type: "number",
					description:
						"For read/handoff/wait/spawn/worker: maximum trailing lines to return (default from config, max 2000). A sinceLastRead read still moves the cursor past new lines this cuts off.",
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
					description:
						"For agents: scan scope ('session' default, or 'server' across all Rex sessions; with host the default is 'server').",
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
				worktree: {
					anyOf: [{ type: "boolean" }, { type: "string" }],
					description:
						"For worker (local only): run in an isolated Git worktree (true for an auto-named omp-rex/* branch, or a branch suffix string).",
				},
				worktreeBase: {
					type: "string",
					description:
						"For worker with worktree: Git ref/commit to branch from (default HEAD).",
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
				returnWhen: {
					type: "string",
					enum: [...RETURN_WHEN_MODES],
					description:
						"For wait with targets: 'all' (default) returns once every pane settles or the shared timeout passes; 'any' returns when the first pane settles and reports the rest.",
				},
				port: {
					type: "number",
					description:
						"For wait or spawn/worker with wait=true: TCP port (1-65535) the pane must listen on; implies waitFor 'port'. Omit with waitFor 'port' to accept any listening port. Not combinable with pattern.",
				},
				pattern: {
					type: "string",
					description:
						"For read: only return lines matching this JavaScript regex (max 512 chars; Unicode mode, so \\p{L} works, when the pattern is valid there). For wait or spawn/worker with wait=true: wait until an output line matches; implies waitFor 'pattern'. Not combinable with port.",
				},
				ignoreCase: {
					type: "boolean",
					description: "For read/wait/spawn/worker: match pattern case-insensitively (default false). Requires pattern.",
				},
				sinceLastRead: {
					type: "boolean",
					description:
						"For read: return only output added since this pane's read cursor (the first read returns everything and sets the cursor). With pattern, only that new output is filtered and the cursor advances; a pattern read without sinceLastRead filters the full buffer and leaves the cursor alone. For wait (pattern waits only): only output after the cursor can match, and a match moves the cursor past the matched line. Without a cursor the whole buffer is searched (details.cursor='none'); if the cursor cannot be found (cleared or redrawn screen), output already on screen is treated as read (details.cursor='reset').",
				},
				host: {
					type: "string",
					description:
						"For spawn/worker/agents: run on this Rex host (a label from rex_remote hosts, or a server address) instead of this OMP session's Rex server. Remote panes are tracked like local ones, so read/send/close/list/wait need no host (handoff is local only). On a host, panes default to placement 'window' and start in the host's default directory unless cwd (a path on that host) is set; workers run omp from the host's PATH and get OMP_PROFILE/PI_PROFILE (not this machine's PI_CODING_AGENT_DIR) when its Rex supports --env.",
				},
				allowDetached: {
					type: "boolean",
					description:
						"For handoff: start the interactive handoff even when no interactive Rex app client is attached to this session (default false). Without it, handoff fails fast when the session is detached; with it, the pane opens and waits for a client to attach.",
				},
				session: {
					type: "string",
					description:
						"With host. For spawn/worker: the Rex session ID or label on that host to place the pane in (default: its first session, or a new 'omp-remote' session if it has none). For agents with scope 'session': the session to scan.",
				},
				op: {
					type: "string",
					enum: [...LAYOUT_OPS],
					description:
						"For layout: zoom (target defaults to self; zoom true/false, omit to toggle), resize (target, anchor, direction, ratio), float (target), dock (target; anchor defaults to self, required for a remote pane; optional direction, side, ratio), move (target, anchor; optional direction, side, ratio), swap (target, anchor), park (a tracked target, never self: detaches it from the layout), or presets (list the project's .omp/omp-rex.json presets). Targets and anchors are tracked panes or 'self'; two-pane ops need both in the same Rex host and session.",
				},
				anchor: {
					type: "string",
					description: "For layout resize/dock/move/swap: the pane the target is arranged against (block ID, short ID, label, or 'self').",
				},
				direction: {
					type: "string",
					enum: [...LAYOUT_DIRECTIONS],
					description: "For layout resize (required), dock, and move: split direction (default horizontal for dock/move).",
				},
				side: {
					type: "string",
					enum: [...LAYOUT_SIDES],
					description: "For layout dock/move: which side of the anchor the target lands on (default after).",
				},
				zoom: {
					type: "boolean",
					description: "For layout zoom: true zooms, false unzooms; omit to toggle.",
				},
				allowHiddenInput: {
					type: "boolean",
					description:
						"For send: allow sending literal text even when the terminal has echo disabled in canonical mode (password/passphrase prompt). Default false.",
				},
				clipboardId: {
					type: "integer",
					minimum: 0,
					description:
						"For clipboard: specific OSC 52 copy ID to read (omit or 0 for the newest copy).",
				},
				offset: {
					type: "integer",
					minimum: 0,
					description: "For clipboard: byte offset to start reading from (default 0).",
				},
				maxBytes: {
					type: "integer",
					minimum: 1,
					maximum: MAX_CLIPBOARD_READ_BYTES,
					description: `For clipboard: maximum bytes to return (default ${DEFAULT_CLIPBOARD_READ_BYTES}, max ${MAX_CLIPBOARD_READ_BYTES}).`,
				},
			},
			required: ["action"],
		},

		renderCall(args, options, theme) {
			return renderRexPaneCall(args, options, theme);
		},

		renderResult(result, options, theme, args) {
			return renderRexPaneResult(result, options, theme, args);
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (signal?.aborted) {
				return errorResult("rex_pane operation aborted.");
			}
			const raw = asRecord(params);
			if (!raw) {
				return errorResult("rex_pane requires an object parameter payload.");
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && raw.action !== "wait") {
				const misplaced = ["targets", "returnWhen"].filter((key) => isExplicit(raw, key));
				if (misplaced.length > 0) {
					const verb = misplaced.length === 1 ? "it applies" : "they apply";
					return errorResult(`${raw.action} does not accept ${misplaced.join(" or ")}; ${verb} only to wait.`);
				}
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && raw.action !== "handoff") {
				if (isExplicit(raw, "allowDetached")) {
					return errorResult(`${raw.action} does not accept allowDetached; it applies only to handoff.`);
				}
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && !HOST_OPTION_ACTIONS[raw.action]) {
				const misplaced = ["host", "session"].filter((key) => raw[key] !== undefined);
				if (misplaced.length > 0) {
					return errorResult(
						`${raw.action} does not accept ${misplaced.join(", ")}; tracked panes route to their own host automatically.`,
					);
				}
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && raw.action !== "layout") {
				const misplaced = LAYOUT_ONLY_PARAMS.filter((key) => raw[key] !== undefined);
				if (misplaced.length > 0) {
					const verb = misplaced.length === 1 ? "it applies" : "they apply";
					return errorResult(`${raw.action} does not accept ${misplaced.join(", ")}; ${verb} only to layout.`);
				}
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && raw.action !== "send") {
				if (isExplicit(raw, "allowHiddenInput")) {
					return errorResult(`${raw.action} does not accept allowHiddenInput; it applies only to send.`);
				}
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && raw.action !== "clipboard") {
				const misplaced = CLIPBOARD_ONLY_PARAMS.filter((key) => raw[key] !== undefined);
				if (misplaced.length > 0) {
					const verb = misplaced.length === 1 ? "it applies" : "they apply";
					return errorResult(`${raw.action} does not accept ${misplaced.join(", ")}; ${verb} only to clipboard.`);
				}
			}

			if (typeof raw.action === "string" && VALID_ACTIONS.has(raw.action) && raw.action !== "worker") {
				const misplaced = WORKER_WORKTREE_ONLY_PARAMS.filter((key) => raw[key] !== undefined);
				if (misplaced.length > 0) {
					const verb = misplaced.length === 1 ? "it applies" : "they apply";
					return errorResult(`${raw.action} does not accept ${misplaced.join(", ")}; ${verb} only to worker.`);
				}
			}

			const onProgress = makeProgressEmitter(onUpdate);
			switch (raw.action) {
				case "spawn":
					return handleSpawn(raw, deps, timers, signal, ctx, onProgress);
				case "list":
					return handleList(raw, deps, nowMs, signal);
				case "read":
					return handleRead(raw, deps, nowMs, signal);
				case "send":
					return handleSend(raw, deps, nowMs, signal);
				case "close":
					return handleClose(raw, deps, signal);
				case "handoff":
					return handleHandoff(raw, deps, timers, signal, ctx, onProgress);
				case "wait":
					return handleWait(raw, deps, timers, signal, onProgress);
				case "agents":
					return handleAgents(raw, deps, nowMs, signal);
				case "worker":
					return handleWorker(raw, deps, timers, signal, ctx, onProgress);
				case "layout":
					return handleLayout(raw, deps, signal, ctx);
				case "inspect":
					return handleInspect(raw, deps, nowMs, signal);
				case "reset":
					return handleReset(raw, deps, signal);
				case "clipboard":
					return handleClipboard(raw, deps, signal);
				default:
					return errorResult(
						`Unknown rex_pane action "${String(raw.action)}". Expected spawn, list, read, send, close, handoff, wait, agents, worker, layout, inspect, reset, or clipboard.`,
					);
			}
		},
	};
}
