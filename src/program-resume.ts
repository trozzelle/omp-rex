import fs from "node:fs";
import os from "node:os";
import { buildResumeCommand, inspectLaunchArgs } from "./cli-flags.ts";
import { loadConfig, resolveConfigPath, type OmpRexConfig } from "./config.ts";
import { isValidUuid } from "./osc7577.ts";
import {
	getProcessLedger,
	type LedgerSnapshot,
	type ProcessLedger,
	type ResumeReport,
} from "./process-ledger.ts";
import {
	createRexClient,
	isValidRexBlock,
	type ResumeRecordsQueryResult,
	type RexClient,
	type RexTrustRule,
	type RexTrustRuleQueryResult,
} from "./rex.ts";
import { nodeTerminalAdapter, type TerminalPort } from "./terminal.ts";

export interface HostPort {
	readonly platform: NodeJS.Platform;
	readonly pid: number;
	readonly env: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir: string;
	getUid(): number;
	nowMs(): number;
	fileExists(filePath: string): boolean;
}

export const nodeHostAdapter: HostPort = {
	get platform() {
		return process.platform;
	},
	get pid() {
		return process.pid;
	},
	get env() {
		return process.env;
	},
	get homeDir() {
		return os.homedir();
	},
	getUid() {
		return typeof process.getuid === "function" ? process.getuid() : 1000;
	},
	nowMs() {
		return Date.now();
	},
	fileExists(filePath: string) {
		return fs.existsSync(filePath);
	},
};

export type NotifyLevel = "info" | "warning" | "error";
export type NotifyFn = (message: string, level?: NotifyLevel) => void;

export interface SessionTarget {
	readonly hasUI: boolean;
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly cwd?: string;
	readonly notify?: NotifyFn;
}

export type ReportTrigger = "lifecycle" | "deferred_flush" | "manual";

export type ReportOutcome =
	| { readonly status: "reported"; readonly report: ResumeReport }
	| { readonly status: "skipped"; readonly reason: string }
	| { readonly status: "superseded" }
	| { readonly status: "idle" };

export interface ProgramResumeStatus {
	readonly rexBlock: string | null;
	readonly ledger: LedgerSnapshot;
	readonly config: OmpRexConfig;
	readonly configWarning?: string;
	readonly inlinePromptWarning: boolean;
	readonly trustRule: RexTrustRuleQueryResult;
	readonly ruleDrift: readonly string[];
	readonly serverRecords: ResumeRecordsQueryResult | null;
}

export interface ProgramResumeOptions {
	readonly ledger?: ProcessLedger;
	readonly config?: OmpRexConfig;
	readonly configWarning?: string;
	readonly host?: HostPort;
	readonly terminal?: TerminalPort;
	readonly rex?: RexClient;
}

export interface ProgramResume {
	readonly rexBlock: string | null;
	readonly hasNoTools: boolean;
	readonly config: OmpRexConfig;
	report(target: SessionTarget, trigger?: ReportTrigger): Promise<ReportOutcome>;
	inspect(): Promise<ProgramResumeStatus>;
}

export interface ProgramResumeTestHandle {
	readonly programResume: ProgramResume;
	settle(): Promise<void>;
}

