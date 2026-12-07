import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OmpRexConfig } from "./config.ts";
import { classifySessionClients, type SessionClientSummary } from "./rex-clients.ts";
import { loadProjectPresets } from "./rex-layout.ts";
import {
	OMP_LUA_ACTION_NAMES,
	resolveOmpLuaFilePath,
	writeOmpLuaFile,
	type OmpLuaActionName,
	type OmpLuaGenerationOptions,
} from "./rex-lua.ts";
import {
	resolveRexConfigDir,
	supportsResumeEnvRules,
	supportsSpawnEnv,
	writeRexLuaFileAtomic,
	type RexClient,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

const MAX_INIT_LUA_BYTES = 256 * 1024;
const MAX_DETAIL_CHARS = 220;

export type InitLuaInspectResult =
	| { readonly ok: true; readonly exists: boolean; readonly content: string | null; readonly path: string }
	| { readonly ok: false; readonly path: string; readonly error: string };

export type InitLuaEditPlan =
	| { readonly action: "none" }
	| { readonly action: "create"; readonly nextContent: string }
	| { readonly action: "upgrade"; readonly nextContent: string }
	| { readonly action: "append"; readonly nextContent: string };

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
	readonly id: string;
	readonly label: string;
	readonly status: DoctorCheckStatus;
	readonly detail: string;
	readonly fix?: string;
}

export interface RexDoctorFacts {
	readonly serverSupportsEnv: boolean;
	readonly ruleMissing: boolean;
	readonly ruleDrift: readonly string[];
	readonly actionsKnown: boolean;
	readonly missingActions: readonly OmpLuaActionName[];
	readonly ompLuaExists: boolean;
	readonly ompLuaPath: string;
	readonly initLuaPath: string;
	readonly initLua: InitLuaInspectResult;
	readonly configCheckOk: boolean | null;
	readonly terminfoReady: boolean | null;
}

export interface RexDoctorReport {
	readonly checks: readonly DoctorCheck[];
	readonly passCount: number;
	readonly warnCount: number;
	readonly failCount: number;
	readonly summary: string;
	readonly facts: RexDoctorFacts;
}

export interface RexDoctorDeps {
	readonly rex: Pick<RexClient, "queryServerStatus" | "queryTrustRule" | "queryResumeRecords" | "detectRuleDrift"> &
		Partial<
			Pick<
				RexClient,
				"queryServerActions" | "listClients" | "checkConfig" | "reloadConfig" | "checkTerminfo" | "setupTerminfo"
			>
		>;
	readonly config: OmpRexConfig;
	readonly configWarning?: string;
	readonly rexBlock: string | null;
	readonly ownerPid: number;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly getSessionClients?: (sessionId: string) => Promise<SessionClientSummary | null>;
	readonly cwd?: string;
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir?: string;
}

export interface RexSetupDeps extends RexDoctorDeps {
	readonly select?: (title: string, options: string[]) => Promise<string | undefined>;
	readonly writeOmpLua?: (
		options: OmpLuaGenerationOptions & { readonly targetPath?: string },
	) => { readonly path: string; readonly initLuaPath: string };
	readonly writeInitLua?: (destPath: string, content: string) => string;
}

export interface RexSetupOptions {
	readonly dryRun?: boolean;
	readonly apply?: boolean;
}

export type SetupStepId = "write_omp_lua" | "wire_init_lua" | "reload_config" | "setup_terminfo";

export interface SetupStep {
	readonly id: SetupStepId;
	readonly description: string;
	readonly dependsOnConfigWrite?: boolean;
}

export interface RexSetupResult {
	readonly level: "info" | "warning" | "error";
	readonly message: string;
	readonly appliedSteps: readonly SetupStepId[];
	readonly skippedSteps: readonly SetupStepId[];
	readonly failedSteps: readonly SetupStepId[];
}

function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function display(value: string, maxChars = MAX_DETAIL_CHARS): string {
	return sanitizeSingleLine(value, maxChars);
}

export function resolveInitLuaPath(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	const rexConfig = env.REX_CONFIG?.trim();
	if (rexConfig && path.isAbsolute(rexConfig)) {
		return rexConfig;
	}
	return path.join(resolveRexConfigDir(env, homeDir), "init.lua");
}

function fileExistsRegular(filePath: string): boolean {
	try {
		const dirStat = fs.lstatSync(path.dirname(filePath));
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
		const fileStat = fs.lstatSync(filePath);
		return !fileStat.isSymbolicLink() && fileStat.isFile();
	} catch {
		return false;
	}
}

