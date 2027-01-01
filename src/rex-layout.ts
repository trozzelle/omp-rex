import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compileOutputPattern, formatPatternDisplay } from "./pane-output.ts";
import { formatPaneRef, type PaneEntry, type PaneRegistry } from "./pane-registry.ts";
import {
	runWaitCondition,
	type PaneWaitResult,
	type PaneWaitTimers,
	type WaitCondition,
	type WaitPrimitiveDeps,
} from "./pane-wait-primitives.ts";
import { applyWaitResult, suppressionOptions, waitHandledExit } from "./pane-wait.ts";
import type { ReleaseBlockSuppression, SuppressBlockEventsOptions } from "./pane-watcher.ts";
import {
	MAX_TERMINAL_PWD_CHARS,
	REX_TERMINAL_CREATOR,
	type RexBlockInfo,
	type RexClient,
	type RexLayoutDirection,
	type RexLayoutNode,
	type RexLayoutSide,
	type RexSessionWindowLayoutNode,
	type RexSessionWindowView,
} from "./rex.ts";
import { sanitizeSingleLine, stripUnpairedSurrogates } from "./text.ts";
import { clearUnrefTimer, setUnrefTimer } from "./timers.ts";

export const LAYOUT_OPS = ["zoom", "resize", "float", "dock", "move", "swap", "park", "presets"] as const;
export type LayoutOp = (typeof LAYOUT_OPS)[number];

export const LAYOUT_DIRECTIONS = ["horizontal", "vertical"] as const;

export const LAYOUT_SIDES = ["before", "after"] as const;

export function isValidLayoutOp(value: unknown): value is LayoutOp {
	return typeof value === "string" && (LAYOUT_OPS as readonly string[]).includes(value);
}

export function isValidLayoutDirection(value: unknown): value is RexLayoutDirection {
	return typeof value === "string" && (LAYOUT_DIRECTIONS as readonly string[]).includes(value);
}

export function isValidLayoutSide(value: unknown): value is RexLayoutSide {
	return typeof value === "string" && (LAYOUT_SIDES as readonly string[]).includes(value);
}

/** The project-relative file holding the presets a user may launch with `/rex layout`. */
export const PROJECT_PRESETS_REL_PATH = ".omp/omp-rex.json";

export const MAX_LAYOUT_PRESETS = 32;
export const MAX_PRESET_PANES = 16;
/** Levels of nodes along any root-to-pane path; the root counts as level 1. */
export const MAX_LAYOUT_DEPTH = 8;
export const MAX_PRESET_NAME_CHARS = 64;
export const MAX_PRESET_DESC_CHARS = 160;
export const MAX_PRESET_LABEL_CHARS = 64;
export const DEFAULT_READY_TIMEOUT_SECONDS = 60;

const MAX_PRESET_WINDOW_LABEL_CHARS = 128;
const MAX_READY_TIMEOUT_SECONDS = 3600;
const MAX_PORT = 65535;
const MIN_SPLIT_RATIO = 0.1;
const MAX_SPLIT_RATIO = 0.9;
const DEFAULT_SPLIT_RATIO = 0.5;
const MAX_ERROR_DISPLAY_CHARS = 200;
const MAX_PRESETS_FILE_BYTES = 256 * 1024;
const AUTO_WINDOW_LABEL_RE = /^Window [0-9a-f]{6,}$/i;
const MAX_SNAPSHOT_RAW_DEPTH = 64;
const MAX_PREVIEW_CMD_CHARS = 60;
const MAX_PREVIEW_CWD_CHARS = 80;

export type PresetShellMode = "login" | "interactive" | "none";

export type PresetReadySpec =
	| { readonly kind: "port"; readonly port?: number; readonly timeoutSeconds: number }
	| {
			readonly kind: "pattern";
			readonly pattern: string;
			readonly ignoreCase: boolean;
			readonly timeoutSeconds: number;
	  };

export type LayoutPresetPaneSpec = {
	readonly label: string;
	readonly command?: readonly string[];
	readonly cwd: string;
	readonly shell: PresetShellMode;
	readonly keepOpen: boolean;
	readonly wakeOnFail: boolean;
	readonly ready?: PresetReadySpec;
};

export type LayoutPresetNode =
	| { readonly kind: "pane"; readonly pane: LayoutPresetPaneSpec }
	| {
			readonly kind: "split";
			readonly direction: RexLayoutDirection;
			readonly ratio: number;
			readonly before: LayoutPresetNode;
			readonly after: LayoutPresetNode;
	  };

export type LayoutPreset = {
	readonly name: string;
	readonly description?: string;
	readonly windowLabel?: string;
	readonly focus: boolean;
	readonly layout: LayoutPresetNode;
	/** Panes in the layout, in the order they are created (`before` before `after`). */
	readonly paneCount: number;
	readonly paneLabels: readonly string[];
	/** Panes that declare a `ready` check. */
	readonly readyCount: number;
};

export type LoadProjectPresetsResult =
	| { readonly ok: true; readonly found: boolean; readonly path: string; readonly presets: readonly LayoutPreset[] }
	| { readonly ok: false; readonly path: string; readonly error: string };

