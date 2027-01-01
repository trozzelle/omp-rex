import { mapBounded, REX_PROBE_CONCURRENCY } from "./concurrency.ts";
import type { OmpRexConfig, PaneWidgetMode } from "./config.ts";
import { normalizeCaptureLines } from "./pane-output.ts";
import {
	formatPaneRef,
	formatPaneSummary,
	formatSiblingTerminalSummary,
	getUntrackedSiblingTerminals,
	paneServerScope,
	refreshPaneMetadata,
	resolveBlockTarget,
	shortBlockId,
	type PaneEntry,
	type PaneHostScope,
	type PaneRegistry,
} from "./pane-registry.ts";
import type {
	BlockEventListener,
	BlockEventScope,
	ReleaseBlockSuppression,
	SuppressBlockEventsOptions,
	WatcherStatus,
} from "./pane-watcher.ts";
import {
	MAX_AGENT_SCAN_BLOCKS,
	formatAgentRadar,
	listBlocksForSessions,
	scanAgents,
	type ScanAgentsResult,
} from "./rex-agents.ts";
import type { AmbientRadarTransportMode } from "./rex-ambient-radar.ts";
import type { SessionClientSummary } from "./rex-clients.ts";
import {
	formatManagedForwardSummary,
	forwardTargetHost,
	type ForwardCloseAllResult,
	type ForwardManager,
} from "./rex-forwards.ts";
import {
	OMP_LUA_ACTION_NAMES,
	renderOmpLua,
	writeOmpLuaFile,
	type OmpLuaGenerationOptions,
} from "./rex-lua.ts";
import { runRexDoctor, runRexSetup } from "./rex-setup.ts";
import {
	listRemoteHostBlocks,
	parseHostSessionFlags,
	resolveRemoteSessionsForHost,
} from "./rex-remote-commands.ts";
import {
	buildFocusPickerItems,
	buildLayoutPresetPickerItems,
	buildRemoteWatchPickerItems,
	buildServerFocusPickerItems,
	buildUnwatchPickerItems,
	buildWatchPickerItems,
	createAgentsOverlay,
	createLayoutOverlay,
	createPeekOverlay,
	createWorktreesOverlay,
	type AgentsOverlayResult,
	type AgentsRefreshResult,
	type InteractiveRexUiComponent,
	type LayoutOverlayResult,
	type PeekOverlayResult,
	type PeekRefreshResult,
	type PickerItem,
	type RexUiHostLike,
	type RexUiTheme,
	type WorktreesOverlayResult,
	type WorktreesRefreshResult,
} from "./rex-ui.ts";
import {
	WORKTREE_BRANCH_PREFIX,
	createDefaultGitProcessPort,
	formatManagedWorktreesList,
	listManagedWorktrees,
	pruneManagedWorktrees,
	removeManagedWorktree,
	type GitProcessPort,
} from "./rex-worktrees.ts";
import {
	MAX_PRESET_NAME_CHARS,
	collectSnapshotTerminalBlockIds,
	formatLayoutTreePreview,
	formatPresetsList,
	launchLayoutPreset,
	loadProjectPresets,
	saveProjectPreset,
	snapshotWindowToLayoutPreset,
	type LayoutPreset,
} from "./rex-layout.ts";
import {
	REX_TERMINAL_CREATOR,
	isValidRexBlock,
	normalizeRexHost,
	sameRexHost,
	supportsResumeEnvRules,
	type RexBlockInfo,
	type RexClient,
	type RexHomeInfo,
	type RexHostCheckEntry,
	type RexHostInfo,
	type RexServerForwardInfo,
	type RexSessionWindowLayoutNode,
	type RexSessionWindowView,
	type RexSimpleResult,
	type RexProgramStatus,
	type RuleVariant,
} from "./rex.ts";
import { sanitizeBodyLine, sanitizeSingleLine } from "./text.ts";
import { clearUnrefTimer, setUnrefTimer } from "./timers.ts";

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
		| "listHosts"
		| "checkHosts"
		| "openTarget"
		| "listForwards"
		| "closeForwards"
	> &
		Partial<
			Pick<
				RexClient,
				| "queryServerActions"
				| "createWindowLayout"
				| "waitBlock"
				| "captureBlock"
				| "listClients"
				| "checkConfig"
				| "reloadConfig"
				| "checkTerminfo"
				| "setupTerminfo"
			>
		>;
	readonly registry: PaneRegistry;
	/** Session-managed port forwards. Without it `/rex open` cannot forward a pane port and nothing is closed alongside the panes. */
	readonly forwards?: ForwardManager;
	readonly config: OmpRexConfig;
	readonly configWarning?: string;
	readonly rexBlock: string | null;
	readonly ownerPid: number;
	readonly watcherStatus: () => WatcherStatus;
	readonly ambientRadarMode?: () => AmbientRadarTransportMode | undefined;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly onSessionBlocksListed?: (blocks: readonly RexBlockInfo[]) => void;
	/** Blocks of the local session that closed; a closed remote pane is never reported, as its ID may be a local sibling's. */
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	readonly suppressBlockEvents?: (blockId: string, options?: SuppressBlockEventsOptions) => ReleaseBlockSuppression;
	/** Where `.omp/omp-rex.json` is looked up for `/rex layout`; defaults to the process's working directory. */
	readonly cwd?: string;
	/** Aborted when the OMP session ends or switches: `/rex layout` then creates no window and abandons its ready checks. */
	readonly signal?: AbortSignal;
	/** The pane watcher's event tap and status sink, so a preset's ready checks follow panes like the watcher does. */
	readonly subscribeBlockEvents?: (
		blockId: string,
		listener: BlockEventListener,
		scope?: BlockEventScope,
	) => () => void;
	readonly recordProbedStatus?: (blockId: string, status: RexProgramStatus | null, scope?: PaneHostScope) => void;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
	/** The Rex clients attached to a session, freshly queried; null when they could not be determined. */
	readonly getSessionClients?: (sessionId: string) => Promise<SessionClientSummary | null>;
	readonly nowMs?: () => number;
	/** Interactive picker (OMP UI). When absent, commands that need a target keep their usage hints. */
	readonly select?: (
		title: string,
		options: string[],
		dialogOptions?: { readonly signal?: AbortSignal },
	) => Promise<string | undefined>;
	/** Current effective pane widget mode (including any session-local override). */
	readonly getWidgetMode?: () => PaneWidgetMode;
	/** Updates the session-local pane widget mode (null resets to configured default) and returns the applied mode. */
	readonly setWidgetMode?: (mode: PaneWidgetMode | null) => PaneWidgetMode;
	/** Opens an interactive OMP custom UI overlay (`ctx.ui.custom`). When absent (or when the host returns without mounting), `/rex peek` falls back to bounded text output. */
	readonly openCustomOverlay?: <T>(
		factory: (
			host: RexUiHostLike,
			theme: RexUiTheme | undefined,
			done: (result: T) => void,
		) => InteractiveRexUiComponent,
		options?: { readonly overlay?: boolean; readonly signal?: AbortSignal },
	) => Promise<T | undefined>;
	readonly renderOmpLua?: (options: OmpLuaGenerationOptions) => {
		readonly lua: string;
		readonly initLuaHint: string;
	};
	readonly writeOmpLua?: (options: OmpLuaGenerationOptions) => {
		readonly path: string;
		readonly initLuaPath: string;
	};
	readonly git?: GitProcessPort;
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir?: string;
}

const SUBCOMMANDS = [
	"status",
	"panes",
	"agents",
	"focus",
	"peek",
	"widget",
	"watch",
	"unwatch",
	"clean",
	"rule",
	"lua",
	"hosts",
	"open",
	"forward",
	"layout",
	"worktrees",
	"doctor",
	"setup",
] as const;
const WIDGET_ARGS = ["on", "off", "auto"] as const;
const WIDGET_USAGE = "/rex widget [on|off|auto]";
const PEEK_USAGE = "/rex peek [<target>] [--lines N]";
const DEFAULT_PEEK_OVERLAY_LINES = 120;
const DEFAULT_PEEK_FALLBACK_LINES = 40;
const MIN_PEEK_LINES = 1;
const MAX_PEEK_LINES = 500;
const MAX_PEEK_FALLBACK_LINE_CHARS = 240;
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
const LAYOUT_USAGE = "Usage: /rex layout [list | save <name> [--force] [--description <text>] | <preset>]";
const LAYOUT_SAVE_USAGE = "/rex layout save <name> [--force] [--description <text>]";
const LAYOUT_SAVE_FLAGS = ["--force", "--description"] as const;
const WORKTREES_USAGE = "/rex worktrees [ls | rm <name> [--force] | prune]";
const WORKTREES_RM_USAGE = "/rex worktrees rm <name> [--force]";
const WORKTREES_OPS = ["ls", "rm", "prune"] as const;
const WATCH_USAGE =
	"Usage: /rex watch [--host <host> [--session <session>]] <target> [--writable|--readonly] [--wake|--no-wake]";
const PANES_USAGE = "/rex panes [--host <host> [--session <session>]]";
const AGENTS_USAGE = "/rex agents [--all] [--blocked] [--self] [--host <host> [--session <session>]]";
const HOSTS_USAGE = "/rex hosts [--check]";
const OPEN_USAGE = "/rex open [<target|url|path>] [--url-only]";
const FORWARD_USAGE = "/rex forward [ls | close [<id> | --all | --orphaned]]";
const FORWARD_CLOSE_USAGE = "/rex forward close <id> | --all | --orphaned";
const FORWARD_OPS = ["ls", "close"] as const;
const FORWARD_CLOSE_FLAGS = ["--all", "--orphaned"] as const;
const SETUP_FLAGS = ["--dry-run", "--apply"] as const;
const SETUP_CONFLICTS: Readonly<Record<string, string>> = {
	"--dry-run": "--apply",
	"--apply": "--dry-run",
};
const DOCTOR_USAGE = "/rex doctor";
const SETUP_USAGE = "/rex setup [--dry-run | --apply]";
const URL_ONLY_FLAG = "--url-only";
const UNSUPPORTED_OPEN_MESSAGE =
	"Your Rex CLI does not support `rex open` yet; upgrade Rex CLI to >= 0.1.0-preview.27. Forwarding a pane port with /rex open <pane> still works.";
const NO_FORWARDS_CLOSED: ForwardCloseAllResult = { closedCount: 0, warnings: [] };
const MAX_DISPLAY_CHARS = 200;
const MAX_ERROR_CHARS = 300;
const MAX_HOST_CHARS = 64;
const MAX_PANE_LABEL_CHARS = 64;
const CANCELLED: RexCommandResult = { level: "info", message: "Cancelled." };
const LAYOUT_CANCELLED: RexCommandResult = { level: "warning", message: "Layout launch cancelled." };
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

function hasUnpairedSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				i++;
				continue;
			}
			return true;
		}
		if (code >= 0xdc00 && code <= 0xdfff) return true;
	}
	return false;
}

function isUnambiguousCompletionToken(token: string): boolean {
	if (token.length === 0 || /\s/.test(token) || token.startsWith("-")) return false;
	if (hasUnpairedSurrogate(token)) return false;
	return sanitizeSingleLine(token, token.length + 1) === token;
}

/** Tracked panes whose label, short ID, or block ID starts with `current`, as completions. */
function completePanes(
	entries: readonly PaneEntry[],
	current: string,
	withPrefix: (candidate: string) => string,
	allTracked: readonly PaneEntry[] = entries,
): Array<{ value: string; label: string }> {
	const out: Array<{ value: string; label: string }> = [];
	for (const e of entries) {
		const shortId = shortBlockId(e.blockId);
		if (
			!(
				e.label.toLowerCase().startsWith(current) ||
				shortId.toLowerCase().startsWith(current) ||
				e.blockId.toLowerCase().startsWith(current)
			)
		) {
			continue;
		}
		let targetToken: string | null = null;
		for (const candidate of [shortId, e.label, e.blockId]) {
			if (!isUnambiguousCompletionToken(candidate)) continue;
			const resolved = resolveBlockTarget(candidate, allTracked, () => "");
			if (resolved.ok && resolved.item.blockId === e.blockId && resolved.item.host === e.host) {
				targetToken = candidate;
				break;
			}
		}
		if (targetToken === null) continue;
		const cleanBlockId = display(e.blockId, 80);
		const cleanShort = (cleanBlockId ? display(shortBlockId(cleanBlockId), 32) : "") || "pane";
		const cleanLabel = display(e.label, MAX_PANE_LABEL_CHARS) || cleanShort;
		const hostSuffix = e.host !== undefined ? ` @${display(e.host, MAX_HOST_CHARS)}` : "";
		out.push({
			value: withPrefix(targetToken),
			label: `${cleanLabel} [${cleanShort}]${hostSuffix}`,
		});
	}
	return out;
}

