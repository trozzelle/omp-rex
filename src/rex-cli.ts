import { execFile } from "node:child_process";
import type { ActiveRexRule } from "./cli-flags.ts";
import { parseRexConfigCheckJson } from "./rex-rule.ts";

export interface RexResumeRecord {
	ownerPid: number | null;
	trusted: boolean;
	rule?: string;
	untrustedReason?: string;
	command?: string[];
	reportedCommand?: string[];
}

function runRex(
	args: string[],
	timeoutMs: number,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	return new Promise((resolve) => {
		execFile(
			"rex",
			args,
			{ timeout: timeoutMs, encoding: "utf8", maxBuffer: 512 * 1024 },
			(err, stdout) => {
				if (err) {
					const code = (err as NodeJS.ErrnoException).code;
					resolve({ ok: false, error: code === "ENOENT" ? "rex_not_found" : err.message });
					return;
				}
				resolve({ ok: true, stdout });
			},
		);
	});
}

export async function queryActiveRexRule(timeoutMs: number = 1500): Promise<ActiveRexRule | null> {
	const res = await runRex(["config", "check", "--json"], timeoutMs);
	if (!res.ok) return null;
	return parseRexConfigCheckJson(res.stdout);
}

export function parseResumeRecordsJson(rawJson: string, ownerPid: number): RexResumeRecord[] {
	let data: unknown;
	try {
		data = JSON.parse(rawJson);
	} catch {
		return [];
	}
	if (!data || typeof data !== "object") return [];
	const records = (data as Record<string, unknown>).records;
	if (!Array.isArray(records)) return [];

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
	return out;
}

export async function queryProgramResumeRecords(
	rexBlock: string,
	ownerPid: number,
	timeoutMs: number = 1500,
): Promise<{ ok: true; records: RexResumeRecord[] } | { ok: false; error: string }> {
	const res = await runRex(["block", "call", "-b", rexBlock, "program_resume_records"], timeoutMs);
	if (!res.ok) return res;
	return { ok: true, records: parseResumeRecordsJson(res.stdout, ownerPid) };
}
