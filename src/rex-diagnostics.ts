import type { TokenStatus } from "./process-ledger.ts";
import type { NotifyLevel, ProgramResume, SessionTarget } from "./program-resume.ts";
import type { RexClient, RuleVariant } from "./rex.ts";

export interface DiagnosticsNotification {
	readonly message: string;
	readonly level: NotifyLevel;
}

export interface RexDiagnosticsDeps {
	readonly programResume: Pick<ProgramResume, "report" | "inspect">;
	readonly rex: Pick<RexClient, "renderRule" | "writeRuleFile">;
}

function formatTokenStatus(status: TokenStatus): string {
	switch (status) {
		case "scrubbed":
			return "captured & scrubbed";
		case "js_only":
			return "captured (JS env scrubbed; C environ scrub unavailable)";
		case "invalid":
			return "invalid format";
		case "absent":
			return "absent";
	}
}

export async function runRexDiagnostics(
	rawArgs: string,
	target: SessionTarget,
	deps: RexDiagnosticsDeps,
): Promise<DiagnosticsNotification> {
	const { programResume, rex } = deps;
	const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
	const sub = tokens[0] ?? "status";

	if (sub === "rule") {
		const writeFlag = tokens.includes("--write");
		const variant: RuleVariant = tokens.includes("minimal") ? "minimal" : "full";
		if (writeFlag) {
			try {
				const written = rex.writeRuleFile(variant);
				return {
					level: "info",
					message: [
						`Wrote Rex ${variant} rule to ${written.path} (mode 0600).`,
						`Add \`require("omp-resume")\` to ${written.initLuaPath}, then run:`,
						"  rex config check && rex config reload",
					].join("\n"),
				};
			} catch (err) {
				return {
					level: "error",
					message: `Failed to write Rex rule: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}
		const rendered = rex.renderRule(variant);
		return {
			level: "info",
			message: [
				rendered.lua.trimEnd(),
				"",
				`After adding to ${rendered.initLuaHint}, run: rex config check && rex config reload`,
			].join("\n"),
		};
	}

	if (sub === "report") {
		const outcome = await programResume.report(target, "manual");
		if (outcome.status === "reported") {
			return {
				level: "info",
				message: `Reported: ${outcome.report.argv.join(" ")} (cwd: ${outcome.report.cwd}, ${outcome.report.sequenceBytes}B)`,
			};
		}
		return {
			level: "warning",
			message: `Skipped: ${outcome.status === "skipped" ? outcome.reason : outcome.status}`,
		};
	}

	if (sub !== "status") {
		return {
			level: "warning",
			message: `Unknown /rex subcommand "${sub}". Usage: /rex [status | report | rule [full|minimal] [--write]]`,
		};
	}

	const status = await programResume.inspect();
	const lines: string[] = [
		"omp-rex status",
		`  REX_BLOCK: ${status.rexBlock ?? "(unset)"}`,
		`  OSC7577_TOKEN: ${formatTokenStatus(status.ledger.tokenStatus)}`,
		`  Config: resumeMode=${status.config.resumeMode}, sessionContext=${status.config.sessionContext}, allowEnvVars=[${status.config.allowEnvVars.join(", ")}]`,
	];

	if (status.configWarning) {
		lines.push(`  Config warning: ${status.configWarning}`);
	}
	if (status.ledger.launch.nestedTerminal) {
		lines.push(
			`  Warning: nested terminal (${status.ledger.launch.nestedTerminal}) detected — Rex silently drops OSC 7577 reports inside multiplexers/script.`,
		);
	}
	if (status.inlinePromptWarning) {
		lines.push(
			"  Warning: inline --system-prompt/--append-system-prompt is stored plaintext in Rex snapshots and may exceed the 2048B limit; prefer --system-prompt-template.",
		);
	}

	if (!status.trustRule.ok) {
		lines.push(`  Rex rule: unavailable (${status.trustRule.error})`);
	} else if (status.trustRule.rule) {
		const rule = status.trustRule.rule;
		lines.push(
			`  Rex rule: ${rule.hasFlagsTable ? `full (${Object.keys(rule.flags).length} flags)` : "minimal (no flags)"}`,
		);
		if (status.ruleDrift.length > 0) {
			lines.push(`  Rule drift: ${status.ruleDrift.slice(0, 5).join("; ")}`);
		}
	} else {
		lines.push("  Rex rule: none detected (run `/rex rule`)");
	}

	if (status.ledger.lastReport) {
		lines.push(
			`  Last report: ${status.ledger.lastReport.argv.join(" ")} (${status.ledger.lastReport.sequenceBytes}B)`,
		);
		lines.push(`  Report cwd: ${status.ledger.lastReport.cwd}`);
		if (status.ledger.lastSkipReason) {
			lines.push(`  Last skip: ${status.ledger.lastSkipReason}`);
		}
	} else {
		lines.push(`  Last report: none (${status.ledger.lastSkipReason ?? "not yet reported"})`);
	}

	if (status.serverRecords) {
		if (status.serverRecords.ok) {
			if (status.serverRecords.records.length === 0) {
				lines.push("  Rex server record: none for this PID");
			} else {
				const r =
					status.serverRecords.records.find((rec) => rec.chosen) ??
					status.serverRecords.records[0];
				const sourceSuffix = r.source === "detected" ? ", source=detected" : "";
				lines.push(
					r.trusted
						? `  Rex server record: trusted (rule=${r.rule ?? "unknown"}${sourceSuffix})`
						: `  Rex server record: UNTRUSTED (${r.untrustedReason ?? "unknown"}${sourceSuffix})`,
				);
				if (r.reportedCommand) {
					lines.push("  Note: Rex rewrote reported_command (flags filtered by rule).");
				}
			}
		} else {
			lines.push(`  Rex server check: unavailable (${status.serverRecords.error})`);
		}
	}

	return { level: "info", message: lines.join("\n") };
}