export function resolveProjectPresetsPath(projectCwd: string): string {
	return path.join(projectCwd, PROJECT_PRESETS_REL_PATH);
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
// Whitespace, controls, and invisible format characters (bidi overrides, zero-width spaces) all make a name ambiguous.
const UNSAFE_NAME_CHARS_RE = /[\s\x00-\x1f\x7f-\x9f\p{Cf}]/u;

const TOP_LEVEL_KEYS = ["version", "presets"];
const PRESET_KEYS = ["description", "windowLabel", "focus", "layout"];
const NODE_KEYS = ["pane", "split"];
const SPLIT_KEYS = ["direction", "ratio", "before", "after"];
const PANE_KEYS = ["label", "command", "cwd", "shell", "keepOpen", "wakeOnFail", "ready"];
const READY_KEYS = ["port", "pattern", "ignoreCase", "timeoutSeconds"];

/** The first rule a presets file broke, already worded for the user. Never escapes this module. */
class PresetError extends Error {}

/** Untrusted text as one quoted, bounded, control-free token for an error message. */
function quoted(value: string, maxChars = MAX_PRESET_NAME_CHARS): string {
	return JSON.stringify(sanitizeSingleLine(value, maxChars));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isShellMode(value: unknown): value is PresetShellMode {
	return value === "login" || value === "interactive" || value === "none";
}

/** An absent option takes `fallback`; anything but a boolean is undefined (invalid). */
function booleanOption(value: unknown, fallback: boolean): boolean | undefined {
	if (value === undefined) return fallback;
	return typeof value === "boolean" ? value : undefined;
}

function presetNameProblem(name: string): string | undefined {
	if (name.length === 0 || name.length > MAX_PRESET_NAME_CHARS) {
		return `must be 1-${MAX_PRESET_NAME_CHARS} characters`;
	}
	if (UNSAFE_NAME_CHARS_RE.test(name)) return "must not contain whitespace or control characters";
	if (name.startsWith("-")) return 'must not start with "-"';
	const lower = name.toLowerCase();
	if (lower === "list") return '"list" is reserved for /rex layout list';
	if (lower === "save") return '"save" is reserved for /rex layout save';
	return undefined;
}

function parsePreset(name: string, raw: unknown, projectCwd: string): LayoutPreset {
	const error = (message: string): PresetError => new PresetError(`Preset ${quoted(name)}: ${message}`);
	const paneLabels: string[] = [];
	let readyCount = 0;

	function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], subject: string): void {
		const unknown = Object.keys(obj).find((key) => !allowed.includes(key));
		if (unknown !== undefined) {
			throw error(`unknown field ${quoted(unknown)} in ${subject} (allowed: ${allowed.join(", ")}).`);
		}
	}

	function parseReady(value: unknown, ref: string): PresetReadySpec {
		if (!isPlainObject(value)) throw error(`${ref} ready must be an object with a port or a pattern.`);
		rejectUnknownKeys(value, READY_KEYS, `${ref} ready`);
		const { port, pattern, ignoreCase, timeoutSeconds = DEFAULT_READY_TIMEOUT_SECONDS } = value;
		if (port !== undefined && pattern !== undefined) {
			throw error(`${ref} ready cannot specify both port and pattern.`);
		}
		if (port === undefined && pattern === undefined) throw error(`${ref} ready needs a port or a pattern.`);
		if (!isIntegerInRange(timeoutSeconds, 1, MAX_READY_TIMEOUT_SECONDS)) {
			throw error(`${ref} ready timeoutSeconds must be an integer from 1 to ${MAX_READY_TIMEOUT_SECONDS}.`);
		}
		if (port !== undefined) {
			if (ignoreCase !== undefined) throw error(`${ref} ready ignoreCase only applies to a pattern.`);
			if (!isIntegerInRange(port, 1, MAX_PORT)) {
				throw error(`${ref} ready port must be an integer from 1 to ${MAX_PORT}.`);
			}
			return { kind: "port", port, timeoutSeconds };
		}
		const foldCase = booleanOption(ignoreCase, false);
		if (foldCase === undefined) throw error(`${ref} ready ignoreCase must be a boolean.`);
		const compiled = compileOutputPattern(pattern, foldCase);
		if (!compiled.ok) {
			throw error(`${ref} ready pattern is invalid: ${sanitizeSingleLine(compiled.error, MAX_ERROR_DISPLAY_CHARS)}`);
		}
		return { kind: "pattern", pattern: compiled.compiled.source, ignoreCase: foldCase, timeoutSeconds };
	}

	function parsePane(value: unknown, where: string): LayoutPresetNode {
		if (paneLabels.length >= MAX_PRESET_PANES) throw error(`layout has more than ${MAX_PRESET_PANES} panes.`);
		if (!isPlainObject(value)) throw error(`${where} must be an object.`);
		const rawLabel = value.label;
		const label =
			typeof rawLabel === "string" && !CONTROL_CHARS_RE.test(rawLabel)
				? sanitizeSingleLine(rawLabel, MAX_PRESET_LABEL_CHARS)
				: "";
		if (label.length === 0) {
			throw error(`${where} label must be a non-empty string without control characters.`);
		}
		const ref = `pane ${quoted(label)}`;
		rejectUnknownKeys(value, PANE_KEYS, ref);

		const rawCommand = value.command;
		if (
			rawCommand !== undefined &&
			(!Array.isArray(rawCommand) ||
				rawCommand.length === 0 ||
				rawCommand[0] === "" ||
				!rawCommand.every((arg) => typeof arg === "string" && !arg.includes("\0")))
		) {
			throw error(`${ref} command must be a non-empty array of strings with a program first and no NUL characters.`);
		}
		const command: readonly string[] | undefined = rawCommand === undefined ? undefined : [...rawCommand];

		const rawCwd = value.cwd;
		let cwd = projectCwd;
		if (rawCwd !== undefined) {
			if (
				typeof rawCwd !== "string" ||
				rawCwd.length === 0 ||
				rawCwd.length > MAX_TERMINAL_PWD_CHARS ||
				CONTROL_CHARS_RE.test(rawCwd)
			) {
				throw error(
					`${ref} cwd must be a non-empty path of at most ${MAX_TERMINAL_PWD_CHARS} characters without control characters.`,
				);
			}
			cwd = path.isAbsolute(rawCwd) ? rawCwd : path.resolve(projectCwd, rawCwd);
			if (cwd.length > MAX_TERMINAL_PWD_CHARS) {
				throw error(`${ref} cwd resolves to a path longer than ${MAX_TERMINAL_PWD_CHARS} characters.`);
			}
		}

		const { shell = "login" } = value;
		if (!isShellMode(shell)) throw error(`${ref} shell must be "login", "interactive" or "none".`);
		if (shell === "none" && command === undefined) throw error(`${ref} shell "none" requires a command.`);

		const keepOpen = booleanOption(value.keepOpen, true);
		if (keepOpen === undefined) throw error(`${ref} keepOpen must be a boolean.`);
		const wakeOnFail = booleanOption(value.wakeOnFail, false);
		if (wakeOnFail === undefined) throw error(`${ref} wakeOnFail must be a boolean.`);

		const ready = value.ready === undefined ? undefined : parseReady(value.ready, ref);
		if (ready) readyCount++;
		paneLabels.push(label);
		return {
			kind: "pane",
			pane: {
				label,
				...(command ? { command } : {}),
				cwd,
				shell,
				keepOpen,
				wakeOnFail,
				...(ready ? { ready } : {}),
			},
		};
	}

	function parseSplit(value: unknown, depth: number, where: string): LayoutPresetNode {
		if (!isPlainObject(value)) throw error(`${where} must be an object.`);
		rejectUnknownKeys(value, SPLIT_KEYS, where);
		const { direction, ratio = DEFAULT_SPLIT_RATIO } = value;
		if (!isValidLayoutDirection(direction)) throw error(`${where} direction must be "horizontal" or "vertical".`);
		if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < MIN_SPLIT_RATIO || ratio > MAX_SPLIT_RATIO) {
			throw error(`${where} ratio must be a number from ${MIN_SPLIT_RATIO} to ${MAX_SPLIT_RATIO}.`);
		}
		const before = parseNode(value.before, depth + 1, `${where}.before`);
		const after = parseNode(value.after, depth + 1, `${where}.after`);
		return { kind: "split", direction, ratio, before, after };
	}

	function parseNode(value: unknown, depth: number, where: string): LayoutPresetNode {
		if (depth > MAX_LAYOUT_DEPTH) throw error(`layout is nested deeper than ${MAX_LAYOUT_DEPTH} levels.`);
		if (!isPlainObject(value)) throw error(`${where} must be an object with "pane" or "split".`);
		const hasPane = value.pane !== undefined;
		if (hasPane === (value.split !== undefined)) {
			throw error(`${where} must define exactly one of "pane" or "split".`);
		}
		rejectUnknownKeys(value, NODE_KEYS, where);
		return hasPane ? parsePane(value.pane, `${where}.pane`) : parseSplit(value.split, depth, `${where}.split`);
	}

	if (!isPlainObject(raw)) throw error("must be an object with a layout.");
	rejectUnknownKeys(raw, PRESET_KEYS, "the preset");
	let description: string | undefined;
	if (raw.description !== undefined) {
		if (typeof raw.description !== "string") throw error("description must be a string.");
		description = sanitizeSingleLine(raw.description, MAX_PRESET_DESC_CHARS) || undefined;
	}
	let windowLabel: string | undefined;
	if (raw.windowLabel !== undefined) {
		windowLabel =
			typeof raw.windowLabel === "string" && !CONTROL_CHARS_RE.test(raw.windowLabel)
				? sanitizeSingleLine(raw.windowLabel, MAX_PRESET_WINDOW_LABEL_CHARS)
				: "";
		if (windowLabel.length === 0) throw error("windowLabel must be a non-empty string without control characters.");
	}
	const focus = booleanOption(raw.focus, false);
	if (focus === undefined) throw error("focus must be a boolean.");
	if (raw.layout === undefined) throw error("layout is required.");
	const layout = parseNode(raw.layout, 1, "layout");

	return {
		name,
		...(description !== undefined ? { description } : {}),
		...(windowLabel !== undefined ? { windowLabel } : {}),
		focus,
		layout,
		paneCount: paneLabels.length,
		paneLabels,
		readyCount,
	};
}

function parsePresetsFile(raw: unknown, projectCwd: string): LayoutPreset[] {
	if (!isPlainObject(raw)) throw new PresetError("Expected a JSON object at the top level.");
	if (raw.version !== 1) throw new PresetError('"version" must be 1.');
	const unknown = Object.keys(raw).find((key) => !TOP_LEVEL_KEYS.includes(key));
	if (unknown !== undefined) {
		throw new PresetError(`Unknown field ${quoted(unknown)} in the file (allowed: ${TOP_LEVEL_KEYS.join(", ")}).`);
	}
	if (!isPlainObject(raw.presets)) {
		throw new PresetError('"presets" must be an object mapping preset names to presets.');
	}
	const entries = Object.entries(raw.presets);
	if (entries.length > MAX_LAYOUT_PRESETS) {
		throw new PresetError(`Too many presets (${entries.length}); the maximum is ${MAX_LAYOUT_PRESETS}.`);
	}
	return entries.map(([name, preset]) => {
		const problem = presetNameProblem(name);
		if (problem) throw new PresetError(`Preset name ${quoted(name)} is invalid: ${problem}.`);
		return parsePreset(name, preset, projectCwd);
	});
}

/**
 * Validates a parsed `.omp/omp-rex.json`. The file comes from the repository, so every field is
 * untrusted: nothing is executed, relative `cwd` values resolve against `projectCwd`, and the first
 * broken rule is reported with the preset and pane it belongs to. Never throws.
 */
