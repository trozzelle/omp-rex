import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PANE_SPAWN_PLACEMENTS = [
	"split-right",
	"split-below",
	"split-left",
	"split-above",
	"window",
	"float",
] as const;

export type PaneSpawnPlacement = (typeof PANE_SPAWN_PLACEMENTS)[number];

export const AUTO_RENAME_MODES = ["block", "session", "off"] as const;
export type AutoRenameMode = (typeof AUTO_RENAME_MODES)[number];
export const MAX_CAPTURE_LINES = 2000;
export const AMBIENT_RADAR_MODES = ["off", "session", "server"] as const;
export type AmbientRadarMode = (typeof AMBIENT_RADAR_MODES)[number];
export const PANE_WIDGET_MODES = ["auto", "always", "off"] as const;
export type PaneWidgetMode = (typeof PANE_WIDGET_MODES)[number];
export const MIN_AMBIENT_RADAR_INTERVAL_MS = 10_000;
export const MAX_AMBIENT_RADAR_INTERVAL_MS = 300_000;

export interface OmpRexShortcutsConfig {
	readonly focus: string | false;
	readonly blocked: string | false;
	readonly widget: string | false;
}

export const DEFAULT_SHORTCUTS: OmpRexShortcutsConfig = {
	focus: "ctrl+alt+r",
	blocked: "ctrl+alt+b",
	widget: "ctrl+alt+w",
};

const VALID_PLACEMENTS: ReadonlySet<string> = new Set(PANE_SPAWN_PLACEMENTS);
const VALID_AUTO_RENAME_MODES: ReadonlySet<string> = new Set(AUTO_RENAME_MODES);
const VALID_AMBIENT_RADAR_MODES: ReadonlySet<string> = new Set(AMBIENT_RADAR_MODES);
const VALID_PANE_WIDGET_MODES: ReadonlySet<string> = new Set(PANE_WIDGET_MODES);
const SHORTCUT_MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;
const SHORTCUT_KEY_RE = /^(?:(?:ctrl|alt|shift|super)\+)+[a-z0-9]$/i;

export interface OmpRexConfig {
	readonly sessionContext: boolean;
	readonly closeOwnedOnExit: boolean;
	readonly defaultPlacement: PaneSpawnPlacement;
	readonly captureMaxLines: number;
	readonly wakeCooldownMs: number;
	readonly autoRename: AutoRenameMode;
	readonly statusBar: boolean;
	readonly paneWidget: PaneWidgetMode;
	readonly ambientRadar: AmbientRadarMode;
	readonly ambientRadarIntervalMs: number;
	readonly shortcuts: OmpRexShortcutsConfig;
}

export const DEFAULT_CONFIG: OmpRexConfig = {
	sessionContext: true,
	closeOwnedOnExit: false,
	defaultPlacement: "split-right",
	captureMaxLines: 200,
	wakeCooldownMs: 3000,
	autoRename: "block",
	statusBar: true,
	paneWidget: "auto",
	ambientRadar: "off",
	ambientRadarIntervalMs: 30_000,
	shortcuts: { ...DEFAULT_SHORTCUTS },
};

export function isValidPaneSpawnPlacement(value: unknown): value is PaneSpawnPlacement {
	return typeof value === "string" && VALID_PLACEMENTS.has(value);
}

export function isValidAutoRenameMode(value: unknown): value is AutoRenameMode {
	return typeof value === "string" && VALID_AUTO_RENAME_MODES.has(value);
}

export function isValidAmbientRadarMode(value: unknown): value is AmbientRadarMode {
	return typeof value === "string" && VALID_AMBIENT_RADAR_MODES.has(value);
}

export function isValidPaneWidgetMode(value: unknown): value is PaneWidgetMode {
	return typeof value === "string" && VALID_PANE_WIDGET_MODES.has(value);
}

function canonicalizeShortcutKey(value: string): string {
	const parts = value.toLowerCase().split("+");
	const key = parts[parts.length - 1]!;
	const mods = new Set(parts.slice(0, -1));
	const ordered = SHORTCUT_MODIFIER_ORDER.filter((m) => mods.has(m));
	return [...ordered, key].join("+");
}

/** Validate an OMP modifier+key shortcut string (modifiers: ctrl, alt, shift, super) without duplicate modifiers. */
export function isValidShortcutKey(value: unknown): value is string {
	if (typeof value !== "string" || !SHORTCUT_KEY_RE.test(value)) {
		return false;
	}
	const modifiers = value.toLowerCase().split("+").slice(0, -1);
	return new Set(modifiers).size === modifiers.length;
}

