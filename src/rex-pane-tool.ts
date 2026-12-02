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
	formatPaneRef,
	formatPaneSummary,
	formatSiblingTerminalSummary,
	getUntrackedSiblingTerminals,
	normalizeProgramState,
	refreshPaneMetadata,
	shortBlockId,
	type PaneEntry,
	type PaneRegistry,
	type WorkerMode,
} from "./pane-registry.ts";
import type { ReleaseBlockSuppression, SuppressBlockEventsOptions } from "./pane-watcher.ts";
import {
	AGENT_RADAR_SCOPES,
	AGENT_RADAR_STATES,
	WORKER_APPROVAL_MODES,
	WORKER_MODES,
	WORKER_THINKING_LEVELS,
	buildOmpWorkerCommand,
	formatAgentRadar,
	formatStatusDetail,
	isValidAgentRadarScope,
	isValidAgentRadarStateFilter,
	isValidWorkerMode,
	scanAgents,
	type AgentRadarScope,
	type AgentRadarStateFilter,
} from "./rex-agents.ts";
import {
	asRecord,
	parseSessionEventLine,
	resolveOmpBinPath,
	type RexBlockInfo,
	type RexClient,
	type RexEventStreamHandle,
	type RexProgramStatus,
	type RexSessionEvent,
	type RexWaitResult,
} from "./rex.ts";
import { sanitizeSingleLine, tailBoundedOutput } from "./text.ts";

const SHELL_MODES = ["login", "interactive", "none"] as const;
type ShellMode = (typeof SHELL_MODES)[number];
const VALID_SHELL_MODES: ReadonlySet<string> = new Set(SHELL_MODES);

const WAIT_FOR_MODES = ["auto", "exit", "status"] as const;
export type WaitForMode = (typeof WAIT_FOR_MODES)[number];
const VALID_WAIT_FOR_MODES: ReadonlySet<string> = new Set(WAIT_FOR_MODES);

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
	readonly thinking?: string;
	readonly approvalMode?: string;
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
		| "subscribeSessionEvents"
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
	readonly subscribeBlockEvents?: (
		blockId: string,
		listener: (event: RexSessionEvent) => void,
	) => () => void;
	readonly ompBinPath?: string;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

const MAX_READ_OUTPUT_CHARS = 65_536;
const MAX_PANE_LABEL_CHARS = 64;
const MAX_HANDOFF_PROMPT_CHARS = 160;

function errorResult(message: string): RexPaneToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