export function parseProjectPresets(raw: unknown, projectCwd: string, filePath: string): LoadProjectPresetsResult {
	try {
		return { ok: true, found: true, path: filePath, presets: parsePresetsFile(raw, projectCwd) };
	} catch (err) {
		if (err instanceof PresetError) return { ok: false, path: filePath, error: err.message };
		throw err;
	}
}

function describeError(err: unknown): string {
	return sanitizeSingleLine(err instanceof Error ? err.message : String(err), MAX_ERROR_DISPLAY_CHARS);
}

const PRESETS_SYMLINK_ERROR = "presets file must be a regular file, not a symlink";
const PRESETS_DIR_SYMLINK_ERROR = "refusing to read presets through a symlink or non-directory .omp path";
const PRESETS_NOT_FILE_ERROR = "The presets file is not a regular file.";
const PRESETS_TOO_LARGE_ERROR = `The presets file exceeds ${MAX_PRESETS_FILE_BYTES / 1024} KiB.`;

/** The text of the presets file, or the result `loadProjectPresets` ends with when there is none to read. */
function readPresetsText(filePath: string): string | LoadProjectPresetsResult {
	const missing: LoadProjectPresetsResult = { ok: true, found: false, path: filePath, presets: [] };
	const failure = (error: string): LoadProjectPresetsResult => ({ ok: false, path: filePath, error });
	const unreadable = (err: unknown): LoadProjectPresetsResult =>
		failure(`Failed to read the presets file: ${describeError(err)}`);

	try {
		const dir = fs.lstatSync(path.dirname(filePath));
		if (dir.isSymbolicLink() || !dir.isDirectory()) return failure(PRESETS_DIR_SYMLINK_ERROR);
		const file = fs.lstatSync(filePath);
		if (file.isSymbolicLink()) return failure(PRESETS_SYMLINK_ERROR);
		if (!file.isFile()) return failure(PRESETS_NOT_FILE_ERROR);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		return code === "ENOENT" || code === "ENOTDIR" ? missing : unreadable(err);
	}

	let fd: number;
	try {
		// O_NOFOLLOW closes the gap between the checks above and this open; O_NONBLOCK keeps a FIFO put there
		// in the meantime from blocking the open.
		const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(filePath, flags);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ELOOP") return failure(PRESETS_SYMLINK_ERROR);
		return code === "ENOENT" ? missing : unreadable(err);
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return failure(PRESETS_NOT_FILE_ERROR);
		if (stat.size > MAX_PRESETS_FILE_BYTES) return failure(PRESETS_TOO_LARGE_ERROR);
		// Never read past one byte over the limit, whatever the size says: a file under /proc reports 0
		// bytes, and a file can grow after it was checked.
		const buf = Buffer.allocUnsafe(MAX_PRESETS_FILE_BYTES + 1);
		let total = 0;
		while (total <= MAX_PRESETS_FILE_BYTES) {
			const read = fs.readSync(fd, buf, total, buf.length - total, null);
			if (read === 0) break;
			total += read;
		}
		if (total > MAX_PRESETS_FILE_BYTES) return failure(PRESETS_TOO_LARGE_ERROR);
		return buf.toString("utf8", 0, total);
	} catch (err) {
		return unreadable(err);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Reads and validates `<projectCwd>/.omp/omp-rex.json`. A missing file is not an error (`found: false`).
 * The file comes from the repository, so it is read only as a regular file of at most 256 KiB, reached
 * without following a symlink at `.omp` or at the file (which could point at any file or device on the
 * machine) and read through the descriptor that was checked. Never throws.
 */
export function loadProjectPresets(projectCwd: string): LoadProjectPresetsResult {
	const filePath = resolveProjectPresetsPath(projectCwd);
	const text = readPresetsText(filePath);
	if (typeof text !== "string") return text;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		return { ok: false, path: filePath, error: `Invalid JSON: ${describeError(err)}` };
	}
	return parseProjectPresets(raw, projectCwd, filePath);
}

export type CompiledPresetLeaf = {
	/** The label the pane is created with: unique among tracked panes and the preset's earlier panes. */
	readonly label: string;
	readonly spec: LayoutPresetPaneSpec;
};

const TERMINAL_SHELL_FLAVOR = `${REX_TERMINAL_CREATOR}.shell`;

const SHELL_OPTIONS: Readonly<Record<PresetShellMode, Readonly<Record<string, unknown>>>> = {
	login: { login: true },
	interactive: { login: true, interactive: true },
	none: { shell: "none" },
};

/**
 * Turns a preset into the `session.new_window` layout and the panes it creates, in the order Rex
 * reports their blocks (`before` before `after`). A pane whose label is already in use, by a pane in
 * `existingLabels` or an earlier pane of the preset, gets `-2`, `-3`, ... (compared case-insensitively).
 */
export function compilePresetLayout(
	preset: LayoutPreset,
	existingLabels: ReadonlySet<string>,
): { readonly rexLayout: RexLayoutNode; readonly leaves: readonly CompiledPresetLeaf[] } {
	const taken = new Set<string>();
	for (const label of existingLabels) taken.add(label.toLowerCase());
	const leaves: CompiledPresetLeaf[] = [];

	function uniqueLabel(base: string): string {
		let label = base;
		for (let n = 2; taken.has(label.toLowerCase()); n++) {
			const suffix = `-${n}`;
			label = `${base.slice(0, MAX_PRESET_LABEL_CHARS - suffix.length)}${suffix}`;
		}
		taken.add(label.toLowerCase());
		return label;
	}

	function compileNode(node: LayoutPresetNode): RexLayoutNode {
		if (node.kind === "split") {
			const before = compileNode(node.before);
			const after = compileNode(node.after);
			return { split: { direction: node.direction, ratio: node.ratio, before, after } };
		}
		const { pane } = node;
		const label = uniqueLabel(pane.label);
		leaves.push({ label, spec: pane });
		return {
			block: {
				flavor: TERMINAL_SHELL_FLAVOR,
				label,
				options: {
					cwd: pane.cwd,
					...(pane.command ? { command: [...pane.command] } : {}),
					...SHELL_OPTIONS[pane.shell],
					...(pane.keepOpen ? { exit: { on_completion: false } } : {}),
				},
			},
		};
	}

	return { rexLayout: compileNode(preset.layout), leaves };
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * A one-line-per-preset listing for a user or an agent. Everything but the fixed wording is untrusted
 * file content, so it is cleaned and bounded here rather than trusted to have been parsed.
 */
export function formatPresetsList(presets: readonly LayoutPreset[], filePath: string): string {
	const where = sanitizeSingleLine(filePath, MAX_TERMINAL_PWD_CHARS);
	if (presets.length === 0) return `No layout presets defined in ${where}.`;
	const lines = [`Layout presets in ${where}:`];
	for (const preset of presets) {
		const name = sanitizeSingleLine(preset.name, MAX_PRESET_NAME_CHARS);
		const labels = preset.paneLabels.map((label) => sanitizeSingleLine(label, MAX_PRESET_LABEL_CHARS));
		const ready = preset.readyCount > 0 ? `; ${plural(preset.readyCount, "ready check")}` : "";
		const description = preset.description ? sanitizeSingleLine(preset.description, MAX_PRESET_DESC_CHARS) : "";
		lines.push(
			`- ${name} (${plural(preset.paneCount, "pane")}: ${labels.join(", ")}${ready})${description ? ` — ${description}` : ""}`,
		);
	}
	lines.push("Run /rex layout <name> to launch a preset.");
	return lines.join("\n");
}

export type PresetReadyOutcome = {
	readonly blockId: string;
	readonly label: string;
	/** What the wait settled on: `port_ready` and `pattern_matched` are the ready outcomes. */
	readonly outcome: PaneWaitResult["outcome"];
	/** One line saying what the check saw. */
	readonly detail: string;
	/** Whether the pane became ready; a pane that printed its ready line and then failed is not ok. */
	readonly ok: boolean;
};

export interface LaunchLayoutPresetDeps {
	readonly rex: Pick<
		RexClient,
		| "createWindowLayout"
		| "waitBlock"
		| "captureBlock"
		| "queryBlockProcess"
		| "queryBlockPorts"
		| "queryBlockProgramStatus"
	>;
	readonly registry: PaneRegistry;
	readonly onRegistryChanged: () => void;
	/** Blocks of the local session that closed while a ready check waited; the closed pane is already dropped from the registry. */
	readonly onBlocksClosed?: (blockIds: readonly string[]) => void;
	/** Mutes the watcher's exit and close notices for a pane while its ready check reports them itself. */
	readonly suppressBlockEvents?: (blockId: string, options?: SuppressBlockEventsOptions) => ReleaseBlockSuppression;
	/** The pane watcher's event tap; without it ready checks fall back to polling. */
	readonly subscribeBlockEvents?: WaitPrimitiveDeps["subscribeBlockEvents"];
	readonly recordProbedStatus?: WaitPrimitiveDeps["recordProbedStatus"];
	readonly timers?: PaneWaitTimers;
}

export type LaunchLayoutPresetResult =
	| {
			readonly ok: true;
			readonly presetName: string;
			readonly windowId: string;
			/** Every pane that was tracked, in layout order, as the registry holds it once the ready checks finished. */
			readonly panes: readonly PaneEntry[];
			/** One per pane with a `ready` check, in layout order. */
			readonly readyChecks: readonly PresetReadyOutcome[];
			readonly warnings: readonly string[];
			readonly summary: string;
	  }
	| { readonly ok: false; readonly error: string };

const DEFAULT_TIMERS: PaneWaitTimers = {
	nowMs: () => Date.now(),
	setTimer: setUnrefTimer,
	clearTimer: clearUnrefTimer,
};

const MAX_LISTED_PORTS = 3;
const MAX_MATCHED_LINE_CHARS = 80;
const MAX_EXIT_ERROR_CHARS = 120;
const MAX_WINDOW_ID_CHARS = 128;

type ReadyCheck = { readonly ready: PresetReadySpec; readonly condition: WaitCondition };

type BuiltReadyCheck =
	| { readonly ok: true; readonly check: ReadyCheck }
	| { readonly ok: false; readonly error: string };

function buildReadyCheck(ready: PresetReadySpec): BuiltReadyCheck {
	if (ready.kind === "port") {
		const condition: WaitCondition = { kind: "port", ...(ready.port !== undefined ? { port: ready.port } : {}) };
		return { ok: true, check: { ready, condition } };
	}
	const compiled = compileOutputPattern(ready.pattern, ready.ignoreCase);
	if (!compiled.ok) return compiled;
	const condition: WaitCondition = { kind: "pattern", pattern: compiled.compiled, sinceLastRead: false };
	return { ok: true, check: { ready, condition } };
}

function describeExpectation(ready: PresetReadySpec): string {
	if (ready.kind === "port") {
		return ready.port !== undefined ? `nothing listening on port ${ready.port}` : "no listening port";
	}
	return `no output matching ${formatPatternDisplay({ source: ready.pattern, ignoreCase: ready.ignoreCase })}`;
}

function describeReadyOutcome(entry: PaneEntry, ready: PresetReadySpec, result: PaneWaitResult): PresetReadyOutcome {
	const base = { blockId: entry.blockId, label: entry.label, outcome: result.outcome };
	switch (result.outcome) {
		case "port_ready": {
			const listening = result.ports.slice(0, MAX_LISTED_PORTS).map((p) => `${p.address}:${p.port}`);
			const detail =
				result.targetPort !== undefined ? `port ${result.targetPort} is listening` : `listening on ${listening.join(", ")}`;
			return { ...base, ok: true, detail };
		}
		case "pattern_matched": {
			const exit = result.exitedAfterMatch;
			const display = formatPatternDisplay({ source: result.pattern, ignoreCase: result.ignoreCase });
			const matched = `matched ${display}: ${quoted(result.matchedLine, MAX_MATCHED_LINE_CHARS)}`;
			return {
				...base,
				ok: exit === undefined || exit.exitCode === 0,
				detail: exit ? `${matched}; then exited with code ${exit.exitCode}` : matched,
			};
		}
		case "exited": {
			const error = result.error ? ` (${sanitizeSingleLine(result.error, MAX_EXIT_ERROR_CHARS)})` : "";
			return { ...base, ok: false, detail: `exited with code ${result.exitCode}${error} before it was ready` };
		}
		case "closed":
			return { ...base, ok: false, detail: "pane closed before it was ready" };
		case "timed_out":
			return { ...base, ok: false, detail: `not ready after ${ready.timeoutSeconds}s: ${describeExpectation(ready)}` };
		case "aborted":
			return { ...base, ok: false, detail: "check aborted; the pane stays open" };
		default:
			// Port and pattern waits settle on none of the status or error outcomes.
			return { ...base, ok: false, detail: `unexpected wait outcome ${result.outcome}` };
	}
}

function summarizeLaunch(
	preset: LayoutPreset,
	windowId: string,
	panes: readonly PaneEntry[],
	readyChecks: readonly PresetReadyOutcome[],
	warnings: readonly string[],
): string {
	const windowLabel = quoted(preset.windowLabel ?? preset.name, MAX_PRESET_WINDOW_LABEL_CHARS);
	const shownWindowId = sanitizeSingleLine(windowId, MAX_WINDOW_ID_CHARS);
	const lines = [
		`Launched layout preset ${quoted(preset.name)} in Rex window ${windowLabel} (${shownWindowId}) with ${plural(panes.length, "pane")}:`,
	];
	for (const pane of panes) {
		const check = readyChecks.find((candidate) => candidate.blockId === pane.blockId);
		const ref = formatPaneRef(sanitizeSingleLine(pane.label, MAX_PRESET_LABEL_CHARS), pane.blockId);
		let verdict = "";
		if (check) {
			// A pane that printed its ready line and then failed matched, but it did not become ready: it exited.
			const word = check.ok ? "ready" : check.outcome === "pattern_matched" ? "exited" : check.outcome;
			verdict = `: ${word} (${check.detail})`;
		}
		lines.push(`- ${ref}${verdict}`);
	}
	for (const warning of warnings) lines.push(`warning: ${warning}`);
	return lines.join("\n");
}

/**
 * Launches a preset: one atomic `session.new_window` call creates every pane, each is tracked as an
 * owned companion pane, and panes with a `ready` check are then awaited in parallel. The panes exist
 * and stay tracked whatever the checks find; a timeout, exit, close, or abort is reported in
 * `readyChecks` rather than failing the launch. Only a failure to create the window is an error.
 *
 * An aborted `signal` (the session ended or switched) before or while Rex creates the window tracks
 * nothing and returns `error: "aborted"`; the registry may already belong to another session by then.
 *
 * This runs the preset's commands. Presets come from the repository, so call it only for a preset the
 * user chose, never automatically or on a model's behalf.
 */
export async function launchLayoutPreset(
	deps: LaunchLayoutPresetDeps,
	preset: LayoutPreset,
	options: { readonly sessionId: string; readonly signal?: AbortSignal },
): Promise<LaunchLayoutPresetResult> {
	const timers = deps.timers ?? DEFAULT_TIMERS;
	const { rexLayout, leaves } = compilePresetLayout(
		preset,
		new Set(deps.registry.list().map((pane) => pane.label.toLowerCase())),
	);

	// A ready pattern is compiled before anything is created, so a broken one never leaves orphan panes.
	const checks: Array<ReadyCheck | undefined> = [];
	for (const leaf of leaves) {
		if (!leaf.spec.ready) {
			checks.push(undefined);
			continue;
		}
		const built = buildReadyCheck(leaf.spec.ready);
		if (!built.ok) {
			const reason = sanitizeSingleLine(built.error, MAX_ERROR_DISPLAY_CHARS);
			return {
				ok: false,
				error: `Preset ${quoted(preset.name)}: pane ${quoted(leaf.label)} ready pattern is invalid: ${reason}`,
			};
		}
		checks.push(built.check);
	}

	if (options.signal?.aborted) return { ok: false, error: "aborted" };
	const created = await deps.rex.createWindowLayout(
		options.sessionId,
		{ windowLabel: preset.windowLabel ?? preset.name, focus: preset.focus, layout: rexLayout },
		options.signal,
	);
	// Panes of a session that ended or switched while Rex worked would land in a registry that is no longer theirs.
	if (options.signal?.aborted) return { ok: false, error: "aborted" };
	if (!created.ok) {
		const reason = sanitizeSingleLine(created.error, MAX_ERROR_DISPLAY_CHARS);
		return { ok: false, error: `Failed to create the layout for preset ${quoted(preset.name)}: ${reason}` };
	}

	// Rex reports the new blocks in layout order, so block i belongs to pane i.
	const warnings: string[] = [];
	const tracked = Math.min(created.blockIds.length, leaves.length);
	if (created.blockIds.length !== leaves.length) {
		const reported = plural(created.blockIds.length, "pane block");
		warnings.push(
			`Rex reported ${reported} for the ${plural(leaves.length, "pane")} in the preset; only the first ${tracked} ${tracked === 1 ? "is" : "are"} tracked.`,
		);
	}
	const launched: Array<{ readonly pane: PaneEntry; readonly check: ReadyCheck | undefined }> = [];
	for (let i = 0; i < tracked; i++) {
		const { label, spec } = leaves[i]!;
		try {
			const pane = deps.registry.addOwned({
				blockId: created.blockIds[i]!,
				label,
				placement: "window",
				...(spec.command ? { command: spec.command } : {}),
				cwd: spec.cwd,
				wakeOnFail: spec.wakeOnFail,
				createdAt: timers.nowMs(),
			});
			launched.push({ pane, check: checks[i] });
		} catch (err) {
			// The registry refuses this OMP pane, which Rex never puts in a window it creates. Skipping it keeps
			// the window's other panes tracked, each with its own ready check.
			warnings.push(`pane ${quoted(label)} is not tracked: ${describeError(err)}`);
		}
	}
	deps.onRegistryChanged();

	const waitDeps: WaitPrimitiveDeps = {
		rex: deps.rex,
		subscribeBlockEvents: deps.subscribeBlockEvents ?? (() => () => {}),
		recordProbedStatus: deps.recordProbedStatus ?? (() => {}),
	};

	async function runReadyCheck(entry: PaneEntry, { ready, condition }: ReadyCheck): Promise<PresetReadyOutcome> {
		const release = deps.suppressBlockEvents?.(entry.blockId, suppressionOptions(entry, condition));
		let exitHandled = false;
		try {
			const result = await runWaitCondition(waitDeps, options.sessionId, entry, {
				condition,
				timeoutSeconds: ready.timeoutSeconds,
				timers,
				signal: options.signal,
			});
			exitHandled = waitHandledExit(result);
			applyWaitResult(deps, entry.blockId, result, timers.nowMs, { host: entry.host });
			return describeReadyOutcome(entry, ready, result);
		} finally {
			release?.({ exitHandled });
		}
	}

	const pendingChecks: Promise<PresetReadyOutcome>[] = [];
	for (const { pane, check } of launched) {
		if (check) pendingChecks.push(runReadyCheck(pane, check));
	}
	const readyChecks = await Promise.all(pendingChecks);

	// The checks recorded exits and listening ports on the registry without announcing them. Report the panes as
	// they now stand and refresh the status bar and saved state, unless the session ended: the registry is then
	// another session's.
	let panes = launched.map(({ pane }) => pane);
	if (!options.signal?.aborted) {
		const current = panes.map((pane) => deps.registry.get(pane.blockId, { host: pane.host }) ?? pane);
		if (current.some((pane, i) => pane !== panes[i])) deps.onRegistryChanged();
		panes = current;
	}

	return {
		ok: true,
		presetName: preset.name,
		windowId: created.windowId,
		panes,
		readyChecks,
		warnings,
		summary: summarizeLaunch(preset, created.windowId, panes, readyChecks, warnings),
	};
}

function isRelativeSubpath(rel: string): boolean {
	return (
		rel.length > 0 &&
		rel !== ".." &&
		!rel.startsWith(`..${path.sep}`) &&
		!rel.startsWith("../") &&
		!path.isAbsolute(rel)
	);
}

function formatPreviewCwd(paneCwd: string, projectCwd: string | undefined): string | undefined {
	if (projectCwd === undefined || projectCwd.length === 0) return undefined;
	const resolvedProject = path.resolve(projectCwd);
	const resolvedPane = path.resolve(resolvedProject, paneCwd);
	if (resolvedPane === resolvedProject) return undefined;
	const rel = path.relative(resolvedProject, resolvedPane);
	const display = isRelativeSubpath(rel) ? rel.split(path.sep).join("/") : resolvedPane;
	const safe = sanitizeSingleLine(display, MAX_PREVIEW_CWD_CHARS);
	return safe.length > 0 ? safe : undefined;
}

function formatPreviewReady(ready: PresetReadySpec): string {
	if (ready.kind === "port") {
		return ready.port !== undefined ? `ready :${ready.port}` : "ready :port";
	}
	return `ready ${formatPatternDisplay({ source: ready.pattern, ignoreCase: ready.ignoreCase })}`;
}

function formatPreviewPaneLine(pane: LayoutPresetPaneSpec, projectCwd: string | undefined): string {
	const label = sanitizeSingleLine(pane.label, MAX_PRESET_LABEL_CHARS) || "pane";
	const parts: string[] = [label];
	if (pane.command && pane.command.length > 0) {
		const cmdText = sanitizeSingleLine(pane.command.join(" "), MAX_PREVIEW_CMD_CHARS);
		if (cmdText.length > 0) parts.push(`[${cmdText}]`);
	}
	const cwdText = formatPreviewCwd(pane.cwd, projectCwd);
	if (cwdText !== undefined) parts.push(`(${cwdText})`);
	if (pane.ready) parts.push(formatPreviewReady(pane.ready));
	if (pane.wakeOnFail) parts.push("wake");
	return parts.join("  ");
}

function appendLayoutPreviewLines(
	node: LayoutPresetNode,
	prefix: string,
	connector: string,
	childPrefix: string,
	projectCwd: string | undefined,
	out: string[],
): void {
	if (node.kind === "pane") {
		out.push(`${prefix}${connector}${formatPreviewPaneLine(node.pane, projectCwd)}`);
		return;
	}
	const dir = node.direction === "vertical" ? "vertical" : "horizontal";
	const boundedRatio = Number.isFinite(node.ratio) ? Math.min(1, Math.max(0, node.ratio)) : DEFAULT_SPLIT_RATIO;
	const beforePct = Math.round(boundedRatio * 100);
	const afterPct = 100 - beforePct;
	out.push(`${prefix}${connector}split ${dir} (${beforePct}% / ${afterPct}%)`);
	const nextPrefix = `${prefix}${childPrefix}`;
	appendLayoutPreviewLines(node.before, nextPrefix, "├─ ", "│  ", projectCwd, out);
	appendLayoutPreviewLines(node.after, nextPrefix, "└─ ", "   ", projectCwd, out);
}

/**
 * Renders a `LayoutPresetNode` as an indented ASCII split-tree preview.
 * Untrusted labels, commands, paths, and ready patterns are sanitized to single lines.
 */
export function formatLayoutTreePreview(layout: LayoutPresetNode, projectCwd?: string): string[] {
	const lines: string[] = [];
	appendLayoutPreviewLines(layout, "", "", "", projectCwd, lines);
	return lines;
}

export type SerializedLayoutPresetPane = {
	readonly label: string;
	readonly cwd?: string;
	readonly command?: readonly string[];
	readonly shell?: PresetShellMode;
	readonly keepOpen?: boolean;
	readonly wakeOnFail?: boolean;
	readonly ready?:
		| { readonly port: number; readonly timeoutSeconds?: number }
		| { readonly pattern: string; readonly ignoreCase?: boolean; readonly timeoutSeconds?: number };
};

export type SerializedLayoutPresetNode =
	| { readonly pane: SerializedLayoutPresetPane }
	| {
			readonly split: {
				readonly direction: RexLayoutDirection;
				readonly ratio: number;
				readonly before: SerializedLayoutPresetNode;
				readonly after: SerializedLayoutPresetNode;
			};
	  };

export type SerializedLayoutPreset = {
	readonly description?: string;
	readonly windowLabel?: string;
	readonly focus?: boolean;
	readonly layout: SerializedLayoutPresetNode;
};

export interface SnapshotWindowLayoutOptions {
	readonly projectCwd: string;
	readonly description?: string;
	readonly cwdsByBlockId?: ReadonlyMap<string, string>;
}

export type SnapshotWindowLayoutResult =
	| {
			readonly ok: true;
			readonly preset: SerializedLayoutPreset;
			readonly parsed: LayoutPreset;
			readonly paneCount: number;
			readonly warnings: readonly string[];
	  }
	| { readonly ok: false; readonly error: string };

type PrunedWindowNode =
	| { readonly kind: "block"; readonly block: RexBlockInfo }
	| {
			readonly kind: "split";
			readonly direction: RexLayoutDirection;
			readonly ratio: number;
			readonly before: PrunedWindowNode;
			readonly after: PrunedWindowNode;
	  };

interface PruneState {
	skippedNonTerminal: number;
}

interface SerializeState {
	paneCount: number;
	readonly takenLabels: Set<string>;
	readonly resolvedProjectCwd: string;
	readonly cwdsByBlockId?: ReadonlyMap<string, string>;
}

function normalizeSplitRatio(ratio: number): number {
	if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
	const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
	return Math.round(clamped * 100) / 100;
}

function pruneWindowLayoutNode(
	node: RexSessionWindowLayoutNode,
	blocksById: ReadonlyMap<string, RexBlockInfo>,
	state: PruneState,
	rawDepth: number,
): PrunedWindowNode | null {
	if (rawDepth > MAX_SNAPSHOT_RAW_DEPTH) {
		throw new PresetError(`Window layout exceeds maximum inspection depth of ${MAX_SNAPSHOT_RAW_DEPTH}.`);
	}
	if (node.kind === "block") {
		const info = blocksById.get(node.blockId);
		if (!info || info.creatorName !== REX_TERMINAL_CREATOR) {
			state.skippedNonTerminal++;
			return null;
		}
		return { kind: "block", block: info };
	}
	const before = pruneWindowLayoutNode(node.before, blocksById, state, rawDepth + 1);
	const after = pruneWindowLayoutNode(node.after, blocksById, state, rawDepth + 1);
	if (!before && !after) return null;
	if (!before) return after;
	if (!after) return before;
	return {
		kind: "split",
		direction: node.direction,
		ratio: normalizeSplitRatio(node.ratio),
		before,
		after,
	};
}

function uniquePresetLabel(base: string, taken: Set<string>): string {
	let label = base;
	for (let n = 2; taken.has(label.toLowerCase()); n++) {
		const suffix = `-${n}`;
		const prefix = stripUnpairedSurrogates(base.slice(0, MAX_PRESET_LABEL_CHARS - suffix.length));
		label = `${prefix}${suffix}`;
	}
	taken.add(label.toLowerCase());
	return label;
}

function normalizeSnapshotCwd(rawCwd: string | undefined, resolvedProjectCwd: string): string | undefined {
	if (rawCwd === undefined || rawCwd.length === 0) return undefined;
	if (rawCwd.length > MAX_TERMINAL_PWD_CHARS || CONTROL_CHARS_RE.test(rawCwd)) return undefined;
	const resolvedCwd = path.resolve(resolvedProjectCwd, rawCwd);
	if (resolvedCwd.length > MAX_TERMINAL_PWD_CHARS || CONTROL_CHARS_RE.test(resolvedCwd)) return undefined;
	if (resolvedCwd === resolvedProjectCwd) return undefined;
	const rel = path.relative(resolvedProjectCwd, resolvedCwd);
	if (isRelativeSubpath(rel)) {
		const posixRel = rel.split(path.sep).join("/");
		if (posixRel.length <= MAX_TERMINAL_PWD_CHARS && !CONTROL_CHARS_RE.test(posixRel)) {
			return posixRel;
		}
		return undefined;
	}
	return resolvedCwd;
}

function collectValidatedPrunedIds(
	node: PrunedWindowNode,
	depth: number,
	out: string[],
): string | undefined {
	if (depth > MAX_LAYOUT_DEPTH) {
		return `Layout is nested deeper than ${MAX_LAYOUT_DEPTH} levels.`;
	}
	if (node.kind === "block") {
		if (out.length >= MAX_PRESET_PANES) {
			return `Layout has more than ${MAX_PRESET_PANES} panes.`;
		}
		out.push(node.block.blockId);
		return undefined;
	}
	return (
		collectValidatedPrunedIds(node.before, depth + 1, out) ??
		collectValidatedPrunedIds(node.after, depth + 1, out)
	);
}

/**
 * Validates and prunes a window's tiled layout before probing pane processes, returning at most
 * `MAX_PRESET_PANES` terminal block IDs so callers never fan out unbounded probes on invalid layouts.
 */
export function collectSnapshotTerminalBlockIds(
	windowView: RexSessionWindowView,
): { readonly ok: true; readonly blockIds: readonly string[] } | { readonly ok: false; readonly error: string } {
	if (!windowView.tiledLayout) {
		return { ok: false, error: "Current Rex window has no tiled layout to snapshot." };
	}
	const blocksById = new Map<string, RexBlockInfo>();
	for (const block of windowView.blocks) {
		if (!blocksById.has(block.blockId)) blocksById.set(block.blockId, block);
	}
	let pruned: PrunedWindowNode | null;
	try {
		pruned = pruneWindowLayoutNode(windowView.tiledLayout, blocksById, { skippedNonTerminal: 0 }, 1);
	} catch (err) {
		if (err instanceof PresetError) return { ok: false, error: err.message };
		throw err;
	}
	if (!pruned) {
		return { ok: false, error: "Current Rex window has no terminal panes to snapshot." };
	}
	const blockIds: string[] = [];
	const limitError = collectValidatedPrunedIds(pruned, 1, blockIds);
	if (limitError) return { ok: false, error: limitError };
	return { ok: true, blockIds };
}

function serializePrunedWindowNode(
	node: PrunedWindowNode,
	depth: number,
	state: SerializeState,
): SerializedLayoutPresetNode {
	if (depth > MAX_LAYOUT_DEPTH) {
		throw new PresetError(`Layout is nested deeper than ${MAX_LAYOUT_DEPTH} levels.`);
	}
	if (node.kind === "block") {
		if (state.paneCount >= MAX_PRESET_PANES) {
			throw new PresetError(`Layout has more than ${MAX_PRESET_PANES} panes.`);
		}
		state.paneCount++;
		const baseLabel = sanitizeSingleLine(node.block.label, MAX_PRESET_LABEL_CHARS) || "pane";
		const label = uniquePresetLabel(baseLabel, state.takenLabels);
		const cwd = normalizeSnapshotCwd(state.cwdsByBlockId?.get(node.block.blockId), state.resolvedProjectCwd);
		return {
			pane: {
				label,
				...(cwd !== undefined ? { cwd } : {}),
			},
		};
	}
	const before = serializePrunedWindowNode(node.before, depth + 1, state);
	const after = serializePrunedWindowNode(node.after, depth + 1, state);
	return {
		split: {
			direction: node.direction,
			ratio: node.ratio,
			before,
			after,
		},
	};
}

/**
 * Snapshots a live Rex window's tiled layout into a portable preset validated against
 * `parseProjectPresets`. Non-terminal blocks are pruned cleanly with warnings; `command` is never recorded.
 */
export function snapshotWindowToLayoutPreset(
	windowView: RexSessionWindowView,
	options: SnapshotWindowLayoutOptions,
): SnapshotWindowLayoutResult {
	if (!windowView.tiledLayout) {
		return { ok: false, error: "The window has no tiled layout to save." };
	}

	const blocksById = new Map<string, RexBlockInfo>();
	for (const block of windowView.blocks) {
		blocksById.set(block.blockId, block);
	}

	const pruneState: PruneState = { skippedNonTerminal: 0 };
	let pruned: PrunedWindowNode | null;
	try {
		pruned = pruneWindowLayoutNode(windowView.tiledLayout, blocksById, pruneState, 1);
	} catch (err) {
		if (err instanceof PresetError) return { ok: false, error: err.message };
		throw err;
	}

	if (!pruned) {
		const skippedNote =
			pruneState.skippedNonTerminal > 0
				? ` (skipped ${plural(pruneState.skippedNonTerminal, "non-terminal block")})`
				: "";
		return { ok: false, error: `The window has no terminal panes to save${skippedNote}.` };
	}

	const resolvedProjectCwd = path.resolve(options.projectCwd);
	const serializeState: SerializeState = {
		paneCount: 0,
		takenLabels: new Set(),
		resolvedProjectCwd,
		cwdsByBlockId: options.cwdsByBlockId,
	};

	let layout: SerializedLayoutPresetNode;
	try {
		layout = serializePrunedWindowNode(pruned, 1, serializeState);
	} catch (err) {
		if (err instanceof PresetError) return { ok: false, error: err.message };
		throw err;
	}

	const sanitizedDescription =
		options.description !== undefined ? sanitizeSingleLine(options.description, MAX_PRESET_DESC_CHARS) : "";
	const description = sanitizedDescription.length > 0 ? sanitizedDescription : undefined;

	const sanitizedWindowLabel = sanitizeSingleLine(windowView.label, MAX_PRESET_WINDOW_LABEL_CHARS);
	const windowLabel =
		sanitizedWindowLabel.length > 0 && !AUTO_WINDOW_LABEL_RE.test(sanitizedWindowLabel)
			? sanitizedWindowLabel
			: undefined;

	const preset: SerializedLayoutPreset = {
		...(description !== undefined ? { description } : {}),
		...(windowLabel !== undefined ? { windowLabel } : {}),
		layout,
	};

	const validated = parseProjectPresets(
		{ version: 1, presets: { snapshot: preset } },
		resolvedProjectCwd,
		resolveProjectPresetsPath(resolvedProjectCwd),
	);
	if (!validated.ok) {
		return { ok: false, error: validated.error };
	}

	const parsed = validated.presets[0]!;
	const warnings: string[] = [];
	if (pruneState.skippedNonTerminal > 0) {
		warnings.push(`Skipped ${plural(pruneState.skippedNonTerminal, "non-terminal block")}.`);
	}

	return {
		ok: true,
		preset,
		parsed,
		paneCount: parsed.paneCount,
		warnings,
	};
}

export interface SaveProjectPresetOptions {
	readonly force?: boolean;
}

export type SaveProjectPresetResult =
	| {
			readonly ok: true;
			readonly path: string;
			readonly overwritten: boolean;
			readonly presetCount: number;
	  }
	| {
			readonly ok: false;
			readonly path: string;
			readonly error: string;
	  };

interface FileIdentity {
	readonly dev: number;
	readonly ino: number;
}

interface ExistingFileSnapshot extends FileIdentity {
	readonly size: number;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
	readonly mode: number;
}

interface PinnedPresetsDir {
	readonly fd: number;
	readonly identity: FileIdentity;
}

const PRESETS_LOCK_FILENAME = ".omp-rex.json.lock";
const PRESETS_LOCK_BUSY_ERROR = "Another layout preset save is already in progress; retry once it completes.";
const PRESETS_CONCURRENT_MODIFY_ERROR =
	"The presets file changed while saving; re-run `/rex layout save` to avoid losing updates.";
const PRESETS_DIR_CHANGED_ERROR = "The .omp directory changed during save; refusing to write.";
const PRESETS_TMP_CHANGED_ERROR = "The temporary presets file changed during save; refusing to commit.";

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

function pinPresetsDir(
	projectCwd: string,
	dirPath: string,
): { readonly ok: true; readonly dir: PinnedPresetsDir } | { readonly ok: false; readonly error: string } {
	let needsCreate = false;
	try {
		const stat = fs.lstatSync(dirPath);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			return { ok: false, error: PRESETS_DIR_SYMLINK_ERROR };
		}
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ENOENT") {
			needsCreate = true;
		} else {
			return { ok: false, error: `Failed to inspect .omp directory: ${describeError(err)}` };
		}
	}
	if (needsCreate) {
		try {
			fs.mkdirSync(dirPath, { mode: 0o755 });
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "EEXIST") {
				return { ok: false, error: `Failed to create .omp directory: ${describeError(err)}` };
			}
		}
	}

	const dirFlags =
		fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
	let fd: number;
	try {
		fd = fs.openSync(dirPath, dirFlags);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ELOOP" || code === "ENOTDIR") {
			return { ok: false, error: PRESETS_DIR_SYMLINK_ERROR };
		}
		return { ok: false, error: `Failed to open .omp directory: ${describeError(err)}` };
	}

	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isDirectory()) {
			fs.closeSync(fd);
			return { ok: false, error: PRESETS_DIR_SYMLINK_ERROR };
		}
		const realProject = fs.realpathSync(projectCwd);
		const realDir = fs.realpathSync(dirPath);
		if (realDir !== path.join(realProject, ".omp")) {
			fs.closeSync(fd);
			return { ok: false, error: PRESETS_DIR_SYMLINK_ERROR };
		}
		const lstatAfter = fs.lstatSync(dirPath);
		if (
			lstatAfter.isSymbolicLink() ||
			!lstatAfter.isDirectory() ||
			!sameIdentity(lstatAfter, stat)
		) {
			fs.closeSync(fd);
			return { ok: false, error: PRESETS_DIR_CHANGED_ERROR };
		}
		return { ok: true, dir: { fd, identity: { dev: stat.dev, ino: stat.ino } } };
	} catch (err) {
		try {
			fs.closeSync(fd);
		} catch {
			// Ignore close error.
		}
		return { ok: false, error: `Failed to verify .omp directory: ${describeError(err)}` };
	}
}

