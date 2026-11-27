import fs from "node:fs";
import {
	extractUserArgv,
	filterLaunchArgsForResume,
	type ActiveRexRule,
} from "../src/cli-flags.ts";
import { loadConfig, type OmpRexConfig } from "../src/config.ts";
import { formatOsc7577Clear, formatOsc7577Report, isValidUuid } from "../src/osc7577.ts";
import {
	queryActiveRexRule,
	queryProgramResumeRecords,
	type RexResumeRecord,
} from "../src/rex-cli.ts";
import { appendRexContext, isValidRexBlock } from "../src/rex-context.ts";
import {
	detectRuleDrift,
	generateRexRuleLua,
	writeRexRuleFile,
	type RuleVariant,
} from "../src/rex-rule.ts";
import { getOrInitState, nextMonotonicTime, type OmpRexState } from "../src/state.ts";
import { hasInteractiveTty, writeOscAtomic, type TerminalWriteSink } from "../src/terminal.ts";

// Capture and scrub OSC7577_TOKEN immediately at module evaluation time.
const PROCESS_STATE = getOrInitState();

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
	queryActiveRule?: () => Promise<ActiveRexRule | null>;
	queryRecords?: (
		block: string,
		pid: number,
	) => Promise<{ ok: true; records: RexResumeRecord[] } | { ok: false; error: string }>;
	writeRuleFile?: (variant: RuleVariant) => string;
}

export function createOmpRexExtension(deps: ExtensionRuntimeDeps = {}) {
	return function ompRexExtension(pi: any): void {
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
		const fetchActiveRule = deps.queryActiveRule ?? (() => queryActiveRexRule());
		const fetchRecords = deps.queryRecords ?? ((b, p) => queryProgramResumeRecords(b, p));
		const persistRuleFile = deps.writeRuleFile ?? ((v) => writeRexRuleFile(v));

		let cachedRule: ActiveRexRule | null | undefined;
		const launchUserArgs = extractUserArgv(state.launchArgv);
		const dashDashIdx = launchUserArgs.indexOf("--");
		const flagsBeforeSeparator =
			dashDashIdx === -1 ? launchUserArgs : launchUserArgs.slice(0, dashDashIdx);
		let launchHasNoTools = flagsBeforeSeparator.includes("--no-tools");

		async function ensureActiveRule(forceRefresh = false): Promise<ActiveRexRule | null> {
			if (!forceRefresh && cachedRule !== undefined) return cachedRule;
			cachedRule = await fetchActiveRule();
			return cachedRule;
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

		function maybeVerifyTrustOnce(ctx: any): void {
			if (state.warnedUntrusted || !rexBlock) return;
			state.warnedUntrusted = true;
			void fetchRecords(rexBlock, pid).then((res) => {
				if (!res.ok || res.records.length === 0) return;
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
			});
		}

		async function reportForContext(
			ctx: any,
			opts: { forceRuleRefresh?: boolean } = {},
		): Promise<void> {
			if (!ctx?.hasUI) return;
			if (platform === "win32") {
				state.lastSkipReason = "unsupported_platform_win32";
				return;
			}
			if (getUid() === 0) {
				state.lastSkipReason = "unsupported_root_user";
				return;
			}
			if (!state.token) {
				state.lastSkipReason = state.tokenInvalid ? "invalid_osc7577_token" : "no_osc7577_token";
				return;
			}
			if (!checkTty()) {
				state.lastSkipReason = "no_tty";
				return;
			}

			const sessionId: string = ctx.sessionManager?.getSessionId?.() ?? "";
			const sessionFile: string = ctx.sessionManager?.getSessionFile?.() ?? "";
			const sessionCwd: string = ctx.cwd ?? state.launchCwd;

			if (!sessionId || !isValidUuid(sessionId)) {
				clearIfPreviouslyReported("invalid_session_id");
				return;
			}
			if (!sessionFile) {
				clearIfPreviouslyReported("ephemeral_session");
				return;
			}
			if (!fileExists(sessionFile)) {
				state.pendingSessionId = sessionId;
				state.lastSkipReason = "deferred_until_session_on_disk";
				return;
			}

			const activeRule = await ensureActiveRule(opts.forceRuleRefresh);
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
				return;
			}

			const verb = config.resumeMode === "restore" ? "--restore" : "--resume";
			const argv = ["omp", verb, sessionId, ...filtered.flags];
			const timestamp = nextMonotonicTime(state, nowMs());
			const formatted = formatOsc7577Report({
				pid,
				time: timestamp,
				argv,
				cwd: state.launchCwd,
				token: state.token,
			});

			if (!formatted.ok) {
				clearIfPreviouslyReported(formatted.reason);
				return;
			}

			if (writeOscAtomic(formatted.sequence, sink)) {
				state.hasReported = true;
				state.pendingSessionId = null;
				state.lastSkipReason = null;
				state.lastReport = {
					argv,
					cwd: state.launchCwd,
					timestamp,
					sessionId,
					sequenceBytes: formatted.bytes,
				};
				maybeVerifyTrustOnce(ctx);
			}
		}

		pi.on("session_start", async (_event: any, ctx: any) => {
			await reportForContext(ctx);
		});

		pi.on("session_switch", async (_event: any, ctx: any) => {
			await reportForContext(ctx);
		});

		const flushDeferred = async (_event: any, ctx: any) => {
			if (!ctx?.hasUI || !state.pendingSessionId) return;
			await reportForContext(ctx);
		};
		pi.on("agent_start", flushDeferred);
		pi.on("agent_end", flushDeferred);

		pi.on("before_agent_start", (event: any, ctx: any) => {
			if (!ctx?.hasUI || !config.sessionContext || !rexBlock || launchHasNoTools) {
				return;
			}
			const next = appendRexContext(event?.systemPrompt, rexBlock);
			if (next !== undefined && next !== event?.systemPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.registerCommand("rex", {
			description:
				"Inspect Rex integration status, print or write resume.trust.omp rule, or force OSC 7577 report",
			handler: async (rawArgs: string, ctx: any) => {
				const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
				const sub = tokens[0] ?? "status";

				if (sub === "rule") {
					const writeFlag = tokens.includes("--write");
					const variant: RuleVariant = tokens.includes("minimal") ? "minimal" : "full";
					if (writeFlag) {
						try {
							const dest = persistRuleFile(variant);
							ctx.ui?.notify?.(
								[
									`Wrote Rex ${variant} rule to ${dest} (mode 0600).`,
									'Add `require("omp-resume")` to ~/.config/rex/init.lua, then run:',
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
							"After adding to ~/.config/rex/init.lua, run: rex config check && rex config reload",
						].join("\n"),
						"info",
					);
					return;
				}

				if (sub === "report") {
					await reportForContext(ctx, { forceRuleRefresh: true });
					const summary = state.lastReport
						? `Reported: ${state.lastReport.argv.join(" ")} (cwd: ${state.lastReport.cwd}, ${state.lastReport.sequenceBytes}B)`
						: `Skipped: ${state.lastSkipReason ?? "unknown"}`;
					ctx.ui?.notify?.(summary, state.lastReport ? "info" : "warning");
					return;
				}

				const activeRule = await ensureActiveRule(true);
				const lines: string[] = [
					"omp-rex status",
					`  REX_BLOCK: ${rexBlock ?? "(unset)"}`,
					`  OSC7577_TOKEN: ${state.tokenCaptured ? "captured & scrubbed" : state.tokenInvalid ? "invalid format" : "absent"}`,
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
				if (activeRule) {
					const drift = detectRuleDrift(activeRule);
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
