import fs from "node:fs";
import path from "node:path";
import type { ResumeMode } from "./config.ts";
import { SESSION_ENV_VARS, type LaunchSnapshot } from "./process-ledger.ts";
import type { RexTrustRule } from "./rex.ts";

export type FlagValuesArity = 0 | 1 | "optional";
export type FlagCategory = "keep" | "drop" | "refuse";

export interface OmpFlagSpec {
	readonly name: string;
	readonly category: FlagCategory;
	readonly values: FlagValuesArity;
	readonly isPath?: boolean;
	readonly minimalSafe?: boolean;
	readonly inlinePrompt?: boolean;
}

export interface LaunchArgInspection {
	readonly hasNoTools: boolean;
	readonly inlinePromptWarning: boolean;
}

export interface BuildResumeCommandParams {
	readonly sessionId: string;
	readonly launch: Pick<LaunchSnapshot, "argv" | "execBasename" | "cwd" | "envFlags">;
	readonly resumeMode?: ResumeMode;
	readonly sessionCwd?: string;
	readonly allowEnvVars?: readonly string[];
	readonly trustRule?: RexTrustRule | null;
}

export type BuildResumeCommandResult =
	| { readonly ok: true; readonly argv: string[] }
	| { readonly ok: false; readonly reason: string };

const OMP_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"acp",
	"agents",
	"anonymize",
	"auth",
	"auth-broker",
	"auth-gateway",
	"bash",
	"bench",
	"browser-relay",
	"cleanse",
	"clip",
	"collab",
	"commit",
	"completions",
	"compress",
	"config",
	"dry-balance",
	"find",
	"gallery",
	"gc",
	"git",
	"grep",
	"grievances",
	"if-bench",
	"images",
	"install",
	"join",
	"login",
	"models",
	"play",
	"plugin",
	"predict",
	"ps",
	"read",
	"render",
	"say",
	"search",
	"session",
	"setup",
	"sh",
	"share",
	"shell",
	"skill",
	"ssh",
	"stats",
	"stream",
	"tiny-models",
	"token",
	"toks",
	"ttsr",
	"update",
	"usage",
	"worktree",
	"zsh",
]);

export const OMP_FLAG_SPECS: readonly OmpFlagSpec[] = [
	// Keep (value = 1)
	{ name: "--model", category: "keep", values: 1 },
	{ name: "--smol", category: "keep", values: 1 },
	{ name: "--slow", category: "keep", values: 1 },
	{ name: "--provider", category: "keep", values: 1 },
	{ name: "--service-tier", category: "keep", values: 1 },
	{ name: "--thinking", category: "keep", values: 1 },
	{ name: "--approval-mode", category: "keep", values: 1 },
	{ name: "--profile", category: "keep", values: 1 },
	{ name: "--session-dir", category: "keep", values: 1, isPath: true },
	{ name: "--models", category: "keep", values: 1 },
	{ name: "--tools", category: "keep", values: 1 },
	{ name: "--skills", category: "keep", values: 1, isPath: true },
	{ name: "--config", category: "keep", values: 1, isPath: true },
	{ name: "--add-dir", category: "keep", values: 1, isPath: true },
	{ name: "--extension", category: "keep", values: 1, isPath: true },
	{ name: "-e", category: "keep", values: 1, isPath: true },
	{ name: "--trusted-extension", category: "keep", values: 1, isPath: true },
	{ name: "--plugin-dir", category: "keep", values: 1, isPath: true },
	{ name: "--hook", category: "keep", values: 1, isPath: true },
	{ name: "--cwd", category: "keep", values: 1, isPath: true },
	{ name: "--max-time", category: "keep", values: 1 },
	{ name: "--warn-cost", category: "keep", values: 1 },
	{ name: "--max-cost", category: "keep", values: 1 },
	{ name: "--spinner-interval", category: "keep", values: 1, minimalSafe: true },
	{ name: "--max-fps", category: "keep", values: 1, minimalSafe: true },
	{ name: "--motion", category: "keep", values: 1, minimalSafe: true },
	{ name: "--system-prompt", category: "keep", values: 1, inlinePrompt: true },
	{ name: "--system-prompt-template", category: "keep", values: 1, isPath: true },
	{ name: "--append-system-prompt", category: "keep", values: 1, inlinePrompt: true },
	{ name: "--prompt-cache-key", category: "keep", values: 1 },

	// Keep (optional value)
	{ name: "--plan", category: "keep", values: "optional" },

	// Keep (boolean)
	{ name: "--allow-home", category: "keep", values: 0 },
	{ name: "--no-tools", category: "keep", values: 0 },
	{ name: "--no-judge", category: "keep", values: 0 },
	{ name: "--no-spotlight", category: "keep", values: 0 },
	{ name: "--offline", category: "keep", values: 0 },
	{ name: "--no-lsp", category: "keep", values: 0 },
	{ name: "--no-pty", category: "keep", values: 0 },
	{ name: "--hide-thinking", category: "keep", values: 0, minimalSafe: true },
	{ name: "--advisor", category: "keep", values: 0 },
	{ name: "--external-thinking", category: "keep", values: 0 },
	{ name: "--no-prewalk", category: "keep", values: 0 },
	{ name: "--no-extensions", category: "keep", values: 0 },
	{ name: "--no-skills", category: "keep", values: 0 },
	{ name: "--no-rules", category: "keep", values: 0 },
	{ name: "--no-context-files", category: "keep", values: 0 },
	{ name: "--no-title", category: "keep", values: 0, minimalSafe: true },
	{ name: "--auto-approve", category: "keep", values: 0 },
	{ name: "--yolo", category: "keep", values: 0 },

	// Drop (optional value)
	{ name: "--resume", category: "drop", values: "optional", minimalSafe: true },
	{ name: "-r", category: "drop", values: "optional", minimalSafe: true },
	{ name: "--restore", category: "drop", values: "optional", minimalSafe: true },
	{ name: "--session", category: "drop", values: "optional", minimalSafe: true },

	// Drop (value = 1)
	{ name: "--fork", category: "drop", values: 1, minimalSafe: true },
	{ name: "--provider-session-id", category: "drop", values: 1, minimalSafe: true },

	// Drop (boolean)
	{ name: "--continue", category: "drop", values: 0, minimalSafe: true },
	{ name: "-c", category: "drop", values: 0, minimalSafe: true },
	{ name: "--from-claude", category: "drop", values: 0, minimalSafe: true },
	{ name: "--from-codex", category: "drop", values: 0, minimalSafe: true },

	// Refuse
	{ name: "-p", category: "refuse", values: 0 },
	{ name: "--print", category: "refuse", values: 0 },
	{ name: "--print-thoughts", category: "refuse", values: 0 },
	{ name: "--no-session", category: "refuse", values: 0 },
	{ name: "--no-ui", category: "refuse", values: 0 },
	{ name: "--mode", category: "refuse", values: 1 },
	{ name: "--export", category: "refuse", values: 1 },
	{ name: "--goal", category: "refuse", values: 1 },
	{ name: "--api-key", category: "refuse", values: 1 },
	{ name: "--alias", category: "refuse", values: 1 },
	{ name: "--help", category: "refuse", values: 0 },
	{ name: "--version", category: "refuse", values: 0 },
	{ name: "--wait-async", category: "refuse", values: 0 },
	{ name: "--prewalk", category: "refuse", values: 0 },
	{ name: "--prewalk-into", category: "refuse", values: 1 },
	{ name: "--plan-yolo", category: "refuse", values: 0 },
	{ name: "--plan-yolo-into", category: "refuse", values: 1 },
];

