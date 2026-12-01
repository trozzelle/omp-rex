import path from "node:path";
import { isValidPaneSpawnPlacement, type OmpRexConfig, type PaneSpawnPlacement } from "./config.ts";
import { shortBlockId, type PaneEntry, type PaneRegistry } from "./pane-registry.ts";
import type { RexClient } from "./rex.ts";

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

function formatPaneLine(entry: PaneEntry): string {
	const mode = entry.writable ? "rw" : "ro";
	const wake = entry.wakeOnFail ? ", wake" : "";
	const stateDesc =
		entry.state === "exited" && entry.lastExit
			? `exited(${entry.lastExit.exitCode})`
			: entry.foreground
				? `running: ${entry.foreground.name}`
				: entry.state;
	const ports =
		entry.ports.length > 0
			? `, ports: ${entry.ports.map((p) => `${p.address}:${p.port}`).join(", ")}`
			: "";
	return `- ${entry.label} [${shortBlockId(entry.blockId)}] (${entry.role}, ${mode}${wake}, ${stateDesc}${ports})`;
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
					enum: ["split-right", "split-below", "split-left", "split-above", "window", "float"],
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

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			switch (params.action) {
				case "spawn": {
					if (!Array.isArray(params.command) || params.command.length === 0) {
						return errorResult("spawn requires a non-empty command array.");
					}
					const sessionId = await deps.resolveSessionId();
					if (!sessionId) {
						return errorResult("Unable to resolve current Rex session for REX_BLOCK.");
					}
					const placement: PaneSpawnPlacement =
						params.placement !== undefined
							? isValidPaneSpawnPlacement(params.placement)
								? params.placement
								: deps.config.defaultPlacement
							: deps.config.defaultPlacement;
					const existingLabels = new Set(deps.registry.list().map((p) => p.label.toLowerCase()));
					const label = deriveLabel(params.label, params.command, existingLabels);
					const cwd = params.cwd || ctx?.cwd || process.cwd();

					const spawned = await deps.rex.spawnBlock({
						sessionId,
						anchorBlockId: deps.rexBlock,
						command: params.command,
						cwd,
						label,
						placement,
						ratio: params.ratio,
						focus: params.focus ?? false,
						keepOpen: params.keepOpen ?? true,
						shell: params.shell ?? "login",
					});
					if (!spawned.ok) {
						return errorResult(`Failed to spawn Rex pane: ${spawned.error}`);
					}

					const entry = deps.registry.addOwned({
						blockId: spawned.blockId,
						label,
						placement: spawned.placement,
						command: params.command,
						cwd,
						wakeOnFail: params.wakeOnFail ?? false,
						createdAt: nowMs(),
					});
					deps.onRegistryChanged();

					const lines = [
						`Spawned owned Rex pane "${entry.label}" [${shortBlockId(entry.blockId)}] (${entry.blockId})`,
						`  placement: ${entry.placement}`,
						`  command: ${params.command.join(" ")}`,
						`  cwd: ${cwd}`,
					];
					if (spawned.warning) lines.push(`  warning: ${spawned.warning}`);
					return okResult(lines.join("\n"), {
						blockId: entry.blockId,
						label: entry.label,
						placement: entry.placement,
						command: [...params.command],
						cwd,
					});
				}

				case "list": {
					const tracked = deps.registry.list();
					await Promise.all(
						tracked.map(async (entry) => {
							const [procRes, portsRes] = await Promise.all([
								deps.rex.queryBlockProcess(entry.blockId),
								deps.rex.queryBlockPorts(entry.blockId),
							]);
							if (procRes.ok) deps.registry.recordForeground(entry.blockId, procRes.foreground, nowMs());
							if (portsRes.ok) deps.registry.recordPorts(entry.blockId, portsRes.ports);
						}),
					);
					const refreshed = deps.registry.list();
					const out: string[] = [];
					if (refreshed.length === 0) {
						out.push("No tracked Rex panes.");
					} else {
						out.push("Tracked Rex panes:");
						for (const entry of refreshed) {
							out.push(formatPaneLine(entry));
						}
					}

					if (params.includeSessionBlocks) {
						const sessionId = await deps.resolveSessionId();
						if (sessionId) {
							const listed = await deps.rex.listBlocks(sessionId);
							if (listed.ok) {
								const siblings = listed.blocks.filter(
									(b) =>
										b.blockId !== deps.rexBlock &&
										!deps.registry.has(b.blockId) &&
										b.creatorName === "com.superlogical.terminal",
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
					if (!params.target) {
						return errorResult("read requires a target pane block ID, short ID, or label.");
					}
					const resolved = deps.registry.resolveTarget(params.target);
					if (!resolved.ok) return errorResult(resolved.error);
					const entry = resolved.entry;
					if (!deps.registry.canRead(entry.blockId)) {
						return errorResult(`Pane "${entry.label}" cannot be read.`);
					}

					const captured = await deps.rex.captureBlock(entry.blockId);
					if (!captured.ok) {
						return errorResult(`Failed to capture pane "${entry.label}": ${captured.error}`);
					}

					const maxLines = Math.max(
						1,
						Math.min(
							2000,
							typeof params.lines === "number" && Number.isFinite(params.lines)
								? Math.trunc(params.lines)
								: deps.config.captureMaxLines,
						),
					);
					const rawText = captured.text.replace(/\r?\n$/, "");
					const allLines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
					const truncated = allLines.length > maxLines;
					const shown = truncated ? allLines.slice(-maxLines) : allLines;

					const parts: string[] = [];
					if (params.includeMeta !== false) {
						const [procRes, portsRes] = await Promise.all([
							deps.rex.queryBlockProcess(entry.blockId),
							deps.rex.queryBlockPorts(entry.blockId),
						]);
						if (procRes.ok) deps.registry.recordForeground(entry.blockId, procRes.foreground, nowMs());
						if (portsRes.ok) deps.registry.recordPorts(entry.blockId, portsRes.ports);
						const fresh = deps.registry.get(entry.blockId) ?? entry;
						parts.push(formatPaneLine(fresh));
						if (fresh.cwd) parts.push(`cwd: ${fresh.cwd}`);
					}
					if (truncated) {
						parts.push(`[showing last ${shown.length} of ${allLines.length} lines]`);
					}
					parts.push(shown.join("\n"));
					return okResult(parts.join("\n"));
				}

				case "send": {
					if (!params.target) {
						return errorResult("send requires a target pane block ID, short ID, or label.");
					}
					const resolved = deps.registry.resolveTarget(params.target);
					if (!resolved.ok) return errorResult(resolved.error);
					const entry = resolved.entry;
					if (!deps.registry.canWrite(entry.blockId)) {
						const shortId = shortBlockId(entry.blockId);
						return errorResult(
							`Pane "${entry.label}" (${shortId}) is read-only. Run /rex watch ${shortId} --writable to allow input.`,
						);
					}
					const hasText = typeof params.text === "string" && params.text.length > 0;
					const hasKeys = Array.isArray(params.keys) && params.keys.length > 0;
					if (!hasText && !hasKeys) {
						return errorResult("send requires non-empty text and/or keys.");
					}
					if (hasText) {
						const res = await deps.rex.sendText(entry.blockId, params.text!);
						if (!res.ok) return errorResult(`Failed to send text: ${res.error}`);
					}
					if (hasKeys) {
						const res = await deps.rex.sendKeys(entry.blockId, params.keys!);
						if (!res.ok) return errorResult(`Failed to send keys: ${res.error}`);
					}
					return okResult(`Sent input to "${entry.label}" [${shortBlockId(entry.blockId)}].`);
				}

				case "close": {
					if (!params.target) {
						return errorResult("close requires a target owned pane block ID, short ID, or label.");
					}
					const resolved = deps.registry.resolveTarget(params.target);
					if (!resolved.ok) return errorResult(resolved.error);
					const entry = resolved.entry;
					if (!deps.registry.canClose(entry.blockId)) {
						return errorResult(
							`Refusing to close "${entry.label}" [${shortBlockId(entry.blockId)}]: only owned companion panes can be closed by the agent.`,
						);
					}
					const closed = await deps.rex.closeBlocks([entry.blockId]);
					if (!closed.ok) {
						return errorResult(`Failed to close pane "${entry.label}": ${closed.error}`);
					}
					deps.registry.remove(entry.blockId);
					deps.onRegistryChanged();
					return okResult(`Closed owned Rex pane "${entry.label}" [${shortBlockId(entry.blockId)}].`);
				}
			}
		},
	};
}