/**
 * Safely reads a Rex `init.lua` file without following symlinks on its parent directory or the
 * file itself, enforcing a 256 KiB bound through the opened descriptor. Never throws.
 */
export function inspectInitLua(initLuaPath: string): InitLuaInspectResult {
	const missing: InitLuaInspectResult = {
		ok: true,
		exists: false,
		content: null,
		path: initLuaPath,
	};
	const failure = (error: string): InitLuaInspectResult => ({
		ok: false,
		path: initLuaPath,
		error,
	});

	try {
		const dir = fs.lstatSync(path.dirname(initLuaPath));
		if (dir.isSymbolicLink() || !dir.isDirectory()) {
			return failure(`Refusing to read ${initLuaPath}: config directory is a symlink or not a directory.`);
		}
		const file = fs.lstatSync(initLuaPath);
		if (file.isSymbolicLink()) {
			return failure(`Refusing to read or modify symlinked ${initLuaPath}.`);
		}
		if (!file.isFile()) {
			return failure(`Refusing to read non-regular file ${initLuaPath}.`);
		}
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ENOENT" || code === "ENOTDIR") return missing;
		return failure(`Failed to stat ${initLuaPath}: ${describeError(err)}`);
	}

	let fd: number;
	try {
		const flags =
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(initLuaPath, flags);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ELOOP") return failure(`Refusing to read or modify symlinked ${initLuaPath}.`);
		if (code === "ENOENT") return missing;
		return failure(`Failed to open ${initLuaPath}: ${describeError(err)}`);
	}

	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return failure(`Refusing to read non-regular file ${initLuaPath}.`);
		if (stat.size > MAX_INIT_LUA_BYTES) {
			return failure(`${initLuaPath} exceeds ${MAX_INIT_LUA_BYTES / 1024} KiB.`);
		}
		const buf = Buffer.allocUnsafe(MAX_INIT_LUA_BYTES + 1);
		let total = 0;
		while (total <= MAX_INIT_LUA_BYTES) {
			const n = fs.readSync(fd, buf, total, buf.length - total, null);
			if (n === 0) break;
			total += n;
		}
		if (total > MAX_INIT_LUA_BYTES) {
			return failure(`${initLuaPath} exceeds ${MAX_INIT_LUA_BYTES / 1024} KiB.`);
		}
		return {
			ok: true,
			exists: true,
			content: buf.toString("utf8", 0, total),
			path: initLuaPath,
		};
	} catch (err) {
		return failure(`Failed to read ${initLuaPath}: ${describeError(err)}`);
	} finally {
		fs.closeSync(fd);
	}
}

interface ScannedLuaLine {
	readonly original: string;
	/** Exact same length as `original`; comments, long strings, and non-target string literals are space-masked. */
	readonly maskedLine: string;
}

/**
 * Splits Lua source into lines while tracking `--` line comments, `--[=*[ ... ]=*]` block
 * comments, `[=*[ ... ]=*]` long-bracket strings, and quoted string literals so commented-out
 * or string-embedded `require(...)` text is ignored. Only literal `"omp"` / `'omp'` / `"omp-resume"`
 * / `'omp-resume'` strings survive unmasked, preserving exact character offsets into `original`.
 */