export function createProgramResumeForTest(
	options: ProgramResumeOptions = {},
): ProgramResumeTestHandle {
	const ledger = options.ledger ?? getProcessLedger();
	const host = options.host ?? nodeHostAdapter;
	const terminal = options.terminal ?? nodeTerminalAdapter;
	const rex =
		options.rex ??
		createRexClient({
			env: host.env,
			homeDir: host.homeDir,
		});
	const loaded = options.config
		? { config: options.config, warning: options.configWarning }
		: loadConfig(resolveConfigPath(host.env, host.homeDir));
	const config = loaded.config;
	const configWarning = loaded.warning;

	const rexBlockRaw = host.env.REX_BLOCK;
	const rexBlock = isValidRexBlock(rexBlockRaw) ? rexBlockRaw : null;
	const launchInfo = inspectLaunchArgs(ledger.launch.argv);

	// Per-instance caches & concurrency guards (reset cleanly on module re-evaluation).
	let cachedRule: RexTrustRule | null | undefined;
	let ruleGeneration = 0;
	let inFlightRule: { generation: number; promise: Promise<RexTrustRuleQueryResult> } | null = null;
	let reportGeneration = 0;
	let inFlightReport: {
		sessionId: string;
		sessionFile: string;
		sessionCwd: string;
		generation: number;
		promise: Promise<ReportOutcome>;
	} | null = null;
	let verifyTrustPromise: Promise<void> | null = null;

	async function ensureTrustRule(forceRefresh = false): Promise<RexTrustRuleQueryResult> {
		if (!forceRefresh) {
			if (cachedRule !== undefined) return { ok: true, rule: cachedRule };
			if (inFlightRule) return inFlightRule.promise;
		}
		const generation = ++ruleGeneration;
		const promise = rex
			.queryTrustRule()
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

	function clearIfPreviouslyReported(reason: string, pendingSessionId?: string | null): void {
		const snap = ledger.snapshot();
		if (!snap.hasReported) {
			ledger.record({ kind: "skipped", reason, pendingSessionId: pendingSessionId ?? null });
			return;
		}
		const cleared = ledger.mintSequence({
			kind: "clear",
			pid: host.pid,
			nowMs: host.nowMs(),
		});
		if (cleared.ok && terminal.writeOsc(cleared.sequence)) {
			ledger.record({ kind: "cleared", reason, pendingSessionId: pendingSessionId ?? null });
		} else {
			ledger.record({ kind: "skipped", reason, pendingSessionId: pendingSessionId ?? null });
		}
	}

	function maybeVerifyTrustOnce(notify?: NotifyFn): void {
		if (ledger.snapshot().warnedUntrusted || verifyTrustPromise !== null || !rexBlock) return;
		const check = rex
			.queryResumeRecords(rexBlock, host.pid)
			.then((res) => {
				if (!res.ok || res.records.length === 0) return;
				const rec = res.records.find((r) => r.chosen) ?? res.records[0];
				if (rec.trusted) {
					ledger.record({ kind: "trust_latched" });
					return;
				}
				if (!notify) return;
				const reason = rec.untrustedReason ?? "untrusted";
				const hint =
					reason === "no_rule"
						? " Run `/rex rule` to add a Rex trust rule."
						: " Run `/rex` for details.";
				notify(`omp-rex: Rex did not trust this resume record (${reason}).${hint}`, "warning");
				ledger.record({ kind: "trust_latched" });
			})
			.catch(() => {
				// Best-effort trust verification; retry on a later report.
			})
			.finally(() => {
				if (verifyTrustPromise === check) {
					verifyTrustPromise = null;
				}
			});
		verifyTrustPromise = check;
	}

	async function report(
		target: SessionTarget,
		trigger: ReportTrigger = "lifecycle",
	): Promise<ReportOutcome> {
		if (trigger === "deferred_flush") {
			if (!target.hasUI || !ledger.snapshot().pendingSessionId) {
				return { status: "idle" };
			}
		}

		if (!target.hasUI) return { status: "skipped", reason: "no_ui" };
		if (host.platform === "win32") {
			invalidateInFlightReport();
			ledger.record({ kind: "skipped", reason: "unsupported_platform_win32" });
			return { status: "skipped", reason: "unsupported_platform_win32" };
		}
		if (host.getUid() === 0) {
			invalidateInFlightReport();
			ledger.record({ kind: "skipped", reason: "unsupported_root_user" });
			return { status: "skipped", reason: "unsupported_root_user" };
		}

		const snap = ledger.snapshot();
		if (!snap.tokenCaptured) {
			invalidateInFlightReport();
			const reason =
				snap.unavailableReason ??
				(snap.tokenInvalid ? "invalid_osc7577_token" : "no_osc7577_token");
			ledger.record({ kind: "skipped", reason });
			return { status: "skipped", reason };
		}
		if (!terminal.isInteractiveTty()) {
			invalidateInFlightReport();
			ledger.record({ kind: "skipped", reason: "no_tty" });
			return { status: "skipped", reason: "no_tty" };
		}

		const sessionId = target.sessionId;
		const sessionFile = target.sessionFile;
		const sessionCwd = target.cwd || ledger.launch.cwd;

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
		if (!host.fileExists(sessionFile)) {
			invalidateInFlightReport();
			clearIfPreviouslyReported("deferred_until_session_on_disk", sessionId);
			return { status: "skipped", reason: "deferred_until_session_on_disk" };
		}

		const forceRuleRefresh = trigger === "manual";
		if (
			!forceRuleRefresh &&
			inFlightReport &&
			inFlightReport.sessionId === sessionId &&
			inFlightReport.sessionFile === sessionFile &&
			inFlightReport.sessionCwd === sessionCwd
		) {
			return inFlightReport.promise;
		}

		ledger.record({ kind: "pending_cleared", ifNotSessionId: sessionId });

		const generation = invalidateInFlightReport();
		const promise = (async (): Promise<ReportOutcome> => {
			try {
				const ruleResult = await ensureTrustRule(forceRuleRefresh);
				if (generation !== reportGeneration) {
					return { status: "superseded" };
				}
				const trustRule = ruleResult.ok ? ruleResult.rule : null;

				const built = buildResumeCommand({
					sessionId,
					launch: ledger.launch,
					resumeMode: config.resumeMode,
					sessionCwd,
					allowEnvVars: config.allowEnvVars,
					trustRule,
				});

				if (!built.ok) {
					clearIfPreviouslyReported(built.reason);
					return { status: "skipped", reason: built.reason };
				}

				const minted = ledger.mintSequence({
					kind: "report",
					pid: host.pid,
					argv: built.argv,
					cwd: ledger.launch.cwd,
					nowMs: host.nowMs(),
				});

				if (!minted.ok) {
					clearIfPreviouslyReported(minted.reason);
					return { status: "skipped", reason: minted.reason };
				}

				if (terminal.writeOsc(minted.sequence)) {
					const record: ResumeReport = {
						argv: built.argv,
						cwd: ledger.launch.cwd,
						timestamp: minted.timestamp,
						sessionId,
						sequenceBytes: minted.bytes,
					};
					ledger.record({ kind: "reported", report: record });
					maybeVerifyTrustOnce(target.notify);
					return { status: "reported", report: record };
				}

				ledger.record({ kind: "skipped", reason: "terminal_write_failed" });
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

	async function inspect(): Promise<ProgramResumeStatus> {
		const trustRule = await ensureTrustRule(true);
		const rule = trustRule.ok ? trustRule.rule : null;
		const ruleDrift = rule ? rex.detectRuleDrift(rule, config.resumeMode) : [];
		const serverRecords = rexBlock ? await rex.queryResumeRecords(rexBlock, host.pid) : null;

		return {
			rexBlock,
			ledger: ledger.snapshot(),
			config,
			configWarning,
			inlinePromptWarning: launchInfo.inlinePromptWarning,
			trustRule,
			ruleDrift,
			serverRecords,
		};
	}

	async function settle(): Promise<void> {
		if (verifyTrustPromise) {
			await verifyTrustPromise;
		}
	}

	return {
		programResume: {
			rexBlock,
			hasNoTools: launchInfo.hasNoTools,
			config,
			report,
			inspect,
		},
		settle,
	};
}

export function createProgramResume(options: ProgramResumeOptions = {}): ProgramResume {
	return createProgramResumeForTest(options).programResume;
}
