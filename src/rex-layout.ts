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
	type RexClient,
	type RexLayoutDirection,
	type RexLayoutNode,
	type RexLayoutSide,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";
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
	if (name.toLowerCase() === "list") return '"list" is reserved for /rex layout list';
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