function verifyPinnedDirUnchanged(dirPath: string, pinned: PinnedPresetsDir): string | undefined {
	try {
		const current = fs.lstatSync(dirPath);
		if (current.isSymbolicLink() || !current.isDirectory()) {
			return PRESETS_DIR_SYMLINK_ERROR;
		}
		if (!sameIdentity(current, pinned.identity)) {
			return PRESETS_DIR_CHANGED_ERROR;
		}
		return undefined;
	} catch (err) {
		return `Failed to verify .omp directory: ${describeError(err)}`;
	}
}

function acquirePresetsLock(
	dirPath: string,
	pinned: PinnedPresetsDir,
): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly error: string } {
	const dirErr = verifyPinnedDirUnchanged(dirPath, pinned);
	if (dirErr) return { ok: false, error: dirErr };

	const lockPath = path.join(dirPath, PRESETS_LOCK_FILENAME);
	const lockFlags =
		fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
	let lockFd: number;
	try {
		lockFd = fs.openSync(lockPath, lockFlags, 0o600);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "EEXIST") return { ok: false, error: PRESETS_LOCK_BUSY_ERROR };
		if (code === "ELOOP") return { ok: false, error: PRESETS_SYMLINK_ERROR };
		return { ok: false, error: `Failed to acquire presets lock: ${describeError(err)}` };
	}

	let lockIdentity: FileIdentity | null = null;
	const releaseLock = (allowUnidentified = false): void => {
		if (!lockIdentity && !allowUnidentified) return;
		if (verifyPinnedDirUnchanged(dirPath, pinned) !== undefined) return;
		try {
			const st = fs.lstatSync(lockPath);
			if (st.isSymbolicLink() || !st.isFile()) return;
			if (lockIdentity && !sameIdentity(st, lockIdentity)) return;
			fs.unlinkSync(lockPath);
		} catch {
			// Best-effort cleanup of our own lock file only.
		}
	};

	let initError: unknown;
	let closed = false;
	try {
		const stat = fs.fstatSync(lockFd);
		lockIdentity = { dev: stat.dev, ino: stat.ino };
		fs.writeSync(lockFd, `${process.pid}\n`);
		fs.closeSync(lockFd);
		closed = true;
	} catch (err) {
		initError = err;
	} finally {
		if (!closed) {
			try {
				fs.closeSync(lockFd);
			} catch {
				// Preserve primary initialization error.
			}
		}
	}

	if (initError !== undefined) {
		// We created lockPath exclusively with O_CREAT|O_EXCL; if fstatSync failed before capturing
		// lockIdentity, allow safe cleanup inside the still-verified pinned directory.
		releaseLock(true);
		return { ok: false, error: `Failed to initialize presets lock: ${describeError(initError)}` };
	}

	const afterErr = verifyPinnedDirUnchanged(dirPath, pinned);
	if (afterErr) {
		releaseLock();
		return { ok: false, error: afterErr };
	}

	return {
		ok: true,
		release: releaseLock,
	};
}

