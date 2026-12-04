import type { OmpRexConfig } from "./config.ts";
import {
	formatPaneRef,
	formatPaneSummary,
	formatSiblingTerminalSummary,
	getUntrackedSiblingTerminals,
	refreshPaneMetadata,
	resolveBlockTarget,
	shortBlockId,
	type PaneRegistry,
} from "./pane-registry.ts";
import type { ReleaseBlockSuppression, WatcherStatus } from "./pane-watcher.ts";
import { formatAgentRadar, listBlocksForSessions, scanAgents } from "./rex-agents.ts";
import {
	OMP_LUA_ACTION_NAMES,
	renderOmpLua,
	writeOmpLuaFile,
	type OmpLuaGenerationOptions,
} from "./rex-lua.ts";
import {
	buildFocusPickerItems,
	buildServerFocusPickerItems,
	buildUnwatchPickerItems,
	buildWatchPickerItems,
	type PickerItem,
} from "./rex-ui.ts";
import {
	REX_TERMINAL_CREATOR,
	isValidRexBlock,
	supportsResumeEnvRules,
	type RexBlockInfo,
	type RexClient,
	type RuleVariant,
} from "./rex.ts";

export interface RexCommandResult {
	readonly message: string;
	readonly level: "info" | "warning" | "error";
}

export interface RexCommandDeps {
	readonly rex: Pick<
		RexClient,
		| "queryTrustRule"
		| "queryResumeRecords"
		| "queryServerStatus"
		| "detectRuleDrift"
		| "renderRule"
		| "writeRuleFile"
		| "listSessions"
		| "inspectSession"
		| "listBlocks"
		| "closeBlocks"
		| "focusBlock"
		| "queryBlockProcess"
		| "queryBlockPorts"
		| "queryBlockProgramStatus"
	> &
		Partial<Pick<RexClient, "queryServerActions">>;
	readonly registry: PaneRegistry;
	readonly config: OmpRexConfig;
	readonly configWarning?: string;
	readonly rexBlock: string | null;
	readonly ownerPid: number;
	readonly watcherStatus: () => WatcherStatus;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (blockId: string) => ReleaseBlockSuppression;
	readonly nowMs?: () => number;
	/** Interactive picker (OMP UI). When absent, commands that need a target keep their usage hints. */
	readonly select?: (title: string, options: string[]) => Promise<string | undefined>;
	readonly renderOmpLua?: (options: OmpLuaGenerationOptions) => {
		readonly lua: string;
		readonly initLuaHint: string;
	};
	readonly writeOmpLua?: (options: OmpLuaGenerationOptions) => {
		readonly path: string;
		readonly initLuaPath: string;
	};
}

const SUBCOMMANDS = [
	"status",
	"panes",
	"agents",
	"focus",
	"watch",
	"unwatch",
	"clean",
	"rule",
	"lua",
] as const;
const AGENTS_FLAGS = ["--all", "--blocked", "--self"] as const;
const AGENTS_FLAG_SET: ReadonlySet<string> = new Set(AGENTS_FLAGS);
const WATCH_FLAGS = ["--writable", "--readonly", "--wake", "--no-wake"] as const;
const WATCH_FLAG_SET: ReadonlySet<string> = new Set(WATCH_FLAGS);
const WATCH_CONFLICTS: Readonly<Record<string, string>> = {
	"--writable": "--readonly",
	"--readonly": "--writable",
	"--wake": "--no-wake",
	"--no-wake": "--wake",
};
const RULE_ARGS = ["full", "minimal", "--write", "--env", "--no-env"] as const;
const RULE_ARG_SET: ReadonlySet<string> = new Set(RULE_ARGS);
const RULE_CONFLICTS: Readonly<Record<string, string>> = {
	full: "minimal",
	minimal: "full",
	"--env": "--no-env",
	"--no-env": "--env",
};
const LUA_ARGS = ["full", "minimal", "--write", "--env", "--no-env", "--no-actions"] as const;
const LUA_ARG_SET: ReadonlySet<string> = new Set(LUA_ARGS);
const RULE_USAGE = "/rex rule [full|minimal] [--write] [--env|--no-env]";
const LUA_USAGE = "/rex lua [full|minimal] [--write] [--env|--no-env] [--no-actions]";
const FOCUS_USAGE = "Usage: /rex focus <target> | /rex focus [--all]";
const WATCH_USAGE = "Usage: /rex watch <target> [--writable|--readonly] [--wake|--no-wake]";
const CANCELLED: RexCommandResult = { level: "info", message: "Cancelled." };
type SelectFn = NonNullable<RexCommandDeps["select"]>;
function completeExclusiveOptions(
	candidates: readonly string[],
	conflicts: Readonly<Record<string, string>>,
	usedTokens: readonly string[],
	current: string,
	withPrefix: (candidate: string) => string,
): Array<{ value: string; label: string }> | null {
	const used = new Set(usedTokens);
	const matches = candidates
		.filter((candidate) => {
			if (used.has(candidate)) return false;
			const conflict = conflicts[candidate];
			if (conflict && used.has(conflict)) return false;
			return candidate.startsWith(current);
		})
		.map((candidate) => ({
			value: withPrefix(candidate),
			label: candidate,
		}));
	return matches.length > 0 ? matches : null;
}

