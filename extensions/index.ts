import fs from "node:fs";
import path from "node:path";
import {
	extractUserArgv,
	filterLaunchArgsForResume,
	type ActiveRexRule,
} from "../src/cli-flags.ts";
import { loadConfig, type OmpRexConfig } from "../src/config.ts";
import { formatOsc7577Clear, formatOsc7577Report, isValidUuid } from "../src/osc7577.ts";
import {
	queryActiveRexRuleDetailed,
	queryProgramResumeRecords,
	type ActiveRuleQueryResult,
	type RexResumeRecord,
} from "../src/rex-cli.ts";
import { appendRexContext, isValidRexBlock } from "../src/rex-context.ts";
import {
	detectRuleDrift,
	generateRexRuleLua,
	resolveRexConfigDir,
	writeRexRuleFile,
	type RuleVariant,
} from "../src/rex-rule.ts";
import {
	getOrInitState,
	nextMonotonicTime,
	type OmpRexState,
	type ResumeReportRecord,
} from "../src/state.ts";
import { hasInteractiveTty, writeOscAtomic, type TerminalWriteSink } from "../src/terminal.ts";

// Capture and scrub OSC7577_TOKEN immediately at module evaluation time.
const PROCESS_STATE = getOrInitState();

export interface OmpExtensionContext {
	hasUI?: boolean;
	cwd?: string;
	sessionManager?: {
		getSessionId?: () => string | undefined;
		getSessionFile?: () => string | undefined;
	};
	ui?: {
		notify?: (message: string, level?: "info" | "warning" | "error") => void;
	};
}

export interface OmpBeforeAgentStartEvent {
	systemPrompt?: string | string[];
}

export interface OmpExtensionApi {
	on: (
		event: string,
		handler: (event: OmpBeforeAgentStartEvent | unknown, ctx: OmpExtensionContext) => unknown,
	) => void;
	registerCommand: (
		name: string,
		definition: {
			description: string;
			handler: (rawArgs: string, ctx: OmpExtensionContext) => Promise<void> | void;
		},
	) => void;
}

export interface ExtensionRuntimeDeps {
	state?: OmpRexState;
	config?: OmpRexConfig;
	configWarning?: string;
	sink?: TerminalWriteSink;
	hasTty?: () => boolean;
	fileExists?: (p: string) => boolean;
	platform?: NodeJS.Platform;
	getUid?: () => number;
	pid?: number;
	nowMs?: () => number;
	rexBlock?: string;
	env?: NodeJS.ProcessEnv;
	queryActiveRule?: () => Promise<ActiveRexRule | null>;
	queryActiveRuleDetailed?: () => Promise<ActiveRuleQueryResult>;
	queryRecords?: (
		block: string,
		pid: number,
	) => Promise<{ ok: true; records: RexResumeRecord[] } | { ok: false; error: string }>;
	writeRuleFile?: (variant: RuleVariant) => string;
}