function readExistingRawPresetsForSave(
	filePath: string,
):
	| {
			readonly ok: true;
			readonly presets: Record<string, unknown>;
			readonly snapshot: ExistingFileSnapshot | null;
	  }
	| { readonly ok: false; readonly error: string } {
	const out: Record<string, unknown> = Object.create(null);

	try {
		const file = fs.lstatSync(filePath);
		if (file.isSymbolicLink()) return { ok: false, error: PRESETS_SYMLINK_ERROR };
		if (!file.isFile()) return { ok: false, error: PRESETS_NOT_FILE_ERROR };
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ENOENT") return { ok: true, presets: out, snapshot: null };
		return { ok: false, error: `Failed to read the presets file: ${describeError(err)}` };
	}

	let fd: number;
	try {
		const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(filePath, flags);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ELOOP") return { ok: false, error: PRESETS_SYMLINK_ERROR };
		if (code === "ENOENT") return { ok: true, presets: out, snapshot: null };
		return { ok: false, error: `Failed to read the presets file: ${describeError(err)}` };
	}

	let existingText: string;
	let snapshot: ExistingFileSnapshot;
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return { ok: false, error: PRESETS_NOT_FILE_ERROR };
		if (stat.size > MAX_PRESETS_FILE_BYTES) return { ok: false, error: PRESETS_TOO_LARGE_ERROR };
		snapshot = {
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs,
			mode: stat.mode & 0o777,
		};
		const buf = Buffer.allocUnsafe(MAX_PRESETS_FILE_BYTES + 1);
		let total = 0;
		while (total <= MAX_PRESETS_FILE_BYTES) {
			const read = fs.readSync(fd, buf, total, buf.length - total, null);
			if (read === 0) break;
			total += read;
		}
		if (total > MAX_PRESETS_FILE_BYTES) return { ok: false, error: PRESETS_TOO_LARGE_ERROR };
		existingText = buf.toString("utf8", 0, total);
	} catch (err) {
		return { ok: false, error: `Failed to read the presets file: ${describeError(err)}` };
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// Never escape saveProjectPreset's non-throwing result contract.
		}
	}

	let rawDoc: unknown;
	try {
		rawDoc = JSON.parse(existingText);
	} catch (err) {
		return { ok: false, error: `Invalid JSON in existing presets file: ${describeError(err)}` };
	}
	if (!isPlainObject(rawDoc)) {
		return { ok: false, error: "Expected a JSON object at the top level of the existing presets file." };
	}
	if (rawDoc.version !== 1) {
		return { ok: false, error: 'Existing presets file must have "version": 1.' };
	}
	const unknownTop = Object.keys(rawDoc).find((key) => !TOP_LEVEL_KEYS.includes(key));
	if (unknownTop !== undefined) {
		return {
			ok: false,
			error: `Unknown field ${quoted(unknownTop)} in existing presets file (allowed: ${TOP_LEVEL_KEYS.join(", ")}).`,
		};
	}
	if (!isPlainObject(rawDoc.presets)) {
		return { ok: false, error: 'Existing presets file "presets" must be an object.' };
	}
	for (const [k, v] of Object.entries(rawDoc.presets)) {
		out[k] = v;
	}
	return { ok: true, presets: out, snapshot };
}