export function getRexArgumentCompletions(
	prefix: string,
	registry?: PaneRegistry,
	forwards?: Pick<ForwardManager, "list">,
	cwd?: string,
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

	const prevToken = leadingTokens[leadingTokens.length - 1]?.toLowerCase();
	const expectsHostOrSessionValue = prevToken === "--host" || prevToken === "--session";
	const hasHostFlag = leadingTokens
		.slice(1)
		.some((t) => {
			const lower = t.toLowerCase();
			return lower === "--host" || lower.startsWith("--host=");
		});
	const hasSessionFlag = leadingTokens
		.slice(1)
		.some((t) => {
			const lower = t.toLowerCase();
			return lower === "--session" || lower.startsWith("--session=");
		});

	if (sub === "panes") {
		if (expectsHostOrSessionValue) return null;
		const candidates: string[] = [];
		if (!hasHostFlag) candidates.push("--host");
		else if (!hasSessionFlag) candidates.push("--session");
		return completeExclusiveOptions(candidates, {}, [], current, withPrefix);
	}

	if (sub === "agents") {
		if (expectsHostOrSessionValue) return null;
		const used = leadingTokens.slice(1).map((t) => t.toLowerCase());
		const candidates: string[] = [...AGENTS_FLAGS];
		if (!hasHostFlag) candidates.push("--host");
		else if (!hasSessionFlag && !used.includes("--all")) candidates.push("--session");
		const conflicts: Readonly<Record<string, string>> = {
			"--host": "--self",
			"--self": "--host",
			"--all": "--session",
			"--session": "--all",
		};
		const normalizedUsed = used.map((t) =>
			t.startsWith("--host=") ? "--host" : t.startsWith("--session=") ? "--session" : t,
		);
		return completeExclusiveOptions(candidates, conflicts, normalizedUsed, current, withPrefix);
	}

	if (sub === "watch") {
		if (expectsHostOrSessionValue) return null;
		if (leadingTokens.length >= 2 || current.startsWith("-")) {
			const candidates: string[] = [...WATCH_FLAGS];
			if (!hasHostFlag) candidates.push("--host");
			else if (!hasSessionFlag) candidates.push("--session");
			const normalizedUsed = leadingTokens
				.slice(1)
				.filter((t) => t.startsWith("-"))
				.map((t) => {
					const lower = t.toLowerCase();
					if (lower.startsWith("--host=")) return "--host";
					if (lower.startsWith("--session=")) return "--session";
					return lower;
				});
			return completeExclusiveOptions(candidates, WATCH_CONFLICTS, normalizedUsed, current, withPrefix);
		}
		return null;
	}
	if (sub === "widget") {
		if (leadingTokens.length > 1) return null;
		const matches = WIDGET_ARGS.filter((arg) => arg.startsWith(current)).map((arg) => ({
			value: withPrefix(arg),
			label: arg,
		}));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "peek") {
		if (prevToken === "--lines") return null;
		const used = leadingTokens.slice(1);
		let hasLinesFlag = false;
		let hasTarget = false;
		for (let i = 0; i < used.length; i++) {
			const token = used[i]!;
			const lower = token.toLowerCase();
			if (lower === "--lines") {
				hasLinesFlag = true;
				i++; // skip value token
			} else if (lower.startsWith("--lines=")) {
				hasLinesFlag = true;
			} else if (!token.startsWith("-")) {
				hasTarget = true;
			}
		}
		const out: Array<{ value: string; label: string }> = [];
		if (!hasLinesFlag && "--lines".startsWith(current)) {
			out.push({ value: withPrefix("--lines"), label: "--lines" });
		}
		if (!hasTarget && !current.startsWith("-")) {
			out.push(...completePanes(registry?.list() ?? [], current, withPrefix));
		}
		return out.length > 0 ? out : null;
	}

	if (sub === "focus" || (sub === "unwatch" && registry)) {
		if (leadingTokens.length > 1) return null;
		const out: Array<{ value: string; label: string }> = [];
		if (sub === "focus" && "--all".startsWith(current)) {
			out.push({ value: withPrefix("--all"), label: "--all" });
		}
		const tracked = registry?.list() ?? [];
		const entries = sub === "unwatch" ? tracked.filter((e) => e.role === "watched") : tracked;
		out.push(...completePanes(entries, current, withPrefix, tracked));
		return out.length > 0 ? out : null;
	}

	if (sub === "hosts") {
		return completeExclusiveOptions(["--check"], {}, leadingTokens.slice(1), current, withPrefix);
	}

	if (sub === "open") {
		const used = leadingTokens.slice(1);
		const out: Array<{ value: string; label: string }> = [];
		if (!used.includes(URL_ONLY_FLAG) && URL_ONLY_FLAG.startsWith(current)) {
			out.push({ value: withPrefix(URL_ONLY_FLAG), label: URL_ONLY_FLAG });
		}
		// One target at most; the flag may come before or after it.
		if (!used.some((token) => !token.startsWith("-")) && !current.startsWith("-")) {
			out.push(...completePanes(registry?.list() ?? [], current, withPrefix));
		}
		return out.length > 0 ? out : null;
	}

	if (sub === "forward") {
		if (leadingTokens.length === 1) {
			const ops = FORWARD_OPS.filter((op) => op.startsWith(current));
			return ops.length > 0 ? ops.map((op) => ({ value: withPrefix(op), label: op })) : null;
		}
		if (leadingTokens.length > 2 || leadingTokens[1].toLowerCase() !== "close") return null;
		const out: Array<{ value: string; label: string }> = FORWARD_CLOSE_FLAGS.filter((flag) =>
			flag.startsWith(current),
		).map((flag) => ({ value: withPrefix(flag), label: flag }));
		for (const fwd of forwards?.list() ?? []) {
			if (fwd.id.toLowerCase().startsWith(current)) {
				out.push({
					value: withPrefix(fwd.id),
					label: `${fwd.id} [${fwd.kind}] ${display(fwd.target, 60)}`,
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

	if (sub === "layout") {
		if (leadingTokens.length === 1) {
			const names = ["list", "save"];
			if (cwd) {
				const loaded = loadProjectPresets(cwd);
				if (loaded.ok && loaded.found) names.push(...loaded.presets.map((preset) => preset.name));
			}
			const out = names
				.filter((name) => name.toLowerCase().startsWith(current))
				.map((name) => ({ value: withPrefix(name), label: name }));
			return out.length > 0 ? out : null;
		}
		if (leadingTokens[1]?.toLowerCase() === "save") {
			const scan = scanLayoutSaveForCompletion(prefix);
			if (scan === null) return null;
			const { leadingPrefix: saveLeading, currentLower, hasName, hasForce, hasDescription } = scan;
			const withSavePrefix = (candidate: string): string => `${saveLeading} ${candidate}`;
			const out: Array<{ value: string; label: string }> = [];
			if (!hasName && !currentLower.startsWith("-") && cwd) {
				const loaded = loadProjectPresets(cwd);
				if (loaded.ok && loaded.found) {
					for (const preset of loaded.presets) {
						if (preset.name.toLowerCase().startsWith(currentLower)) {
							out.push({ value: withSavePrefix(preset.name), label: preset.name });
						}
					}
				}
			}
			if (hasName || currentLower.startsWith("-")) {
				for (const flag of LAYOUT_SAVE_FLAGS) {
					if (flag === "--force" && hasForce) continue;
					if (flag === "--description" && hasDescription) continue;
					if (flag.startsWith(currentLower)) {
						out.push({ value: withSavePrefix(flag), label: flag });
					}
				}
			}
			return out.length > 0 ? out : null;
		}
		return null;
	}

	if (sub === "worktrees") {
		if (leadingTokens.length === 1) {
			const ops = WORKTREES_OPS.filter((op) => op.startsWith(current));
			return ops.length > 0 ? ops.map((op) => ({ value: withPrefix(op), label: op })) : null;
		}
		if (leadingTokens[1]?.toLowerCase() === "rm") {
			const afterRm = leadingTokens.slice(2);
			const hasForce = afterRm.some((t) => t.toLowerCase() === "--force");
			const hasTarget = afterRm.some((t) => !t.startsWith("-"));
			const out: Array<{ value: string; label: string }> = [];
			if (!hasForce && "--force".startsWith(current)) {
				out.push({ value: withPrefix("--force"), label: "--force" });
			}
			if (!hasTarget && !current.startsWith("-")) {
				const seen = new Set<string>();
				for (const entry of registry?.list() ?? []) {
					if (entry.host !== undefined || !entry.worktree) continue;
					const branch = entry.worktree.branch;
					const slug = branch.startsWith(WORKTREE_BRANCH_PREFIX)
						? branch.slice(WORKTREE_BRANCH_PREFIX.length)
						: branch;
					if (!isUnambiguousCompletionToken(slug) || seen.has(slug.toLowerCase())) continue;
					if (slug.toLowerCase().startsWith(current) || branch.toLowerCase().startsWith(current)) {
						seen.add(slug.toLowerCase());
						out.push({
							value: withPrefix(slug),
							label: `${display(slug, 64)} [${display(branch, 80)}]`,
						});
					}
				}
			}
			return out.length > 0 ? out : null;
		}
		return null;
	}

	if (sub === "setup") {
		return completeExclusiveOptions(
			SETUP_FLAGS,
			SETUP_CONFLICTS,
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
	signal?: AbortSignal,
): Promise<PickOutcome> {
	try {
		const options = items.map((item) => item.label);
		const choice = signal ? await select(title, options, { signal }) : await select(title, options);
		if (signal?.aborted) return {};
		return { item: choice === undefined ? undefined : items.find((item) => item.label === choice) };
	} catch (err) {
		if (signal?.aborted) return {};
		return {
			failure: {
				level: "error",
				message: `Interactive picker failed: ${display(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
			},
		};
	}
}

/** Sanitizes a pane label, block ID, and optional host for human-facing display strings. */
function displayPaneRef(label: string | undefined, blockId: string, host?: string): string {
	const cleanBlockId = display(blockId, 80);
	const cleanShort = (cleanBlockId ? display(shortBlockId(cleanBlockId), 32) : "") || "pane";
	const cleanLabel = label !== undefined ? display(label, MAX_PANE_LABEL_CHARS) : "";
	const base = cleanLabel
		? formatPaneRef(cleanLabel, cleanShort)
		: cleanBlockId || cleanShort;
	const cleanHost = host !== undefined ? display(host, MAX_HOST_CHARS) : "";
	return cleanHost ? `${base} on ${cleanHost}` : base;
}

async function handlePanes(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const parsed = parseHostSessionFlags(tokens.slice(1));
	if (!parsed.ok) {
		return { level: "warning", message: `${parsed.error} Usage: ${PANES_USAGE}` };
	}
	if (parsed.rest.length > 0) {
		return {
			level: "warning",
			message: `Unknown /rex panes argument(s): ${parsed.rest.join(" ")}. Usage: ${PANES_USAGE}`,
		};
	}

	if (parsed.host !== undefined) {
		const host = parsed.host;
		const hostRef = display(host, MAX_HOST_CHARS);
		const listed = await listRemoteHostBlocks(deps.rex, host, parsed.session, deps.signal);
		if (deps.signal?.aborted) return CANCELLED;
		if (!listed.ok) {
			return { level: "error", message: listed.error };
		}
		const matchedSessionId =
			parsed.session !== undefined ? listed.sessions[0]?.sessionId : undefined;
		const tracked = deps.registry
			.list()
			.filter(
				(entry) =>
					sameRexHost(entry.host, host) &&
					(matchedSessionId === undefined || entry.sessionId === matchedSessionId),
			);
		const lines: string[] = [];
		if (tracked.length === 0) {
			lines.push(`Tracked panes on ${hostRef}: none`);
		} else {
			lines.push(`Tracked panes on ${hostRef} (${tracked.length}):`);
			for (const entry of tracked) {
				lines.push(formatPaneSummary(entry, "  "));
			}
		}
		const untracked = listed.blocks.filter(
			(item) =>
				item.block.creatorName === REX_TERMINAL_CREATOR &&
				!deps.registry.has(item.block.blockId, { host }),
		);
		const showSession = listed.sessions.length > 1;
		if (untracked.length > 0) {
			lines.push(`Untracked terminal blocks on ${hostRef} (${untracked.length}):`);
			for (const item of untracked) {
				const sessionSuffix = showSession
					? ` [session ${display(item.sessionLabel, MAX_PANE_LABEL_CHARS) || display(item.sessionId, MAX_PANE_LABEL_CHARS)}]`
					: "";
				lines.push(`${formatSiblingTerminalSummary(item.block, "  ")}${sessionSuffix}`);
			}
			lines.push(`Run \`/rex watch --host ${hostRef} <id> [--writable] [--wake]\` to attach one.`);
		} else if (listed.sessions.length === 0) {
			lines.push(`No Rex sessions found on ${hostRef}.`);
		}
		for (const warn of listed.warnings) {
			lines.push(`Warning: ${warn}`);
		}
		return { level: listed.warnings.length > 0 ? "warning" : "info", message: lines.join("\n") };
	}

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
	if (deps.signal?.aborted) return CANCELLED;
	const parsed = parseHostSessionFlags(tokens.slice(1));
	if (!parsed.ok) {
		return { level: "error", message: `${parsed.error} Usage: ${AGENTS_USAGE}` };
	}
	const extraArgs = parsed.rest;
	const unknown = extraArgs.find((arg) => !AGENTS_FLAG_SET.has(arg));
	if (unknown !== undefined) {
		return {
			level: "error",
			message: `Unknown /rex agents option "${display(unknown, 40)}". Usage: ${AGENTS_USAGE}`,
		};
	}

	const flags = new Set(extraArgs);
	const hasAll = flags.has("--all");
	const hasBlocked = flags.has("--blocked");
	const hasSelf = flags.has("--self");
	const host = parsed.host;

	let remoteSessionId: string | undefined;
	let currentSessionId: string | null = null;

	if (host !== undefined) {
		if (hasSelf) {
			return {
				level: "error",
				message: "Cannot use --self with --host; remote Rex hosts do not contain this OMP pane.",
			};
		}
		if (hasAll && parsed.session !== undefined) {
			return {
				level: "error",
				message: "Cannot combine --all and --session with --host.",
			};
		}
		if (parsed.session !== undefined) {
			const resolved = await resolveRemoteSessionsForHost(
				deps.rex,
				host,
				parsed.session,
				deps.signal,
			);
			if (deps.signal?.aborted) return CANCELLED;
			if (!resolved.ok) {
				return { level: "error", message: display(resolved.error, MAX_ERROR_CHARS) };
			}
			remoteSessionId = resolved.sessions[0]?.sessionId;
		}
	} else {
		if (!hasAll && !deps.rexBlock) {
			return {
				level: "warning",
				message:
					"Not running inside a Rex pane (REX_BLOCK unset). Use /rex agents --all or --host <host> to scan across Rex sessions.",
			};
		}
		currentSessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
		if (deps.signal?.aborted) return CANCELLED;
		if (!hasAll && !currentSessionId) {
			return {
				level: "error",
				message: "Could not resolve current Rex session ID.",
			};
		}
	}

	const hasOverlay = typeof deps.openCustomOverlay === "function";
	const runScan = (state: "all" | "blocked", signal?: AbortSignal) =>
		host !== undefined
			? scanAgents(
					{
						rex: deps.rex,
						registry: deps.registry,
						currentSessionId: null,
						currentBlockId: null,
					},
					{
						host,
						scope: remoteSessionId ? "session" : "server",
						...(remoteSessionId ? { sessionId: remoteSessionId } : {}),
						state,
						includeSelf: false,
						signal,
					},
				)
			: scanAgents(
					{
						rex: deps.rex,
						registry: deps.registry,
						currentSessionId,
						currentBlockId: deps.rexBlock,
					},
					{
						scope: hasAll ? "server" : "session",
						state,
						includeSelf: hasSelf,
						signal,
					},
				);

	// In overlay mode scan all states so the user can toggle `b` (blocked-only) in-place.
	const res = await runScan(hasOverlay ? "all" : hasBlocked ? "blocked" : "all", deps.signal);
	if (deps.signal?.aborted) return CANCELLED;
	if (!res.ok) {
		const hostNote = host !== undefined ? ` on ${display(host, MAX_HOST_CHARS)}` : "";
		return {
			level: "error",
			message: `Failed to scan Rex agents${hostNote}: ${display(res.error, MAX_ERROR_CHARS)}`,
		};
	}

	if (deps.openCustomOverlay) {
		const title =
			host !== undefined
				? `Rex agents (@${display(host, MAX_HOST_CHARS)})`
				: hasAll
					? "Rex agents (all sessions)"
					: "Rex agents";
		let mounted = false;
		try {
			const outcome = await deps.openCustomOverlay<AgentsOverlayResult>(
				(hostUi, theme, done) => {
					mounted = true;
					return createAgentsOverlay({
						title,
						initialAgents: res.agents,
						initialFilterBlocked: hasBlocked,
						initialWarnings: buildAgentScanNotices(res),
						initialIncomplete: isAgentScanIncomplete(res),
						nowMs,
						onRefresh: async (refreshSignal): Promise<AgentsRefreshResult> => {
							const refreshed = await runScan("all", refreshSignal);
							if (!refreshed.ok) return { ok: false, error: refreshed.error };
							return {
								ok: true,
								agents: refreshed.agents,
								warnings: buildAgentScanNotices(refreshed),
								incomplete: isAgentScanIncomplete(refreshed),
							};
						},
						host: hostUi,
						theme,
						done,
					});
				},
				{ overlay: true, signal: deps.signal },
			);
			if (deps.signal?.aborted) return CANCELLED;
			if (mounted) {
				if (outcome?.action === "focus") {
					return focusBlockById(outcome.agent.blockId, outcome.agent.label, deps, host);
				}
				if (outcome?.action === "peek") {
					return peekResolvedPane(
						outcome.agent.blockId,
						outcome.agent.label || undefined,
						host,
						deps.registry.get(outcome.agent.blockId, { host }),
						undefined,
						deps,
					);
				}
				return { level: "info", message: "Closed Agent Radar." };
			}
			// Host exposes `custom()` without mounting (e.g. RPC mode): fall through to formatted text.
		} catch (err) {
			if (deps.signal?.aborted) return CANCELLED;
			return {
				level: "error",
				message: `Agent Radar overlay failed: ${display(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
			};
		}
	}

	const failedProbes = res.failedProbes ?? 0;
	const extraWarnings =
		failedProbes > 0
			? [...res.warnings, `${failedProbes} pane ${failedProbes === 1 ? "probe" : "probes"} failed.`]
			: res.warnings;
	const textResult = {
		...res,
		warnings: extraWarnings,
		...(hasOverlay && hasBlocked
			? {
					stateFilter: "blocked" as const,
					agents: res.agents.filter((agent) => agent.state === "blocked"),
				}
			: {}),
	};
	const hasAlert =
		failedProbes > 0 ||
		textResult.agents.some((agent) => agent.state === "blocked" || agent.state === "error");
	const formatted = formatAgentRadar(textResult, nowMs());
	return {
		level: hasAlert ? "warning" : "info",
		message: host !== undefined ? `Rex host: ${display(host, MAX_HOST_CHARS)}\n${formatted}` : formatted,
	};
}

/** A block to focus and the Rex host it runs on: no host for a block of the local server. */
type FocusTarget =
	| {
			readonly ok: true;
			readonly blockId: string;
			readonly label: string | undefined;
			readonly host: string | undefined;
	  }
	| { readonly ok: false; readonly error: string };

async function resolveFocusTarget(target: string, deps: RexCommandDeps): Promise<FocusTarget> {
	// Only a tracked pane can live on a remote host, and it brings its host along.
	const tracked = deps.registry.resolveTarget(target);
	if (tracked.ok) {
		const { blockId, label, host } = tracked.entry;
		return { ok: true, blockId, label, host };
	}
	if (tracked.reason !== "not_found") return { ok: false, error: display(tracked.error, MAX_ERROR_CHARS) };

	// Every other source belongs to the local Rex server: a block is never matched to a tracked pane by its ID.
	const local = (block: { readonly blockId: string; readonly label?: string }): FocusTarget => ({
		ok: true,
		blockId: block.blockId,
		label: block.label || undefined,
		host: undefined,
	});

	const notFound = (trimmed: string): string => `No Rex pane matching "${display(trimmed, MAX_PANE_LABEL_CHARS)}".`;
	const listErrors: string[] = [];
	const currentSessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	if (deps.signal?.aborted) return { ok: false, error: "aborted" };
	if (currentSessionId) {
		const listed = await deps.rex.listBlocks(currentSessionId, deps.signal);
		if (deps.signal?.aborted) return { ok: false, error: "aborted" };
		if (listed.ok) {
			deps.onSessionBlocksListed?.(listed.blocks);
			const matched = resolveBlockTarget(target, listed.blocks, notFound);
			if (matched.ok) return local(matched.item);
			if (matched.reason !== "not_found") return { ok: false, error: display(matched.error, MAX_ERROR_CHARS) };
		} else {
			listErrors.push(display(listed.error, MAX_ERROR_CHARS));
		}
	}

	if (target.startsWith("block:") && target.length > "block:".length && isValidRexBlock(target)) {
		return local({ blockId: target });
	}

	// Short IDs and labels listed by `/rex agents --all` can belong to other sessions.
	const sessions = await deps.rex.listSessions(deps.signal);
	if (deps.signal?.aborted) return { ok: false, error: "aborted" };
	if (sessions.ok) {
		const others = sessions.sessions.filter((s) => s.sessionId !== currentSessionId);
		const listed = await listBlocksForSessions(deps.rex, others, deps.signal);
		if (deps.signal?.aborted || listed.aborted) return { ok: false, error: "aborted" };
		const blocks: RexBlockInfo[] = [];
		for (const { res } of listed.listings) {
			if (res.ok) blocks.push(...res.blocks);
			else listErrors.push(display(res.error, MAX_ERROR_CHARS));
		}
		const matched = resolveBlockTarget(target, blocks, notFound);
		if (matched.ok) return local(matched.item);
		if (matched.reason !== "not_found") return { ok: false, error: display(matched.error, MAX_ERROR_CHARS) };
	} else {
		listErrors.push(display(sessions.error, MAX_ERROR_CHARS));
	}

	return {
		ok: false,
		error:
			listErrors.length > 0
				? `No Rex pane matching "${display(target, MAX_PANE_LABEL_CHARS)}" (failed to list session blocks: ${listErrors[0]}).`
				: notFound(target),
	};
}

/**
 * Focuses a block on `host` (a Rex host label), or on the local server when there is none. The
 * caller says where the block lives: block IDs are only unique within one Rex server, so neither
 * the pane registry nor anything else can tell a block's host from its ID.
 */
async function focusBlockById(
	blockId: string,
	label: string | undefined,
	deps: RexCommandDeps,
	host?: string,
): Promise<RexCommandResult> {
	if (deps.signal?.aborted) return CANCELLED;
	const ref = displayPaneRef(label, blockId, host);
	const focused = await deps.rex.focusBlock(blockId, deps.signal, paneServerScope({ host }));
	if (deps.signal?.aborted) return CANCELLED;
	if (!focused.ok) {
		return {
			level: "error",
			message: `Failed to focus Rex pane ${ref}: ${display(focused.error, MAX_ERROR_CHARS)}`,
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
	// A pick is resolved against the list the picker was built from, not looked up by block ID later.
	const tracked = deps.registry.list();
	const items = buildFocusPickerItems(tracked, siblings);
	if (items.length === 0) {
		return { level: "info", message: "No Rex panes to focus." };
	}
	const outcome = await pickItem(select, "Focus Rex pane", items);
	if (outcome.failure) return outcome.failure;
	const picked = outcome.item;
	if (!picked) return CANCELLED;
	// An item carries the host of the pane it stands for: a sibling of this session and a tracked remote pane
	// can share a block ID, so the ID alone cannot say which one was picked.
	const pane = tracked.find((entry) => entry.blockId === picked.id && entry.host === picked.host);
	const label = pane?.label ?? siblings.find((b) => b.blockId === picked.id)?.label;
	return focusBlockById(picked.id, label, deps, picked.host);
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
	// An item carries the host of the pane it stands for. A scanned agent is a block of the local server, so a
	// tracked pane on another host that shares its ID is a different pane, listed beside it.
	const agent = picked.host === undefined ? agents.find((a) => a.blockId === picked.id) : undefined;
	const pane = tracked.find((entry) => entry.blockId === picked.id && entry.host === picked.host);
	return focusBlockById(picked.id, agent?.label ?? pane?.label, deps, picked.host);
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
	if (deps.signal?.aborted) return CANCELLED;
	if (!resolved.ok) {
		return { level: "error", message: display(resolved.error, MAX_ERROR_CHARS) };
	}
	return focusBlockById(resolved.blockId, resolved.label, deps, resolved.host);
}

function handleWidget(tokens: readonly string[], deps: RexCommandDeps): RexCommandResult {
	if (!deps.rexBlock) {
		return {
			level: "warning",
			message: "Not running inside a Rex pane (REX_BLOCK unset). The live pane widget is only active inside Rex.",
		};
	}
	if (tokens.length > 2) {
		return { level: "warning", message: `Usage: ${WIDGET_USAGE}` };
	}
	const currentMode = deps.getWidgetMode?.() ?? deps.config.paneWidget;
	if (tokens.length === 1) {
		if (currentMode === "off") {
			const nextMode: PaneWidgetMode = deps.config.paneWidget === "off" ? "auto" : deps.config.paneWidget;
			const applied = deps.setWidgetMode ? deps.setWidgetMode(nextMode) : nextMode;
			return { level: "info", message: `Rex pane widget enabled (${applied}).` };
		}
		deps.setWidgetMode?.("off");
		return { level: "info", message: "Rex pane widget hidden (off)." };
	}

	const arg = tokens[1]!.toLowerCase();
	if (arg === "on") {
		const applied = deps.setWidgetMode ? deps.setWidgetMode("always") : "always";
		return { level: "info", message: `Rex pane widget set to ${applied}.` };
	}
	if (arg === "auto" || arg === "off") {
		const applied = deps.setWidgetMode ? deps.setWidgetMode(arg) : arg;
		return {
			level: "info",
			message: arg === "off" ? "Rex pane widget hidden (off)." : `Rex pane widget set to ${applied}.`,
		};
	}
	return {
		level: "warning",
		message: `Unknown /rex widget mode "${display(tokens[1]!, 40)}". Usage: ${WIDGET_USAGE}`,
	};
}

type ParsedPeekArgs =
	| { readonly ok: true; readonly target?: string; readonly lines?: number }
	| { readonly ok: false; readonly error: string };

function parsePeekLinesValue(raw: string): number | null {
	if (!/^\d+$/.test(raw)) return null;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(parsed) || parsed < MIN_PEEK_LINES) return null;
	return Math.min(MAX_PEEK_LINES, parsed);
}

function parsePeekArgs(args: readonly string[]): ParsedPeekArgs {
	let target: string | undefined;
	let lines: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		const lower = token.toLowerCase();
		if (lower === "--lines" || lower.startsWith("--lines=")) {
			if (lines !== undefined) {
				return { ok: false, error: `Duplicate --lines option. Usage: ${PEEK_USAGE}` };
			}
			let rawValue: string | undefined;
			if (lower === "--lines") {
				rawValue = args[i + 1];
				if (rawValue === undefined) {
					return { ok: false, error: `Missing value for --lines. Usage: ${PEEK_USAGE}` };
				}
				i++;
			} else {
				rawValue = token.slice("--lines=".length);
			}
			const parsed = parsePeekLinesValue(rawValue);
			if (parsed === null) {
				return {
					ok: false,
					error: `Invalid --lines value "${display(rawValue, 40)}" (expected an integer >= ${MIN_PEEK_LINES}). Usage: ${PEEK_USAGE}`,
				};
			}
			lines = parsed;
			continue;
		}
		if (token.startsWith("-")) {
			return {
				ok: false,
				error: `Unknown /rex peek option "${display(token, 40)}". Usage: ${PEEK_USAGE}`,
			};
		}
		if (target !== undefined) {
			return {
				ok: false,
				error: `Unexpected argument "${display(token, 40)}". Usage: ${PEEK_USAGE}`,
			};
		}
		target = token;
	}
	return { ok: true, target, lines };
}

function formatPeekSubtitle(entry: PaneEntry | undefined, host: string | undefined): string | undefined {
	const parts: string[] = [];
	if (host !== undefined) {
		const cleanHost = display(host, MAX_HOST_CHARS);
		if (cleanHost) parts.push(`@${cleanHost}`);
	}
	if (entry) {
		parts.push(entry.role === "owned" && entry.workerMode ? `worker:${entry.workerMode}` : entry.role);
		if (entry.state === "exited") {
			parts.push(entry.lastExit ? `exited(${entry.lastExit.exitCode})` : "exited");
		} else {
			parts.push("running");
		}
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

async function resolvePeekViaPicker(
	select: SelectFn,
	deps: RexCommandDeps,
): Promise<
	| {
			readonly kind: "picked";
			readonly blockId: string;
			readonly label: string | undefined;
			readonly host: string | undefined;
			readonly entry: PaneEntry | undefined;
	  }
	| { readonly kind: "result"; readonly result: RexCommandResult }
> {
	let siblings: RexBlockInfo[] = [];
	const sessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	if (deps.signal?.aborted) return { kind: "result", result: CANCELLED };
	if (deps.rexBlock && sessionId) {
		const listed = await deps.rex.listBlocks(sessionId, deps.signal);
		if (deps.signal?.aborted) return { kind: "result", result: CANCELLED };
		if (listed.ok) {
			deps.onSessionBlocksListed?.(listed.blocks);
			siblings = getUntrackedSiblingTerminals(listed.blocks, deps.rexBlock, deps.registry);
		}
	}
	const tracked = deps.registry.list();
	const items = buildFocusPickerItems(tracked, siblings);
	if (items.length === 0) {
		return { kind: "result", result: { level: "info", message: "No Rex panes to peek." } };
	}
	const outcome = await pickItem(select, "Peek Rex pane", items, deps.signal);
	if (deps.signal?.aborted) return { kind: "result", result: CANCELLED };
	if (outcome.failure) return { kind: "result", result: outcome.failure };
	const picked = outcome.item;
	if (!picked) return { kind: "result", result: CANCELLED };
	const entry = tracked.find((e) => e.blockId === picked.id && e.host === picked.host);
	const label = entry?.label ?? siblings.find((b) => b.blockId === picked.id)?.label;
	return { kind: "picked", blockId: picked.id, label, host: picked.host, entry };
}

async function peekResolvedPane(
	blockId: string,
	label: string | undefined,
	host: string | undefined,
	entry: PaneEntry | undefined,
	requestedLines: number | undefined,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const captureBlock = deps.rex.captureBlock;
	if (!captureBlock) {
		return { level: "error", message: "Rex pane capture is unavailable." };
	}

	const hasOverlay = typeof deps.openCustomOverlay === "function";
	const maxLines =
		requestedLines ?? (hasOverlay ? DEFAULT_PEEK_OVERLAY_LINES : DEFAULT_PEEK_FALLBACK_LINES);
	const scope = paneServerScope({ host });
	const ref = displayPaneRef(label, blockId, host);

	// Human-only inspection: never advances the agent's read cursor or mutates registry state.
	const captureTail = async (signal?: AbortSignal): Promise<PeekRefreshResult> => {
		const captured = await captureBlock.call(deps.rex, blockId, signal, scope);
		if (!captured.ok) {
			return { ok: false, error: captured.error };
		}
		const allLines = normalizeCaptureLines(captured.text);
		const truncated = captured.truncated || allLines.length > maxLines;
		const tail = allLines.length > maxLines ? allLines.slice(-maxLines) : allLines;
		return { ok: true, lines: tail, truncated };
	};

	const initial = await captureTail(deps.signal);
	if (deps.signal?.aborted) return CANCELLED;
	if (!initial.ok) {
		return {
			level: "error",
			message: `Failed to capture Rex pane ${ref}: ${display(initial.error, MAX_ERROR_CHARS)}`,
		};
	}

	const cleanBlockId = display(blockId, 80);
	const cleanShort = (cleanBlockId ? display(shortBlockId(cleanBlockId), 32) : "") || "pane";
	const cleanLabel = label !== undefined ? display(label, MAX_PANE_LABEL_CHARS) : "";
	const title = cleanLabel ? formatPaneRef(cleanLabel, cleanShort) : cleanShort;
	const subtitle = formatPeekSubtitle(entry, host);

	if (deps.openCustomOverlay) {
		let mounted = false;
		try {
			const outcome = await deps.openCustomOverlay<PeekOverlayResult>(
				(hostUi, theme, done) => {
					mounted = true;
					return createPeekOverlay({
						title,
						subtitle,
						initialLines: initial.lines,
						truncated: initial.truncated,
						onRefresh: (refreshSignal) => captureTail(refreshSignal),
						host: hostUi,
						theme,
						done,
					});
				},
				{ overlay: true, signal: deps.signal },
			);
			if (deps.signal?.aborted) return CANCELLED;
			if (mounted) {
				if (outcome?.action === "focus") {
					return focusBlockById(blockId, label, deps, host);
				}
				return { level: "info", message: `Closed peek of ${ref}.` };
			}
			// Host exposes `custom()` without mounting (e.g. RPC mode): fall through to bounded text fallback.
		} catch (err) {
			if (deps.signal?.aborted) return CANCELLED;
			return {
				level: "error",
				message: `Peek overlay failed: ${display(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
			};
		}
	}

	const fallbackLimit = requestedLines ?? DEFAULT_PEEK_FALLBACK_LINES;
	const fallbackTruncated = initial.truncated === true || initial.lines.length > fallbackLimit;
	const fallbackLines =
		initial.lines.length > fallbackLimit ? initial.lines.slice(-fallbackLimit) : initial.lines;
	const header = `Peek ${ref}${subtitle ? ` (${subtitle})` : ""} — ${fallbackLines.length} line${fallbackLines.length === 1 ? "" : "s"}${fallbackTruncated ? " (truncated)" : ""}`;
	if (fallbackLines.length === 0) {
		return { level: "info", message: `${header}\n  (no output yet)` };
	}
	const body = fallbackLines.map((line) => `  ${sanitizeBodyLine(line, MAX_PEEK_FALLBACK_LINE_CHARS)}`);
	return { level: "info", message: [header, ...body].join("\n") };
}

async function handlePeek(
	tokens: readonly string[],
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	if (deps.signal?.aborted) return CANCELLED;
	const parsed = parsePeekArgs(tokens.slice(1));
	if (!parsed.ok) {
		return { level: "warning", message: parsed.error };
	}
	if (!deps.rex.captureBlock) {
		return { level: "error", message: "Rex pane capture is unavailable." };
	}

	let blockId: string;
	let label: string | undefined;
	let host: string | undefined;
	let entry: PaneEntry | undefined;

	if (parsed.target === undefined) {
		if (!deps.select) {
			return { level: "warning", message: `Usage: ${PEEK_USAGE}` };
		}
		const picked = await resolvePeekViaPicker(deps.select, deps);
		if (picked.kind === "result") return picked.result;
		blockId = picked.blockId;
		label = picked.label;
		host = picked.host;
		entry = picked.entry;
	} else {
		const resolved = await resolveFocusTarget(parsed.target, deps);
		if (deps.signal?.aborted) return CANCELLED;
		if (!resolved.ok) {
			return { level: "error", message: display(resolved.error, MAX_ERROR_CHARS) };
		}
		blockId = resolved.blockId;
		label = resolved.label;
		host = resolved.host;
		entry = deps.registry.get(blockId, { host });
	}

	return peekResolvedPane(blockId, label, host, entry, parsed.lines, deps);
}

async function handleWatch(
	tokens: readonly string[],
	deps: RexCommandDeps,
	nowMs: () => number,
): Promise<RexCommandResult> {
	if (!deps.rexBlock) {
		return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
	}
	const parsedHost = parseHostSessionFlags(tokens.slice(1));
	if (!parsedHost.ok) {
		return { level: "warning", message: `${parsedHost.error} ${WATCH_USAGE}` };
	}

	const positionals: string[] = [];
	const rawFlags: string[] = [];
	for (const token of parsedHost.rest) {
		if (token.startsWith("-")) rawFlags.push(token);
		else positionals.push(token);
	}
	if (positionals.length > 1) {
		return {
			level: "warning",
			message: `Unexpected argument(s): ${positionals.slice(1).join(" ")}. ${WATCH_USAGE}`,
		};
	}
	const explicitTarget = positionals[0];
	const select = deps.select;
	if (explicitTarget === undefined && !select) {
		return { level: "warning", message: WATCH_USAGE };
	}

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

	const writable = flags.has("--writable") ? true : flags.has("--readonly") ? false : undefined;
	const wakeOnFail = flags.has("--wake") ? true : flags.has("--no-wake") ? false : undefined;

	if (parsedHost.host !== undefined) {
		const host = parsedHost.host;
		const hostRef = display(host, MAX_HOST_CHARS);
		const listed = await listRemoteHostBlocks(deps.rex, host, parsedHost.session, deps.signal);
		if (deps.signal?.aborted) return CANCELLED;
		if (!listed.ok) {
			return { level: "error", message: listed.error };
		}
		const matchedSessionId =
			parsedHost.session !== undefined ? listed.sessions[0]?.sessionId : undefined;

		let chosenBlock: RexBlockInfo | undefined;
		let chosenSessionId: string | undefined;

		if (explicitTarget === undefined) {
			const untracked = listed.blocks.filter(
				(item) =>
					item.block.creatorName === REX_TERMINAL_CREATOR &&
					!deps.registry.has(item.block.blockId, { host }),
			);
			const watchedOnHost = deps.registry
				.list()
				.filter(
					(e) =>
						e.role === "watched" &&
						sameRexHost(e.host, host) &&
						(matchedSessionId === undefined || e.sessionId === matchedSessionId),
				);
			const items = buildRemoteWatchPickerItems(
				host,
				untracked,
				watchedOnHost,
				listed.sessions.length > 1,
			);
			if (items.length === 0) {
				if (listed.warnings.length > 0) {
					return {
						level: "warning",
						message: `No Rex panes available to watch on ${hostRef} (${listed.warnings.join("; ")}).`,
					};
				}
				return { level: "info", message: `No Rex panes available to watch on ${hostRef}.` };
			}
			const outcome = select ? await pickItem(select, `Watch Rex pane on ${hostRef}`, items) : {};
			if (deps.signal?.aborted) return CANCELLED;
			if (outcome.failure) return outcome.failure;
			if (!outcome.item) return CANCELLED;
			const picked = outcome.item;
			const hit = listed.blocks.find(
				(item) =>
					item.block.blockId === picked.id &&
					(picked.sessionId === undefined || item.sessionId === picked.sessionId),
			);
			if (!hit) {
				return {
					level: "warning",
					message: `Block ${shortBlockId(picked.id)} is no longer open on ${hostRef}.`,
				};
			}
			chosenBlock = hit.block;
			chosenSessionId = hit.sessionId;
		} else {
			const resolved = resolveBlockTarget(
				explicitTarget,
				listed.blocks.map((item) => item.block),
				(trimmed) =>
					`Block "${trimmed}" not found on Rex host ${hostRef}. Run /rex panes --host ${hostRef} to see available blocks.`,
			);
			if (!resolved.ok) {
				let suffix = "";
				if (
					resolved.reason === "ambiguous" &&
					parsedHost.session === undefined &&
					listed.sessions.length > 1
				) {
					suffix = " Pass --session <session> to narrow the host.";
				} else if (resolved.reason === "not_found" && listed.warnings.length > 0) {
					suffix = ` (partial session failures: ${listed.warnings.join("; ")})`;
				}
				return { level: "warning", message: `${resolved.error}${suffix}` };
			}
			const hit = listed.blocks.find((item) => item.block === resolved.item);
			if (!hit) {
				return {
					level: "warning",
					message: `Block "${explicitTarget}" not found on Rex host ${hostRef}.`,
				};
			}
			chosenBlock = hit.block;
			chosenSessionId = hit.sessionId;
		}

		if (chosenBlock.creatorName !== REX_TERMINAL_CREATOR) {
			return {
				level: "warning",
				message: `Block ${shortBlockId(chosenBlock.blockId)} on ${hostRef} is not a terminal block (${chosenBlock.creatorName}).`,
			};
		}
		const existing = deps.registry.get(chosenBlock.blockId, { host });
		if (existing?.role === "owned" && writable === false) {
			return {
				level: "warning",
				message: `${formatPaneRef(existing.label, chosenBlock.blockId)} on ${hostRef} is an owned companion pane and cannot be set --readonly.`,
			};
		}
		if (deps.signal?.aborted) return CANCELLED;
		const entry = deps.registry.upsertWatched({
			blockId: chosenBlock.blockId,
			label: chosenBlock.label || shortBlockId(chosenBlock.blockId),
			host,
			sessionId: chosenSessionId,
			...(writable !== undefined ? { writable } : {}),
			...(wakeOnFail !== undefined ? { wakeOnFail } : {}),
			createdAt: nowMs(),
		});

		await refreshPaneMetadata(deps.rex, deps.registry, chosenBlock.blockId, nowMs(), deps.signal, {
			host,
		});
		if (deps.signal?.aborted) return CANCELLED;
		deps.onRegistryChanged();
		const note =
			existing?.role === "owned"
				? `Updated owned pane ${formatPaneRef(entry.label, entry.blockId)} on ${hostRef} (wake=${entry.wakeOnFail}).`
				: `Watching ${formatPaneRef(entry.label, entry.blockId)} on ${hostRef} (${entry.writable ? "rw" : "ro"}, wake=${entry.wakeOnFail}).`;
		return { level: "info", message: note };
	}

	const sessionId = await deps.resolveSessionId();
	if (!sessionId) {
		return { level: "error", message: "Could not resolve current Rex session ID." };
	}

	const listed = await deps.rex.listBlocks(sessionId);
	if (!listed.ok) {
		return { level: "error", message: `Failed to list Rex blocks: ${listed.error}` };
	}
	deps.onSessionBlocksListed?.(listed.blocks);
	let target = explicitTarget;
	if (target === undefined) {
		const siblings = getUntrackedSiblingTerminals(listed.blocks, deps.rexBlock, deps.registry);
		// A pane watched on another host is not a block of this session, so it cannot be watched from here.
		const items = buildWatchPickerItems(
			siblings,
			deps.registry.list().filter((e) => e.role === "watched" && e.host === undefined),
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

	// Unscoped on purpose: without a host, `upsertWatched` below keeps the pane it finds under this ID (the local
	// one, else the only one on any host), so this block of the local session must not take over a pane that is
	// tracked on another host under the same ID.
	const existing = deps.registry.get(block.blockId);
	if (existing?.host !== undefined) {
		const blockRef = formatPaneRef(display(block.label, MAX_PANE_LABEL_CHARS) || shortBlockId(block.blockId), block.blockId);
		const trackedRef = formatPaneRef(display(existing.label, MAX_PANE_LABEL_CHARS), existing.blockId);
		return {
			level: "warning",
			message: `Cannot watch ${blockRef}: its block ID is already tracked as ${trackedRef} on ${display(existing.host, MAX_HOST_CHARS)}. Stop tracking that pane first (/rex unwatch, or /rex clean for an owned pane).`,
		};
	}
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

	await refreshPaneMetadata(deps.rex, deps.registry, block.blockId, nowMs(), undefined, { host: undefined });
	deps.onRegistryChanged();

	const note =
		existing?.role === "owned"
			? `Updated owned pane ${formatPaneRef(entry.label, entry.blockId)} (wake=${entry.wakeOnFail}).`
			: `Watching ${formatPaneRef(entry.label, entry.blockId)} (${entry.writable ? "rw" : "ro"}, wake=${entry.wakeOnFail}).`;
	return { level: "info", message: note };
}

async function handleUnwatch(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	let entry: PaneEntry;
	if (tokens[1] !== undefined) {
		const resolved = deps.registry.resolveTarget(tokens[1]);
		if (!resolved.ok) {
			return { level: "warning", message: resolved.error };
		}
		entry = resolved.entry;
	} else {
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
		// A pick names its pane by block ID and host together: panes on several hosts may share the ID.
		const picked = deps.registry.get(outcome.item.id, { host: outcome.item.host });
		if (!picked) return { level: "warning", message: "That pane is no longer tracked." };
		entry = picked;
	}
	if (entry.role === "owned") {
		return {
			level: "warning",
			message: `${formatPaneRef(entry.label, entry.blockId)} is an owned companion pane. Use /rex clean or rex_pane close instead.`,
		};
	}
	deps.registry.remove(entry.blockId, { host: entry.host });
	deps.onRegistryChanged();
	return {
		level: "info",
		message: `Stopped watching ${formatPaneRef(entry.label, entry.blockId)} (pane left open).`,
	};
}

export interface OwnedPaneCloseGroup {
	/** The Rex host the panes run on; undefined for the local session. */
	readonly host: string | undefined;
	readonly blockIds: readonly string[];
	readonly result: RexSimpleResult;
}

/**
 * Closes every owned pane with one `rex block close` per host (hosts compare without regard to case), all hosts
 * concurrently. A group's panes leave the registry only when its close succeeded, so a failed host keeps its panes
 * tracked. Watched panes are never touched.
 */
export async function closeOwnedPanes(
	rex: Pick<RexClient, "closeBlocks">,
	registry: PaneRegistry,
	options: {
		readonly timeoutMs?: number;
		/** Mutes the watcher's close notifications for each pane, on the host it runs on, until the closes finish. */
		readonly suppress?: (blockId: string, options?: SuppressBlockEventsOptions) => ReleaseBlockSuppression;
	} = {},
): Promise<OwnedPaneCloseGroup[]> {
	// A group keeps the spelling of the host its first pane was tracked under.
	const panesByHost = new Map<string, { readonly host: string | undefined; readonly panes: PaneEntry[] }>();
	for (const entry of registry.list()) {
		if (entry.role !== "owned") continue;
		const key = normalizeRexHost(entry.host);
		const group = panesByHost.get(key);
		if (group) group.panes.push(entry);
		else panesByHost.set(key, { host: entry.host, panes: [entry] });
	}
	const releases = [...panesByHost.values()]
		.flatMap(({ panes }) => panes)
		.map((pane) => options.suppress?.(pane.blockId, { host: pane.host }));
	try {
		return await Promise.all(
			[...panesByHost.values()].map(async ({ host, panes }) => {
				const blockIds = panes.map((pane) => pane.blockId);
				const result = await rex.closeBlocks(
					blockIds,
					undefined,
					options.timeoutMs,
					paneServerScope({ host }),
				);
				if (result.ok) {
					for (const pane of panes) registry.remove(pane.blockId, { host: pane.host });
				}
				return { host, blockIds, result };
			}),
		);
	} finally {
		for (const release of releases) {
			release?.();
		}
	}
}

async function handleClean(deps: RexCommandDeps): Promise<RexCommandResult> {
	const [groups, forwards] = await Promise.all([
		closeOwnedPanes(deps.rex, deps.registry, { suppress: deps.suppressBlockEvents }),
		deps.forwards?.closeAll() ?? NO_FORWARDS_CLOSED,
	]);
	const closedGroups = groups.filter((group) => group.result.ok);
	const closedIds = closedGroups.flatMap((group) => group.blockIds);
	if (closedIds.length > 0) {
		// Only a pane of the local session can have been a sibling of the OMP pane: a remote pane may share its ID.
		const closedLocally = closedGroups.filter((group) => group.host === undefined).flatMap((group) => group.blockIds);
		if (closedLocally.length > 0) deps.onBlocksClosed?.(closedLocally);
		deps.onRegistryChanged();
	}

	const closed: string[] = [];
	if (closedIds.length > 0) {
		closed.push(`${closedIds.length} owned companion ${closedIds.length === 1 ? "pane" : "panes"}`);
	}
	if (forwards.closedCount > 0) {
		closed.push(`${forwards.closedCount} managed port ${forwards.closedCount === 1 ? "forward" : "forwards"}`);
	}
	const lines = closed.length > 0 ? [`Closed ${closed.join(" and ")} (watched panes untouched).`] : [];
	let failed = false;
	for (const group of groups) {
		if (group.result.ok) continue;
		failed = true;
		const where = group.host !== undefined ? ` on ${display(group.host, MAX_HOST_CHARS)}` : "";
		lines.push(`Failed to close owned panes${where}: ${display(group.result.error, MAX_ERROR_CHARS)}`);
	}
	for (const warning of forwards.warnings) {
		lines.push(`warning: ${display(warning, MAX_ERROR_CHARS)}`);
	}
	if (lines.length === 0) {
		return { level: "info", message: "No owned companion panes or managed port forwards to close." };
	}
	return {
		level: failed ? "error" : forwards.warnings.length > 0 ? "warning" : "info",
		message: lines.join("\n"),
	};
}

function formatPaneWidgetConfig(
	configured: PaneWidgetMode,
	effective: PaneWidgetMode | undefined,
): string {
	if (!effective || effective === configured) return configured;
	return `${effective} (configured: ${configured})`;
}

function formatAmbientRadarConfig(
	scope: OmpRexConfig["ambientRadar"],
	mode: AmbientRadarTransportMode | undefined,
): string {
	if (scope === "off" || !mode || mode === "idle") return scope;
	return `${scope} (${mode})`;
}

async function handleStatus(deps: RexCommandDeps): Promise<RexCommandResult> {
	const sessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	const allPanes = deps.registry.list();
	const ownedCount = allPanes.filter((e) => e.role === "owned").length;
	const watchedCount = allPanes.filter((e) => e.role === "watched").length;
	const wStatus = deps.watcherStatus();
	const watcherLabel =
		wStatus === "idle" && allPanes.length === 0 ? "idle (no tracked panes)" : wStatus;
	const remotePanes = summarizeRemotePanes(allPanes);
	const managedForwards = deps.forwards?.list().length ?? 0;

	const [serverStatus, trustRule, serverRecords, serverActions, clients] = await Promise.all([
		deps.rex.queryServerStatus(),
		deps.rex.queryTrustRule(),
		deps.rexBlock ? deps.rex.queryResumeRecords(deps.rexBlock, deps.ownerPid) : Promise.resolve(null),
		deps.rex.queryServerActions?.() ?? Promise.resolve(null),
		sessionId && deps.getSessionClients ? deps.getSessionClients(sessionId) : Promise.resolve(null),
	]);
	const serverSupportsEnv = serverStatus.ok && supportsResumeEnvRules(serverStatus.status);

	const lines: string[] = [
		"omp-rex status",
		`  REX_BLOCK: ${deps.rexBlock ?? "(unset)"}${sessionId ? ` (session: ${sessionId})` : ""}`,
		...(serverStatus.ok
			? [`  Rex server: ${serverStatus.status.rexVersion} (api rev ${serverStatus.status.apiRevision})`]
			: []),
		...(clients ? [`  Attached clients: ${display(clients.display)}`] : []),
		`  Watcher: ${watcherLabel}`,
		`  Tracked panes: ${ownedCount} owned, ${watchedCount} watched`,
		...(remotePanes ? [`  Remote panes: ${remotePanes}`] : []),
		...(managedForwards > 0 ? [`  Managed forwards: ${managedForwards}`] : []),
		`  Config: sessionContext=${deps.config.sessionContext}, closeOwnedOnExit=${deps.config.closeOwnedOnExit}, defaultPlacement=${deps.config.defaultPlacement}, captureMaxLines=${deps.config.captureMaxLines}, wakeCooldownMs=${deps.config.wakeCooldownMs}, autoRename=${deps.config.autoRename}, statusBar=${deps.config.statusBar}, paneWidget=${formatPaneWidgetConfig(deps.config.paneWidget, deps.getWidgetMode?.())}, ambientRadar=${formatAmbientRadarConfig(deps.config.ambientRadar, deps.ambientRadarMode?.())}, shortcuts=(focus=${deps.config.shortcuts.focus === false ? "off" : deps.config.shortcuts.focus}, blocked=${deps.config.shortcuts.blocked === false ? "off" : deps.config.shortcuts.blocked}, widget=${deps.config.shortcuts.widget === false ? "off" : deps.config.shortcuts.widget})`,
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

/** "gpu-box (2), build (1)": how many tracked panes run on each Rex host; empty when all are local. */
function summarizeRemotePanes(panes: readonly PaneEntry[]): string {
	const counts = new Map<string, number>();
	for (const pane of panes) {
		if (pane.host !== undefined) counts.set(pane.host, (counts.get(pane.host) ?? 0) + 1);
	}
	return [...counts].map(([host, count]) => `${display(host, MAX_HOST_CHARS)} (${count})`).join(", ");
}

/** Untrusted CLI, host, or pane text as one safe display line. */
function display(value: string, maxChars = MAX_DISPLAY_CHARS): string {
	return sanitizeSingleLine(value, maxChars);
}

function formatHomeLine(home: RexHomeInfo): string {
	const label = display(home.label, MAX_HOST_CHARS) || "(unnamed)";
	const endpoint = display(home.endpoint);
	const state = `${home.thisMachine ? "this machine" : "another machine"}, ${home.reached ? "reached" : "not reached"}`;
	return `  Home: ${label}${endpoint ? ` (${endpoint})` : ""} [${state}]`;
}

function formatHostLine(host: RexHostInfo, check: RexHostCheckEntry | undefined): string {
	const endpoint = display(host.endpoint);
	const parts = [`    - ${display(host.label, MAX_HOST_CHARS)}${endpoint ? ` (${endpoint})` : ""}`];
	if (host.source) parts.push(`source: ${display(host.source, MAX_HOST_CHARS)}`);
	if (check) {
		const detail = check.detail ? ` (${display(check.detail)})` : "";
		parts.push(`status: ${display(check.status, MAX_HOST_CHARS) || "unknown"}${detail}`);
	}
	return parts.join("  ");
}

async function handleHosts(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const extraArgs = tokens.slice(1);
	const unknown = extraArgs.filter((arg) => arg !== "--check");
	if (unknown.length > 0) {
		return {
			level: "warning",
			message: `Unknown /rex hosts argument(s): ${display(unknown.join(", "), 80)}. Usage: ${HOSTS_USAGE}`,
		};
	}
	const check = extraArgs.length > 0;
	const [listed, checked] = await Promise.all([
		deps.rex.listHosts(),
		check ? deps.rex.checkHosts() : Promise.resolve(null),
	]);
	if (!listed.ok) {
		return { level: "error", message: `Failed to list Rex hosts: ${display(listed.error, MAX_ERROR_CHARS)}` };
	}
	const checks = checked?.ok ? checked.results : [];
	const checkError = checked !== null && !checked.ok ? display(checked.error, MAX_ERROR_CHARS) : undefined;
	const checkFor = (label: string): RexHostCheckEntry | undefined =>
		checks.find((entry) => entry.label.toLowerCase() === label.toLowerCase());

	const lines = ["Rex hosts"];
	if (listed.home) lines.push(formatHomeLine(listed.home));
	if (listed.hosts.length === 0) {
		lines.push("  No configured hosts (add one with `rex hosts add`).");
	} else {
		lines.push(`  Configured hosts (${listed.hosts.length}):`);
		for (const host of listed.hosts) lines.push(formatHostLine(host, checkFor(host.label)));
	}
	for (const warning of listed.warnings) lines.push(`  warning: ${display(warning, MAX_ERROR_CHARS)}`);
	if (checkError !== undefined) lines.push(`  warning: host check failed: ${checkError}`);
	if (!check && listed.hosts.length > 0) lines.push("  Run /rex hosts --check to test reachability.");
	return {
		level: checkError !== undefined || listed.warnings.length > 0 ? "warning" : "info",
		message: lines.join("\n"),
	};
}

/** A picker label for a tracked pane: its state, listening ports, and host. */
function openPickerLabel(entry: PaneEntry): string {
	const name = display(entry.label, MAX_PANE_LABEL_CHARS) || shortBlockId(entry.blockId);
	const ports = [...new Set(entry.ports.map((port) => port.port))];
	const state =
		entry.state === "exited"
			? entry.lastExit
				? `exited(${entry.lastExit.exitCode})`
				: "exited"
			: "running";
	const meta = [
		entry.role === "owned" && entry.workerMode ? `worker:${entry.workerMode}` : entry.role,
		state,
		ports.length > 0 ? `ports: ${ports.join(", ")}` : "no ports yet",
	];
	if (entry.host !== undefined) meta.push(`host: ${display(entry.host, MAX_HOST_CHARS)}`);
	return `${name} [${shortBlockId(entry.blockId)}] (${meta.join(", ")})`;
}

/** Tracked panes with listening ports first, each under a label that maps back to exactly one pane. */
function buildOpenPickerItems(tracked: readonly PaneEntry[]): PickerItem[] {
	const ordered = [
		...tracked.filter((entry) => entry.ports.length > 0),
		...tracked.filter((entry) => entry.ports.length === 0),
	];
	const used = new Set<string>();
	return ordered.map((entry) => {
		let label = openPickerLabel(entry);
		if (used.has(label)) label = `${label} (${display(entry.blockId, 128)})`;
		used.add(label);
		return { id: entry.blockId, label, ...(entry.host !== undefined ? { host: entry.host } : {}) };
	});
}

/** Forwards a tracked pane's first listening port with `rex forward open`, on the pane's own host. */
async function openPanePort(
	entry: PaneEntry,
	urlOnly: boolean,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const forwards = deps.forwards;
	if (!forwards) return { level: "error", message: "Port forwarding is not available in this session." };
	const paneRef = formatPaneRef(
		display(entry.label, MAX_PANE_LABEL_CHARS) || shortBlockId(entry.blockId),
		entry.blockId,
	);

	const notes: string[] = [];
	let ports = entry.ports;
	const probed = await deps.rex.queryBlockPorts(entry.blockId, undefined, paneServerScope(entry));
	if (probed.ok) {
		ports = probed.ports;
		deps.registry.recordPorts(entry.blockId, probed.ports, { host: entry.host });
	} else {
		notes.push(
			`Could not refresh listening ports (${display(probed.error, MAX_ERROR_CHARS)}); used the last known ports.`,
		);
	}
	const chosen = ports[0];
	if (!chosen) {
		return {
			level: "warning",
			message: [`Pane ${paneRef} has no listening ports yet; start its server first.`, ...notes].join("\n"),
		};
	}
	const others = [...new Set(ports.map((port) => port.port))].filter((port) => port !== chosen.port);
	if (others.length > 0) notes.push(`Also listening: ${others.join(", ")}.`);

	const sessionId =
		entry.host !== undefined ? entry.sessionId : ((await deps.resolveSessionId()) ?? undefined);
	const started = await forwards.startOpen({
		...(entry.host !== undefined ? { host: entry.host } : {}),
		...(sessionId !== undefined ? { sessionId } : {}),
		target: `http://${forwardTargetHost(chosen.address)}:${chosen.port}`,
		...(urlOnly ? { urlOnly: true } : {}),
		paneBlockId: entry.blockId,
	});
	if (!started.ok) {
		return {
			level: "error",
			message: `Failed to forward ${paneRef} port ${chosen.port}: ${display(started.error, MAX_ERROR_CHARS)}`,
		};
	}
	const { forward } = started;
	const lines = [
		`Started port forward ${formatManagedForwardSummary(forward)}`,
		`Forwarding ${paneRef} port ${chosen.port}.`,
		...notes,
	];
	if (forward.url !== undefined && !urlOnly) lines.push("Rex opens the URL unless --url-only is set.");
	lines.push(`It runs until closed: /rex forward close ${forward.id} (or /rex clean).`);
	return { level: "info", message: lines.join("\n") };
}

async function openViaPicker(
	select: SelectFn,
	urlOnly: boolean,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const tracked = deps.registry.list();
	if (tracked.length === 0) {
		return { level: "info", message: "No tracked panes to open. Pass a URL, file path, or pane target." };
	}
	const outcome = await pickItem(select, "Open Rex pane port", buildOpenPickerItems(tracked));
	if (outcome.failure) return outcome.failure;
	if (!outcome.item) return CANCELLED;
	const entry = deps.registry.get(outcome.item.id, { host: outcome.item.host });
	if (!entry) return { level: "warning", message: "That pane is no longer tracked." };
	return openPanePort(entry, urlOnly, deps);
}

async function handleOpen(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const args = tokens.slice(1);
	const flags = args.filter((arg) => arg.startsWith("-"));
	const positional = args.filter((arg) => !arg.startsWith("-"));
	const unknownFlag = flags.find((flag) => flag !== URL_ONLY_FLAG);
	if (unknownFlag !== undefined) {
		return {
			level: "warning",
			message: `Unknown /rex open option "${display(unknownFlag, 40)}". Usage: ${OPEN_USAGE}`,
		};
	}
	if (positional.length > 1) return { level: "warning", message: `Usage: ${OPEN_USAGE}` };
	const urlOnly = flags.length > 0;
	const target = positional[0];

	if (target === undefined) {
		if (!deps.select) return { level: "warning", message: `Usage: ${OPEN_USAGE}` };
		return openViaPicker(deps.select, urlOnly, deps);
	}

	const resolved = deps.registry.resolveTarget(target);
	if (resolved.ok) return openPanePort(resolved.entry, urlOnly, deps);
	// An ambiguous pane name is a pane the user meant, never a file to open.
	if (resolved.reason !== "not_found") return { level: "error", message: resolved.error };

	if (urlOnly) {
		return {
			level: "warning",
			message: "--url-only only applies when forwarding a pane port: /rex open <pane> --url-only.",
		};
	}
	const opened = await deps.rex.openTarget([target]);
	if (!opened.ok) {
		if (opened.unsupported) return { level: "error", message: UNSUPPORTED_OPEN_MESSAGE };
		return {
			level: "error",
			message: [
				`Failed to open ${display(target)}: ${display(opened.error, MAX_ERROR_CHARS)}`,
				"It is not a tracked pane; /rex panes lists the panes you can forward.",
			].join("\n"),
		};
	}
	return { level: "info", message: `Asked the Rex client to open ${display(target)}.` };
}

function formatServerForward(fwd: RexServerForwardInfo, managedId: string | undefined): string {
	const parts = [`  - ${display(fwd.id, 80)} [${display(fwd.state, 40) || "unknown"}]`];
	if (fwd.direction) parts.push(display(fwd.direction, 40));
	if (fwd.listen || fwd.target) {
		parts.push(`${display(fwd.listen ?? "-", 80)} -> ${display(fwd.target ?? "-", 80)}`);
	}
	const meta: string[] = [];
	if (fwd.sessionId) meta.push(`session: ${display(fwd.sessionId, 80)}`);
	if (managedId) meta.push(`managed as ${managedId}`);
	if (meta.length > 0) parts.push(`(${meta.join(", ")})`);
	return parts.join(" ");
}

async function listForwardsCommand(deps: RexCommandDeps): Promise<RexCommandResult> {
	const managed = deps.forwards?.list() ?? [];
	const queried = await deps.rex.listForwards({ all: true });

	const lines: string[] = [];
	if (managed.length > 0) {
		lines.push(`Managed forwards (${managed.length}):`);
		for (const fwd of managed) lines.push(formatManagedForwardSummary(fwd, "  - "));
	} else {
		lines.push("No managed forwards.");
	}
	if (queried.ok) {
		// A forward ID is only unique within its server, so only forwards of the local server can own the IDs listed here.
		const managedByServerId = new Map(
			managed.flatMap((fwd) =>
				fwd.host === undefined ? fwd.serverForwardIds.map((serverId) => [serverId, fwd.id] as const) : [],
			),
		);
		if (queried.forwards.length > 0) {
			lines.push(`Forwards on the local Rex server (${queried.forwards.length}):`);
			for (const fwd of queried.forwards) {
				lines.push(formatServerForward(fwd, managedByServerId.get(fwd.id)));
			}
		} else {
			lines.push("No forwards on the local Rex server.");
		}
	} else {
		lines.push(`Could not list the local Rex server's forwards: ${display(queried.error, MAX_ERROR_CHARS)}`);
	}
	return { level: queried.ok ? "info" : "warning", message: lines.join("\n") };
}

/** Closes one forward by ID: a managed one (by its own ID, or its local server forward ID) or else a server forward. */
async function closeForwardById(id: string, deps: RexCommandDeps): Promise<RexCommandResult> {
	const forwards = deps.forwards;
	const managed = forwards?.list() ?? [];
	const match =
		managed.find((fwd) => fwd.id === id) ??
		managed.find((fwd) => fwd.host === undefined && fwd.serverForwardIds.includes(id));
	if (forwards && match) {
		const closed = await forwards.close(match.id);
		if (!closed.ok) {
			return {
				level: "error",
				message: `Failed to close managed forward ${match.id}: ${display(closed.error, MAX_ERROR_CHARS)}`,
			};
		}
		const lines = [`Closed managed forward ${formatManagedForwardSummary(closed.closed)}.`];
		if (closed.warning) lines.push(`warning: ${display(closed.warning, MAX_ERROR_CHARS)}`);
		return { level: closed.warning ? "warning" : "info", message: lines.join("\n") };
	}
	const res = await deps.rex.closeForwards({ ids: [id] });
	if (!res.ok) {
		return {
			level: "error",
			message: `Failed to close forward ${display(id, 80)}: ${display(res.error, MAX_ERROR_CHARS)}`,
		};
	}
	return { level: "info", message: `Closed forward ${display(id, 80)} on the local Rex server.` };
}

async function closeForwardsCommand(args: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const flags = [...new Set(args.filter((arg) => arg.startsWith("-")))];
	const ids = args.filter((arg) => !arg.startsWith("-"));
	const unknownFlag = flags.find((flag) => !FORWARD_CLOSE_FLAGS.some((known) => known === flag));
	if (unknownFlag !== undefined) {
		return {
			level: "warning",
			message: `Unknown /rex forward close option "${display(unknownFlag, 40)}". Usage: ${FORWARD_CLOSE_USAGE}`,
		};
	}
	if (flags.length + ids.length === 0) {
		return { level: "warning", message: `Usage: ${FORWARD_CLOSE_USAGE}` };
	}
	if (flags.length + ids.length > 1) {
		return { level: "warning", message: `Pass only one of <id>, --all, or --orphaned. Usage: ${FORWARD_CLOSE_USAGE}` };
	}
	if (ids.length === 1) return closeForwardById(ids[0], deps);

	// The local session scopes the server-side sweeps; outside Rex the server's default applies.
	const sessionId = (deps.rexBlock ? await deps.resolveSessionId() : null) ?? undefined;
	const scope = sessionId !== undefined ? { sessionId } : {};
	if (flags[0] === "--orphaned") {
		const res = await deps.rex.closeForwards({ ...scope, orphaned: true });
		if (!res.ok) {
			return { level: "error", message: `Failed to close orphaned forwards: ${display(res.error, MAX_ERROR_CHARS)}` };
		}
		return {
			level: "info",
			message: `Closed orphaned forwards ${sessionId !== undefined ? "in this Rex session" : "on the local Rex server"}.`,
		};
	}

	const closed = (await deps.forwards?.closeAll()) ?? NO_FORWARDS_CLOSED;
	const lines = [
		closed.closedCount > 0
			? `Closed ${closed.closedCount} managed forward${closed.closedCount === 1 ? "" : "s"}.`
			: "No managed forwards to close.",
	];
	for (const warning of closed.warnings) lines.push(`warning: ${display(warning, MAX_ERROR_CHARS)}`);
	if (sessionId !== undefined) {
		const swept = await deps.rex.closeForwards({ sessionId, all: true });
		if (!swept.ok) {
			lines.push(`Closing every forward in this Rex session failed: ${display(swept.error, MAX_ERROR_CHARS)}`);
			return { level: "error", message: lines.join("\n") };
		}
		lines.push("Closed every forward in this Rex session on the server.");
	}
	return { level: closed.warnings.length > 0 ? "warning" : "info", message: lines.join("\n") };
}

async function handleForward(tokens: readonly string[], deps: RexCommandDeps): Promise<RexCommandResult> {
	const op = (tokens[1] ?? "ls").toLowerCase();
	const rest = tokens.slice(2);
	if (op === "ls") {
		if (rest.length > 0) return { level: "warning", message: `Usage: ${FORWARD_USAGE}` };
		return listForwardsCommand(deps);
	}
	if (op === "close") return closeForwardsCommand(rest, deps);
	return {
		level: "warning",
		message: `Unknown /rex forward subcommand "${display(op, 40)}". Usage: ${FORWARD_USAGE}`,
	};
}

/** The preset `arg` names: an exact name, else the one preset that matches without regard to case. */
function findPreset(presets: readonly LayoutPreset[], arg: string): LayoutPreset | RexCommandResult {
	const exact = presets.find((preset) => preset.name === arg);
	if (exact) return exact;
	const lower = arg.toLowerCase();
	const loose = presets.filter((preset) => preset.name.toLowerCase() === lower);
	if (loose.length === 1) return loose[0];
	const available = presets.map((preset) => display(preset.name, MAX_PRESET_NAME_CHARS)).join(", ");
	const quoted = JSON.stringify(display(arg, MAX_PRESET_NAME_CHARS));
	return {
		level: "warning",
		message:
			loose.length > 1
				? `Layout preset ${quoted} is ambiguous: it matches several presets without regard to case. Available: ${available}.`
				: `No layout preset named ${quoted}. Available: ${available}.`,
	};
}

function buildAgentScanNotices(res: Extract<ScanAgentsResult, { readonly ok: true }>): string[] {
	const notices: string[] = [...res.warnings];
	if (res.truncated) {
		notices.push(
			`Scanned first ${MAX_AGENT_SCAN_BLOCKS} terminal blocks (${res.skippedBlocks} skipped).`,
		);
	}
	const failedProbes = res.failedProbes ?? 0;
	if (failedProbes > 0) {
		notices.push(`${failedProbes} pane ${failedProbes === 1 ? "probe" : "probes"} failed.`);
	}
	return notices;
}

function isAgentScanIncomplete(res: Extract<ScanAgentsResult, { readonly ok: true }>): boolean {
	return res.truncated || (res.failedProbes ?? 0) > 0 || res.warnings.length > 0;
}

type LayoutSaveToken =
	| { readonly kind: "word"; readonly raw: string; readonly start: number; readonly end: number }
	| {
			readonly kind: "description";
			readonly value: string;
			readonly quoted: boolean;
			readonly start: number;
			readonly end: number;
			readonly open?: boolean;
	  };

function readQuotedSegment(
	input: string,
	start: number,
):
	| { readonly ok: true; readonly value: string; readonly nextIndex: number }
	| { readonly ok: false; readonly unterminated: true } {
	const quote = input[start]!;
	let value = "";
	for (let i = start + 1; i < input.length; i++) {
		const ch = input[i]!;
		if (ch === "\\" && quote === '"' && i + 1 < input.length) {
			value += input[i + 1]!;
			i++;
			continue;
		}
		if (ch === quote) {
			return { ok: true, value, nextIndex: i + 1 };
		}
		value += ch;
	}
	return { ok: false, unterminated: true };
}

function skipWhitespace(input: string, idx: number): number {
	let i = idx;
	while (i < input.length && /\s/.test(input[i]!)) i++;
	return i;
}

function readWordEnd(input: string, start: number): number {
	let i = start;
	while (i < input.length && !/\s/.test(input[i]!)) i++;
	return i;
}

interface ScannedLayoutSave {
	readonly prefixEnd: number;
	readonly tokens: readonly LayoutSaveToken[];
	readonly awaitingDescriptionValue: boolean;
	readonly unterminatedQuote: boolean;
	readonly trailingAfterQuote: boolean;
	readonly trailingSpace: boolean;
}

/**
 * Shared scanner for `/rex layout save ...` arguments used by both execution parsing and tab
 * completion. Preset names stay literal (whitespace-delimited without stripping quotes), while
 * `--description` values support single/double quoting for spaces and flag-like text.
 */
function scanLayoutSaveInput(rawInput: string): ScannedLayoutSave | null {
	const match = /^\s*layout\s+save(?=$|\s)/i.exec(rawInput);
	if (!match) return null;
	const prefixEnd = match[0].length;
	const tokens: LayoutSaveToken[] = [];
	const trailingSpace = /\s$/.test(rawInput);
	let i = skipWhitespace(rawInput, prefixEnd);

	while (i < rawInput.length) {
		const start = i;
		// Check for --description=... (quote-aware on RHS)
		if (/^--description=/i.test(rawInput.slice(start))) {
			const rhsStart = start + "--description=".length;
			if (rhsStart >= rawInput.length || /\s/.test(rawInput[rhsStart]!)) {
				tokens.push({ kind: "description", value: "", quoted: false, start, end: rhsStart });
				i = skipWhitespace(rawInput, rhsStart);
				continue;
			}
			const firstRhs = rawInput[rhsStart]!;
			if (firstRhs === '"' || firstRhs === "'") {
				const q = readQuotedSegment(rawInput, rhsStart);
				if (!q.ok) {
					tokens.push({ kind: "description", value: "", quoted: true, start, end: rawInput.length, open: true });
					return {
						prefixEnd,
						tokens,
						awaitingDescriptionValue: false,
						unterminatedQuote: true,
						trailingAfterQuote: false,
						trailingSpace,
					};
				}
				if (q.nextIndex < rawInput.length && !/\s/.test(rawInput[q.nextIndex]!)) {
					return {
						prefixEnd,
						tokens,
						awaitingDescriptionValue: false,
						unterminatedQuote: false,
						trailingAfterQuote: true,
						trailingSpace,
					};
				}
				tokens.push({ kind: "description", value: q.value, quoted: true, start, end: q.nextIndex });
				i = skipWhitespace(rawInput, q.nextIndex);
				continue;
			}
			const wordEnd = readWordEnd(rawInput, rhsStart);
			tokens.push({
				kind: "description",
				value: rawInput.slice(rhsStart, wordEnd),
				quoted: false,
				start,
				end: wordEnd,
			});
			i = skipWhitespace(rawInput, wordEnd);
			continue;
		}

		const wordEnd = readWordEnd(rawInput, start);
		const word = rawInput.slice(start, wordEnd);
		if (word.toLowerCase() === "--description") {
			const valStart = skipWhitespace(rawInput, wordEnd);
			if (valStart >= rawInput.length) {
				return {
					prefixEnd,
					tokens,
					awaitingDescriptionValue: true,
					unterminatedQuote: false,
					trailingAfterQuote: false,
					trailingSpace,
				};
			}
			const firstVal = rawInput[valStart]!;
			if (firstVal === '"' || firstVal === "'") {
				const q = readQuotedSegment(rawInput, valStart);
				if (!q.ok) {
					tokens.push({ kind: "description", value: "", quoted: true, start, end: rawInput.length, open: true });
					return {
						prefixEnd,
						tokens,
						awaitingDescriptionValue: false,
						unterminatedQuote: true,
						trailingAfterQuote: false,
						trailingSpace,
					};
				}
				if (q.nextIndex < rawInput.length && !/\s/.test(rawInput[q.nextIndex]!)) {
					return {
						prefixEnd,
						tokens,
						awaitingDescriptionValue: false,
						unterminatedQuote: false,
						trailingAfterQuote: true,
						trailingSpace,
					};
				}
				tokens.push({ kind: "description", value: q.value, quoted: true, start, end: q.nextIndex });
				i = skipWhitespace(rawInput, q.nextIndex);
				continue;
			}
			const valEnd = readWordEnd(rawInput, valStart);
			const valRaw = rawInput.slice(valStart, valEnd);
			tokens.push({ kind: "description", value: valRaw, quoted: false, start, end: valEnd });
			i = skipWhitespace(rawInput, valEnd);
			continue;
		}

		tokens.push({ kind: "word", raw: word, start, end: wordEnd });
		i = skipWhitespace(rawInput, wordEnd);
	}

	return {
		prefixEnd,
		tokens,
		awaitingDescriptionValue: false,
		unterminatedQuote: false,
		trailingAfterQuote: false,
		trailingSpace,
	};
}

function scanLayoutSaveForCompletion(prefix: string): {
	readonly leadingPrefix: string;
	readonly currentLower: string;
	readonly hasName: boolean;
	readonly hasForce: boolean;
	readonly hasDescription: boolean;
} | null {
	const scanned = scanLayoutSaveInput(prefix);
	if (!scanned) return null;
	if (scanned.unterminatedQuote || scanned.trailingAfterQuote) return null;
	// If user typed `--description ` or is mid-way through a `--description ...` token, suppress completions.
	if (scanned.awaitingDescriptionValue && scanned.trailingSpace) return null;

	let completedTokens = scanned.tokens;
	let currentLower = "";
	let leadingPrefix = prefix.trimEnd();
	if (!scanned.trailingSpace && scanned.awaitingDescriptionValue) {
		// User is finishing the `--description` flag itself; nothing to complete for it.
		return null;
	}
	if (!scanned.trailingSpace && scanned.tokens.length > 0) {
		const last = scanned.tokens[scanned.tokens.length - 1]!;
		if (last.kind === "description") return null;
		completedTokens = scanned.tokens.slice(0, -1);
		currentLower = last.raw.toLowerCase();
		leadingPrefix = prefix.slice(0, last.start).trimEnd();
	}

	let hasName = false;
	let hasForce = false;
	let hasDescription = false;
	for (const tok of completedTokens) {
		if (tok.kind === "description") {
			hasDescription = true;
		} else if (tok.raw.toLowerCase() === "--force") {
			hasForce = true;
		} else if (!tok.raw.startsWith("-")) {
			hasName = true;
		}
	}
	return { leadingPrefix, currentLower, hasName, hasForce, hasDescription };
}

type ParsedLayoutSaveArgs =
	| {
			readonly ok: true;
			readonly name: string;
			readonly force: boolean;
			readonly description?: string;
	  }
	| { readonly ok: false; readonly error: string };

function parseLayoutSaveArgs(rawArgs: string): ParsedLayoutSaveArgs {
	const scanned = scanLayoutSaveInput(rawArgs);
	if (!scanned) {
		return { ok: false, error: `Usage: ${LAYOUT_SAVE_USAGE}` };
	}
	if (scanned.unterminatedQuote) {
		return { ok: false, error: `Unterminated quote in --description. Usage: ${LAYOUT_SAVE_USAGE}` };
	}
	if (scanned.trailingAfterQuote) {
		return {
			ok: false,
			error: `Unexpected characters after closing quote in --description. Usage: ${LAYOUT_SAVE_USAGE}`,
		};
	}
	if (scanned.awaitingDescriptionValue) {
		return { ok: false, error: `Missing value for --description. Usage: ${LAYOUT_SAVE_USAGE}` };
	}

	let name: string | undefined;
	let force = false;
	let description: string | undefined;
	for (const tok of scanned.tokens) {
		if (tok.kind === "description") {
			if (description !== undefined) {
				return { ok: false, error: `Duplicate --description option. Usage: ${LAYOUT_SAVE_USAGE}` };
			}
			if (tok.value.trim().length === 0) {
				return { ok: false, error: `Empty value for --description. Usage: ${LAYOUT_SAVE_USAGE}` };
			}
			// Reject unquoted flag-like values after `--description` (e.g. `--description --force`),
			// unless passed with explicit `=` or quotes.
			const isEqualsForm = /^--description=/i.test(rawArgs.slice(tok.start, tok.end));
			if (!tok.quoted && !isEqualsForm && tok.value.startsWith("-")) {
				return {
					ok: false,
					error: `Missing value for --description (quote flag-like descriptions, e.g. --description "--text"). Usage: ${LAYOUT_SAVE_USAGE}`,
				};
			}
			description = tok.value;
			continue;
		}
		const token = tok.raw;
		const lower = token.toLowerCase();
		if (lower === "--force") {
			if (force) return { ok: false, error: `Duplicate --force option. Usage: ${LAYOUT_SAVE_USAGE}` };
			force = true;
			continue;
		}
		if (token.startsWith("-")) {
			return {
				ok: false,
				error: `Unknown /rex layout save option "${display(token, 40)}". Usage: ${LAYOUT_SAVE_USAGE}`,
			};
		}
		if (name !== undefined) {
			return {
				ok: false,
				error: `Unexpected argument "${display(token, 40)}". Usage: ${LAYOUT_SAVE_USAGE}`,
			};
		}
		name = token;
	}
	if (!name) {
		return { ok: false, error: `Usage: ${LAYOUT_SAVE_USAGE}` };
	}
	return {
		ok: true,
		name,
		force,
		...(description !== undefined ? { description } : {}),
	};
}

function collectWindowLayoutBlockIds(node: RexSessionWindowLayoutNode | undefined, out: Set<string>): void {
	if (!node) return;
	if (node.kind === "block") {
		out.add(node.blockId);
		return;
	}
	collectWindowLayoutBlockIds(node.before, out);
	collectWindowLayoutBlockIds(node.after, out);
}

/** Matches ONLY a window positively containing `rexBlock`; never falls back to an unrelated window. */
function selectWindowForSnapshot(
	windows: readonly RexSessionWindowView[],
	rexBlock: string,
): RexSessionWindowView | undefined {
	return windows.find((win) => {
		if (win.blocks.some((b) => b.blockId === rexBlock)) return true;
		const ids = new Set<string>();
		collectWindowLayoutBlockIds(win.tiledLayout, ids);
		return ids.has(rexBlock);
	});
}

async function handleLayoutSave(rawArgs: string, deps: RexCommandDeps): Promise<RexCommandResult> {
	if (deps.signal?.aborted) return CANCELLED;
	const parsed = parseLayoutSaveArgs(rawArgs);
	if (!parsed.ok) {
		return { level: "warning", message: parsed.error };
	}
	if (!deps.rexBlock) {
		return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
	}
	const sessionId = await deps.resolveSessionId();
	if (deps.signal?.aborted) return CANCELLED;
	if (!sessionId) {
		return { level: "error", message: "Could not resolve current Rex session." };
	}
	const inspected = await deps.rex.inspectSession(sessionId, deps.signal);
	if (deps.signal?.aborted) return CANCELLED;
	if (!inspected.ok) {
		return {
			level: "error",
			message: `Failed to inspect current Rex session: ${display(inspected.error, MAX_ERROR_CHARS)}`,
		};
	}
	const windows = inspected.windows ?? [];
	const targetWindow = selectWindowForSnapshot(windows, deps.rexBlock);
	if (!targetWindow) {
		return {
			level: "error",
			message:
				"Could not locate the current Rex pane in session inspect output; refusing to snapshot an unrelated window.",
		};
	}

	// Validate and prune the tiled tree BEFORE probing pane processes so oversized/invalid windows
	// fail fast without unbounded subprocess fan-out.
	const validatedIds = collectSnapshotTerminalBlockIds(targetWindow);
	if (!validatedIds.ok) {
		return { level: "error", message: display(validatedIds.error, MAX_ERROR_CHARS) };
	}

	const cwdsByBlockId = new Map<string, string>();
	await mapBounded(
		validatedIds.blockIds,
		REX_PROBE_CONCURRENCY,
		async (blockId) => {
			// Prefer live process cwd; fall back only to a locally-scoped tracked pane cwd (never a remote host's).
			const proc = await deps.rex.queryBlockProcess(blockId, deps.signal);
			if (proc.ok && proc.foreground?.cwd) {
				cwdsByBlockId.set(blockId, proc.foreground.cwd);
				return;
			}
			const localTrackedCwd = deps.registry.get(blockId, { host: undefined })?.cwd;
			if (localTrackedCwd) {
				cwdsByBlockId.set(blockId, localTrackedCwd);
			}
		},
		() => Boolean(deps.signal?.aborted),
	);
	if (deps.signal?.aborted) return CANCELLED;

	const projectCwd = deps.cwd || process.cwd();
	const snapshot = snapshotWindowToLayoutPreset(targetWindow, {
		projectCwd,
		...(parsed.description !== undefined ? { description: parsed.description } : {}),
		cwdsByBlockId,
	});
	if (!snapshot.ok) {
		return { level: "error", message: display(snapshot.error, MAX_ERROR_CHARS) };
	}

	const saved = saveProjectPreset(projectCwd, parsed.name, snapshot.preset, {
		force: parsed.force,
	});
	if (!saved.ok) {
		const isOverwriteGuard = saved.error.includes("--force");
		return {
			level: isOverwriteGuard ? "warning" : "error",
			message: display(saved.error, MAX_ERROR_CHARS),
		};
	}

	const verb = saved.overwritten ? "Updated" : "Saved";
	const lines = [
		`${verb} layout preset ${JSON.stringify(display(parsed.name, MAX_PRESET_NAME_CHARS))} (${snapshot.paneCount} ${snapshot.paneCount === 1 ? "pane" : "panes"}) to ${display(saved.path)}.`,
		...formatLayoutTreePreview(snapshot.parsed.layout, projectCwd).map((line) => `  ${line}`),
	];
	for (const warning of snapshot.warnings) {
		lines.push(`Warning: ${display(warning, MAX_ERROR_CHARS)}`);
	}
	return { level: snapshot.warnings.length > 0 ? "warning" : "info", message: lines.join("\n") };
}

async function handleLayout(
	tokens: readonly string[],
	rawArgs: string,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	if (tokens[1]?.toLowerCase() === "save") {
		return handleLayoutSave(rawArgs, deps);
	}
	if (tokens.length > 2) return { level: "warning", message: LAYOUT_USAGE };

	const projectCwd = deps.cwd || process.cwd();
	const loaded = loadProjectPresets(projectCwd);
	if (!loaded.ok) {
		return { level: "error", message: `Failed to load ${display(loaded.path)}: ${display(loaded.error)}` };
	}
	if (!loaded.found || loaded.presets.length === 0) {
		return { level: "info", message: `No project layout presets found at ${display(loaded.path)}.` };
	}

	const arg = tokens[1];
	if (arg?.toLowerCase() === "list" || (arg === undefined && !deps.openCustomOverlay && !deps.select)) {
		return { level: "info", message: formatPresetsList(loaded.presets, loaded.path) };
	}
	// Only a pane of Rex can launch a window, so anyone outside one hears so before an overlay or picker is offered.
	if (!deps.rexBlock) {
		return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
	}

	let preset: LayoutPreset | undefined;
	if (arg === undefined) {
		if (deps.openCustomOverlay) {
			let mounted = false;
			try {
				const outcome = await deps.openCustomOverlay<LayoutOverlayResult>(
					(hostUi, theme, done) => {
						mounted = true;
						return createLayoutOverlay({
							presets: loaded.presets,
							renderPreview: (p) => formatLayoutTreePreview(p.layout, projectCwd),
							host: hostUi,
							theme,
							done,
						});
					},
					{ overlay: true, signal: deps.signal },
				);
				if (deps.signal?.aborted) return LAYOUT_CANCELLED;
				if (mounted) {
					if (outcome?.action !== "launch") return CANCELLED;
					preset = loaded.presets.find((candidate) => candidate.name === outcome.presetName);
					if (!preset) return CANCELLED;
				}
				// Host exposes `custom()` without mounting (e.g. RPC mode): fall through to select() or list.
			} catch (err) {
				if (deps.signal?.aborted) return LAYOUT_CANCELLED;
				return {
					level: "error",
					message: `Layout overlay failed: ${display(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
				};
			}
		}
		if (preset === undefined) {
			if (!deps.select) {
				return { level: "info", message: formatPresetsList(loaded.presets, loaded.path) };
			}
			const picked = await pickItem(
				deps.select,
				"Launch layout preset",
				buildLayoutPresetPickerItems(loaded.presets),
				deps.signal,
			);
			if (deps.signal?.aborted) return LAYOUT_CANCELLED;
			if (picked.failure) return picked.failure;
			if (!picked.item) return CANCELLED;
			preset = loaded.presets.find((candidate) => candidate.name === picked.item?.id);
			if (!preset) return CANCELLED;
		}
	} else {
		const found = findPreset(loaded.presets, arg);
		if ("level" in found) return found;
		preset = found;
	}

	// A session that ended or switched while the picker was open or the Rex session was being resolved launches nothing.
	if (deps.signal?.aborted) return LAYOUT_CANCELLED;
	const sessionId = await deps.resolveSessionId();
	if (deps.signal?.aborted) return LAYOUT_CANCELLED;
	if (!sessionId) return { level: "error", message: "Could not resolve current Rex session." };
	const { createWindowLayout, waitBlock, captureBlock } = deps.rex;
	if (!createWindowLayout || !waitBlock || !captureBlock) {
		return { level: "error", message: "Rex layout creation is unavailable." };
	}

	const launched = await launchLayoutPreset(
		{
			rex: {
				createWindowLayout: createWindowLayout.bind(deps.rex),
				waitBlock: waitBlock.bind(deps.rex),
				captureBlock: captureBlock.bind(deps.rex),
				queryBlockProcess: deps.rex.queryBlockProcess.bind(deps.rex),
				queryBlockPorts: deps.rex.queryBlockPorts.bind(deps.rex),
				queryBlockProgramStatus: deps.rex.queryBlockProgramStatus.bind(deps.rex),
			},
			registry: deps.registry,
			onRegistryChanged: deps.onRegistryChanged,
			onBlocksClosed: deps.onBlocksClosed,
			suppressBlockEvents: deps.suppressBlockEvents,
			subscribeBlockEvents: deps.subscribeBlockEvents,
			recordProbedStatus: deps.recordProbedStatus,
			timers: {
				nowMs: deps.nowMs ?? Date.now,
				setTimer: deps.setTimer ?? setUnrefTimer,
				clearTimer: deps.clearTimer ?? clearUnrefTimer,
			},
		},
		preset,
		{ sessionId, signal: deps.signal },
	);
	if (!launched.ok) {
		if (deps.signal?.aborted) return LAYOUT_CANCELLED;
		return {
			level: "error",
			message: `Failed to launch layout preset ${display(preset.name, MAX_PRESET_NAME_CHARS)}: ${display(launched.error)}`,
		};
	}
	const level = launched.warnings.length > 0 || launched.readyChecks.some((check) => !check.ok) ? "warning" : "info";
	return { level, message: launched.summary };
}

async function handleWorktrees(
	tokens: readonly string[],
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	if (deps.signal?.aborted) return CANCELLED;
	const op = (tokens[1] ?? "ls").toLowerCase();
	const rest = tokens.slice(2);
	const git = deps.git ?? createDefaultGitProcessPort();
	const cwd = deps.cwd || process.cwd();
	const baseOpts = {
		cwd,
		getTrackedPanes: () => deps.registry.list(),
		env: deps.env,
		homeDir: deps.homeDir,
		signal: deps.signal,
	};

	if (op === "ls") {
		if (rest.length > 0) {
			return { level: "warning", message: `Usage: ${WORKTREES_USAGE}` };
		}
		const listed = await listManagedWorktrees(git, baseOpts);
		if (deps.signal?.aborted) return CANCELLED;
		if (!listed.ok) {
			return {
				level: listed.error === "aborted" ? "info" : "error",
				message: listed.error === "aborted" ? "Cancelled." : display(listed.error, MAX_ERROR_CHARS),
			};
		}

		if (deps.openCustomOverlay) {
			let mounted = false;
			try {
				const outcome = await deps.openCustomOverlay<WorktreesOverlayResult>(
					(hostUi, theme, done) => {
						mounted = true;
						return createWorktreesOverlay({
							title: "Rex worktrees",
							initialWorktrees: listed.worktrees,
							initialWarnings: listed.warnings,
							onRefresh: async (refreshSignal): Promise<WorktreesRefreshResult> => {
								const refreshed = await listManagedWorktrees(git, {
									...baseOpts,
									signal: refreshSignal,
								});
								if (!refreshed.ok) return { ok: false, error: refreshed.error };
								return {
									ok: true,
									worktrees: refreshed.worktrees,
									warnings: refreshed.warnings,
								};
							},
							host: hostUi,
							theme,
							done,
						});
					},
					{ overlay: true, signal: deps.signal },
				);
				if (deps.signal?.aborted) return CANCELLED;
				if (mounted) {
					if (outcome?.action === "focus") {
						return focusBlockById(outcome.blockId, outcome.label, deps);
					}
					if (outcome?.action === "remove") {
						const removed = await removeManagedWorktree(git, {
							...baseOpts,
							target: outcome.worktree.slug,
							expectedPath: outcome.worktree.path,
							expectedBranch: outcome.worktree.branch,
							expectedHead: outcome.worktree.headCommit,
							force: false,
						});
						if (deps.signal?.aborted) return CANCELLED;
						if (!removed.ok) {
							return {
								level: removed.protected ? "warning" : "error",
								message: display(removed.error, MAX_ERROR_CHARS),
							};
						}
						const branchNote = removed.branchDeleted && removed.removed.branch
							? ` and deleted branch ${display(removed.removed.branch, 80)}`
							: "";
						const msg = `Removed managed worktree ${display(removed.removed.slug, 64)}${branchNote}.`;
						return {
							level: removed.warning ? "warning" : "info",
							message: removed.warning
								? `${msg}\nWarning: ${display(removed.warning, MAX_ERROR_CHARS)}`
								: msg,
						};
					}
					return { level: "info", message: "Closed managed worktrees." };
				}
				// Host exposes `custom()` without mounting (e.g. RPC mode): fall through to formatted text.
			} catch (err) {
				if (deps.signal?.aborted) return CANCELLED;
				return {
					level: "error",
					message: `Worktrees overlay failed: ${display(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS)}`,
				};
			}
		}

		return {
			level: listed.warnings.length > 0 ? "warning" : "info",
			message: formatManagedWorktreesList(listed),
		};
	}

	if (op === "rm") {
		let target: string | undefined;
		let force = false;
		for (const token of rest) {
			const lower = token.toLowerCase();
			if (lower === "--force") {
				if (force) return { level: "warning", message: `Duplicate --force option. Usage: ${WORKTREES_RM_USAGE}` };
				force = true;
				continue;
			}
			if (token.startsWith("-")) {
				return {
					level: "warning",
					message: `Unknown /rex worktrees rm option "${display(token, 40)}". Usage: ${WORKTREES_RM_USAGE}`,
				};
			}
			if (target !== undefined) {
				return {
					level: "warning",
					message: `Unexpected argument "${display(token, 40)}". Usage: ${WORKTREES_RM_USAGE}`,
				};
			}
			target = token;
		}
		if (!target) {
			return { level: "warning", message: `Usage: ${WORKTREES_RM_USAGE}` };
		}
		const removed = await removeManagedWorktree(git, { ...baseOpts, target, force });
		if (deps.signal?.aborted) return CANCELLED;
		if (!removed.ok) {
			return {
				level: removed.protected ? "warning" : "error",
				message: display(removed.error, MAX_ERROR_CHARS),
			};
		}
		const branchNote =
			removed.branchDeleted && removed.removed.branch
				? ` and deleted branch ${display(removed.removed.branch, 80)}`
				: "";
		const msg = `Removed managed worktree ${display(removed.removed.slug, 64)}${branchNote}.`;
		return {
			level: removed.warning ? "warning" : "info",
			message: removed.warning
				? `${msg}\nWarning: ${display(removed.warning, MAX_ERROR_CHARS)}`
				: msg,
		};
	}

	if (op === "prune") {
		if (rest.length > 0) {
			return { level: "warning", message: `Usage: ${WORKTREES_USAGE}` };
		}
		const pruned = await pruneManagedWorktrees(git, baseOpts);
		if (deps.signal?.aborted) return CANCELLED;
		if (!pruned.ok) {
			return {
				level: pruned.error === "aborted" ? "info" : "error",
				message: pruned.error === "aborted" ? "Cancelled." : display(pruned.error, MAX_ERROR_CHARS),
			};
		}
		const lines: string[] = [];
		if (pruned.removed.length > 0) {
			lines.push(
				`Removed ${pruned.removed.length} clean managed ${pruned.removed.length === 1 ? "worktree" : "worktrees"}: ${pruned.removed.map((w) => display(w.slug, 64)).join(", ")}.`,
			);
		} else {
			lines.push("No clean managed worktrees to remove.");
		}
		if (pruned.skippedProtected.length > 0) {
			lines.push(
				`Kept ${pruned.skippedProtected.length} protected ${pruned.skippedProtected.length === 1 ? "worktree" : "worktrees"}:`,
			);
			for (const wt of pruned.skippedProtected) {
				lines.push(`  - ${display(wt.slug, 64)} (${wt.protectedReasons.join("; ")})`);
			}
		}
		for (const warning of pruned.warnings) {
			lines.push(`Warning: ${display(warning, MAX_ERROR_CHARS)}`);
		}
		return {
			level: pruned.warnings.length > 0 ? "warning" : "info",
			message: lines.join("\n"),
		};
	}

	return {
		level: "warning",
		message: `Unknown /rex worktrees subcommand "${display(op, 40)}". Usage: ${WORKTREES_USAGE}`,
	};
}

function buildDoctorDeps(deps: RexCommandDeps) {
	return {
		rex: deps.rex,
		config: deps.config,
		configWarning: deps.configWarning,
		rexBlock: deps.rexBlock,
		ownerPid: deps.ownerPid,
		resolveSessionId: deps.resolveSessionId,
		getSessionClients: deps.getSessionClients,
		cwd: deps.cwd,
		env: deps.env,
		homeDir: deps.homeDir,
	};
}

async function handleDoctor(
	tokens: readonly string[],
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	if (tokens.length > 1) {
		return { level: "warning", message: `Usage: ${DOCTOR_USAGE}` };
	}
	const report = await runRexDoctor(buildDoctorDeps(deps));
	const level: RexCommandResult["level"] =
		report.failCount > 0 ? "error" : report.warnCount > 0 ? "warning" : "info";
	return { level, message: report.summary };
}

async function handleSetup(
	tokens: readonly string[],
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	let dryRun = false;
	let apply = false;
	const seen = new Set<string>();
	for (const arg of tokens.slice(1)) {
		const normalized = arg.toLowerCase();
		if (normalized !== "--dry-run" && normalized !== "--apply") {
			return { level: "warning", message: `Unknown /rex setup option "${arg}". Usage: ${SETUP_USAGE}` };
		}
		if (seen.has(normalized)) {
			return { level: "warning", message: `Duplicate option "${normalized}". Usage: ${SETUP_USAGE}` };
		}
		seen.add(normalized);
		if (normalized === "--dry-run") dryRun = true;
		else apply = true;
	}
	if (dryRun && apply) {
		return { level: "warning", message: `Cannot combine --dry-run and --apply. Usage: ${SETUP_USAGE}` };
	}
	const res = await runRexSetup(
		{
			...buildDoctorDeps(deps),
			select: deps.select,
			writeOmpLua: deps.writeOmpLua,
		},
		{ dryRun, apply },
	);
	return { level: res.level, message: res.message };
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
			return handlePanes(tokens, deps);
		case "agents":
			return handleAgents(tokens, deps, nowMs);
		case "focus":
			return handleFocus(tokens, deps);
		case "peek":
			return handlePeek(tokens, deps);
		case "widget":
			return handleWidget(tokens, deps);
		case "watch":
			return handleWatch(tokens, deps, nowMs);
		case "unwatch":
			return handleUnwatch(tokens, deps);
		case "clean":
			return handleClean(deps);
		case "hosts":
			return handleHosts(tokens, deps);
		case "open":
			return handleOpen(tokens, deps);
		case "forward":
			return handleForward(tokens, deps);
		case "layout":
			return handleLayout(tokens, rawArgs, deps);
		case "worktrees":
			return handleWorktrees(tokens, deps);
		case "doctor":
			return handleDoctor(tokens, deps);
		case "setup":
			return handleSetup(tokens, deps);
		case "status":
			return handleStatus(deps);
		default:
			return {
				level: "warning",
				message: `Unknown /rex subcommand "${sub}". Usage: /rex [status | doctor | setup [--dry-run|--apply] | panes [--host <host> [--session <session>]] | agents [--all] [--blocked] [--self] [--host <host> [--session <session>]] | focus <target> | focus [--all] | peek [<target>] [--lines N] | widget [on|off|auto] | watch [--host <host> [--session <session>]] <target> [--writable|--readonly] [--wake|--no-wake] | unwatch <target> | clean | hosts [--check] | open [<target|url|path>] [--url-only] | forward [ls | close [<id> | --all | --orphaned]] | layout [list | save <name> [--force] [--description <text>] | <preset>] | worktrees [ls | rm <name> [--force] | prune] | rule [full|minimal] [--write] [--env|--no-env] | lua [full|minimal] [--write] [--env|--no-env] [--no-actions]]`,
			};
	}
}
