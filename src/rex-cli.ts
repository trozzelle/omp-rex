import { execFile } from "node:child_process";
import fs from "node:fs";
import type { ActiveRexRule } from "./cli-flags.ts";
import { isValidRexBlock } from "./rex-context.ts";
import { parseRexConfigCheckJson } from "./rex-rule.ts";

export const MAC_APP_REX_BIN =
	"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";

export type ActiveRuleQueryResult =
	| { ok: true; rule: ActiveRexRule | null }
	| { ok: false; error: string };

export interface RexResumeRecord {
	ownerPid: number | null;
	trusted: boolean;
	rule?: string;
	untrustedReason?: string;
	command?: string[];
	reportedCommand?: string[];
}

function execRexBin(
	bin: string,
	args: string[],
	timeoutMs: number,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string; enoent?: boolean }> {
	return new Promise((resolve) => {
		execFile(
			bin,
			args,
			{ timeout: timeoutMs, encoding: "utf8", maxBuffer: 512 * 1024 },
			(err, stdout) => {
				if (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code === "ENOENT") {
						resolve({ ok: false, error: "rex_not_found", enoent: true });
						return;
					}
					const killed = (err as { killed?: boolean }).killed === true;
					resolve({ ok: false, error: killed ? "rex_timeout" : err.message });
					return;
				}
				resolve({ ok: true, stdout });
			},
		);
	});
}

async function runRex(
	args: string[],
	timeoutMs: number,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	const first = await execRexBin("rex", args, timeoutMs);
	if (first.ok) return first;
	if (first.enoent && process.platform === "darwin" && fs.existsSync(MAC_APP_REX_BIN)) {
		const fallback = await execRexBin(MAC_APP_REX_BIN, args, timeoutMs);
		if (fallback.ok) return fallback;
		return { ok: false, error: fallback.error };
	}
	return { ok: false, error: first.error };
}

export async function queryActiveRexRuleDetailed(
	timeoutMs: number = 1500,
): Promise<ActiveRuleQueryResult> {
	const res = await runRex(["config", "check", "--json"], timeoutMs);
	if (!res.ok) return res;
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(res.stdout);
	} catch {
		return { ok: false, error: "invalid_rex_json" };
	}
	if (!parsedJson || typeof parsedJson !== "object") {
		return { ok: false, error: "invalid_rex_json" };
	}
	return { ok: true, rule: parseRexConfigCheckJson(res.stdout) };
}

export async function queryActiveRexRule(timeoutMs: number = 1500): Promise<ActiveRexRule | null> {
	const res = await queryActiveRexRuleDetailed(timeoutMs);
	return res.ok ? res.rule : null;
}

export function parseResumeRecordsJsonDetailed(
	rawJson: string,
	ownerPid: number,
): { ok: true; records: RexResumeRecord[] } | { ok: false; error: string } {
	let data: unknown;
	try {
		data = JSON.parse(rawJson);
	} catch {
		return { ok: false, error: "invalid_rex_json" };
	}
	if (!data || typeof data !== "object") {
		return { ok: false, error: "invalid_rex_json" };
	}
	const records = (data as Record<string, unknown>).records;
	if (!Array.isArray(records)) {
		return { ok: false, error: "invalid_rex_json" };
	}

	const out: RexResumeRecord[] = [];
	for (const r of records) {
		if (!r || typeof r !== "object") continue;
		const rec = r as Record<string, unknown>;
		const owner =
			rec.owner && typeof rec.owner === "object" ? (rec.owner as Record<string, unknown>) : null;
		const pid = typeof owner?.pid === "number" ? owner.pid : null;
		if (pid !== ownerPid) continue;
		out.push({
			ownerPid: pid,
			trusted: rec.trusted === true,
			rule: typeof rec.rule === "string" ? rec.rule : undefined,
			untrustedReason:
				typeof rec.untrusted_reason === "string" ? rec.untrusted_reason : undefined,
			command: Array.isArray(rec.command) ? rec.command.map(String) : undefined,
			reportedCommand: Array.isArray(rec.reported_command)
				? rec.reported_command.map(String)
				: undefined,
		});
	}
	return { ok: true, records: out };
}

export function parseResumeRecordsJson(rawJson: string, ownerPid: number): RexResumeRecord[] {
	const res = parseResumeRecordsJsonDetailed(rawJson, ownerPid);
	return res.ok ? res.records : [];
}

export async function queryProgramResumeRecords(
	rexBlock: string,
	ownerPid: number,
	timeoutMs: number = 1500,
): Promise<{ ok: true; records: RexResumeRecord[] } | { ok: false; error: string }> {
	if (!isValidRexBlock(rexBlock)) {
		return { ok: false, error: "invalid_rex_block" };
	}
	const res = await runRex(["block", "call", "-b", rexBlock, "program_resume_records"], timeoutMs);
	if (!res.ok) return res;
	return parseResumeRecordsJsonDetailed(res.stdout, ownerPid);
}