function writePresetsAtomically(
	dirPath: string,
	pinned: PinnedPresetsDir,
	filePath: string,
	serialized: string,
	existingSnapshot: ExistingFileSnapshot | null,
): string | undefined {
	const beforeCreateErr = verifyPinnedDirUnchanged(dirPath, pinned);
	if (beforeCreateErr) return beforeCreateErr;

	const nonce = crypto.randomBytes(6).toString("hex");
	const tmpPath = path.join(dirPath, `.omp-rex.json.tmp.${process.pid}.${nonce}`);
	const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

	// Always create the temp file privately (0600) so contents are never exposed during write.
	let fd: number;
	try {
		fd = fs.openSync(tmpPath, openFlags, 0o600);
	} catch (err) {
		return `Failed to create temporary presets file: ${describeError(err)}`;
	}

	let tmpIdentity: FileIdentity | null = null;
	let committed = false;
	try {
		const buf = Buffer.from(serialized, "utf8");
		try {
			const tmpStat = fs.fstatSync(fd);
			tmpIdentity = { dev: tmpStat.dev, ino: tmpStat.ino };
			let written = 0;
			while (written < buf.length) {
				written += fs.writeSync(fd, buf, written, buf.length - written);
			}
			// Preserve an existing file's restrictive permissions (never widening beyond 0644 or private 0600).
			if (existingSnapshot !== null) {
				const targetMode = existingSnapshot.mode & 0o644;
				if (targetMode !== 0o600) {
					fs.fchmodSync(fd, targetMode);
				}
			}
			fs.fsyncSync(fd);
		} finally {
			try {
				fs.closeSync(fd);
			} catch {
				// Never mask write errors or escape non-throwing contract.
			}
		}

		const dirErr = verifyPinnedDirUnchanged(dirPath, pinned);
		if (dirErr) return dirErr;

		const tmpCheck = fs.lstatSync(tmpPath);
		if (tmpCheck.isSymbolicLink() || !tmpCheck.isFile() || !tmpIdentity || !sameIdentity(tmpCheck, tmpIdentity)) {
			return PRESETS_TMP_CHANGED_ERROR;
		}

		try {
			const targetStat = fs.lstatSync(filePath);
			if (targetStat.isSymbolicLink()) return PRESETS_SYMLINK_ERROR;
			if (!targetStat.isFile()) return PRESETS_NOT_FILE_ERROR;
			if (
				existingSnapshot === null ||
				!sameIdentity(targetStat, existingSnapshot) ||
				targetStat.size !== existingSnapshot.size ||
				targetStat.mtimeMs !== existingSnapshot.mtimeMs ||
				targetStat.ctimeMs !== existingSnapshot.ctimeMs ||
				(targetStat.mode & 0o777) !== existingSnapshot.mode
			) {
				return PRESETS_CONCURRENT_MODIFY_ERROR;
			}
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code === "ENOENT") {
				if (existingSnapshot !== null) return PRESETS_CONCURRENT_MODIFY_ERROR;
			} else {
				return `Failed to inspect target presets file: ${describeError(err)}`;
			}
		}

		fs.renameSync(tmpPath, filePath);
		committed = true;
		return undefined;
	} catch (err) {
		return `Failed to write presets file: ${describeError(err)}`;
	} finally {
		if (!committed && tmpIdentity !== null && verifyPinnedDirUnchanged(dirPath, pinned) === undefined) {
			try {
				const st = fs.lstatSync(tmpPath);
				if (!st.isSymbolicLink() && st.isFile() && sameIdentity(st, tmpIdentity)) {
					fs.unlinkSync(tmpPath);
				}
			} catch {
				// Best-effort cleanup of our own uncommitted temp file only.
			}
		}
	}
}