export function getRexArgumentCompletions(
	prefix: string,
	registry?: PaneRegistry,
): Array<{ value: string; label: string }> | null {
	const hasTrailingSpace = /\s$/.test(prefix);
	const tokens = prefix.trim().split(/\s+/).filter(Boolean);

	if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
		const partial = (tokens[0] ?? "").toLowerCase();
		const matches = SUBCOMMANDS.filter((s) => s.startsWith(partial)).map((s) => ({
			value: s,
			label: s,
		}));
		return matches.length > 0 ? matches : null;
	}

	const sub = tokens[0].toLowerCase();
	const current = hasTrailingSpace ? "" : (tokens[tokens.length - 1] ?? "").toLowerCase();
	const leadingTokens = hasTrailingSpace ? tokens : tokens.slice(0, -1);
	const leadingPrefix = leadingTokens.join(" ");
	const withPrefix = (candidate: string): string => `${leadingPrefix} ${candidate}`;

	if (sub === "agents") {
		return completeExclusiveOptions(AGENTS_FLAGS, {}, leadingTokens.slice(1), current, withPrefix);
	}

	if (sub === "watch") {
		if (leadingTokens.length >= 2 || current.startsWith("-")) {
			const flagStart = leadingTokens[1]?.startsWith("-") ? 1 : 2;
			return completeExclusiveOptions(
				WATCH_FLAGS,
				WATCH_CONFLICTS,
				leadingTokens.slice(flagStart),
				current,
				withPrefix,
			);
		}
		return null;
	}

	if (sub === "focus" || (sub === "unwatch" && registry)) {
		if (leadingTokens.length > 1) return null;
		const out: Array<{ value: string; label: string }> = [];
		if (sub === "focus" && "--all".startsWith(current)) {
			out.push({ value: withPrefix("--all"), label: "--all" });
		}
		const tracked = registry?.list() ?? [];
		const entries = sub === "unwatch" ? tracked.filter((e) => e.role === "watched") : tracked;
		for (const e of entries) {
			if (
				e.label.toLowerCase().startsWith(current) ||
				shortBlockId(e.blockId).toLowerCase().startsWith(current) ||
				e.blockId.toLowerCase().startsWith(current)
			) {
				out.push({
					value: withPrefix(shortBlockId(e.blockId)),
					label: `${e.label} [${shortBlockId(e.blockId)}]`,
				});
			}
		}
		return out.length > 0 ? out : null;
	}

	if (sub === "rule") {
		return completeExclusiveOptions(
			RULE_ARGS,
			RULE_CONFLICTS,
			leadingTokens.slice(1),
			current,
			withPrefix,
		);
	}

	if (sub === "lua") {
		return completeExclusiveOptions(
			LUA_ARGS,
			RULE_CONFLICTS,
			leadingTokens.slice(1),
			current,
			withPrefix,
		);
	}

	return null;
}