function scanLuaActiveLines(content: string): ScannedLuaLine[] {
	const rawLines = content.split("\n");
	const out: ScannedLuaLine[] = [];
	let blockCommentClose: string | null = null;
	let longStringClose: string | null = null;

	for (const line of rawLines) {
		let i = 0;
		let masked = "";

		while (i < line.length) {
			if (blockCommentClose !== null) {
				const closeAt = line.indexOf(blockCommentClose, i);
				if (closeAt === -1) {
					masked += " ".repeat(line.length - i);
					i = line.length;
					break;
				}
				const end = closeAt + blockCommentClose.length;
				masked += " ".repeat(end - i);
				i = end;
				blockCommentClose = null;
				continue;
			}

			if (longStringClose !== null) {
				const closeAt = line.indexOf(longStringClose, i);
				if (closeAt === -1) {
					masked += " ".repeat(line.length - i);
					i = line.length;
					break;
				}
				const end = closeAt + longStringClose.length;
				masked += " ".repeat(end - i);
				i = end;
				longStringClose = null;
				continue;
			}

			const ch = line[i]!;
			if (ch === "'" || ch === '"') {
				const quote = ch;
				const start = i;
				i++;
				let closed = false;
				while (i < line.length) {
					const cur = line[i]!;
					if (cur === "\\" && i + 1 < line.length) {
						i += 2;
						continue;
					}
					i++;
					if (cur === quote) {
						closed = true;
						break;
					}
				}
				const token = line.slice(start, i);
				const inner = closed ? token.slice(1, -1) : "";
				if (closed && (inner === "omp" || inner === "omp-resume")) {
					masked += token;
				} else {
					masked += " ".repeat(token.length);
				}
				continue;
			}

			if (ch === "-" && line[i + 1] === "-") {
				const longOpen = /^\[(=*)\[/.exec(line.slice(i + 2));
				if (longOpen) {
					blockCommentClose = `]${longOpen[1]}]`;
					const len = 2 + longOpen[0].length;
					masked += " ".repeat(len);
					i += len;
					continue;
				}
				masked += " ".repeat(line.length - i);
				break;
			}

			if (ch === "[") {
				const longOpen = /^\[(=*)\[/.exec(line.slice(i));
				if (longOpen) {
					longStringClose = `]${longOpen[1]}]`;
					masked += " ".repeat(longOpen[0].length);
					i += longOpen[0].length;
					continue;
				}
			}

			masked += ch;
			i++;
		}

		out.push({ original: line, maskedLine: masked });
	}

	return out;
}

const REQUIRE_OMP_RE = /\brequire\s*(?:\(\s*(["'])omp\1\s*\)|(["'])omp\2)/;
const REQUIRE_OMP_RESUME_RE = /\brequire\s*(?:\(\s*(["'])omp-resume\1\s*\)|(["'])omp-resume\2)/;

/**
 * Computes the minimal edit to wire `require("omp")` into `init.lua`:
 * - `"none"` if an active `require("omp")` is already present
 * - `"upgrade"` if an active `require("omp-resume")` is present (replaces `omp-resume` with `omp`)
 * - `"create"` if `init.lua` does not exist (`content === null`)
 * - `"append"` if `init.lua` exists without either call
 */
export function planInitLuaEdit(content: string | null): InitLuaEditPlan {
	if (content === null) {
		return { action: "create", nextContent: 'require("omp")\n' };
	}

	const scanned = scanLuaActiveLines(content);
	for (const line of scanned) {
		if (REQUIRE_OMP_RE.test(line.maskedLine)) {
			return { action: "none" };
		}
	}

	for (let idx = 0; idx < scanned.length; idx++) {
		const line = scanned[idx]!;
		const match = REQUIRE_OMP_RESUME_RE.exec(line.maskedLine);
		if (match) {
			const start = match.index;
			const end = start + match[0].length;
			const originalMatch = line.original.slice(start, end);
			const upgraded =
				line.original.slice(0, start) +
				originalMatch.replace("omp-resume", "omp") +
				line.original.slice(end);
			const updatedLines = scanned.map((entry, lineIndex) =>
				lineIndex === idx ? upgraded : entry.original,
			);
			return { action: "upgrade", nextContent: updatedLines.join("\n") };
		}
	}
	if (content.length === 0) {
		return { action: "append", nextContent: 'require("omp")\n' };
	}
	const nextContent = content.endsWith("\n")
		? `${content}require("omp")\n`
		: `${content}\nrequire("omp")\n`;
	return { action: "append", nextContent };
}

function formatDoctorSummary(
	checks: readonly DoctorCheck[],
	passCount: number,
	warnCount: number,
	failCount: number,
): string {
	const lines: string[] = [
		`omp-rex doctor (${passCount} pass, ${warnCount} warn, ${failCount} fail)`,
	];
	for (const check of checks) {
		const tag = check.status.toUpperCase();
		lines.push(`  [${tag}] ${check.label}: ${check.detail}`);
		if (check.fix) {
			lines.push(`         Fix: ${check.fix}`);
		}
	}
	return lines.join("\n");
}

async function resolveDoctorClients(
	deps: RexDoctorDeps,
	sessionId: string | null,
): Promise<SessionClientSummary | null> {
	if (!sessionId) return null;
	if (deps.getSessionClients) {
		return deps.getSessionClients(sessionId);
	}
	if (deps.rex.listClients) {
		const res = await deps.rex.listClients({ sessionId });
		if (res.ok) return classifySessionClients(res.clients);
	}
	return null;
}

export async function runRexDoctor(deps: RexDoctorDeps): Promise<RexDoctorReport> {
	const env = deps.env ?? process.env;
	const homeDir = deps.homeDir ?? os.homedir();
	const ompLuaPath = resolveOmpLuaFilePath(env, homeDir);
	const initLuaPath = resolveInitLuaPath(env, homeDir);

	const sessionId = deps.rexBlock ? await deps.resolveSessionId() : null;

	const [serverStatus, trustRule, serverRecords, serverActions, clients, configCheck, terminfo] =
		await Promise.all([
			deps.rex.queryServerStatus(),
			deps.rex.queryTrustRule(),
			deps.rexBlock
				? deps.rex.queryResumeRecords(deps.rexBlock, deps.ownerPid)
				: Promise.resolve(null),
			deps.rex.queryServerActions ? deps.rex.queryServerActions() : Promise.resolve(null),
			resolveDoctorClients(deps, sessionId),
			deps.rex.checkConfig ? deps.rex.checkConfig() : Promise.resolve(null),
			deps.rex.checkTerminfo ? deps.rex.checkTerminfo() : Promise.resolve(null),
		]);

	const initLua = inspectInitLua(initLuaPath);
	const ompLuaExists = fileExistsRegular(ompLuaPath);
	const serverSupportsEnv = serverStatus.ok && supportsResumeEnvRules(serverStatus.status);

	const checks: DoctorCheck[] = [];

	// 1. Rex environment
	if (!deps.rexBlock) {
		checks.push({
			id: "rex_env",
			label: "Rex environment",
			status: "warn",
			detail: "REX_BLOCK unset (not running inside a Rex pane)",
			fix: "Launch omp inside a Rex terminal pane for companion panes and auto-rename.",
		});
	} else if (!sessionId) {
		checks.push({
			id: "rex_env",
			label: "Rex environment",
			status: "warn",
			detail: `REX_BLOCK=${display(deps.rexBlock, 64)}, session ID unresolved`,
			fix: "Verify the Rex server is running and reachable.",
		});
	} else {
		checks.push({
			id: "rex_env",
			label: "Rex environment",
			status: "pass",
			detail: `REX_BLOCK=${display(deps.rexBlock, 64)} (session: ${display(sessionId, 64)})`,
		});
	}

	// 2. Rex server & CLI version
	if (!serverStatus.ok) {
		checks.push({
			id: "rex_server",
			label: "Rex server",
			status: "fail",
			detail: `unavailable (${display(serverStatus.error)})`,
			fix: "Install or start Rex Server and ensure `rex` is on PATH.",
		});
	} else if (!supportsSpawnEnv(serverStatus.status)) {
		checks.push({
			id: "rex_server",
			label: "Rex server",
			status: "warn",
			detail: `${display(serverStatus.status.rexVersion, 48)} (api rev ${serverStatus.status.apiRevision}) — older than 0.1.0-preview.26`,
			fix: "Upgrade Rex Server to >= 0.1.0-preview.27 for --env spawns, kept-env resume rules, and `rex open`.",
		});
	} else if (!supportsResumeEnvRules(serverStatus.status)) {
		checks.push({
			id: "rex_server",
			label: "Rex server",
			status: "warn",
			detail: `${display(serverStatus.status.rexVersion, 48)} (api rev ${serverStatus.status.apiRevision}) — older than 0.1.0-preview.27`,
			fix: "Upgrade Rex Server to >= 0.1.0-preview.27 for kept-env resume trust rules.",
		});
	} else {
		checks.push({
			id: "rex_server",
			label: "Rex server",
			status: "pass",
			detail: `${display(serverStatus.status.rexVersion, 48)} (api rev ${serverStatus.status.apiRevision})`,
		});
	}

	// 3. Attached interactive Rex clients
	if (clients) {
		if (!clients.hasInteractiveApp) {
			checks.push({
				id: "clients",
				label: "Attached clients",
				status: "warn",
				detail: "none (detached)",
				fix: "Attach a Rex app client to view companion panes and interactive prompts.",
			});
		} else {
			checks.push({
				id: "clients",
				label: "Attached clients",
				status: "pass",
				detail: display(clients.display),
			});
		}
	}

	// 4. omp-rex config
	if (deps.configWarning) {
		checks.push({
			id: "config",
			label: "omp-rex config",
			status: "warn",
			detail: display(deps.configWarning),
			fix: "Fix invalid settings in ~/.omp/agent/omp-rex/config.json.",
		});
	} else {
		checks.push({
			id: "config",
			label: "omp-rex config",
			status: "pass",
			detail: `valid (autoRename=${deps.config.autoRename}, ambientRadar=${deps.config.ambientRadar})`,
		});
	}

	// 5. Rex Lua trust rule + init.lua wiring
	let ruleMissing = false;
	let ruleDrift: readonly string[] = [];
	if (!initLua.ok) {
		ruleMissing = trustRule.ok && !trustRule.rule;
		checks.push({
			id: "lua_rule",
			label: "Rex Lua integration",
			status: "fail",
			detail: display(initLua.error),
			fix: `Replace ${initLuaPath} with a regular file (not a symlink).`,
		});
	} else if (!trustRule.ok) {
		checks.push({
			id: "lua_rule",
			label: "Rex Lua integration",
			status: "warn",
			detail: `trust rule query unavailable (${display(trustRule.error)})`,
			fix: "Run /rex setup to write omp.lua and reload Rex config.",
		});
	} else if (!trustRule.rule) {
		ruleMissing = true;
		checks.push({
			id: "lua_rule",
			label: "Rex Lua integration",
			status: "warn",
			detail: "no omp resume trust rule loaded",
			fix: "Run /rex setup to write omp.lua, wire init.lua, and reload Rex config.",
		});
	} else {
		const rule = trustRule.rule;
		ruleDrift = deps.rex.detectRuleDrift(rule, { includeEnvRules: serverSupportsEnv });
		const initPlan = planInitLuaEdit(initLua.content);
		if (ruleDrift.length > 0) {
			checks.push({
				id: "lua_rule",
				label: "Rex Lua integration",
				status: "warn",
				detail: `rule drift (${display(ruleDrift.slice(0, 3).join("; "))})`,
				fix: "Run /rex setup to refresh omp.lua and reload Rex config.",
			});
		} else if (initPlan.action === "upgrade") {
			checks.push({
				id: "lua_rule",
				label: "Rex Lua integration",
				status: "warn",
				detail: `loaded via legacy require("omp-resume") in ${initLuaPath}`,
				fix: 'Run /rex setup to migrate init.lua to require("omp").',
			});
		} else if (initPlan.action !== "none") {
			checks.push({
				id: "lua_rule",
				label: "Rex Lua integration",
				status: "warn",
				detail: `trust rule active, but ${initLuaPath} does not require("omp")`,
				fix: 'Run /rex setup to add require("omp") to init.lua.',
			});
		} else {
			checks.push({
				id: "lua_rule",
				label: "Rex Lua integration",
				status: "pass",
				detail: `loaded (${rule.hasFlagsTable ? `full, ${Object.keys(rule.flags).length} flags` : "minimal"}) via require("omp")`,
			});
		}
	}

	// 6. Command Palette actions
	let actionsKnown = false;
	let missingActions: OmpLuaActionName[] = [];
	if (serverActions) {
		if (!serverActions.ok) {
			checks.push({
				id: "actions",
				label: "Command Palette actions",
				status: "warn",
				detail: `unavailable (${display(serverActions.error)})`,
				fix: "Run /rex setup after ensuring Rex Server is running.",
			});
		} else {
			actionsKnown = true;
			const present = new Set(serverActions.actions.map((a) => a.name));
			missingActions = OMP_LUA_ACTION_NAMES.filter((name) => !present.has(name));
			if (missingActions.length > 0) {
				checks.push({
					id: "actions",
					label: "Command Palette actions",
					status: "warn",
					detail: `missing ${missingActions.join(", ")}`,
					fix: "Run /rex setup to install omp.lua actions and reload Rex config.",
				});
			} else {
				checks.push({
					id: "actions",
					label: "Command Palette actions",
					status: "pass",
					detail: `all loaded (${OMP_LUA_ACTION_NAMES.join(", ")})`,
				});
			}
		}
	}

	// 7. Server resume record for this PID
	if (serverRecords) {
		if (!serverRecords.ok) {
			checks.push({
				id: "resume_record",
				label: "Resume record",
				status: "warn",
				detail: `unavailable (${display(serverRecords.error)})`,
			});
		} else if (serverRecords.records.length === 0) {
			checks.push({
				id: "resume_record",
				label: "Resume record",
				status: "warn",
				detail: `none recorded for PID ${deps.ownerPid}`,
				fix: "Verify omp >= 19.3.0 is running inside this Rex pane.",
			});
		} else {
			const record =
				serverRecords.records.find((rec) => rec.chosen) ?? serverRecords.records[0]!;
			if (record.trusted) {
				checks.push({
					id: "resume_record",
					label: "Resume record",
					status: "pass",
					detail: `trusted (rule=${display(record.rule ?? "unknown", 48)})`,
				});
			} else {
				checks.push({
					id: "resume_record",
					label: "Resume record",
					status: "warn",
					detail: `untrusted (${display(record.untrustedReason ?? "unknown")})`,
					fix: "Run /rex setup to install/refresh the omp trust rule and reload Rex config.",
				});
			}
		}
	}

	// 8. Rex config syntax check (`rex config check`)
	let configCheckOk: boolean | null = null;
	if (configCheck) {
		configCheckOk = configCheck.ok;
		if (configCheck.ok) {
			checks.push({
				id: "config_check",
				label: "Rex config syntax",
				status: "pass",
				detail: "rex config check passed",
			});
		} else {
			checks.push({
				id: "config_check",
				label: "Rex config syntax",
				status: "fail",
				detail: display(configCheck.error),
				fix: "Fix syntax errors reported by `rex config check` before reloading.",
			});
		}
	}

	// 9. Rex terminfo (`rex terminfo status`)
	let terminfoReady: boolean | null = null;
	if (terminfo) {
		if (!terminfo.ok) {
			checks.push({
				id: "terminfo",
				label: "Rex terminfo",
				status: "warn",
				detail: `unavailable (${display(terminfo.error)})`,
			});
		} else {
			terminfoReady = terminfo.ready;
			if (terminfo.ready) {
				checks.push({
					id: "terminfo",
					label: "Rex terminfo",
					status: "pass",
					detail: "xterm-rex ready",
				});
			} else {
				checks.push({
					id: "terminfo",
					label: "Rex terminfo",
					status: "warn",
					detail: "xterm-rex entry is not ready",
					fix: "Run /rex setup or `rex terminfo setup`.",
				});
			}
		}
	}

	// 10. Project layout presets (`.omp/omp-rex.json`) when present or malformed
	if (deps.cwd) {
		const presets = loadProjectPresets(deps.cwd);
		if (!presets.ok) {
			checks.push({
				id: "project_presets",
				label: "Project presets",
				status: "fail",
				detail: display(presets.error),
				fix: `Fix ${presets.path}.`,
			});
		} else if (presets.found) {
			checks.push({
				id: "project_presets",
				label: "Project presets",
				status: "pass",
				detail: `${presets.presets.length} valid ${presets.presets.length === 1 ? "preset" : "presets"} in .omp/omp-rex.json`,
			});
		}
	}

	let passCount = 0;
	let warnCount = 0;
	let failCount = 0;
	for (const check of checks) {
		if (check.status === "pass") passCount++;
		else if (check.status === "warn") warnCount++;
		else failCount++;
	}

	return {
		checks,
		passCount,
		warnCount,
		failCount,
		summary: formatDoctorSummary(checks, passCount, warnCount, failCount),
		facts: {
			serverSupportsEnv,
			ruleMissing,
			ruleDrift,
			actionsKnown,
			missingActions,
			ompLuaExists,
			ompLuaPath,
			initLuaPath,
			initLua,
			configCheckOk,
			terminfoReady,
		},
	};
}

function describeInitLuaStep(plan: Exclude<InitLuaEditPlan, { action: "none" }>, initLuaPath: string): string {
	switch (plan.action) {
		case "create":
			return `Create ${initLuaPath} with require("omp")`;
		case "upgrade":
			return `Upgrade require("omp-resume") to require("omp") in ${initLuaPath}`;
		case "append":
			return `Append require("omp") to ${initLuaPath}`;
	}
}

function formatPlannedSteps(title: string, steps: readonly SetupStep[], footer?: string): string {
	const lines = [title];
	for (let i = 0; i < steps.length; i++) {
		lines.push(`  ${i + 1}. ${steps[i]!.description}`);
	}
	if (footer) {
		lines.push("", footer);
	}
	return lines.join("\n");
}

export async function runRexSetup(
	deps: RexSetupDeps,
	options: RexSetupOptions = {},
): Promise<RexSetupResult> {
	const env = deps.env ?? process.env;
	const homeDir = deps.homeDir ?? os.homedir();
	const doctor = await runRexDoctor(deps);
	const { facts } = doctor;

	const luaNeedsWork =
		!facts.ompLuaExists ||
		facts.ruleMissing ||
		facts.ruleDrift.length > 0 ||
		(facts.actionsKnown && facts.missingActions.length > 0);

	if (!facts.initLua.ok) {
		return {
			level: "error",
			message: `Cannot run setup: ${facts.initLua.error}\nFix ${facts.initLuaPath} and re-run /rex setup.`,
			appliedSteps: [],
			skippedSteps: [],
			failedSteps: [],
		};
	}

	const initPlan = planInitLuaEdit(facts.initLua.content);
	const steps: SetupStep[] = [];

	if (luaNeedsWork) {
		const envSuffix = facts.serverSupportsEnv ? " (with kept-env rules)" : "";
		steps.push({
			id: "write_omp_lua",
			description: `Write ${facts.ompLuaPath} with full trust rule and Command Palette actions${envSuffix}`,
		});
	}

	if (initPlan.action !== "none") {
		steps.push({
			id: "wire_init_lua",
			description: describeInitLuaStep(initPlan, facts.initLuaPath),
		});
	}

	const configWillChange = luaNeedsWork || initPlan.action !== "none";
	const needsReloadOnly =
		!configWillChange &&
		(facts.ruleMissing || facts.ruleDrift.length > 0 || (facts.actionsKnown && facts.missingActions.length > 0));

	if ((configWillChange || needsReloadOnly) && deps.rex.checkConfig && deps.rex.reloadConfig) {
		steps.push({
			id: "reload_config",
			description: "Validate with `rex config check` and apply with `rex config reload`",
			dependsOnConfigWrite: configWillChange && !needsReloadOnly,
		});
	}

	if (facts.terminfoReady === false && deps.rex.setupTerminfo) {
		steps.push({
			id: "setup_terminfo",
			description: "Install xterm-rex terminfo via `rex terminfo setup`",
		});
	}

	if (steps.length === 0) {
		if (doctor.failCount > 0) {
			return {
				level: "warning",
				message: `No automatic setup steps to apply, but /rex doctor reported failures:\n\n${doctor.summary}`,
				appliedSteps: [],
				skippedSteps: [],
				failedSteps: [],
			};
		}
		return {
			level: "info",
			message: "omp-rex setup is already up to date. Run /rex doctor for full details.",
			appliedSteps: [],
			skippedSteps: [],
			failedSteps: [],
		};
	}

	if (options.dryRun) {
		return {
			level: "info",
			message: formatPlannedSteps(
				`omp-rex setup dry-run (${steps.length} planned ${steps.length === 1 ? "step" : "steps"}, no changes made):`,
				steps,
				"Run /rex setup --apply to execute these steps.",
			),
			appliedSteps: [],
			skippedSteps: steps.map((s) => s.id),
			failedSteps: [],
		};
	}

	let stepByStep = false;
	if (!options.apply) {
		if (!deps.select) {
			return {
				level: "info",
				message: formatPlannedSteps(
					`omp-rex setup plan (${steps.length} ${steps.length === 1 ? "step" : "steps"}):`,
					steps,
					"Run /rex setup --apply to apply these steps, or /rex setup --dry-run to preview.",
				),
				appliedSteps: [],
				skippedSteps: steps.map((s) => s.id),
				failedSteps: [],
			};
		}

		const applyAllChoice = `Apply all recommended (${steps.length} ${steps.length === 1 ? "step" : "steps"})`;
		const confirmEachChoice = "Confirm each step individually";
		const cancelChoice = "Cancel";
		let picked: string | undefined;
		try {
			picked = await deps.select("Apply omp-rex setup?", [
				applyAllChoice,
				confirmEachChoice,
				cancelChoice,
			]);
		} catch (err) {
			return {
				level: "error",
				message: `Interactive setup prompt failed: ${display(describeError(err))}`,
				appliedSteps: [],
				skippedSteps: steps.map((s) => s.id),
				failedSteps: [],
			};
		}
		if (!picked || picked === cancelChoice) {
			return {
				level: "info",
				message: "omp-rex setup cancelled. No changes were made.",
				appliedSteps: [],
				skippedSteps: steps.map((s) => s.id),
				failedSteps: [],
			};
		}
		stepByStep = picked === confirmEachChoice;
	}

	const writeOmpLua = deps.writeOmpLua ?? writeOmpLuaFile;
	const writeInitLua = deps.writeInitLua ?? writeRexLuaFileAtomic;

	const appliedSteps: SetupStepId[] = [];
	const skippedSteps: SetupStepId[] = [];
	const failedSteps: SetupStepId[] = [];
	const outcomeLines: string[] = [];

	let anyConfigWritten = false;
	let configWriteFailed = false;
	let cancelledRemaining = false;

	for (const step of steps) {
		if (cancelledRemaining) {
			skippedSteps.push(step.id);
			outcomeLines.push(`  [SKIP] ${step.description} (cancelled)`);
			continue;
		}

		if (step.id === "reload_config" && configWriteFailed) {
			skippedSteps.push(step.id);
			outcomeLines.push(`  [SKIP] ${step.description} (skipped after earlier config error)`);
			continue;
		}

		if (step.id === "reload_config" && step.dependsOnConfigWrite && !anyConfigWritten) {
			skippedSteps.push(step.id);
			outcomeLines.push(`  [SKIP] ${step.description} (no config files changed)`);
			continue;
		}

		if (stepByStep && deps.select) {
			let decision: string | undefined;
			try {
				decision = await deps.select(step.description, ["Apply", "Skip", "Cancel remaining"]);
			} catch (err) {
				failedSteps.push(step.id);
				outcomeLines.push(
					`  [FAIL] Prompt for ${step.description}: ${display(describeError(err))}`,
				);
				cancelledRemaining = true;
				continue;
			}
			if (!decision || decision === "Cancel remaining") {
				cancelledRemaining = true;
				skippedSteps.push(step.id);
				outcomeLines.push(`  [SKIP] ${step.description} (cancelled)`);
				continue;
			}
			if (decision === "Skip") {
				skippedSteps.push(step.id);
				outcomeLines.push(`  [SKIP] ${step.description}`);
				continue;
			}
		}
		if (step.id === "write_omp_lua") {
			try {
				const written = writeOmpLua({
					variant: "full",
					includeEnvRules: facts.serverSupportsEnv,
					includeActions: true,
					env,
					homeDir,
					targetPath: facts.ompLuaPath,
				});
				appliedSteps.push(step.id);
				anyConfigWritten = true;
				outcomeLines.push(`  [DONE] Wrote ${written.path}`);
			} catch (err) {
				failedSteps.push(step.id);
				configWriteFailed = true;
				outcomeLines.push(`  [FAIL] Write ${facts.ompLuaPath}: ${display(describeError(err))}`);
			}
			continue;
		}

		if (step.id === "wire_init_lua" && initPlan.action !== "none") {
			try {
				const writtenPath = writeInitLua(facts.initLuaPath, initPlan.nextContent);
				appliedSteps.push(step.id);
				anyConfigWritten = true;
				outcomeLines.push(`  [DONE] Updated ${writtenPath}`);
			} catch (err) {
				failedSteps.push(step.id);
				configWriteFailed = true;
				outcomeLines.push(`  [FAIL] Update ${facts.initLuaPath}: ${display(describeError(err))}`);
			}
			continue;
		}

		if (step.id === "reload_config") {
			const checkRes = await deps.rex.checkConfig!();
			if (!checkRes.ok) {
				failedSteps.push(step.id);
				outcomeLines.push(
					`  [FAIL] rex config check failed (did not reload): ${display(checkRes.error)}`,
				);
				continue;
			}
			const reloadRes = await deps.rex.reloadConfig!();
			if (!reloadRes.ok) {
				failedSteps.push(step.id);
				outcomeLines.push(`  [FAIL] rex config reload failed: ${display(reloadRes.error)}`);
				continue;
			}
			appliedSteps.push(step.id);
			outcomeLines.push("  [DONE] Validated and reloaded Rex config");
			continue;
		}

		if (step.id === "setup_terminfo") {
			const res = await deps.rex.setupTerminfo!();
			if (!res.ok) {
				failedSteps.push(step.id);
				outcomeLines.push(`  [FAIL] rex terminfo setup failed: ${display(res.error)}`);
				continue;
			}
			appliedSteps.push(step.id);
			outcomeLines.push("  [DONE] Installed xterm-rex terminfo");
		}
	}

	const header = `omp-rex setup (${appliedSteps.length} applied, ${skippedSteps.length} skipped, ${failedSteps.length} failed)`;
	const level: RexSetupResult["level"] =
		failedSteps.length > 0 ? "error" : appliedSteps.length > 0 ? "info" : "warning";

	return {
		level,
		message: [header, ...outcomeLines].join("\n"),
		appliedSteps,
		skippedSteps,
		failedSteps,
	};
}