export function createOmpRexExtension(deps: ExtensionRuntimeDeps = {}) {
	return function ompRexExtension(pi: OmpExtensionApi): void {
		const state = deps.state ?? PROCESS_STATE;
		const loaded = deps.config
			? { config: deps.config, warning: deps.configWarning }
			: loadConfig();
		const config = loaded.config;
		const sink = deps.sink;
		const checkTty = deps.hasTty ?? hasInteractiveTty;
		const fileExists = deps.fileExists ?? ((p: string) => fs.existsSync(p));
		const platform = deps.platform ?? process.platform;
		const getUid =
			deps.getUid ?? (() => (typeof process.getuid === "function" ? process.getuid() : 1000));
		const pid = deps.pid ?? process.pid;
		const nowMs = deps.nowMs ?? (() => Date.now());
		const rexBlockRaw = deps.rexBlock !== undefined ? deps.rexBlock : process.env.REX_BLOCK;
		const rexBlock = isValidRexBlock(rexBlockRaw) ? rexBlockRaw : null;
		const fetchActiveRule: () => Promise<ActiveRuleQueryResult> = deps.queryActiveRuleDetailed
			? deps.queryActiveRuleDetailed
			: deps.queryActiveRule
				? async () => ({ ok: true, rule: await deps.queryActiveRule!() })
				: () => queryActiveRexRuleDetailed();
		const fetchRecords = deps.queryRecords ?? ((b, p) => queryProgramResumeRecords(b, p));
		const persistRuleFile = deps.writeRuleFile ?? ((v) => writeRexRuleFile(v));

		let cachedRule: ActiveRexRule | null | undefined;
		let ruleGeneration = 0;
		let inFlightRule: { generation: number; promise: Promise<ActiveRuleQueryResult> } | null = null;
		let reportGeneration = 0;
		let verifyTrustInFlight = false;
		let inFlightReport: {
			sessionId: string;
			sessionFile: string;
			sessionCwd: string;
			generation: number;
			promise: Promise<ReportOutcome>;
		} | null = null;
		const launchUserArgs = extractUserArgv(state.launchArgv);
		const dashDashIdx = launchUserArgs.indexOf("--");
		const flagsBeforeSeparator =
			dashDashIdx === -1 ? launchUserArgs : launchUserArgs.slice(0, dashDashIdx);
		let launchHasNoTools = flagsBeforeSeparator.includes("--no-tools");

		type ReportOutcome =
			| { status: "reported"; report: ResumeReportRecord }
			| { status: "skipped"; reason: string }
			| { status: "superseded" };

		async function ensureActiveRule(forceRefresh = false): Promise<ActiveRuleQueryResult> {
			if (!forceRefresh) {
				if (cachedRule !== undefined) return { ok: true, rule: cachedRule };
				if (inFlightRule) return inFlightRule.promise;
			}
			const generation = ++ruleGeneration;
			const promise = fetchActiveRule()
				.then((result) => {
					if (result.ok && generation === ruleGeneration) {
						cachedRule = result.rule;
					}
					return result;
				})
				.finally(() => {
					if (inFlightRule?.generation === generation) {
						inFlightRule = null;
					}
				});
			inFlightRule = { generation, promise };
			return promise;
		}

		function invalidateInFlightReport(): number {
			inFlightReport = null;
			return ++reportGeneration;
		}

		function clearIfPreviouslyReported(reason: string): void {
			state.lastSkipReason = reason;
			state.pendingSessionId = null;
			if (!state.hasReported || !state.token) return;
			const cleared = formatOsc7577Clear({
				pid,
				time: nextMonotonicTime(state, nowMs()),
				token: state.token,
			});
			if (cleared.ok && writeOscAtomic(cleared.sequence, sink)) {
				state.hasReported = false;
				state.lastReport = null;
			}
		}

		function maybeVerifyTrustOnce(ctx: OmpExtensionContext): void {
			if (state.warnedUntrusted || verifyTrustInFlight || !rexBlock) return;
			verifyTrustInFlight = true;
			void fetchRecords(rexBlock, pid)
				.then((res) => {
					if (!res.ok || res.records.length === 0) return;
					state.warnedUntrusted = true;
					const rec = res.records[0];
					if (rec.trusted) return;
					const reason = rec.untrustedReason ?? "untrusted";
					const hint =
						reason === "no_rule"
							? " Run `/rex rule` to add a Rex trust rule."
							: " Run `/rex` for details.";
					ctx.ui?.notify?.(
						`omp-rex: Rex did not trust this resume record (${reason}).${hint}`,
						"warning",
					);
				})
				.catch(() => {
					// Best-effort trust verification; retry on a later report.
				})
				.finally(() => {
					verifyTrustInFlight = false;
				});
		}

		async function reportForContext(
			ctx: OmpExtensionContext,
			opts: { forceRuleRefresh?: boolean } = {},
		): Promise<ReportOutcome> {
			if (!ctx?.hasUI) return { status: "skipped", reason: "no_ui" };
			if (platform === "win32") {
				invalidateInFlightReport();
				state.lastSkipReason = "unsupported_platform_win32";
				return { status: "skipped", reason: "unsupported_platform_win32" };
			}
			if (getUid() === 0) {
				invalidateInFlightReport();
				state.lastSkipReason = "unsupported_root_user";
				return { status: "skipped", reason: "unsupported_root_user" };
			}
			if (!state.token) {
				invalidateInFlightReport();
				const reason = state.tokenInvalid ? "invalid_osc7577_token" : "no_osc7577_token";
				state.lastSkipReason = reason;
				return { status: "skipped", reason };
			}
			if (!checkTty()) {
				invalidateInFlightReport();
				state.lastSkipReason = "no_tty";
				return { status: "skipped", reason: "no_tty" };
			}

			const token = state.token;
			const sessionId: string = ctx.sessionManager?.getSessionId?.() ?? "";
			const sessionFile: string = ctx.sessionManager?.getSessionFile?.() ?? "";
			const sessionCwd: string = ctx.cwd || state.launchCwd;

			if (!sessionId || !isValidUuid(sessionId)) {
				invalidateInFlightReport();
				clearIfPreviouslyReported("invalid_session_id");
				return { status: "skipped", reason: "invalid_session_id" };
			}
			if (!sessionFile) {
				invalidateInFlightReport();
				clearIfPreviouslyReported("ephemeral_session");
				return { status: "skipped", reason: "ephemeral_session" };
			}
			if (!fileExists(sessionFile)) {
				invalidateInFlightReport();
				clearIfPreviouslyReported("deferred_until_session_on_disk");
				state.pendingSessionId = sessionId;
				return { status: "skipped", reason: "deferred_until_session_on_disk" };
			}

			if (
				!opts.forceRuleRefresh &&
				inFlightReport &&
				inFlightReport.sessionId === sessionId &&
				inFlightReport.sessionFile === sessionFile &&
				inFlightReport.sessionCwd === sessionCwd
			) {
				return inFlightReport.promise;
			}

			if (state.pendingSessionId && state.pendingSessionId !== sessionId) {
				state.pendingSessionId = null;
			}

			const generation = invalidateInFlightReport();
			const promise = (async (): Promise<ReportOutcome> => {
				try {
					const ruleResult = await ensureActiveRule(opts.forceRuleRefresh);
					if (generation !== reportGeneration) {
						return { status: "superseded" };
					}
					const activeRule = ruleResult.ok ? ruleResult.rule : null;

					const filtered = filterLaunchArgsForResume({
						rawArgv: state.launchArgv,
						launchExecBasename: state.launchExecBasename,
						launchCwd: state.launchCwd,
						sessionCwd,
						launchEnvFlags: state.launchEnvFlags,
						allowEnvVars: config.allowEnvVars,
						activeRule,
					});
					launchHasNoTools = filtered.hasNoTools;
					state.inlinePromptWarning = filtered.inlinePromptWarning;

					if (!filtered.ok) {
						clearIfPreviouslyReported(filtered.reason);
						return { status: "skipped", reason: filtered.reason };
					}

					const verb = config.resumeMode === "restore" ? "--restore" : "--resume";
					if (activeRule?.allowedVerbs && !activeRule.allowedVerbs.includes(verb)) {
						const reason = `resume_verb_not_in_rex_rule:${verb}`;
						clearIfPreviouslyReported(reason);
						return { status: "skipped", reason };
					}
					const argv = ["omp", verb, sessionId, ...filtered.flags];
					const timestamp = nextMonotonicTime(state, nowMs());
					const formatted = formatOsc7577Report({
						pid,
						time: timestamp,
						argv,
						cwd: state.launchCwd,
						token,
					});

					if (!formatted.ok) {
						clearIfPreviouslyReported(formatted.reason);
						return { status: "skipped", reason: formatted.reason };
					}

					if (writeOscAtomic(formatted.sequence, sink)) {
						state.hasReported = true;
						state.pendingSessionId = null;
						state.lastSkipReason = null;
						const report: ResumeReportRecord = {
							argv,
							cwd: state.launchCwd,
							timestamp,
							sessionId,
							sequenceBytes: formatted.bytes,
						};
						state.lastReport = report;
						maybeVerifyTrustOnce(ctx);
						return { status: "reported", report };
					}

					state.lastSkipReason = "terminal_write_failed";
					return { status: "skipped", reason: "terminal_write_failed" };
				} finally {
					if (inFlightReport?.generation === generation) {
						inFlightReport = null;
					}
				}
			})();

			inFlightReport = { sessionId, sessionFile, sessionCwd, generation, promise };
			return promise;
		}

		pi.on("session_start", async (_event, ctx) => {
			await reportForContext(ctx);
		});

		pi.on("session_switch", async (_event, ctx) => {
			await reportForContext(ctx);
		});

		const flushDeferred = async (_event: unknown, ctx: OmpExtensionContext) => {
			if (!ctx?.hasUI || !state.pendingSessionId) return;
			await reportForContext(ctx);
		};
		pi.on("agent_start", flushDeferred);
		pi.on("agent_end", flushDeferred);

		pi.on("before_agent_start", (event, ctx) => {
			if (!ctx?.hasUI || !config.sessionContext || !rexBlock || launchHasNoTools) {
				return;
			}
			const promptEvent = event as OmpBeforeAgentStartEvent | undefined;
			const next = appendRexContext(promptEvent?.systemPrompt, rexBlock);
			if (next !== undefined && next !== promptEvent?.systemPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.registerCommand("rex", {
			description:
				"Inspect Rex integration status, print or write resume.trust.omp rule, or force OSC 7577 report",
			handler: async (rawArgs: string, ctx: OmpExtensionContext) => {
				const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
				const sub = tokens[0] ?? "status";
				const initLuaHint =
					deps.env?.XDG_CONFIG_HOME?.startsWith("/") ||
					(!deps.env && process.env.XDG_CONFIG_HOME?.startsWith("/"))
						? path.join(resolveRexConfigDir(deps.env ?? process.env), "init.lua")
						: "~/.config/rex/init.lua";

				if (sub === "rule") {
					const writeFlag = tokens.includes("--write");
					const variant: RuleVariant = tokens.includes("minimal") ? "minimal" : "full";
					if (writeFlag) {
						try {
							const dest = persistRuleFile(variant);
							const initPath = path.join(path.dirname(dest), "init.lua");
							ctx.ui?.notify?.(
								[
									`Wrote Rex ${variant} rule to ${dest} (mode 0600).`,
									`Add \`require("omp-resume")\` to ${initPath}, then run:`,
									"  rex config check && rex config reload",
								].join("\n"),
								"info",
							);
						} catch (err) {
							ctx.ui?.notify?.(
								`Failed to write Rex rule: ${err instanceof Error ? err.message : String(err)}`,
								"error",
							);
						}
						return;
					}
					ctx.ui?.notify?.(
						[
							generateRexRuleLua(variant).trimEnd(),
							"",
							`After adding to ${initLuaHint}, run: rex config check && rex config reload`,
						].join("\n"),
						"info",
					);
					return;
				}

				if (sub === "report") {
					const outcome = await reportForContext(ctx, { forceRuleRefresh: true });
					const summary =
						outcome.status === "reported"
							? `Reported: ${outcome.report.argv.join(" ")} (cwd: ${outcome.report.cwd}, ${outcome.report.sequenceBytes}B)`
							: `Skipped: ${outcome.status === "skipped" ? outcome.reason : "superseded"}`;
					ctx.ui?.notify?.(summary, outcome.status === "reported" ? "info" : "warning");
					return;
				}

				if (sub !== "status") {
					ctx.ui?.notify?.(
						`Unknown /rex subcommand "${sub}". Usage: /rex [status | report | rule [full|minimal] [--write]]`,
						"warning",
					);
					return;
				}

				const ruleResult = await ensureActiveRule(true);
				const activeRule = ruleResult.ok ? ruleResult.rule : null;
				const tokenStatus = state.tokenCaptured
					? state.tokenCEnvironScrubbed
						? "captured & scrubbed"
						: "captured (JS env scrubbed; C environ scrub unavailable)"
					: state.tokenInvalid
						? "invalid format"
						: "absent";
				const lines: string[] = [
					"omp-rex status",
					`  REX_BLOCK: ${rexBlock ?? "(unset)"}`,
					`  OSC7577_TOKEN: ${tokenStatus}`,
					`  Config: resumeMode=${config.resumeMode}, sessionContext=${config.sessionContext}, allowEnvVars=[${config.allowEnvVars.join(", ")}]`,
				];
				if (loaded.warning) lines.push(`  Config warning: ${loaded.warning}`);
				if (state.nestedTerminal) {
					lines.push(
						`  Warning: nested terminal (${state.nestedTerminal}) detected — Rex silently drops OSC 7577 reports inside multiplexers/script.`,
					);
				}
				if (state.inlinePromptWarning) {
					lines.push(
						"  Warning: inline --system-prompt/--append-system-prompt is stored plaintext in Rex snapshots and may exceed the 2048B limit; prefer --system-prompt-template.",
					);
				}
				if (!ruleResult.ok) {
					lines.push(`  Rex rule: unavailable (${ruleResult.error})`);
				} else if (activeRule) {
					const drift = detectRuleDrift(activeRule, config.resumeMode);
					lines.push(
						`  Rex rule: ${activeRule.hasFlagsTable ? `full (${Object.keys(activeRule.flags).length} flags)` : "minimal (no flags)"}`,
					);
					if (drift.length > 0) lines.push(`  Rule drift: ${drift.slice(0, 5).join("; ")}`);
				} else {
					lines.push("  Rex rule: none detected (run `/rex rule`)");
				}
				if (state.lastReport) {
					lines.push(
						`  Last report: ${state.lastReport.argv.join(" ")} (${state.lastReport.sequenceBytes}B)`,
					);
					lines.push(`  Report cwd: ${state.lastReport.cwd}`);
					if (state.lastSkipReason) {
						lines.push(`  Last skip: ${state.lastSkipReason}`);
					}
				} else {
					lines.push(`  Last report: none (${state.lastSkipReason ?? "not yet reported"})`);
				}

				if (rexBlock) {
					const recRes = await fetchRecords(rexBlock, pid);
					if (recRes.ok) {
						if (recRes.records.length === 0) {
							lines.push("  Rex server record: none for this PID");
						} else {
							const r = recRes.records[0];
							lines.push(
								r.trusted
									? `  Rex server record: trusted (rule=${r.rule ?? "unknown"})`
									: `  Rex server record: UNTRUSTED (${r.untrustedReason ?? "unknown"})`,
							);
							if (r.reportedCommand) {
								lines.push("  Note: Rex rewrote reported_command (flags filtered by rule).");
							}
						}
					} else {
						lines.push(`  Rex server check: unavailable (${recRes.error})`);
					}
				}

				ctx.ui?.notify?.(lines.join("\n"), "info");
			},
		});
	};
}

export default createOmpRexExtension();
