import path from "node:path";
import {
	PANE_SPAWN_PLACEMENTS,
	clampInt,
	isValidPaneSpawnPlacement,
	type OmpRexConfig,
	type PaneSpawnPlacement,
} from "./config.ts";
import {
	formatPaneSummary,
	refreshPaneMetadata,
	shortBlockId,
	type PaneRegistry,
} from "./pane-registry.ts";
import { tailBoundedOutput } from "./pane-watcher.ts";
import { REX_TERMINAL_CREATOR, asRecord, type RexClient } from "./rex.ts";

export interface RexPaneToolParams {
	readonly action: "spawn" | "list" | "read" | "send" | "close";
	readonly command?: readonly string[];
	readonly label?: string;
	readonly cwd?: string;
	readonly placement?: PaneSpawnPlacement;
	readonly ratio?: number;
	readonly focus?: boolean;
	readonly keepOpen?: boolean;
	readonly shell?: "login" | "interactive" | "none";
	readonly wakeOnFail?: boolean;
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
	readonly nowMs?: () => number;
}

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
	const cleanedRequested = requested?.trim();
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

const MAX_READ_OUTPUT_CHARS = 65_536;
const VALID_SHELL_MODES: Readonly<Record<"login" | "interactive" | "none", true>> = {
	login: true,
	interactive: true,
	none: true,
};

