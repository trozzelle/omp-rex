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
export const MIN_AMBIENT_RADAR_INTERVAL_MS = 10_000;
export const MAX_AMBIENT_RADAR_INTERVAL_MS = 300_000;

const VALID_PLACEMENTS: ReadonlySet<string> = new Set(PANE_SPAWN_PLACEMENTS);
const VALID_AUTO_RENAME_MODES: ReadonlySet<string> = new Set(AUTO_RENAME_MODES);
const VALID_AMBIENT_RADAR_MODES: ReadonlySet<string> = new Set(AMBIENT_RADAR_MODES);

export interface OmpRexConfig {
	readonly sessionContext: boolean;
	readonly closeOwnedOnExit: boolean;
	readonly defaultPlacement: PaneSpawnPlacement;
	readonly captureMaxLines: number;
	readonly wakeCooldownMs: number;
	readonly autoRename: AutoRenameMode;
	readonly statusBar: boolean;
	readonly ambientRadar: AmbientRadarMode;
	readonly ambientRadarIntervalMs: number;
}

export const DEFAULT_CONFIG: OmpRexConfig = {
	sessionContext: true,
	closeOwnedOnExit: false,
	defaultPlacement: "split-right",
	captureMaxLines: 200,
	wakeCooldownMs: 3000,
	autoRename: "block",
	statusBar: true,
	ambientRadar: "off",
	ambientRadarIntervalMs: 30_000,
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
			return { config: { ...DEFAULT_CONFIG } };
		}
		return {
			config: { ...DEFAULT_CONFIG },
			warning: `Failed to read config ${target}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		return {
			config: { ...DEFAULT_CONFIG },
			warning: `Invalid JSON in ${target}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {
			config: { ...DEFAULT_CONFIG },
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

	const config: OmpRexConfig = {
		sessionContext,
		closeOwnedOnExit,
		defaultPlacement,
		captureMaxLines,
		wakeCooldownMs,
		autoRename,
		statusBar,
		ambientRadar,
		ambientRadarIntervalMs,
	};
	return warnings.length > 0 ? { config, warning: warnings.join("; ") } : { config };
}