/**
 * Validates and atomically saves `preset` under `name` in `<projectCwd>/.omp/omp-rex.json`.
 * Preserves sibling raw presets verbatim, serializes concurrent saves with an exclusive lock,
 * pins `.omp` against symlink substitution, preserves private permissions, and requires
 * `options.force` to overwrite an existing preset name.
 */
export function saveProjectPreset(
	projectCwd: string,
	name: string,
	preset: SerializedLayoutPreset,
	options?: SaveProjectPresetOptions,
): SaveProjectPresetResult {
	const filePath = resolveProjectPresetsPath(projectCwd);
	const fail = (error: string): SaveProjectPresetResult => ({ ok: false, path: filePath, error });

	const nameError = presetNameProblem(name);
	if (nameError) {
		return fail(`Preset name ${quoted(name)} is invalid: ${nameError}.`);
	}

	const dirPath = path.dirname(filePath);
	const pinnedRes = pinPresetsDir(projectCwd, dirPath);
	if (!pinnedRes.ok) return fail(pinnedRes.error);
	const pinned = pinnedRes.dir;

	try {
		const lock = acquirePresetsLock(dirPath, pinned);
		if (!lock.ok) return fail(lock.error);
		try {
			const existing = readExistingRawPresetsForSave(filePath);
			if (!existing.ok) return fail(existing.error);

			const nextPresets = existing.presets;
			const overwritten = Object.prototype.hasOwnProperty.call(nextPresets, name);
			if (overwritten && !options?.force) {
				return fail(`Preset ${quoted(name)} already exists. Re-run with --force to overwrite it.`);
			}

			nextPresets[name] = preset;
			const presetCount = Object.keys(nextPresets).length;
			if (presetCount > MAX_LAYOUT_PRESETS) {
				return fail(`Too many presets (${presetCount}); the maximum is ${MAX_LAYOUT_PRESETS}.`);
			}

			const nextDoc = { version: 1, presets: nextPresets };
			const validated = parseProjectPresets(nextDoc, projectCwd, filePath);
			if (!validated.ok) return fail(validated.error);

			const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`;
			const byteLength = Buffer.byteLength(serialized, "utf8");
			if (byteLength > MAX_PRESETS_FILE_BYTES) {
				return fail(
					`The presets file exceeds ${MAX_PRESETS_FILE_BYTES / 1024} KiB (${byteLength} bytes).`,
				);
			}

			const writeError = writePresetsAtomically(dirPath, pinned, filePath, serialized, existing.snapshot);
			if (writeError) return fail(writeError);

			return {
				ok: true,
				path: filePath,
				overwritten,
				presetCount,
			};
		} finally {
			lock.release();
		}
	} finally {
		try {
			fs.closeSync(pinned.fd);
		} catch {
			// Ignore close error.
		}
	}
}