function isValidShellMode(value: unknown): value is "login" | "interactive" | "none" {
	return typeof value === "string" && Object.hasOwn(VALID_SHELL_MODES, value);
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function requireNonEmptyTarget(value: unknown, action: string): { ok: true; target: string } | { ok: false; error: string } {
	if (typeof value !== "string" || value.trim().length === 0) {
		return {
			ok: false,
			error: `${action} requires a non-empty string target (pane block ID, short ID, or label).`,
		};
	}
	return { ok: true, target: value };
}

export function createRexPaneTool(deps: RexPaneToolDeps): RexPaneToolDefinition {
	const nowMs = deps.nowMs ?? (() => Date.now());

	return {
		name: "rex_pane",
		label: "Rex Pane",
		description:
			"Manage visible companion Rex terminal panes owned by this OMP session and read user-watched Rex panes. Owned panes support spawn/list/read/send/close; watched panes are read-only unless opted in via /rex watch --writable.",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["spawn", "list", "read", "send", "close"],
					description: "Pane operation to perform.",
				},
				command: {
					type: "array",
					items: { type: "string" },
					description: "For spawn: argv array of the command to run in the companion pane.",
				},
				label: {
					type: "string",
					description: "For spawn: label for the new pane (auto-generated if omitted).",
				},
				cwd: {
					type: "string",
					description: "For spawn: working directory (defaults to current session cwd).",
				},
				placement: {
					type: "string",
					enum: [...PANE_SPAWN_PLACEMENTS],
					description: "For spawn: where to place the new pane.",
				},
				ratio: {
					type: "integer",
					minimum: 10,
					maximum: 90,
					description: "For split placements: percentage of split given to the new pane.",
				},
				focus: {
					type: "boolean",
					description: "For spawn: whether to move focus to the new pane (default false).",
				},
				keepOpen: {
					type: "boolean",
					description: "For spawn: keep pane open after command exits (default true).",
				},
				shell: {
					type: "string",
					enum: ["login", "interactive", "none"],
					description: "For spawn: shell mode for running command (default login).",
				},
				wakeOnFail: {
					type: "boolean",
					description: "For spawn: wake the agent on non-zero exit (default false).",
				},
				includeSessionBlocks: {
					type: "boolean",
					description: "For list: also list untracked sibling terminal blocks in this Rex session.",
				},
				target: {
					type: "string",
					description: "For read/send/close: tracked pane block ID, short ID, or unique label.",
				},
				lines: {
					type: "integer",
					minimum: 1,
					maximum: 2000,
					description: "For read: trailing lines to return (default config.captureMaxLines, max 2000).",
				},
				includeMeta: {
					type: "boolean",
					description: "For read: include live process/cwd/ports/exit metadata header (default true).",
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

			const action = raw.action;
			switch (action) {
				case "spawn": {
					if (!isStringArray(raw.command) || raw.command.length === 0 || raw.command[0].length === 0) {
						return errorResult("spawn requires a non-empty command array of strings.");
					}
					if (raw.label !== undefined && typeof raw.label !== "string") {
						return errorResult("spawn label must be a string.");
					}
					if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
						return errorResult("spawn cwd must be a string.");
					}
					if (raw.placement !== undefined && !isValidPaneSpawnPlacement(raw.placement)) {
						return errorResult(
							`Invalid spawn placement "${String(raw.placement)}". Expected one of: ${PANE_SPAWN_PLACEMENTS.join(", ")}.`,
						);
					}
					if (
						raw.ratio !== undefined &&
						(typeof raw.ratio !== "number" || !Number.isFinite(raw.ratio))
					) {
						return errorResult("spawn ratio must be a finite number between 10 and 90.");
					}
					if (raw.focus !== undefined && typeof raw.focus !== "boolean") {
						return errorResult("spawn focus must be a boolean.");
					}
					if (raw.keepOpen !== undefined && typeof raw.keepOpen !== "boolean") {
						return errorResult("spawn keepOpen must be a boolean.");
					}
					if (raw.shell !== undefined && !isValidShellMode(raw.shell)) {
						return errorResult('spawn shell must be "login", "interactive", or "none".');
					}
					if (raw.wakeOnFail !== undefined && typeof raw.wakeOnFail !== "boolean") {
						return errorResult("spawn wakeOnFail must be a boolean.");
					}

					const sessionId = await deps.resolveSessionId();
					if (signal?.aborted) {
						return errorResult("rex_pane spawn aborted.");
					}
					if (!sessionId) {
						return errorResult("Unable to resolve current Rex session for REX_BLOCK.");
					}

					const placement: PaneSpawnPlacement = raw.placement ?? deps.config.defaultPlacement;
					const ratio = raw.ratio !== undefined ? clampInt(raw.ratio, 10, 90) : undefined;
					const existingLabels = new Set(deps.registry.list().map((p) => p.label.toLowerCase()));
					const label = deriveLabel(raw.label, raw.command, existingLabels);
					const cwd = raw.cwd || ctx?.cwd || process.cwd();

					const spawned = await deps.rex.spawnBlock(
						{
							sessionId,
							anchorBlockId: deps.rexBlock,
							command: raw.command,
							cwd,
							label,
							placement,
							ratio,
							focus: raw.focus ?? false,
							keepOpen: raw.keepOpen ?? true,
							shell: raw.shell ?? "login",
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
						command: raw.command,
						cwd,
						wakeOnFail: raw.wakeOnFail ?? false,
						createdAt: nowMs(),
					});
					deps.onRegistryChanged();

					const lines = [
						`Spawned owned Rex pane "${entry.label}" [${shortBlockId(entry.blockId)}] (${entry.blockId})`,
						`  placement: ${entry.placement}`,
						`  command: ${raw.command.join(" ")}`,
						`  cwd: ${cwd}`,
					];
					if (spawned.warning) lines.push(`  warning: ${spawned.warning}`);
					return okResult(lines.join("\n"), {
						blockId: entry.blockId,
						label: entry.label,
						placement: entry.placement,
						command: [...raw.command],
						cwd,
					});
				}

				case "list": {
					if (
						raw.includeSessionBlocks !== undefined &&
						typeof raw.includeSessionBlocks !== "boolean"
					) {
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
							if (listed.ok) {
								const siblings = listed.blocks.filter(
									(b) =>
										b.blockId !== deps.rexBlock &&
										!deps.registry.has(b.blockId) &&
										b.creatorName === REX_TERMINAL_CREATOR,
								);
								if (siblings.length > 0) {
									out.push("", "Untracked sibling terminal blocks (attach with /rex watch <id>):");
									for (const b of siblings) {
										out.push(`- ${b.label || "(unlabeled)"} [${shortBlockId(b.blockId)}] (${b.blockId})`);
									}
								}
							}
						}
					}
					return okResult(out.join("\n"));
				}

				case "read": {
					const targetCheck = requireNonEmptyTarget(raw.target, "read");
					if (!targetCheck.ok) return errorResult(targetCheck.error);
					if (
						raw.lines !== undefined &&
						(typeof raw.lines !== "number" || !Number.isFinite(raw.lines))
					) {
						return errorResult("read lines must be a finite number.");
					}
					if (raw.includeMeta !== undefined && typeof raw.includeMeta !== "boolean") {
						return errorResult("read includeMeta must be a boolean.");
					}

					const resolved = deps.registry.resolveTarget(targetCheck.target);
					if (!resolved.ok) return errorResult(resolved.error);
					const entry = resolved.entry;
					if (!deps.registry.canRead(entry.blockId)) {
						return errorResult(`Pane "${entry.label}" cannot be read.`);
					}

					const captured = await deps.rex.captureBlock(entry.blockId, signal);
					if (!captured.ok) {
						return errorResult(`Failed to capture pane "${entry.label}": ${captured.error}`);
					}

					const maxLines = clampInt(
						raw.lines ?? deps.config.captureMaxLines,
						1,
						2000,
					);
					const bounded = tailBoundedOutput(captured.text, maxLines, MAX_READ_OUTPUT_CHARS);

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
					if (bounded.charTruncated) {
						parts.push(
							`[output truncated to last ${MAX_READ_OUTPUT_CHARS} chars; showing last ${bounded.shownLines} of ${bounded.totalLines} lines]`,
						);
					} else if (bounded.truncated) {
						parts.push(`[showing last ${bounded.shownLines} of ${bounded.totalLines} lines]`);
					}
					parts.push(bounded.text);
					return okResult(parts.join("\n"));
				}

				case "send": {
					const targetCheck = requireNonEmptyTarget(raw.target, "send");
					if (!targetCheck.ok) return errorResult(targetCheck.error);
					if (raw.text !== undefined && typeof raw.text !== "string") {
						return errorResult("send text must be a string.");
					}
					if (
						raw.keys !== undefined &&
						(!isStringArray(raw.keys) || raw.keys.some((k) => k.length === 0))
					) {
						return errorResult("send keys must be an array of non-empty strings.");
					}

					const resolved = deps.registry.resolveTarget(targetCheck.target);
					if (!resolved.ok) return errorResult(resolved.error);
					const entry = resolved.entry;
					if (!deps.registry.canWrite(entry.blockId)) {
						const shortId = shortBlockId(entry.blockId);
						return errorResult(
							`Pane "${entry.label}" (${shortId}) is read-only. Run /rex watch ${shortId} --writable to allow input.`,
						);
					}
					const text = typeof raw.text === "string" && raw.text.length > 0 ? raw.text : undefined;
					const keys = isStringArray(raw.keys) && raw.keys.length > 0 ? raw.keys : undefined;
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
					return okResult(`Sent input to "${entry.label}" [${shortBlockId(entry.blockId)}].`);
				}

				case "close": {
					const targetCheck = requireNonEmptyTarget(raw.target, "close");
					if (!targetCheck.ok) return errorResult(targetCheck.error);
					const resolved = deps.registry.resolveTarget(targetCheck.target);
					if (!resolved.ok) return errorResult(resolved.error);
					const entry = resolved.entry;
					if (!deps.registry.canClose(entry.blockId)) {
						return errorResult(
							`Refusing to close "${entry.label}" [${shortBlockId(entry.blockId)}]: only owned companion panes can be closed by the agent.`,
						);
					}
					const closed = await deps.rex.closeBlocks([entry.blockId], signal);
					if (!closed.ok) {
						return errorResult(`Failed to close pane "${entry.label}": ${closed.error}`);
					}
					deps.registry.remove(entry.blockId);
					deps.onRegistryChanged();
					return okResult(`Closed owned Rex pane "${entry.label}" [${shortBlockId(entry.blockId)}].`);
				}

				default:
					return errorResult(
						`Unknown rex_pane action "${String(action)}". Expected spawn, list, read, send, or close.`,
					);
			}
		},
	};
}