function cloneDefaultConfig(): OmpRexConfig {
	return {
		...DEFAULT_CONFIG,
		shortcuts: { ...DEFAULT_SHORTCUTS },
	};
}

function parseShortcutEntry(
	raw: unknown,
	field: keyof OmpRexShortcutsConfig,
	defaultValue: string | false,
	warnings: string[],
): string | false {
	if (raw === undefined) {
		return defaultValue;
	}
	if (raw === false) {
		return false;
	}
	if (typeof raw === "string" && raw.toLowerCase() === "off") {
		return false;
	}
	if (isValidShortcutKey(raw)) {
		return canonicalizeShortcutKey(raw);
	}
	warnings.push(
		`invalid shortcuts.${field} ${JSON.stringify(raw)} (expected modifier+key using ctrl/alt/shift/super like ${JSON.stringify(defaultValue)}, "off", or false)`,
	);
	return defaultValue;
}

export function resolveConfigPath(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	const rawAgentDir = env.PI_CODING_AGENT_DIR?.trim();
	const agentDir =
		rawAgentDir && rawAgentDir.length > 0 ? rawAgentDir : path.join(homeDir, ".omp", "agent");
	return path.join(agentDir, "omp-rex", "config.json");
}

export function clampInt(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function loadConfig(configPath?: string): { config: OmpRexConfig; warning?: string } {
	const target = configPath ?? resolveConfigPath();

	let rawText: string;
	try {
		rawText = fs.readFileSync(target, "utf8");
	} catch (err) {
		const code =
			typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
				? err.code
				: undefined;
		if (code === "ENOENT") {
			return { config: cloneDefaultConfig() };
		}
		return {
			config: cloneDefaultConfig(),
			warning: `Failed to read config ${target}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		return {
			config: cloneDefaultConfig(),
			warning: `Invalid JSON in ${target}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {
			config: cloneDefaultConfig(),
			warning: `Config in ${target} must be a JSON object`,
		};
	}

	const obj = parsed as Record<string, unknown>;
	const warnings: string[] = [];

	const deprecatedFields: string[] = [];
	if (obj.resumeMode !== undefined) deprecatedFields.push("resumeMode");
	if (obj.allowEnvVars !== undefined) deprecatedFields.push("allowEnvVars");
	if (deprecatedFields.length > 0) {
		warnings.push(
			`${deprecatedFields.join("/")} ${deprecatedFields.length === 1 ? "is" : "are"} no longer used; omp >= 19.3.0 manages Program Resume natively`,
		);
	}

	let sessionContext = DEFAULT_CONFIG.sessionContext;
	if (typeof obj.sessionContext === "boolean") {
		sessionContext = obj.sessionContext;
	} else if (obj.sessionContext !== undefined) {
		warnings.push("sessionContext must be a boolean");
	}

	let closeOwnedOnExit = DEFAULT_CONFIG.closeOwnedOnExit;
	if (typeof obj.closeOwnedOnExit === "boolean") {
		closeOwnedOnExit = obj.closeOwnedOnExit;
	} else if (obj.closeOwnedOnExit !== undefined) {
		warnings.push("closeOwnedOnExit must be a boolean");
	}

	let defaultPlacement: PaneSpawnPlacement = DEFAULT_CONFIG.defaultPlacement;
	if (isValidPaneSpawnPlacement(obj.defaultPlacement)) {
		defaultPlacement = obj.defaultPlacement;
	} else if (obj.defaultPlacement !== undefined) {
		warnings.push(
			`invalid defaultPlacement ${JSON.stringify(obj.defaultPlacement)} (expected ${PANE_SPAWN_PLACEMENTS.join(", ")})`,
		);
	}

	let captureMaxLines = DEFAULT_CONFIG.captureMaxLines;
	if (typeof obj.captureMaxLines === "number" && Number.isFinite(obj.captureMaxLines)) {
		captureMaxLines = clampInt(obj.captureMaxLines, 1, MAX_CAPTURE_LINES);
	} else if (obj.captureMaxLines !== undefined) {
		warnings.push("captureMaxLines must be a finite number");
	}

	let wakeCooldownMs = DEFAULT_CONFIG.wakeCooldownMs;
	if (typeof obj.wakeCooldownMs === "number" && Number.isFinite(obj.wakeCooldownMs)) {
		wakeCooldownMs = clampInt(obj.wakeCooldownMs, 0, 300_000);
	} else if (obj.wakeCooldownMs !== undefined) {
		warnings.push("wakeCooldownMs must be a finite number");
	}

	let autoRename: AutoRenameMode = DEFAULT_CONFIG.autoRename;
	if (isValidAutoRenameMode(obj.autoRename)) {
		autoRename = obj.autoRename;
	} else if (obj.autoRename !== undefined) {
		warnings.push(
			`invalid autoRename ${JSON.stringify(obj.autoRename)} (expected ${AUTO_RENAME_MODES.join(", ")})`,
		);
	}

	let statusBar = DEFAULT_CONFIG.statusBar;
	if (typeof obj.statusBar === "boolean") {
		statusBar = obj.statusBar;
	} else if (obj.statusBar !== undefined) {
		warnings.push("statusBar must be a boolean");
	}

	let paneWidget: PaneWidgetMode = DEFAULT_CONFIG.paneWidget;
	if (isValidPaneWidgetMode(obj.paneWidget)) {
		paneWidget = obj.paneWidget;
	} else if (obj.paneWidget !== undefined) {
		warnings.push(
			`invalid paneWidget ${JSON.stringify(obj.paneWidget)} (expected ${PANE_WIDGET_MODES.join(", ")})`,
		);
	}

	let ambientRadar: AmbientRadarMode = DEFAULT_CONFIG.ambientRadar;
	if (isValidAmbientRadarMode(obj.ambientRadar)) {
		ambientRadar = obj.ambientRadar;
	} else if (obj.ambientRadar !== undefined) {
		warnings.push(
			`invalid ambientRadar ${JSON.stringify(obj.ambientRadar)} (expected ${AMBIENT_RADAR_MODES.join(", ")})`,
		);
	}

	let ambientRadarIntervalMs = DEFAULT_CONFIG.ambientRadarIntervalMs;
	if (typeof obj.ambientRadarIntervalMs === "number" && Number.isFinite(obj.ambientRadarIntervalMs)) {
		ambientRadarIntervalMs = clampInt(
			obj.ambientRadarIntervalMs,
			MIN_AMBIENT_RADAR_INTERVAL_MS,
			MAX_AMBIENT_RADAR_INTERVAL_MS,
		);
	} else if (obj.ambientRadarIntervalMs !== undefined) {
		warnings.push("ambientRadarIntervalMs must be a finite number");
	}

	let shortcuts: OmpRexShortcutsConfig = { ...DEFAULT_SHORTCUTS };
	if (obj.shortcuts === false) {
		shortcuts = { focus: false, blocked: false, widget: false };
	} else if (
		typeof obj.shortcuts === "object" &&
		obj.shortcuts !== null &&
		!Array.isArray(obj.shortcuts)
	) {
		const shortcutsObj = obj.shortcuts as Record<string, unknown>;
		const focus = parseShortcutEntry(shortcutsObj.focus, "focus", DEFAULT_SHORTCUTS.focus, warnings);
		let blocked = parseShortcutEntry(
			shortcutsObj.blocked,
			"blocked",
			DEFAULT_SHORTCUTS.blocked,
			warnings,
		);
		let widget = parseShortcutEntry(
			shortcutsObj.widget,
			"widget",
			DEFAULT_SHORTCUTS.widget,
			warnings,
		);
		const seen = new Map<string, keyof OmpRexShortcutsConfig>();
		if (focus !== false) seen.set(focus, "focus");
		if (blocked !== false) {
			const owner = seen.get(blocked);
			if (owner) {
				warnings.push(
					`shortcuts.${owner} and shortcuts.blocked both map to ${JSON.stringify(blocked)}; disabling shortcuts.blocked`,
				);
				blocked = false;
			} else {
				seen.set(blocked, "blocked");
			}
		}
		if (widget !== false) {
			const owner = seen.get(widget);
			if (owner) {
				warnings.push(
					`shortcuts.${owner} and shortcuts.widget both map to ${JSON.stringify(widget)}; disabling shortcuts.widget`,
				);
				widget = false;
			} else {
				seen.set(widget, "widget");
			}
		}
		shortcuts = { focus, blocked, widget };
	} else if (obj.shortcuts !== undefined) {
		warnings.push("shortcuts must be an object or false");
	}

	const config: OmpRexConfig = {
		sessionContext,
		closeOwnedOnExit,
		defaultPlacement,
		captureMaxLines,
		wakeCooldownMs,
		autoRename,
		statusBar,
		paneWidget,
		ambientRadar,
		ambientRadarIntervalMs,
		shortcuts,
	};
	return warnings.length > 0 ? { config, warning: warnings.join("; ") } : { config };
}