/** Validates `/rex rule` and `/rex lua` arguments; returns a failure result or null when valid. */
function validateRuleArgs(
	command: "rule" | "lua",
	extraArgs: readonly string[],
	allowed: ReadonlySet<string>,
	usage: string,
): RexCommandResult | null {
	const unknown = extraArgs.filter((a) => !allowed.has(a));
	if (unknown.length > 0) {
		return {
			level: "warning",
			message: `Unknown /rex ${command} argument(s): ${unknown.join(", ")}. Usage: ${usage}`,
		};
	}
	if (extraArgs.includes("full") && extraArgs.includes("minimal")) {
		return { level: "warning", message: "Specify either `full` or `minimal`, not both." };
	}
	if (extraArgs.includes("--env") && extraArgs.includes("--no-env")) {
		return { level: "warning", message: "Conflicting flags: cannot pass both --env and --no-env." };
	}
	return null;
}

async function resolveIncludeEnvRules(
	extraArgs: readonly string[],
	deps: RexCommandDeps,
): Promise<boolean> {
	if (extraArgs.includes("--env")) return true;
	if (extraArgs.includes("--no-env")) return false;
	const statusRes = await deps.rex.queryServerStatus();
	return statusRes.ok && supportsResumeEnvRules(statusRes.status);
}

