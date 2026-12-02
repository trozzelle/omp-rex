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
	refreshPaneMetadata,
	shortBlockId,
	type PaneEntry,
	type PaneRegistry,
} from "./pane-registry.ts";
import type { ReleaseBlockSuppression } from "./pane-watcher.ts";
import { asRecord, type RexBlockInfo, type RexClient, type RexWaitResult } from "./rex.ts";
import { sanitizeSingleLine, tailBoundedOutput } from "./text.ts";

const SHELL_MODES = ["login", "interactive", "none"] as const;
type ShellMode = (typeof SHELL_MODES)[number];
const VALID_SHELL_MODES: ReadonlySet<string> = new Set(SHELL_MODES);

export interface RexPaneToolParams {
	readonly action: "spawn" | "list" | "read" | "send" | "close" | "handoff" | "wait";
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
		| "captureBlock"
		| "sendText"
		| "sendKeys"
		| "closeBlocks"
		| "queryBlockProcess"
		| "queryBlockPorts"
	>;
	readonly registry: PaneRegistry;
	readonly config: OmpRexConfig;
	readonly rexBlock: string;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly notify?: (message: string, level: "info" | "warning" | "error") => void;
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (blockId: string) => ReleaseBlockSuppression;
	readonly nowMs?: () => number;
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
): string {
	const cleanedRequested =
		requested !== undefined ? sanitizeSingleLine(requested, MAX_PANE_LABEL_CHARS) : undefined;
	const base =
		cleanedRequested && cleanedRequested.length > 0
			? cleanedRequested
			: `omp-${path.basename(command[0] || "pane").replace(/[^A-Za-z0-9._-]/g, "") || "pane"}`;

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
): { readonly label: string; readonly cwd: string } {
	const existingLabels = new Set(registry.list().map((p) => p.label.toLowerCase()));
	return {
		label: deriveLabel(args.label, args.command, existingLabels),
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
		if (signal?.aborted) {
			return errorResult("rex_pane send aborted.");
		}
		const res = await deps.rex.sendKeys(entry.blockId, keys, signal);
		if (!res.ok) return errorResult(`Failed to send keys: ${res.error}`);
	}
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

async function handleWait(
	raw: Record<string, unknown>,
	deps: RexPaneToolDeps,
	nowMs: () => number,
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

	const target = resolveTrackedTarget(raw.target, "wait", deps.registry);
	if (!target.ok) return target.result;
	const entry = target.entry;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canRead(entry.blockId)) {
		return errorResult(`Pane ${paneRef} cannot be waited on.`);
	}

	const maxLines = clampInt(raw.lines ?? deps.config.captureMaxLines, 1, MAX_CAPTURE_LINES);
	const includeOutput = raw.includeOutput !== false;

	if (entry.state === "exited" && entry.lastExit) {
		const output = includeOutput
			? await captureBoundedTail(deps.rex, entry.blockId, maxLines, signal)
			: "";
		if (signal?.aborted) {
			return errorResult("rex_pane wait aborted.");
		}
		const errPart = entry.lastExit.error ? ` (${entry.lastExit.error})` : "";
		const header = `Pane ${paneRef} already exited with code ${entry.lastExit.exitCode}${errPart}.`;
		return okResult(output.length > 0 ? `${header}\n\n${output}` : header, {
			blockId: entry.blockId,
			label: entry.label,
			outcome: "exited",
			exitCode: entry.lastExit.exitCode,
			alreadyExited: true,
		});
	}

	const session = await resolveSessionOrError(deps, "wait", signal);
	if (!session.ok) return session.result;

	const timeoutSeconds = clampInt(raw.timeoutSeconds ?? 120, 1, 3600);
	const releaseSuppression = deps.suppressBlockEvents?.(entry.blockId);
	let exitHandled = false;
	try {
		const waited = await deps.rex.waitBlock(session.sessionId, entry.blockId, {
			timeoutSeconds,
			signal,
		});
		if (!waited.ok) {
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
			return errorResult("rex_pane wait aborted.");
		}
		let header: string;
		if (waited.outcome === "exited") {
			const errPart = waited.error ? ` (${waited.error})` : "";
			header = `Pane ${paneRef} exited with code ${waited.exitCode}${errPart}.`;
		} else if (waited.outcome === "closed") {
			header = `Pane ${paneRef} closed.`;
		} else {
			header = `Timed out waiting for pane ${paneRef} after ${timeoutSeconds}s.`;
		}
		return okResult(output.length > 0 ? `${header}\n\n${output}` : header, {
			blockId: entry.blockId,
			label: entry.label,
			outcome: waited.outcome,
			...(waited.outcome === "exited" ? { exitCode: waited.exitCode } : {}),
			alreadyExited: false,
		});
	} finally {
		releaseSuppression?.({ exitHandled });
	}
}

export function createRexPaneTool(deps: RexPaneToolDeps): RexPaneToolDefinition {
	const nowMs = deps.nowMs ?? (() => Date.now());

	return {
		name: "rex_pane",
		label: "Rex Pane",
		description:
			"Manage visible companion Rex terminal panes owned by this OMP session and read user-watched Rex panes. Supports spawn/list/read/send/close, blocking floating handoff for human interaction, and wait for tracked panes.",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["spawn", "list", "read", "send", "close", "handoff", "wait"],
					description: "Operation to perform on Rex panes.",
				},
				command: {
					type: "array",
					items: { type: "string" },
					description: "For spawn/handoff: argv array to run in the companion pane.",
				},
				prompt: {
					type: "string",
					description: "For handoff: short instructions shown to the user when opening the floating pane.",
				},
				label: {
					type: "string",
					description: "For spawn/handoff: short human-readable label for the pane.",
				},
				cwd: {
					type: "string",
					description: "For spawn/handoff: working directory (defaults to OMP session cwd).",
				},
				placement: {
					type: "string",
					enum: [...PANE_SPAWN_PLACEMENTS],
					description: "For spawn: split-right, split-below, split-left, split-above, window, or float.",
				},
				ratio: {
					type: "number",
					description: "For split placements: new pane size percentage (10-90).",
				},
				focus: {
					type: "boolean",
					description: "For spawn: whether to focus the new pane (default false).",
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
					description: "For spawn: queue a follow-up turn if the pane exits non-zero or reports error status (default false).",
				},
				timeoutSeconds: {
					type: "number",
					description: "For handoff (5-3600, default 300) or wait (1-3600, default 120): max seconds to wait.",
				},
				closeOnExit: {
					type: "boolean",
					description: "For handoff: override whether to auto-close the floating pane after exit (default closes on exit 0, keeps open on non-zero/timeout).",
				},
				includeOutput: {
					type: "boolean",
					description: "For wait: include trailing captured output when done (default true).",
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
					description: "For read/handoff/wait: maximum trailing lines to return (default from config, max 2000).",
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
					return handleSend(raw, deps, signal);
				case "close":
					return handleClose(raw, deps, signal);
				case "handoff":
					return handleHandoff(raw, deps, nowMs, signal, ctx);
				case "wait":
					return handleWait(raw, deps, nowMs, signal);
				default:
					return errorResult(
						`Unknown rex_pane action "${String(raw.action)}". Expected spawn, list, read, send, close, handoff, or wait.`,
					);
			}
		},
	};
}