const SPEC_MAP = new Map<string, OmpFlagSpec>(OMP_FLAG_SPECS.map((s) => [s.name, s]));

export function getOmpFlagSpec(name: string): OmpFlagSpec | undefined {
	return SPEC_MAP.get(name);
}

function isRelativePathValue(value: string): boolean {
	return value.length > 0 && !value.startsWith("/") && !value.startsWith("~");
}

function isOmpExecutable(launchExecBasename: string, rawArgv: readonly string[]): boolean {
	if (launchExecBasename === "omp" || launchExecBasename.startsWith("omp-")) return true;
	if (launchExecBasename === "bun" && rawArgv.length >= 2) {
		const entry = rawArgv[1];
		const base = path.basename(entry);
		if (base === "omp" || base.startsWith("omp-") || entry.includes("@oh-my-pi/pi-coding-agent")) {
			return true;
		}
	}
	return false;
}

function canonicalizePath(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

interface ParsedFlag {
	name: string;
	tokens: string[];
	value?: string;
	hasInlineValue?: boolean;
	missingValue?: boolean;
	spec?: OmpFlagSpec;
}

interface ParsedLaunchArgs {
	parsed: ParsedFlag[];
	firstPositional: string | null;
	hasNoTools: boolean;
	inlinePromptWarning: boolean;
}

function parseLaunchUserArgs(rawArgv: readonly string[]): ParsedLaunchArgs {
	const userArgs = rawArgv.length >= 2 ? rawArgv.slice(2) : [];
	const parsed: ParsedFlag[] = [];
	let firstPositional: string | null = null;
	let hasNoTools = false;
	let inlinePromptWarning = false;

	for (let i = 0; i < userArgs.length; i++) {
		const tok = userArgs[i];
		if (tok === "--") break;
		if (!tok.startsWith("-") || tok === "-") {
			if (firstPositional === null) firstPositional = tok;
			continue;
		}

		const eqIdx = tok.startsWith("--") ? tok.indexOf("=") : -1;
		const name = eqIdx !== -1 ? tok.slice(0, eqIdx) : tok;
		const inlineValue = eqIdx !== -1 ? tok.slice(eqIdx + 1) : undefined;
		const spec = SPEC_MAP.get(name);
		const arity: FlagValuesArity | undefined = spec?.values;

		if (name === "--no-tools" && inlineValue === undefined) hasNoTools = true;
		if (spec?.inlinePrompt) inlinePromptWarning = true;

		if (inlineValue !== undefined) {
			parsed.push({ name, tokens: [tok], value: inlineValue, hasInlineValue: true, spec });
			continue;
		}

		const next = userArgs[i + 1];
		if (arity === 1) {
			if (next !== undefined) {
				parsed.push({ name, tokens: [tok, next], value: next, spec });
				i += 1;
			} else {
				parsed.push({ name, tokens: [tok], missingValue: true, spec });
			}
		} else if (arity === "optional") {
			if (next !== undefined && !next.startsWith("-")) {
				parsed.push({ name, tokens: [tok, next], value: next, spec });
				i += 1;
			} else {
				parsed.push({ name, tokens: [tok], spec });
			}
		} else {
			parsed.push({ name, tokens: [tok], spec });
		}
	}

	return { parsed, firstPositional, hasNoTools, inlinePromptWarning };
}

export function inspectLaunchArgs(rawArgv: readonly string[]): LaunchArgInspection {
	const { hasNoTools, inlinePromptWarning } = parseLaunchUserArgs(rawArgv);
	return { hasNoTools, inlinePromptWarning };
}

export function buildResumeCommand(params: BuildResumeCommandParams): BuildResumeCommandResult {
	const {
		sessionId,
		launch,
		resumeMode = "resume",
		sessionCwd = launch.cwd,
		allowEnvVars = [],
		trustRule = null,
	} = params;

	if (!sessionId) {
		return { ok: false, reason: "invalid_session_id" };
	}

	const { parsed, firstPositional } = parseLaunchUserArgs(launch.argv);

	if (!isOmpExecutable(launch.execBasename, launch.argv)) {
		return { ok: false, reason: "program_not_omp" };
	}

	if (firstPositional !== null && OMP_SUBCOMMANDS.has(firstPositional)) {
		return { ok: false, reason: `subcommand_launch:${firstPositional}` };
	}

	for (const item of parsed) {
		if (!item.spec) {
			return { ok: false, reason: `unknown_flag:${item.name}` };
		}
		if (item.spec.category === "refuse") {
			return { ok: false, reason: `refused_flag:${item.name}` };
		}
		if (item.hasInlineValue && item.spec.values === 0) {
			return { ok: false, reason: `unexpected_flag_value:${item.name}` };
		}
		if (item.missingValue) {
			return { ok: false, reason: `missing_flag_value:${item.name}` };
		}
	}

	const verb = resumeMode === "restore" ? "--restore" : "--resume";
	if (trustRule?.allowedVerbs && !trustRule.allowedVerbs.includes(verb)) {
		return { ok: false, reason: `resume_verb_not_in_rex_rule:${verb}` };
	}

	const minimalMode = trustRule !== null && !trustRule.hasFlagsTable;
	const keptTokens: string[] = [];
	const cwdChanged = canonicalizePath(sessionCwd) !== canonicalizePath(launch.cwd);
	const hasCwdFlag = parsed.some((item) => item.name === "--cwd");
	let hasKeptProfileFlag = false;

	for (const item of parsed) {
		const spec = item.spec!;
		if (minimalMode) {
			if (!spec.minimalSafe) {
				return { ok: false, reason: `minimal_rule_refuses_flag:${item.name}` };
			}
			continue;
		}

		let effectiveAction: "keep" | "drop" = spec.category === "drop" ? "drop" : "keep";
		if (trustRule?.hasFlagsTable) {
			const live = trustRule.flags[item.name];
			if (!live) {
				return { ok: false, reason: `flag_not_in_rex_rule:${item.name}` };
			}
			if (live.action === "refuse") {
				return { ok: false, reason: `rex_rule_refuses_flag:${item.name}` };
			}
			if (live.values !== undefined && live.values !== spec.values) {
				return { ok: false, reason: `flag_arity_mismatch_in_rex_rule:${item.name}` };
			}
			if (live.action === "drop") {
				effectiveAction = "drop";
			}
		}

		if (item.name === "--cwd" && item.value && isRelativePathValue(item.value)) {
			return { ok: false, reason: "relative_flag_cwd_mismatch" };
		}

		if (effectiveAction === "drop") continue;

		if ((cwdChanged || hasCwdFlag) && spec.isPath && item.value && isRelativePathValue(item.value)) {
			return { ok: false, reason: "relative_flag_cwd_mismatch" };
		}

		if (item.name === "--profile") {
			hasKeptProfileFlag = typeof item.value === "string" && item.value.length > 0;
		}

		keptTokens.push(...item.tokens);
	}

	const allowSet = new Set(allowEnvVars);
	for (const envVar of SESSION_ENV_VARS) {
		if (!launch.envFlags[envVar]) continue;
		if (allowSet.has(envVar)) continue;
		if ((envVar === "OMP_PROFILE" || envVar === "PI_PROFILE") && hasKeptProfileFlag) continue;
		return { ok: false, reason: `env_override_set:${envVar}` };
	}

	return { ok: true, argv: ["omp", verb, sessionId, ...keptTokens] };
}
