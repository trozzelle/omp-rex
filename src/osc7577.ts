import { createHash } from "node:crypto";

export const OSC7577_MAX_BYTES = 2048;
export const OSC7577_MAX_ARGS = 64;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CODEPOINT_RE = /[\u0000-\u001F\u007F\u0080-\u009F]/u;

export type Osc7577Result =
	| { ok: true; sequence: string; bytes: number }
	| { ok: false; reason: string };

export function isValidUuid(value: string): boolean {
	return UUID_RE.test(value);
}

export function hasDisallowedControlChars(value: string): boolean {
	return CONTROL_CODEPOINT_RE.test(value);
}

export function isValidUtf8RoundTrip(value: string): boolean {
	return Buffer.from(value, "utf8").toString("utf8") === value;
}

export function computeOsc7577Mac(bodyWithoutMac: string, token: string): string {
	return createHash("sha256").update(`${bodyWithoutMac}:${token}`, "utf8").digest("hex");
}

function validateTextValue(value: string, label: string): string | null {
	if (!isValidUtf8RoundTrip(value)) return `${label}_invalid_utf8`;
	if (hasDisallowedControlChars(value)) return `${label}_control_char`;
	return null;
}

function validatePidAndTime(pid: number, time: number): string | null {
	if (!Number.isInteger(pid) || pid < 1) return "invalid_pid";
	if (!Number.isInteger(time) || time < 1) return "invalid_time";
	return null;
}

export function formatOsc7577Report(params: {
	pid: number;
	time: number;
	argv: string[];
	cwd?: string;
	token: string;
}): Osc7577Result {
	const { pid, time, argv, cwd, token } = params;
	const headerErr = validatePidAndTime(pid, time);
	if (headerErr) return { ok: false, reason: headerErr };
	if (!token) return { ok: false, reason: "missing_token" };

	if (argv.length === 0) return { ok: false, reason: "empty_argv" };
	if (argv.length > OSC7577_MAX_ARGS) return { ok: false, reason: "argv_exceeds_limit" };

	const prog = argv[0];
	if (!prog || prog.startsWith("-")) return { ok: false, reason: "invalid_argv0" };
	if (prog.includes("/") && !prog.startsWith("/")) return { ok: false, reason: "relative_argv0" };

	const encodedArgs: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const err = validateTextValue(argv[i], `argv_${i}`);
		if (err) return { ok: false, reason: err };
		encodedArgs.push(Buffer.from(argv[i], "utf8").toString("base64"));
	}

	let body = `pid=${pid}:time=${time}:argv=${encodedArgs.join(",")}`;
	if (cwd !== undefined) {
		if (!cwd.startsWith("/")) return { ok: false, reason: "relative_cwd" };
		const cwdErr = validateTextValue(cwd, "cwd");
		if (cwdErr) return { ok: false, reason: cwdErr };
		body += `:cwd=${Buffer.from(cwd, "utf8").toString("base64")}`;
	}

	const mac = computeOsc7577Mac(body, token);
	const sequence = `\x1b]7577;${body}:mac=${mac}\x1b\\`;
	const bytes = Buffer.byteLength(sequence, "utf8");
	if (bytes > OSC7577_MAX_BYTES) return { ok: false, reason: "sequence_exceeds_2048_bytes" };

	return { ok: true, sequence, bytes };
}

export function formatOsc7577Clear(params: {
	pid: number;
	time: number;
	token: string;
}): Osc7577Result {
	const { pid, time, token } = params;
	const headerErr = validatePidAndTime(pid, time);
	if (headerErr) return { ok: false, reason: headerErr };
	if (!token) return { ok: false, reason: "missing_token" };

	const body = `pid=${pid}:time=${time}:clear=1`;
	const mac = computeOsc7577Mac(body, token);
	const sequence = `\x1b]7577;${body}:mac=${mac}\x1b\\`;
	const bytes = Buffer.byteLength(sequence, "utf8");
	if (bytes > OSC7577_MAX_BYTES) return { ok: false, reason: "sequence_exceeds_2048_bytes" };

	return { ok: true, sequence, bytes };
}