async function handleRule(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const extraArgs = tokens.slice(1);
	const invalid = validateRuleArgs("rule", extraArgs, RULE_ARG_SET, RULE_USAGE);
	if (invalid) return invalid;
	const writeFlag = extraArgs.includes("--write");
	const variant: RuleVariant = extraArgs.includes("minimal") ? "minimal" : "full";
	const includeEnvRules = await resolveIncludeEnvRules(extraArgs, deps);
	const ruleOpts = { includeEnvRules };
	if (writeFlag) {
		try {
			const written = deps.rex.writeRuleFile(variant, undefined, ruleOpts);
			return {
				level: "info",
				message: [
					`Wrote Rex ${variant} rule for omp >= 19.3.0 to ${written.path} (mode 0600)${includeEnvRules ? " (with env keep rules)" : ""}.`,
					`Add \`require("omp-resume")\` to ${written.initLuaPath}, then run:`,
					"  rex config check && rex config reload",
				].join("\n"),
			};
		} catch (err) {
			return {
				level: "error",
				message: `Failed to write Rex rule: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}
	const rendered = deps.rex.renderRule(variant, ruleOpts);
	return {
		level: "info",
		message: [
			rendered.lua.trimEnd(),
			"",
			`After adding to ${rendered.initLuaHint}, run: rex config check && rex config reload`,
		].join("\n"),
	};
}

async function handleLua(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const extraArgs = tokens.slice(1);
	const invalid = validateRuleArgs("lua", extraArgs, LUA_ARG_SET, LUA_USAGE);
	if (invalid) return invalid;
	const variant: RuleVariant = extraArgs.includes("minimal") ? "minimal" : "full";
	const includeActions = !extraArgs.includes("--no-actions");
	const includeEnvRules = await resolveIncludeEnvRules(extraArgs, deps);
	const luaOpts: OmpLuaGenerationOptions = { variant, includeEnvRules, includeActions };
	if (extraArgs.includes("--write")) {
		try {
			const written = (deps.writeOmpLua ?? writeOmpLuaFile)(luaOpts);
			return {
				level: "info",
				message: [
					`Wrote Rex omp.lua (${variant} rule${includeActions ? " + Command Palette actions" : ""}) to ${written.path} (mode 0600)${includeEnvRules ? " (with env keep rules)" : ""}.`,
					`Add \`require("omp")\` to ${written.initLuaPath} (replace \`require("omp-resume")\` if present), then run:`,
					"  rex config check && rex config reload",
				].join("\n"),
			};
		} catch (err) {
			return {
				level: "error",
				message: `Failed to write Rex omp.lua: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}
	const rendered = (deps.renderOmpLua ?? renderOmpLua)(luaOpts);
	return {
		level: "info",
		message: [rendered.lua.trimEnd(), "", rendered.initLuaHint].join("\n"),
	};
}

/** Outcome of a picker: a chosen item, a cancellation (neither field set), or a failure result. */
interface PickOutcome {
	readonly item?: PickerItem;
	readonly failure?: RexCommandResult;
}

/** Resolves a picker choice back to its item; no item when cancelled or the label is unknown. */
async function pickItem(
	select: SelectFn,
	title: string,
	items: readonly PickerItem[],
): Promise<PickOutcome> {
	try {
		const choice = await select(
			title,
			items.map((item) => item.label),
		);
		return { item: choice === undefined ? undefined : items.find((item) => item.label === choice) };
	} catch (err) {
		return {
			failure: {
				level: "error",
				message: `Interactive picker failed: ${err instanceof Error ? err.message : String(err)}`,
			},
		};
	}
}

async function handlePanes(deps: RexCommandDeps): Promise<RexCommandResult> {
	if (!deps.rexBlock) {
		return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
	}
	const sessionId = await deps.resolveSessionId();
	const tracked = deps.registry.list();
	const lines: string[] = [];

	if (tracked.length === 0) {
		lines.push("Tracked panes: none");
	} else {
		lines.push(`Tracked panes (${tracked.length}):`);
		for (const entry of tracked) {
			lines.push(formatPaneSummary(entry, "  "));
		}
	}

	if (sessionId) {
		const listed = await deps.rex.listBlocks(sessionId);
		if (listed.ok) {
			deps.onSessionBlocksListed?.(listed.blocks);
			const siblings = getUntrackedSiblingTerminals(listed.blocks, deps.rexBlock, deps.registry);
			if (siblings.length > 0) {
				lines.push(`Untracked sibling terminal blocks (${siblings.length}):`);
				for (const b of siblings) {
					lines.push(formatSiblingTerminalSummary(b, "  "));
				}
				lines.push("Run `/rex watch <id> [--writable] [--wake]` to attach one.");
			}
		}
	}
	return { level: "info", message: lines.join("\n") };
}

async function handleAgents(
	tokens: readonly string[],
	deps: RexCommandDeps,
	nowMs: () => number,
): Promise<RexCommandResult> {
	const extraArgs = tokens.slice(1);
	const unknown = extraArgs.find((arg) => !AGENTS_FLAG_SET.has(arg));
	if (unknown !== undefined) {
		return {
			level: "error",
			message: `Unknown /rex agents option "${unknown}". Usage: /rex agents [--all] [--blocked] [--self]`,
		};
	}

	const flags = new Set(extraArgs);
	const hasAll = flags.has("--all");
	const hasBlocked = flags.has("--blocked");
	const hasSelf = flags.has("--self");

	if (!hasAll && !deps.rexBlock) {
		return {
			level: "warning",
			message:
				"Not running inside a Rex pane (REX_BLOCK unset). Use /rex agents --all to scan across Rex sessions.",
		};
	}

	const currentSessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	if (!hasAll && !currentSessionId) {
		return {
			level: "error",
			message: "Could not resolve current Rex session ID.",
		};
	}

	const res = await scanAgents(
		{
			rex: deps.rex,
			registry: deps.registry,
			currentSessionId,
			currentBlockId: deps.rexBlock,
		},
		{
			scope: hasAll ? "server" : "session",
			state: hasBlocked ? "blocked" : "all",
			includeSelf: hasSelf,
		},
	);
	if (!res.ok) {
		return {
			level: "error",
			message: `Failed to scan Rex agents: ${res.error}`,
		};
	}

	const hasAlert = res.agents.some((agent) => agent.state === "blocked" || agent.state === "error");

	return {
		level: hasAlert ? "warning" : "info",
		message: formatAgentRadar(res, nowMs()),
	};
}

type FocusTarget =
	| { readonly ok: true; readonly blockId: string; readonly label: string | null }
	| { readonly ok: false; readonly error: string };

async function resolveFocusTarget(target: string, deps: RexCommandDeps): Promise<FocusTarget> {
	const tracked = deps.registry.resolveTarget(target);
	if (tracked.ok) return { ok: true, blockId: tracked.entry.blockId, label: tracked.entry.label };
	if (tracked.reason !== "not_found") return { ok: false, error: tracked.error };

	const notFound = (trimmed: string): string => `No Rex pane matching "${trimmed}".`;
	const listErrors: string[] = [];
	const currentSessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	if (currentSessionId) {
		const listed = await deps.rex.listBlocks(currentSessionId);
		if (listed.ok) {
			deps.onSessionBlocksListed?.(listed.blocks);
			const matched = resolveBlockTarget(target, listed.blocks, notFound);
			if (matched.ok) return { ok: true, blockId: matched.item.blockId, label: matched.item.label || null };
			if (matched.reason !== "not_found") return { ok: false, error: matched.error };
		} else {
			listErrors.push(listed.error);
		}
	}

	if (target.startsWith("block:") && target.length > "block:".length && isValidRexBlock(target)) {
		return { ok: true, blockId: target, label: null };
	}

	// Short IDs and labels listed by `/rex agents --all` can belong to other sessions.
	const sessions = await deps.rex.listSessions();
	if (sessions.ok) {
		const others = sessions.sessions.filter((s) => s.sessionId !== currentSessionId);
		const listed = await listBlocksForSessions(deps.rex, others);
		const blocks: RexBlockInfo[] = [];
		for (const { res } of listed.listings) {
			if (res.ok) blocks.push(...res.blocks);
			else listErrors.push(res.error);
		}
		const matched = resolveBlockTarget(target, blocks, notFound);
		if (matched.ok) return { ok: true, blockId: matched.item.blockId, label: matched.item.label || null };
		if (matched.reason !== "not_found") return { ok: false, error: matched.error };
	} else {
		listErrors.push(sessions.error);
	}

	return {
		ok: false,
		error:
			listErrors.length > 0
				? `No Rex pane matching "${target}" (failed to list session blocks: ${listErrors[0]}).`
				: notFound(target),
	};
}

async function focusBlockById(
	blockId: string,
	label: string | null,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const ref = label ? formatPaneRef(label, blockId) : blockId;
	const focused = await deps.rex.focusBlock(blockId);
	if (!focused.ok) {
		return {
			level: "error",
			message: `Failed to focus Rex pane ${ref}: ${focused.error}`,
		};
	}

	return {
		level: "info",
		message: `Focused Rex pane ${ref}.`,
	};
}

async function focusViaPicker(select: SelectFn, deps: RexCommandDeps): Promise<RexCommandResult> {
	let siblings: RexBlockInfo[] = [];
	const sessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	if (deps.rexBlock && sessionId) {
		const listed = await deps.rex.listBlocks(sessionId);
		if (listed.ok) {
			deps.onSessionBlocksListed?.(listed.blocks);
			siblings = getUntrackedSiblingTerminals(listed.blocks, deps.rexBlock, deps.registry);
		}
	}
	const items = buildFocusPickerItems(deps.registry.list(), siblings);
	if (items.length === 0) {
		return { level: "info", message: "No Rex panes to focus." };
	}
	const outcome = await pickItem(select, "Focus Rex pane", items);
	if (outcome.failure) return outcome.failure;
	const picked = outcome.item;
	if (!picked) return CANCELLED;
	const label =
		deps.registry.get(picked.id)?.label ?? siblings.find((b) => b.blockId === picked.id)?.label;
	return focusBlockById(picked.id, label || null, deps);
}

async function focusViaServerPicker(select: SelectFn, deps: RexCommandDeps): Promise<RexCommandResult> {
	const currentSessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	const scanned = await scanAgents(
		{
			rex: deps.rex,
			registry: deps.registry,
			currentSessionId,
			currentBlockId: deps.rexBlock,
		},
		{ scope: "server", state: "all", includeSelf: false },
	);
	const tracked = deps.registry.list();
	if (!scanned.ok && tracked.length === 0) {
		return { level: "error", message: `Failed to scan Rex agents: ${scanned.error}` };
	}
	// A failed scan still leaves tracked panes focusable.
	const agents = scanned.ok ? scanned.agents : [];
	const items = buildServerFocusPickerItems(agents, tracked);
	if (items.length === 0) {
		return { level: "info", message: "No Rex agents or panes to focus." };
	}
	const outcome = await pickItem(select, "Focus Rex agent / pane (all sessions)", items);
	if (outcome.failure) return outcome.failure;
	const picked = outcome.item;
	if (!picked) return CANCELLED;
	const label =
		agents.find((a) => a.blockId === picked.id)?.label ??
		deps.registry.get(picked.id)?.label;
	return focusBlockById(picked.id, label || null, deps);
}

async function handleFocus(
	tokens: readonly string[],
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const args = tokens.slice(1);
	const flags = args.filter((a) => a.startsWith("-"));
	const positional = args.filter((a) => !a.startsWith("-"));
	const unknownFlag = flags.find((f) => f !== "--all");
	if (unknownFlag !== undefined) {
		return {
			level: "error",
			message: `Unknown /rex focus option "${unknownFlag}". ${FOCUS_USAGE}`,
		};
	}
	const all = flags.length > 0;
	if (all && positional.length > 0) {
		return { level: "error", message: FOCUS_USAGE };
	}
	if (positional.length > 1) {
		return { level: "error", message: "Usage: /rex focus <target>" };
	}

	if (positional.length === 0) {
		const select = deps.select;
		if (all) {
			if (!select) {
				return {
					level: "warning",
					message:
						"Interactive picker requires OMP UI; use /rex agents --all to list panes or /rex focus <id> directly.",
				};
			}
			return focusViaServerPicker(select, deps);
		}
		if (!select) return { level: "error", message: "Usage: /rex focus <target>" };
		return focusViaPicker(select, deps);
	}

	const resolved = await resolveFocusTarget(positional[0], deps);
	if (!resolved.ok) {
		return { level: "error", message: resolved.error };
	}
	return focusBlockById(resolved.blockId, resolved.label, deps);
}

async function handleWatch(
	tokens: readonly string[],
	deps: RexCommandDeps,
	nowMs: () => number,
): Promise<RexCommandResult> {
	if (!deps.rexBlock) {
		return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
	}
	const explicitTarget = tokens[1] !== undefined && !tokens[1].startsWith("-") ? tokens[1] : undefined;
	const select = deps.select;
	if (explicitTarget === undefined && !select) {
		return { level: "warning", message: WATCH_USAGE };
	}

	const rawFlags = tokens.slice(explicitTarget === undefined ? 1 : 2);
	const unknownFlags = rawFlags.filter((f) => !WATCH_FLAG_SET.has(f));
	if (unknownFlags.length > 0) {
		return {
			level: "warning",
			message: `Unknown /rex watch flag(s): ${unknownFlags.join(", ")}. Expected --writable, --readonly, --wake, or --no-wake.`,
		};
	}
	const flags = new Set(rawFlags);
	if (flags.has("--writable") && flags.has("--readonly")) {
		return {
			level: "warning",
			message: "Conflicting flags: cannot pass both --writable and --readonly.",
		};
	}
	if (flags.has("--wake") && flags.has("--no-wake")) {
		return {
			level: "warning",
			message: "Conflicting flags: cannot pass both --wake and --no-wake.",
		};
	}

	const sessionId = await deps.resolveSessionId();
	if (!sessionId) {
		return { level: "error", message: "Could not resolve current Rex session ID." };
	}

	const writable = flags.has("--writable") ? true : flags.has("--readonly") ? false : undefined;
	const wakeOnFail = flags.has("--wake") ? true : flags.has("--no-wake") ? false : undefined;

	const listed = await deps.rex.listBlocks(sessionId);
	if (!listed.ok) {
		return { level: "error", message: `Failed to list Rex blocks: ${listed.error}` };
	}
	deps.onSessionBlocksListed?.(listed.blocks);
	let target = explicitTarget;
	if (target === undefined) {
		const siblings = getUntrackedSiblingTerminals(listed.blocks, deps.rexBlock, deps.registry);
		const items = buildWatchPickerItems(
			siblings,
			deps.registry.list().filter((e) => e.role === "watched"),
		);
		if (items.length === 0) {
			return { level: "info", message: "No Rex panes available to watch." };
		}
		const outcome = select ? await pickItem(select, "Watch Rex pane", items) : {};
		if (outcome.failure) return outcome.failure;
		if (!outcome.item) return CANCELLED;
		target = outcome.item.id;
	}
	const resolved = resolveBlockTarget(
		target,
		listed.blocks,
		(trimmed) =>
			`Block "${trimmed}" not found in current Rex session. Run /rex panes to see available blocks.`,
	);
	if (!resolved.ok) {
		return { level: "warning", message: resolved.error };
	}
	const block = resolved.item;
	if (block.blockId === deps.rexBlock) {
		return { level: "warning", message: "Refusing to watch the current OMP pane itself." };
	}
	if (block.creatorName !== REX_TERMINAL_CREATOR) {
		return {
			level: "warning",
			message: `Block ${shortBlockId(block.blockId)} is not a terminal block (${block.creatorName}).`,
		};
	}

	const existing = deps.registry.get(block.blockId);
	if (existing?.role === "owned" && writable === false) {
		return {
			level: "warning",
			message: `${formatPaneRef(existing.label, block.blockId)} is an owned companion pane and cannot be set --readonly.`,
		};
	}
	const entry = deps.registry.upsertWatched({
		blockId: block.blockId,
		label: block.label || shortBlockId(block.blockId),
		...(writable !== undefined ? { writable } : {}),
		...(wakeOnFail !== undefined ? { wakeOnFail } : {}),
		createdAt: nowMs(),
	});

	await refreshPaneMetadata(deps.rex, deps.registry, block.blockId, nowMs());
	deps.onRegistryChanged();

	const note =
		existing?.role === "owned"
			? `Updated owned pane ${formatPaneRef(entry.label, entry.blockId)} (wake=${entry.wakeOnFail}).`
			: `Watching ${formatPaneRef(entry.label, entry.blockId)} (${entry.writable ? "rw" : "ro"}, wake=${entry.wakeOnFail}).`;
	return { level: "info", message: note };
}

async function handleUnwatch(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	let target = tokens[1];
	if (!target) {
		if (!deps.select) {
			return { level: "warning", message: "Usage: /rex unwatch <target>" };
		}
		const items = buildUnwatchPickerItems(deps.registry.list());
		if (items.length === 0) {
			return { level: "info", message: "No watched panes." };
		}
		const outcome = await pickItem(deps.select, "Unwatch Rex pane", items);
		if (outcome.failure) return outcome.failure;
		if (!outcome.item) return CANCELLED;
		target = outcome.item.id;
	}
	const resolved = deps.registry.resolveTarget(target);
	if (!resolved.ok) {
		return { level: "warning", message: resolved.error };
	}
	if (resolved.entry.role === "owned") {
		return {
			level: "warning",
			message: `${formatPaneRef(resolved.entry.label, resolved.entry.blockId)} is an owned companion pane. Use /rex clean or rex_pane close instead.`,
		};
	}
	deps.registry.remove(resolved.entry.blockId);
	deps.onRegistryChanged();
	return {
		level: "info",
		message: `Stopped watching ${formatPaneRef(resolved.entry.label, resolved.entry.blockId)} (pane left open).`,
	};
}

async function handleClean(deps: RexCommandDeps): Promise<RexCommandResult> {
	const ownedIds = deps.registry
		.list()
		.filter((e) => e.role === "owned")
		.map((e) => e.blockId);
	if (ownedIds.length === 0) {
		return { level: "info", message: "No owned companion panes to close." };
	}
	const releases = ownedIds.map((id) => deps.suppressBlockEvents?.(id));
	try {
		const closed = await deps.rex.closeBlocks(ownedIds);
		if (!closed.ok) {
			return { level: "error", message: `Failed to close owned panes: ${closed.error}` };
		}
		for (const id of ownedIds) {
			deps.registry.remove(id);
		}
		deps.onBlocksClosed?.(ownedIds);
		deps.onRegistryChanged();
		return {
			level: "info",
			message: `Closed ${ownedIds.length} owned companion ${ownedIds.length === 1 ? "pane" : "panes"} (watched panes untouched).`,
		};
	} finally {
		for (const release of releases) {
			release?.();
		}
	}
}

async function handleStatus(deps: RexCommandDeps): Promise<RexCommandResult> {
	const sessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	const allPanes = deps.registry.list();
	const ownedCount = allPanes.filter((e) => e.role === "owned").length;
	const watchedCount = allPanes.filter((e) => e.role === "watched").length;
	const wStatus = deps.watcherStatus();
	const watcherLabel =
		wStatus === "idle" && allPanes.length === 0 ? "idle (no tracked panes)" : wStatus;

	const [serverStatus, trustRule, serverRecords, serverActions] = await Promise.all([
		deps.rex.queryServerStatus(),
		deps.rex.queryTrustRule(),
		deps.rexBlock ? deps.rex.queryResumeRecords(deps.rexBlock, deps.ownerPid) : Promise.resolve(null),
		deps.rex.queryServerActions?.() ?? Promise.resolve(null),
	]);
	const serverSupportsEnv = serverStatus.ok && supportsResumeEnvRules(serverStatus.status);

	const lines: string[] = [
		"omp-rex status",
		`  REX_BLOCK: ${deps.rexBlock ?? "(unset)"}${sessionId ? ` (session: ${sessionId})` : ""}`,
		...(serverStatus.ok
			? [`  Rex server: ${serverStatus.status.rexVersion} (api rev ${serverStatus.status.apiRevision})`]
			: []),
		`  Watcher: ${watcherLabel}`,
		`  Tracked panes: ${ownedCount} owned, ${watchedCount} watched`,
		`  Config: sessionContext=${deps.config.sessionContext}, closeOwnedOnExit=${deps.config.closeOwnedOnExit}, defaultPlacement=${deps.config.defaultPlacement}, captureMaxLines=${deps.config.captureMaxLines}, wakeCooldownMs=${deps.config.wakeCooldownMs}, autoRename=${deps.config.autoRename}, statusBar=${deps.config.statusBar}`,
	];

	if (deps.configWarning) {
		lines.push(`  Config warning: ${deps.configWarning}`);
	}

	if (!trustRule.ok) {
		lines.push(`  Rex rule: unavailable (${trustRule.error})`);
	} else if (trustRule.rule) {
		const rule = trustRule.rule;
		lines.push(
			`  Rex rule: ${rule.hasFlagsTable ? `full (${Object.keys(rule.flags).length} flags)` : "minimal (no flags)"}`,
		);
		if (rule.keptEnv && rule.keptEnv.length > 0) {
			lines.push(`  Kept env: ${rule.keptEnv.join(", ")}`);
		}
		const drift = deps.rex.detectRuleDrift(rule, { includeEnvRules: serverSupportsEnv });
		if (drift.length > 0) {
			lines.push(`  Rule drift: ${drift.slice(0, 5).join("; ")}`);
		}
	} else {
		lines.push("  Rex rule: none detected (run `/rex rule --write`)");
	}

	if (serverActions) {
		if (!serverActions.ok) {
			lines.push(`  Rex actions: unavailable (${serverActions.error})`);
		} else {
			const present = new Set(serverActions.actions.map((a) => a.name));
			const loadedNames = OMP_LUA_ACTION_NAMES.filter((name) => present.has(name));
			lines.push(
				loadedNames.length > 0
					? `  Rex actions: loaded (${loadedNames.join(", ")})`
					: "  Rex actions: none loaded (run /rex lua --write)",
			);
		}
	}

	if (serverRecords) {
		if (serverRecords.ok) {
			if (serverRecords.records.length === 0) {
				lines.push("  Rex server record: none for this PID");
			} else {
				const r = serverRecords.records.find((rec) => rec.chosen) ?? serverRecords.records[0];
				const sourceSuffix = r.source === "detected" ? ", source=detected" : "";
				lines.push(
					r.trusted
						? `  Rex server record: trusted (rule=${r.rule ?? "unknown"}${sourceSuffix})`
						: `  Rex server record: UNTRUSTED (${r.untrustedReason ?? "unknown"}${sourceSuffix})`,
				);
			}
		} else {
			lines.push(`  Rex server check: unavailable (${serverRecords.error})`);
		}
	}

	return { level: "info", message: lines.join("\n") };
}

export async function runRexCommand(
	rawArgs: string,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const nowMs = deps.nowMs ?? Date.now;
	const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
	const sub = (tokens[0] ?? "status").toLowerCase();

	switch (sub) {
		case "lua":
			return handleLua(tokens, deps);
		case "rule":
			return handleRule(tokens, deps);
		case "panes":
			return handlePanes(deps);
		case "agents":
			return handleAgents(tokens, deps, nowMs);
		case "focus":
			return handleFocus(tokens, deps);
		case "watch":
			return handleWatch(tokens, deps, nowMs);
		case "unwatch":
			return handleUnwatch(tokens, deps);
		case "clean":
			return handleClean(deps);
		case "status":
			return handleStatus(deps);
		default:
			return {
				level: "warning",
				message: `Unknown /rex subcommand "${sub}". Usage: /rex [status | panes | agents [--all] [--blocked] [--self] | focus <target> | focus [--all] | watch <target> [--writable|--readonly] [--wake|--no-wake] | unwatch <target> | clean | rule [full|minimal] [--write] [--env|--no-env] | lua [full|minimal] [--write] [--env|--no-env] [--no-actions]]`,
			};
	}
}
