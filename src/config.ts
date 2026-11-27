import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ResumeMode = "resume" | "restore";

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
	if (!fs.existsSync(target)) {
		return { config: { ...DEFAULT_CONFIG, allowEnvVars: [] } };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(target, "utf8"));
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
	const resumeMode: ResumeMode = obj.resumeMode === "restore" ? "restore" : "resume";
	const sessionContext =
		typeof obj.sessionContext === "boolean" ? obj.sessionContext : DEFAULT_CONFIG.sessionContext;
	const allowEnvVars = Array.isArray(obj.allowEnvVars)
		? obj.allowEnvVars.filter((v): v is string => typeof v === "string" && v.length > 0)
		: [];

	return { config: { resumeMode, sessionContext, allowEnvVars } };
}
