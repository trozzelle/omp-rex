import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SESSION_ENV_VARS } from "./process-ledger.ts";

export type ResumeMode = "resume" | "restore";

const KNOWN_SESSION_ENV_VARS = new Set<string>(SESSION_ENV_VARS);

export interface OmpRexConfig {
	resumeMode: ResumeMode;
	sessionContext: boolean;
	allowEnvVars: string[];
}

export const DEFAULT_CONFIG: OmpRexConfig = {
	resumeMode: "resume",
	sessionContext: true,
	allowEnvVars: [],
};

export function resolveConfigPath(
	env: NodeJS.ProcessEnv = process.env,
	homeDir: string = os.homedir(),
): string {
	const agentDir = env.PI_CODING_AGENT_DIR || path.join(homeDir, ".omp", "agent");
	return path.join(agentDir, "omp-rex", "config.json");
}

export function loadConfig(configPath?: string): { config: OmpRexConfig; warning?: string } {
	const target = configPath ?? resolveConfigPath();

	let rawText: string;
	try {
		rawText = fs.readFileSync(target, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") {
			return { config: { ...DEFAULT_CONFIG, allowEnvVars: [] } };
		}
		return {
			config: { ...DEFAULT_CONFIG, allowEnvVars: [] },
			warning: `Failed to read config ${target}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		return {
			config: { ...DEFAULT_CONFIG, allowEnvVars: [] },
			warning: `Invalid JSON in ${target}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {
			config: { ...DEFAULT_CONFIG, allowEnvVars: [] },
			warning: `Config in ${target} must be a JSON object`,
		};
	}

	const obj = parsed as Record<string, unknown>;
	const warnings: string[] = [];

	let resumeMode: ResumeMode = DEFAULT_CONFIG.resumeMode;
	if (obj.resumeMode === "resume" || obj.resumeMode === "restore") {
		resumeMode = obj.resumeMode;
	} else if (obj.resumeMode !== undefined) {
		warnings.push(
			`invalid resumeMode ${JSON.stringify(obj.resumeMode)} (expected "resume" or "restore")`,
		);
	}

	let sessionContext = DEFAULT_CONFIG.sessionContext;
	if (typeof obj.sessionContext === "boolean") {
		sessionContext = obj.sessionContext;
	} else if (obj.sessionContext !== undefined) {
		warnings.push("sessionContext must be a boolean");
	}

	const allowEnvVars: string[] = [];
	if (obj.allowEnvVars !== undefined) {
		if (!Array.isArray(obj.allowEnvVars)) {
			warnings.push("allowEnvVars must be an array of env var names");
		} else {
			for (const entry of obj.allowEnvVars) {
				if (typeof entry !== "string" || entry.length === 0) {
					warnings.push(`ignored invalid allowEnvVars entry ${JSON.stringify(entry)}`);
					continue;
				}
				if (!KNOWN_SESSION_ENV_VARS.has(entry)) {
					warnings.push(`unrecognized allowEnvVars entry ${JSON.stringify(entry)}`);
				}
				allowEnvVars.push(entry);
			}
		}
	}

	return warnings.length > 0
		? { config: { resumeMode, sessionContext, allowEnvVars }, warning: warnings.join("; ") }
		: { config: { resumeMode, sessionContext, allowEnvVars } };
}