function okResult(text: string, details?: Record<string, unknown>): RexPaneToolResult {
	return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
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

function formatBoundedCapture(
	captured: { readonly text: string; readonly truncated?: boolean },
	maxLines: number,
): { readonly banner?: string; readonly text: string } {
	const bounded = tailBoundedOutput(captured.text, maxLines, MAX_READ_OUTPUT_CHARS);
	let banner: string | undefined;
	if (bounded.charTruncated) {
		banner = `[output truncated to last ${MAX_READ_OUTPUT_CHARS} chars; showing last ${bounded.shownLines} of ${bounded.totalLines} lines]`;
	} else if (captured.truncated) {
		banner = `[output truncated from large scrollback; showing last ${bounded.shownLines} lines]`;
	} else if (bounded.truncated) {
		banner = `[showing last ${bounded.shownLines} of ${bounded.totalLines} lines]`;
	}
	return { banner, text: bounded.text };
}

function removeClosedBlock(
	deps: Pick<RexPaneToolDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
): void {
	deps.registry.remove(blockId);
	deps.onBlocksClosed?.([blockId]);
	deps.onRegistryChanged();
}

function applyWaitOutcomeToRegistry(
	deps: Pick<RexPaneToolDeps, "registry" | "onBlocksClosed" | "onRegistryChanged">,
	blockId: string,
	waited: Extract<RexWaitResult, { readonly ok: true }>,
	nowMs: () => number,
): void {
	if (waited.outcome === "exited") {
		deps.registry.hydrateExit(blockId, {
			exitCode: waited.exitCode,
			...(waited.error ? { error: waited.error } : {}),
			at: nowMs(),
		});
	} else if (waited.outcome === "closed") {
		removeClosedBlock(deps, blockId);
	}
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

interface CommonSpawnArgs {
	readonly command: readonly string[];
	readonly label?: string;
	readonly cwd?: string;
	readonly shell: ShellMode;
}

function validateCommonSpawnArgs(
	raw: Record<string, unknown>,
	action: "spawn" | "handoff",
):
	| { readonly ok: true; readonly args: CommonSpawnArgs }
	| { readonly ok: false; readonly result: RexPaneToolResult } {
	if (!isStringArray(raw.command) || raw.command.length === 0 || raw.command[0].length === 0) {
		return {
			ok: false,
			result: errorResult(`${action} requires a non-empty command array of strings.`),
		};
	}
	if (raw.label !== undefined && typeof raw.label !== "string") {
		return { ok: false, result: errorResult(`${action} label must be a string.`) };
	}
	if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
		return { ok: false, result: errorResult(`${action} cwd must be a string.`) };
	}
	if (raw.shell !== undefined && !isValidShellMode(raw.shell)) {
		return {
			ok: false,
			result: errorResult(`${action} shell must be "login", "interactive", or "none".`),
		};
	}
	return {
		ok: true,
		args: {
			command: raw.command,
			label: raw.label,
			cwd: raw.cwd,
			shell: raw.shell ?? "login",
		},
	};
}

function resolveSpawnLabelAndCwd(
	args: Pick<CommonSpawnArgs, "command" | "label" | "cwd">,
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
	nowMs: () => number,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	const common = validateCommonSpawnArgs(raw, "spawn");
	if (!common.ok) return common.result;
	if (raw.placement !== undefined && !isValidPaneSpawnPlacement(raw.placement)) {
		return errorResult(
			`Invalid spawn placement "${String(raw.placement)}". Expected one of: ${PANE_SPAWN_PLACEMENTS.join(", ")}.`,
		);
	}
	if (!isOptionalFiniteNumber(raw.ratio)) {
		return errorResult("spawn ratio must be a finite number between 10 and 90.");
	}
	if (raw.focus !== undefined && typeof raw.focus !== "boolean") {
		return errorResult("spawn focus must be a boolean.");
	}
	if (raw.keepOpen !== undefined && typeof raw.keepOpen !== "boolean") {
		return errorResult("spawn keepOpen must be a boolean.");
	}
	if (raw.wakeOnFail !== undefined && typeof raw.wakeOnFail !== "boolean") {
		return errorResult("spawn wakeOnFail must be a boolean.");
	}

	const session = await resolveSessionOrError(deps, "spawn", signal);
	if (!session.ok) return session.result;

	const placement: PaneSpawnPlacement = raw.placement ?? deps.config.defaultPlacement;
	const ratio = raw.ratio !== undefined ? clampInt(raw.ratio, 10, 90) : undefined;
	const { label, cwd } = resolveSpawnLabelAndCwd(common.args, deps.registry, ctx);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			anchorBlockId: deps.rexBlock,
			command: common.args.command,
			cwd,
			label,
			placement,
			ratio,
			focus: raw.focus ?? false,
			keepOpen: raw.keepOpen ?? true,
			shell: common.args.shell,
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
		command: common.args.command,
		cwd,
		wakeOnFail: raw.wakeOnFail ?? false,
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
		`  command: ${common.args.command.join(" ")}`,
		`  cwd: ${cwd}`,
	];
	if (spawned.warning) lines.push(`  warning: ${spawned.warning}`);
	return okResult(lines.join("\n"), {
		blockId: entry.blockId,
		label: entry.label,
		placement: entry.placement,
		command: [...common.args.command],
		cwd,
	});
}

async function handleList(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (raw.includeSessionBlocks !== undefined && typeof raw.includeSessionBlocks !== "boolean") {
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
	if (raw.includeMeta !== undefined && typeof raw.includeMeta !== "boolean") {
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
	let sent = false;
	if (text) {
		const res = await deps.rex.sendText(entry.blockId, text, signal);
		if (!res.ok) return errorResult(`Failed to send text: ${res.error}`);
		sent = true;
	}
	if (keys) {
		if (signal?.aborted) {
			if (sent) deps.registry.recordDispatched(entry.blockId, nowMs());
			return errorResult("rex_pane send aborted.");
		}
		const res = await deps.rex.sendKeys(entry.blockId, keys, signal);
		if (!res.ok) {
			if (sent) deps.registry.recordDispatched(entry.blockId, nowMs());
			return errorResult(`Failed to send keys: ${res.error}`);
		}
		sent = true;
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

async function captureBoundedTail(
	rex: Pick<RexClient, "captureBlock">,
	blockId: string,
	maxLines: number,
	signal?: AbortSignal,
): Promise<string> {
	const captured = await rex.captureBlock(blockId, signal);
	if (!captured.ok) return "";
	const formatted = formatBoundedCapture(captured, maxLines);
	const parts: string[] = [];
	if (formatted.banner) parts.push(formatted.banner);
	if (formatted.text.length > 0) parts.push(formatted.text);
	return parts.join("\n");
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
	if (!isOptionalFiniteNumber(raw.timeoutSeconds)) {
		return errorResult("handoff timeoutSeconds must be a finite number.");
	}
	if (raw.closeOnExit !== undefined && typeof raw.closeOnExit !== "boolean") {
		return errorResult("handoff closeOnExit must be a boolean.");
	}
	if (!isOptionalFiniteNumber(raw.lines)) {
		return errorResult("handoff lines must be a finite number.");
	}

	const session = await resolveSessionOrError(deps, "handoff", signal);
	if (!session.ok) return session.result;

	const { label, cwd } = resolveSpawnLabelAndCwd(common.args, deps.registry, ctx);
	const timeoutSeconds = clampInt(raw.timeoutSeconds ?? 300, 5, 3600);
	const maxLines = clampInt(raw.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			anchorBlockId: deps.rexBlock,
			command: common.args.command,
			cwd,
			label,
			placement: "float",
			focus: true,
			keepOpen: true,
			shell: common.args.shell,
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
		command: common.args.command,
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

		const waited = await deps.rex.waitBlock(session.sessionId, entry.blockId, {
			timeoutSeconds,
			signal,
		});
		if (!waited.ok) {
			const msg =
				waited.error === "aborted"
					? `Interactive handoff in ${paneRef} was aborted; pane remains open and tracked.`
					: `Interactive handoff wait failed for ${paneRef}: ${waited.error} (pane remains tracked).`;
			return errorResult(msg);
		}

		if (waited.outcome === "exited") {
			exitHandled = true;
		}
		applyWaitOutcomeToRegistry(deps, entry.blockId, waited, nowMs);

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
		const shouldClose =
			waited.outcome === "exited" &&
			(raw.closeOnExit !== undefined ? raw.closeOnExit : waited.exitCode === 0);
		if (shouldClose) {
			const closeRes = await deps.rex.closeBlocks([entry.blockId]);
			if (closeRes.ok) {
				removeClosedBlock(deps, entry.blockId);
				closed = true;
			} else {
				closeWarning = `Could not auto-close handoff pane (${closeRes.error}); pane remains tracked.`;
			}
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

type BlockStatusWaitOutcome =
	| { readonly outcome: "status_done"; readonly status: RexProgramStatus }
	| { readonly outcome: "status_error"; readonly status: RexProgramStatus }
	| { readonly outcome: "status_blocked"; readonly status: RexProgramStatus }
	| { readonly outcome: "exited"; readonly exitCode: number; readonly error?: string }
	| { readonly outcome: "closed" }
	| { readonly outcome: "timed_out" }
	| { readonly outcome: "aborted" }
	| { readonly outcome: "error"; readonly error: string };

function isInitialStatusSnapshotStale(
	entry: Pick<PaneEntry, "lastDispatchedAt" | "lastDispatchedStatusAt">,
	root: RexProgramStatus,
): boolean {
	if (entry.lastDispatchedAt === undefined) return false;
	if (root.updatedAt === undefined) return true;
	if (
		entry.lastDispatchedStatusAt !== undefined &&
		root.updatedAt === entry.lastDispatchedStatusAt
	) {
		return true;
	}
	const updatedMs = Date.parse(root.updatedAt);
	if (!Number.isFinite(updatedMs)) return true;
	return updatedMs < entry.lastDispatchedAt - 1000;
}

function matchTerminalStatus(
	status: RexProgramStatus,
	stopOnBlocked: boolean,
):
	| { readonly outcome: "status_done"; readonly status: RexProgramStatus }
	| { readonly outcome: "status_error"; readonly status: RexProgramStatus }
	| { readonly outcome: "status_blocked"; readonly status: RexProgramStatus }
	| null {
	const normalized = normalizeProgramState(status.state);
	if (normalized === "done") return { outcome: "status_done", status };
	if (normalized === "error") return { outcome: "status_error", status };
	if (normalized === "blocked" && stopOnBlocked) return { outcome: "status_blocked", status };
	return null;
}

async function waitForBlockStatus(
	deps: RexPaneToolDeps,
	sessionId: string,
	entry: PaneEntry,
	options: {
		readonly timeoutSeconds: number;
		readonly stopOnBlocked: boolean;
		readonly nowMs: () => number;
		readonly setTimer: (fn: () => void, delayMs: number) => unknown;
		readonly clearTimer: (handle: unknown) => void;
		readonly signal?: AbortSignal;
	},
): Promise<BlockStatusWaitOutcome> {
	if (options.signal?.aborted) {
		return { outcome: "aborted" };
	}

	let settled = false;
	let sawLiveStatusEvent = false;
	let unsubscribe: (() => void) | null = null;
	let fallbackStream: RexEventStreamHandle | null = null;
	let timerHandle: unknown = null;
	let hasTimer = false;
	const probeAbort = new AbortController();

	let resolveWait!: (value: BlockStatusWaitOutcome) => void;
	const waitPromise = new Promise<BlockStatusWaitOutcome>((resolve) => {
		resolveWait = resolve;
	});

	const settle = (result: BlockStatusWaitOutcome): void => {
		if (settled) return;
		settled = true;
		resolveWait(result);
	};

	const onAbort = (): void => {
		probeAbort.abort();
		settle({ outcome: "aborted" });
	};

	const onEvent = (ev: RexSessionEvent): void => {
		if (settled || ev.kind === "other" || ev.blockId !== entry.blockId) return;
		if (ev.kind === "program_status_changed") {
			if (ev.recordId.length > 0 || (ev.status?.id !== undefined && ev.status.id.length > 0)) {
				return;
			}
			sawLiveStatusEvent = true;
			if (!ev.status) return;
			const matched = matchTerminalStatus(ev.status, options.stopOnBlocked);
			if (matched) settle(matched);
			return;
		}
		if (ev.kind === "program_status_removed") {
			if (ev.recordId.length === 0) {
				sawLiveStatusEvent = true;
			}
			return;
		}
		if (ev.kind === "child_exited") {
			settle({
				outcome: "exited",
				exitCode: ev.exitCode,
				...(ev.error !== undefined ? { error: ev.error } : {}),
			});
			return;
		}
		if (ev.kind === "block_closed") {
			settle({ outcome: "closed" });
		}
	};

	try {
		options.signal?.addEventListener("abort", onAbort, { once: true });

		// Subscribe before probing initial status to avoid missing fast transitions.
		if (deps.subscribeBlockEvents) {
			unsubscribe = deps.subscribeBlockEvents(entry.blockId, onEvent);
		} else {
			fallbackStream = deps.rex.subscribeSessionEvents(sessionId);
			fallbackStream.onLine((line) => {
				const ev = parseSessionEventLine(line);
				if (!ev || ev.kind === "other" || ev.blockId !== entry.blockId) return;
				if (ev.kind === "program_status_changed") {
					deps.registry.recordProgramStatus(
						entry.blockId,
						ev.status,
						options.nowMs(),
						ev.recordId,
						{ suppressUnread: true },
					);
				} else if (ev.kind === "program_status_removed" && ev.recordId === "") {
					deps.registry.recordProgramStatus(entry.blockId, null, options.nowMs(), "", {
						suppressUnread: true,
					});
				}
				onEvent(ev);
			});
			fallbackStream.onClose((code, error) => {
				if (settled) return;
				settle({
					outcome: "error",
					error: error || `event stream closed (code ${code ?? "unknown"})`,
				});
			});
		}

		if (!settled) {
			timerHandle = options.setTimer(() => {
				settle({ outcome: "timed_out" });
			}, options.timeoutSeconds * 1000);
			hasTimer = true;
		}

		if (!settled) {
			void (async () => {
				try {
					const res = await deps.rex.queryBlockProgramStatus(
						sessionId,
						entry.blockId,
						probeAbort.signal,
					);
					if (settled || sawLiveStatusEvent || !res.ok || !res.root) return;
					if (isInitialStatusSnapshotStale(entry, res.root)) return;
					deps.registry.recordProgramStatus(entry.blockId, res.root, options.nowMs(), "", {
						suppressUnread: true,
					});
					const matched = matchTerminalStatus(res.root, options.stopOnBlocked);
					if (matched) settle(matched);
				} catch {
					// Ignore initial probe failures; live stream, timeout, or abort will settle the wait.
				}
			})();
		}

		return await waitPromise;
	} finally {
		probeAbort.abort();
		if (hasTimer) {
			options.clearTimer(timerHandle);
		}
		options.signal?.removeEventListener("abort", onAbort);
		unsubscribe?.();
		fallbackStream?.kill();
	}
}

interface AwaitTrackedPaneOptions {
	readonly actionLabel: "wait" | "worker";
	readonly entry: PaneEntry;
	readonly sessionId?: string;
	readonly waitFor: "exit" | "status";
	readonly timeoutSeconds: number;
	readonly stopOnBlocked: boolean;
	readonly closeOnExit: boolean;
	readonly includeOutput: boolean;
	readonly maxLines: number;
	readonly spawnWarning?: string;
	readonly extraDetails?: Record<string, unknown>;
	readonly nowMs: () => number;
	readonly setTimer: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer: (handle: unknown) => void;
	readonly signal?: AbortSignal;
}

async function awaitTrackedPane(
	deps: RexPaneToolDeps,
	options: AwaitTrackedPaneOptions,
): Promise<RexPaneToolResult> {
	const {
		actionLabel,
		entry,
		waitFor,
		timeoutSeconds,
		stopOnBlocked,
		closeOnExit,
		includeOutput,
		maxLines,
		spawnWarning,
		extraDetails,
		nowMs,
		setTimer,
		clearTimer,
		signal,
	} = options;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const abortError = (): RexPaneToolResult =>
		errorResult(
			actionLabel === "worker"
				? `rex_pane worker aborted while waiting on ${paneRef} (pane remains open and tracked).`
				: `rex_pane ${actionLabel} aborted.`,
		);

	if (entry.state === "exited" && entry.lastExit) {
		const output = includeOutput
			? await captureBoundedTail(deps.rex, entry.blockId, maxLines, signal)
			: "";
		if (signal?.aborted) {
			return abortError();
		}
		let closed = false;
		let closeWarning: string | undefined;
		if (closeOnExit && entry.role === "owned" && entry.lastExit.exitCode === 0) {
			const release = deps.suppressBlockEvents?.(entry.blockId);
			try {
				const closeRes = await deps.rex.closeBlocks([entry.blockId]);
				if (closeRes.ok) {
					removeClosedBlock(deps, entry.blockId);
					closed = true;
				} else {
					closeWarning = `Could not auto-close pane (${closeRes.error}); pane remains tracked.`;
				}
			} finally {
				release?.();
			}
		}
		const errPart = entry.lastExit.error
			? ` (${sanitizeSingleLine(entry.lastExit.error, 160)})`
			: "";
		const closePart = closed ? " (closed)" : "";
		const headerLines = [
			`Pane ${paneRef} already exited with code ${entry.lastExit.exitCode}${errPart}${closePart}.`,
		];
		if (spawnWarning) headerLines.push(`warning: ${spawnWarning}`);
		if (closeWarning) headerLines.push(`warning: ${closeWarning}`);
		if (output.length > 0) headerLines.push("", output);
		return okResult(headerLines.join("\n"), {
			...extraDetails,
			blockId: entry.blockId,
			label: entry.label,
			waitFor,
			outcome: "exited",
			exitCode: entry.lastExit.exitCode,
			alreadyExited: true,
			closed,
			...(output.length > 0 ? { output } : {}),
		});
	}

	let resolvedSessionId = options.sessionId;
	if (!resolvedSessionId) {
		const session = await resolveSessionOrError(deps, actionLabel, signal);
		if (!session.ok) return session.result;
		resolvedSessionId = session.sessionId;
	}

	if (waitFor === "exit") {
		const releaseSuppression = deps.suppressBlockEvents?.(entry.blockId);
		let exitHandled = false;
		try {
			const waited = await deps.rex.waitBlock(resolvedSessionId, entry.blockId, {
				timeoutSeconds,
				signal,
			});
			if (!waited.ok) {
				if (waited.error === "aborted") {
					return abortError();
				}
				return errorResult(`Failed waiting for pane ${paneRef}: ${waited.error}`);
			}

			if (waited.outcome === "exited") {
				exitHandled = true;
			}
			applyWaitOutcomeToRegistry(deps, entry.blockId, waited, nowMs);

			const output =
				includeOutput && waited.outcome !== "closed"
					? await captureBoundedTail(deps.rex, entry.blockId, maxLines, signal)
					: "";
			if (signal?.aborted) {
				return abortError();
			}

			let closed = waited.outcome === "closed";
			let closeWarning: string | undefined;
			if (
				closeOnExit &&
				entry.role === "owned" &&
				waited.outcome === "exited" &&
				waited.exitCode === 0
			) {
				const closeRes = await deps.rex.closeBlocks([entry.blockId]);
				if (closeRes.ok) {
					removeClosedBlock(deps, entry.blockId);
					closed = true;
				} else {
					closeWarning = `Could not auto-close pane (${closeRes.error}); pane remains tracked.`;
				}
			}

			const headerLines: string[] = [];
			if (waited.outcome === "exited") {
				const errPart = waited.error ? ` (${sanitizeSingleLine(waited.error, 160)})` : "";
				const closePart = closed ? " (closed)" : "";
				headerLines.push(
					`Pane ${paneRef} exited with code ${waited.exitCode}${errPart}${closePart}.`,
				);
			} else if (waited.outcome === "closed") {
				headerLines.push(`Pane ${paneRef} closed.`);
			} else {
				headerLines.push(`Timed out waiting for pane ${paneRef} after ${timeoutSeconds}s.`);
			}
			if (spawnWarning) headerLines.push(`warning: ${spawnWarning}`);
			if (closeWarning) headerLines.push(`warning: ${closeWarning}`);
			if (output.length > 0) headerLines.push("", output);
			return okResult(headerLines.join("\n"), {
				...extraDetails,
				blockId: entry.blockId,
				label: entry.label,
				waitFor: "exit",
				outcome: waited.outcome,
				...(waited.outcome === "exited" ? { exitCode: waited.exitCode } : {}),
				alreadyExited: false,
				closed,
				...(output.length > 0 ? { output } : {}),
			});
		} finally {
			releaseSuppression?.({ exitHandled });
		}
	}

	const releaseSuppression = deps.suppressBlockEvents?.(entry.blockId, {
		keepBlockedNotifications: !stopOnBlocked,
	});
	let exitHandled = false;
	try {
		const waited = await waitForBlockStatus(deps, resolvedSessionId, entry, {
			timeoutSeconds,
			stopOnBlocked,
			nowMs,
			setTimer,
			clearTimer,
			signal,
		});

		if (waited.outcome === "aborted") {
			return abortError();
		}
		if (waited.outcome === "error") {
			return errorResult(`Failed waiting for pane ${paneRef}: ${waited.error}`);
		}

		if (
			waited.outcome === "status_done" ||
			waited.outcome === "status_error" ||
			waited.outcome === "status_blocked"
		) {
			deps.registry.recordProgramStatus(entry.blockId, waited.status, nowMs(), "", {
				suppressUnread: true,
			});
		} else if (waited.outcome === "exited") {
			exitHandled = true;
			applyWaitOutcomeToRegistry(
				deps,
				entry.blockId,
				{
					ok: true,
					outcome: "exited",
					exitCode: waited.exitCode,
					...(waited.error !== undefined ? { error: waited.error } : {}),
				},
				nowMs,
			);
		} else if (waited.outcome === "closed") {
			if (deps.registry.has(entry.blockId)) {
				removeClosedBlock(deps, entry.blockId);
			}
		}

		const output =
			includeOutput && waited.outcome !== "closed"
				? await captureBoundedTail(deps.rex, entry.blockId, maxLines, signal)
				: "";
		if (signal?.aborted) {
			return abortError();
		}

		let closed = waited.outcome === "closed";
		let closeWarning: string | undefined;
		const shouldClose =
			closeOnExit &&
			entry.role === "owned" &&
			(waited.outcome === "status_done" || (waited.outcome === "exited" && waited.exitCode === 0));
		if (shouldClose) {
			const closeRes = await deps.rex.closeBlocks([entry.blockId]);
			if (closeRes.ok) {
				removeClosedBlock(deps, entry.blockId);
				closed = true;
			} else {
				closeWarning = `Could not auto-close pane (${closeRes.error}); pane remains tracked.`;
			}
		}

		const headerLines: string[] = [];
		const closePart = closed ? " (closed)" : "";
		if (waited.outcome === "status_done") {
			const detail = formatStatusDetail(waited.status);
			headerLines.push(
				`Pane ${paneRef} reported status=done${detail ? `: ${detail}` : ""}${closePart}.`,
			);
		} else if (waited.outcome === "status_error") {
			const detail = formatStatusDetail(waited.status);
			headerLines.push(`Pane ${paneRef} reported status=error${detail ? `: ${detail}` : ""}.`);
		} else if (waited.outcome === "status_blocked") {
			const kindPart = waited.status.kind
				? `(${sanitizeSingleLine(waited.status.kind, 32)})`
				: "";
			const detail = formatStatusDetail(waited.status);
			headerLines.push(
				`Pane ${paneRef} is blocked${kindPart}${detail ? `: ${detail}` : ""}. Use /rex focus ${shortBlockId(entry.blockId)} to inspect.`,
			);
		} else if (waited.outcome === "exited") {
			const errPart = waited.error ? ` (${sanitizeSingleLine(waited.error, 160)})` : "";
			headerLines.push(
				`Pane ${paneRef} exited with code ${waited.exitCode}${errPart}${closePart}.`,
			);
		} else if (waited.outcome === "closed") {
			headerLines.push(`Pane ${paneRef} closed.`);
		} else {
			headerLines.push(`Timed out waiting for pane ${paneRef} status after ${timeoutSeconds}s.`);
		}
		if (spawnWarning) headerLines.push(`warning: ${spawnWarning}`);
		if (closeWarning) headerLines.push(`warning: ${closeWarning}`);
		if (output.length > 0) headerLines.push("", output);

		return okResult(headerLines.join("\n"), {
			...extraDetails,
			blockId: entry.blockId,
			label: entry.label,
			waitFor: "status",
			outcome: waited.outcome,
			...("status" in waited ? { status: waited.status } : {}),
			...(waited.outcome === "exited" ? { exitCode: waited.exitCode } : {}),
			alreadyExited: false,
			closed,
			...(output.length > 0 ? { output } : {}),
		});
	} finally {
		releaseSuppression?.({ exitHandled });
	}
}

async function handleWait(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
	setTimer: (fn: () => void, delayMs: number) => unknown,
	clearTimer: (handle: unknown) => void,
	signal?: AbortSignal,
): Promise<RexPaneToolResult> {
	if (!isOptionalFiniteNumber(raw.timeoutSeconds)) {
		return errorResult("wait timeoutSeconds must be a finite number.");
	}
	if (!isOptionalFiniteNumber(raw.lines)) {
		return errorResult("wait lines must be a finite number.");
	}
	if (raw.includeOutput !== undefined && typeof raw.includeOutput !== "boolean") {
		return errorResult("wait includeOutput must be a boolean.");
	}
	if (raw.waitFor !== undefined && !isValidWaitForMode(raw.waitFor)) {
		return errorResult(
			`Invalid wait waitFor "${String(raw.waitFor)}". Expected one of: ${WAIT_FOR_MODES.join(", ")}.`,
		);
	}
	if (raw.stopOnBlocked !== undefined && typeof raw.stopOnBlocked !== "boolean") {
		return errorResult("wait stopOnBlocked must be a boolean.");
	}
	if (raw.closeOnExit !== undefined && typeof raw.closeOnExit !== "boolean") {
		return errorResult("wait closeOnExit must be a boolean.");
	}

	const target = resolveTrackedTarget(raw.target, "wait", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canRead(entry.blockId)) {
		return errorResult(`Pane ${paneRef} cannot be waited on.`);
	}
	if (raw.closeOnExit === true && !deps.registry.canClose(entry.blockId)) {
		return errorResult(
			`Refusing closeOnExit on ${paneRef}: only owned companion panes can be closed by the agent.`,
		);
	}

	const requestedWaitFor: WaitForMode = raw.waitFor ?? "auto";
	const effectiveWaitFor: "exit" | "status" =
		requestedWaitFor === "auto"
			? entry.workerMode === "interactive"
				? "status"
				: "exit"
			: requestedWaitFor;

	const defaultTimeout = effectiveWaitFor === "status" ? 300 : 120;
	const timeoutSeconds = clampInt(raw.timeoutSeconds ?? defaultTimeout, 1, 3600);
	const maxLines = clampInt(raw.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES);

	return awaitTrackedPane(deps, {
		actionLabel: "wait",
		entry,
		waitFor: effectiveWaitFor,
		timeoutSeconds,
		stopOnBlocked: raw.stopOnBlocked === true,
		closeOnExit: raw.closeOnExit === true,
		includeOutput: raw.includeOutput !== false,
		maxLines,
		nowMs,
		setTimer,
		clearTimer,
		signal,
	});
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
	if (raw.includeSelf !== undefined && typeof raw.includeSelf !== "boolean") {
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
		{ scope, state, includeSelf, signal },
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
	nowMs: () => number,
	setTimer: (fn: () => void, delayMs: number) => unknown,
	clearTimer: (handle: unknown) => void,
	signal?: AbortSignal,
	ctx?: RexPaneToolContext,
): Promise<RexPaneToolResult> {
	if (typeof raw.prompt !== "string") {
		return errorResult("worker requires a non-empty string prompt.");
	}
	if (raw.mode !== undefined && !isValidWorkerMode(raw.mode)) {
		return errorResult(
			`Invalid worker mode "${String(raw.mode)}". Expected one of: ${WORKER_MODES.join(", ")}.`,
		);
	}
	if (raw.label !== undefined && typeof raw.label !== "string") {
		return errorResult("worker label must be a string.");
	}
	if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
		return errorResult("worker cwd must be a string.");
	}
	if (raw.placement !== undefined && !isValidPaneSpawnPlacement(raw.placement)) {
		return errorResult(
			`Invalid worker placement "${String(raw.placement)}". Expected one of: ${PANE_SPAWN_PLACEMENTS.join(", ")}.`,
		);
	}
	if (!isOptionalFiniteNumber(raw.ratio)) {
		return errorResult("worker ratio must be a finite number between 10 and 90.");
	}
	if (raw.focus !== undefined && typeof raw.focus !== "boolean") {
		return errorResult("worker focus must be a boolean.");
	}
	if (raw.wakeOnFail !== undefined && typeof raw.wakeOnFail !== "boolean") {
		return errorResult("worker wakeOnFail must be a boolean.");
	}
	if (raw.wait !== undefined && typeof raw.wait !== "boolean") {
		return errorResult("worker wait must be a boolean.");
	}
	if (raw.waitFor !== undefined && !isValidWaitForMode(raw.waitFor)) {
		return errorResult(
			`Invalid worker waitFor "${String(raw.waitFor)}". Expected one of: ${WAIT_FOR_MODES.join(", ")}.`,
		);
	}
	if (!isOptionalFiniteNumber(raw.timeoutSeconds)) {
		return errorResult("worker timeoutSeconds must be a finite number.");
	}
	if (raw.stopOnBlocked !== undefined && typeof raw.stopOnBlocked !== "boolean") {
		return errorResult("worker stopOnBlocked must be a boolean.");
	}
	if (raw.closeOnExit !== undefined && typeof raw.closeOnExit !== "boolean") {
		return errorResult("worker closeOnExit must be a boolean.");
	}
	if (raw.includeOutput !== undefined && typeof raw.includeOutput !== "boolean") {
		return errorResult("worker includeOutput must be a boolean.");
	}
	if (!isOptionalFiniteNumber(raw.lines)) {
		return errorResult("worker lines must be a finite number.");
	}
	if (raw.model !== undefined && typeof raw.model !== "string") {
		return errorResult("worker model must be a string.");
	}
	if (raw.thinking !== undefined && typeof raw.thinking !== "string") {
		return errorResult("worker thinking must be a string.");
	}
	if (raw.approvalMode !== undefined && typeof raw.approvalMode !== "string") {
		return errorResult("worker approvalMode must be a string.");
	}
	if (raw.noSession !== undefined && typeof raw.noSession !== "boolean") {
		return errorResult("worker noSession must be a boolean.");
	}
	if (raw.maxTime !== undefined && typeof raw.maxTime !== "string") {
		return errorResult("worker maxTime must be a string.");
	}
	if (!isOptionalFiniteNumber(raw.maxCost)) {
		return errorResult("worker maxCost must be a finite number greater than 0.");
	}

	const mode: WorkerMode = raw.mode ?? "interactive";
	const built = buildOmpWorkerCommand({
		ompBinPath: deps.ompBinPath ?? resolveOmpBinPath(),
		prompt: raw.prompt,
		mode,
		model: raw.model,
		thinking: raw.thinking,
		approvalMode: raw.approvalMode,
		noSession: raw.noSession,
		maxTime: raw.maxTime,
		maxCost: raw.maxCost,
	});
	if (!built.ok) {
		return errorResult(built.error);
	}

	const session = await resolveSessionOrError(deps, "worker", signal);
	if (!session.ok) return session.result;

	const placement: PaneSpawnPlacement = raw.placement ?? deps.config.defaultPlacement;
	const ratio = raw.ratio !== undefined ? clampInt(raw.ratio, 10, 90) : undefined;
	const { label, cwd } = resolveSpawnLabelAndCwd(
		{ command: built.command, label: raw.label, cwd: raw.cwd },
		deps.registry,
		ctx,
		"omp-worker",
	);

	const spawned = await deps.rex.spawnBlock(
		{
			sessionId: session.sessionId,
			anchorBlockId: deps.rexBlock,
			command: built.command,
			cwd,
			label,
			placement,
			ratio,
			focus: raw.focus === true,
			keepOpen: mode === "print",
			shell: "none",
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
		command: built.command,
		cwd,
		wakeOnFail: raw.wakeOnFail === true,
		workerMode: mode,
		createdAt: nowMs(),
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

	const requestedWaitFor: WaitForMode = raw.waitFor ?? "auto";
	const effectiveWaitFor: "exit" | "status" =
		requestedWaitFor === "auto"
			? mode === "interactive"
				? "status"
				: "exit"
			: requestedWaitFor;
	const timeoutSeconds = clampInt(raw.timeoutSeconds ?? 300, 1, 3600);
	const maxLines = clampInt(raw.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES);

	return awaitTrackedPane(deps, {
		actionLabel: "worker",
		entry,
		sessionId: session.sessionId,
		waitFor: effectiveWaitFor,
		timeoutSeconds,
		stopOnBlocked: raw.stopOnBlocked === true,
		closeOnExit: raw.closeOnExit === true,
		includeOutput: raw.includeOutput !== false,
		maxLines,
		spawnWarning: spawned.warning,
		extraDetails: {
			action: "worker",
			mode,
			placement: entry.placement,
			waited: true,
		},
		nowMs,
		setTimer,
		clearTimer,
		signal,
	});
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
						"For wait/worker: 'auto' (default: status for interactive workers, exit otherwise), 'exit', or 'status'.",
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
					return handleWait(raw, deps, nowMs, setTimer, clearTimer, signal);
				case "agents":
					return handleAgents(raw, deps, nowMs, signal);
				case "worker":
					return handleWorker(raw, deps, nowMs, setTimer, clearTimer, signal, ctx);
				default:
					return errorResult(
						`Unknown rex_pane action "${String(raw.action)}". Expected spawn, list, read, send, close, handoff, wait, agents, or worker.`,
					);
			}
		},
	};
}
