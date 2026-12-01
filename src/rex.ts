import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OMP_FLAG_SPECS, getOmpFlagSpec, type FlagValuesArity } from "./cli-flags.ts";
import type { PaneSpawnPlacement } from "./config.ts";

export const MAC_APP_REX_BIN =
	"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";

const REX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type RuleVariant = "full" | "minimal";
export type RexFlagValuesArity = FlagValuesArity | "many";
export type RexFlagAction = "keep" | "drop" | "refuse";

export interface RexTrustFlagRule {
	readonly action: RexFlagAction;
	/** Omitted when a bare scalar override in `changes` inherits arity from the base rule. */
	readonly values?: RexFlagValuesArity;
}

export type RexSessionMatcher =
	| { readonly kind: "under"; readonly dir: string }
	| { readonly kind: "uuid" };

export interface RexTrustRule {
	readonly hasFlagsTable: boolean;
	readonly flags: Readonly<Record<string, RexTrustFlagRule>>;
	readonly program?: string;
	readonly allowedVerbs?: readonly ("--resume" | "--restore")[];
	readonly sessionMatcher?: RexSessionMatcher;
}

export interface RuleGenerationOptions {
	readonly ompBinPath?: string;
	readonly sessionsDir?: string;
}

export type RexTrustRuleQueryResult =
	| { readonly ok: true; readonly rule: RexTrustRule | null }
	| { readonly ok: false; readonly error: string };

export interface RexResumeRecord {
	readonly ownerPid: number | null;
	readonly trusted: boolean;
	readonly chosen?: boolean;
	readonly source?: string;
	readonly rule?: string;
	readonly untrustedReason?: string;
	readonly command?: readonly string[];
	readonly reportedCommand?: readonly string[];
}

export type ResumeRecordsQueryResult =
	| { readonly ok: true; readonly records: readonly RexResumeRecord[] }
	| { readonly ok: false; readonly error: string };

export interface RexBlockInfo {
	readonly blockId: string;
	readonly label: string;
	readonly creatorName: string;
	readonly flavor: string;
	readonly placement: string;
	readonly windowId?: string;
}

export type RexBlockInspectResult =
	| { readonly ok: true; readonly sessionId: string; readonly block: RexBlockInfo }
	| { readonly ok: false; readonly error: string };

export type RexBlockListResult =
	| { readonly ok: true; readonly blocks: readonly RexBlockInfo[] }
	| { readonly ok: false; readonly error: string };

export interface RexSpawnOptions {
	readonly sessionId: string;
	readonly anchorBlockId: string;
	readonly command: readonly string[];
	readonly cwd: string;
	readonly label: string;
	readonly placement: PaneSpawnPlacement;
	readonly ratio?: number;
	readonly focus?: boolean;
	readonly keepOpen?: boolean;
	readonly shell?: "login" | "interactive" | "none";
}

export type RexSpawnResult =
	| {
			readonly ok: true;
			readonly blockId: string;
			readonly placement: PaneSpawnPlacement;
			readonly warning?: string;
	  }
	| { readonly ok: false; readonly error: string };

export type RexCaptureResult =
	| { readonly ok: true; readonly text: string }
	| { readonly ok: false; readonly error: string };

export type RexSimpleResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface RexForegroundProcess {
	readonly pid: number;
	readonly name: string;
	readonly cwd?: string;
}

export type RexBlockProcessResult =
	| { readonly ok: true; readonly foreground: RexForegroundProcess | null }
	| { readonly ok: false; readonly error: string };

export interface RexListeningPort {
	readonly address: string;
	readonly port: number;
	readonly protocol: string;
	readonly pid?: number;
}

export type RexBlockPortsResult =
	| { readonly ok: true; readonly ports: readonly RexListeningPort[] }
	| { readonly ok: false; readonly error: string };

export interface RexProgramStatus {
	readonly state: string;
	readonly app?: string;
	readonly message?: string;
}

export type RexBlockProgramStatusResult =
	| { readonly ok: true; readonly status: RexProgramStatus | null }
	| { readonly ok: false; readonly error: string };

export interface RexEventStreamHandle {
	onLine(cb: (line: string) => void): void;
	onClose(cb: (code: number | null, error?: string) => void): void;
	kill(): void;
}

export type ProcessExecResult =
	| { readonly ok: true; readonly stdout: string }
	| { readonly ok: false; readonly error: string; readonly enoent?: boolean };

export interface RexProcessPort {
	readonly platform: NodeJS.Platform;
	exec(bin: string, args: readonly string[], timeoutMs: number): Promise<ProcessExecResult>;
	spawnEvents(bin: string, args: readonly string[]): RexEventStreamHandle;
	hasBinary(binPath: string): boolean;
}

export const nodeRexProcessAdapter: RexProcessPort = {
	platform: process.platform,
	exec(bin, args, timeoutMs) {
		return new Promise((resolve) => {
			execFile(
				bin,
				[...args],
				{ timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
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
	},
	spawnEvents(bin, args) {
		const child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
		const lineListeners: Array<(line: string) => void> = [];
		const closeListeners: Array<(code: number | null, error?: string) => void> = [];
		let buffer = "";
		let closed = false;
		let stderrBuf = "";

		const emitClose = (code: number | null, error?: string) => {
			if (closed) return;
			closed = true;
			if (buffer.length > 0) {
				const trailing = buffer.replace(/\r$/, "");
				buffer = "";
				if (trailing.length > 0) {
					for (const cb of lineListeners) cb(trailing);
				}
			}
			for (const cb of closeListeners) cb(code, error);
		};

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			buffer += chunk;
			const parts = buffer.split(/\r?\n/);
			buffer = parts.pop() ?? "";
			for (const line of parts) {
				if (line.length === 0) continue;
				for (const cb of lineListeners) cb(line);
			}
		});

		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			if (stderrBuf.length < 4096) stderrBuf += chunk;
		});

		child.on("error", (err: Error) => {
			emitClose(null, err.message);
		});

		child.on("close", (code: number | null) => {
			const trimmedErr = stderrBuf.trim();
			emitClose(code, trimmedErr.length > 0 ? trimmedErr : undefined);
		});

		return {
			onLine(cb) {
				lineListeners.push(cb);
			},
			onClose(cb) {
				closeListeners.push(cb);
			},
			kill() {
				if (!closed) {
					try {
						child.kill("SIGTERM");
					} catch {
						// Process already exited.
					}
				}
			},
		};
	},
	hasBinary(binPath) {
		return fs.existsSync(binPath);
	},
};

export function isValidRexBlock(value: string | undefined): value is string {
	return typeof value === "string" && REX_ID_RE.test(value);
}

export function resolveOmpBinPath(execPath: string | undefined = process.execPath): string {
	if (!execPath || execPath.startsWith("~") || !path.isAbsolute(execPath)) {
		return "omp";
	}
	return execPath;
}

export function resolveOmpSessionsDir(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
	if (env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim().length > 0) {
		return path.join(env.PI_CODING_AGENT_DIR, "sessions");
	}
	const profile = (env.OMP_PROFILE || env.PI_PROFILE || "").trim();
	if (profile.length > 0) {
		return `~/.omp/profiles/${profile}/agent/sessions`;
	}
	return "~/.omp/agent/sessions";
}

function formatLuaFlagValue(action: "keep" | "drop", values: FlagValuesArity): string {
	if (values === 0) return `"${action}"`;
	if (values === 1) return `{ "${action}", values = 1 }`;
	return `{ "${action}", values = "optional" }`;
}

export function generateRexRuleLua(
	variant: RuleVariant = "full",
	options: RuleGenerationOptions = {},
): string {
	const ompBin = resolveOmpBinPath(options.ompBinPath);
	const sessionsDir = options.sessionsDir ?? "~/.omp/agent/sessions";
	const lines: string[] = [
		'-- Generated by omp-rex for omp >= 19.3.0. Load from ~/.config/rex/init.lua via: require("omp-resume")',
		"-- Do not edit: `/rex rule --write` overwrites this file. Put changes in init.lua",
		"-- after the require line, for example:",
		'--   rex.set("resume.trust.omp.dir", { "~/code", "~/Development" })',
		'--   rex.set("resume.trust.omp.env.PI_CODING_AGENT_DIR", "keep") -- Rex server >= 0.1.0-preview.27',
		'rex.set("resume.trust.omp", {',
		`  command = { ${JSON.stringify(ompBin)}, "--restore", rex.match.under(${JSON.stringify(sessionsDir)}) },`,
	];

	if (variant === "full") {
		lines.push("  flags = {");
		for (const spec of OMP_FLAG_SPECS) {
			if (spec.category === "refuse") continue;
			lines.push(
				`    [${JSON.stringify(spec.name)}] = ${formatLuaFlagValue(spec.category, spec.values)},`,
			);
		}
		lines.push("  },");
	}

	lines.push("})");
	return `${lines.join("\n")}\n`;
}

function normalizeAction(raw: unknown): RexFlagAction | null {
	if (raw === false) return "refuse";
	if (raw === "keep" || raw === "drop" || raw === "refuse") return raw;
	return null;
}

function normalizeArity(raw: unknown): RexFlagValuesArity | null {
	if (raw === undefined || raw === null || raw === 0 || raw === "0" || raw === "none") return 0;
	if (raw === 1 || raw === "1") return 1;
	if (raw === "optional") return "optional";
	if (raw === "many") return "many";
	return null;
}

function parseFlagRuleEntry(raw: unknown, isBareOverride = false): RexTrustFlagRule | null {
	const scalarAction = normalizeAction(raw);
	if (scalarAction !== null) {
		if (isBareOverride && (scalarAction === "keep" || scalarAction === "drop")) {
			return { action: scalarAction };
		}
		return { action: scalarAction, values: 0 };
	}
	if (raw && typeof raw === "object") {
		if (Array.isArray(raw)) {
			const action = normalizeAction(raw[0]);
			if (action !== null) {
				return { action, values: 0 };
			}
			return null;
		}
		const obj = raw as Record<string, unknown>;
		const action = normalizeAction(obj["1"] ?? obj.action ?? obj.mode);
		const values = normalizeArity(obj.values);
		if (action !== null && values !== null) {
			return { action, values };
		}
	}
	return null;
}

const OMP_FLAG_CHANGE_PREFIX = "resume.trust.omp.flags.";

function extractOverriddenFlags(rawChanges: unknown): ReadonlySet<string> {
	const overridden = new Set<string>();
	if (!Array.isArray(rawChanges)) return overridden;
	for (const entry of rawChanges) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		if (rec.removed === true || typeof rec.key !== "string") continue;
		if (rec.key.startsWith(OMP_FLAG_CHANGE_PREFIX)) {
			const flagName = rec.key.slice(OMP_FLAG_CHANGE_PREFIX.length);
			if (flagName.length > 0) overridden.add(flagName);
		}
	}
	return overridden;
}

function parseCommandProgram(rawCommand: unknown): string | undefined {
	if (!Array.isArray(rawCommand) || rawCommand.length < 1) return undefined;
	return typeof rawCommand[0] === "string" ? rawCommand[0] : undefined;
}

function parseAllowedVerbs(rawCommand: unknown): Array<"--resume" | "--restore"> | undefined {
	if (!Array.isArray(rawCommand) || rawCommand.length < 2) return undefined;
	const verbSlot = rawCommand[1];
	const candidates = Array.isArray(verbSlot)
		? verbSlot
		: typeof verbSlot === "string"
			? [verbSlot]
			: null;
	if (!candidates) return undefined;
	const verbs: Array<"--resume" | "--restore"> = [];
	for (const v of candidates) {
		if ((v === "--resume" || v === "--restore") && !verbs.includes(v)) {
			verbs.push(v);
		}
	}
	return verbs;
}

function parseSessionMatcher(rawCommand: unknown): RexSessionMatcher | undefined {
	if (!Array.isArray(rawCommand) || rawCommand.length < 3) return undefined;
	const slot = rawCommand[2];
	if (!slot || typeof slot !== "object" || Array.isArray(slot)) return undefined;
	const rec = slot as Record<string, unknown>;
	if (rec.match === "under" && typeof rec.dir === "string") {
		return { kind: "under", dir: rec.dir };
	}
	if (rec.match === "uuid") {
		return { kind: "uuid" };
	}
	return undefined;
}

export function parseRexConfigCheck(rawJson: string): RexTrustRuleQueryResult {
	let data: unknown;
	try {
		data = JSON.parse(rawJson);
	} catch {
		return { ok: false, error: "invalid_rex_json" };
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		return { ok: false, error: "invalid_rex_json" };
	}

	const obj = data as Record<string, unknown>;
	const rawRules = obj.resume_rules ?? obj.resumeRules;
	let ompEntry: Record<string, unknown> | null = null;

	if (Array.isArray(rawRules)) {
		for (const item of rawRules) {
			if (item && typeof item === "object" && (item as Record<string, unknown>).name === "omp") {
				ompEntry = item as Record<string, unknown>;
				break;
			}
		}
	} else if (rawRules && typeof rawRules === "object") {
		const maybe = (rawRules as Record<string, unknown>).omp;
		if (maybe && typeof maybe === "object") ompEntry = maybe as Record<string, unknown>;
	}

	if (!ompEntry) return { ok: true, rule: null };

	const nestedRule =
		ompEntry.rule && typeof ompEntry.rule === "object"
			? (ompEntry.rule as Record<string, unknown>)
			: ompEntry;
	if (ompEntry.enabled === false || nestedRule.enabled === false) {
		return { ok: true, rule: null };
	}

	const program = parseCommandProgram(nestedRule.command);
	const allowedVerbs = parseAllowedVerbs(nestedRule.command);
	const sessionMatcher = parseSessionMatcher(nestedRule.command);
	const rawFlags = nestedRule.flags;

	const baseRule = {
		...(program !== undefined ? { program } : {}),
		...(allowedVerbs !== undefined ? { allowedVerbs } : {}),
		...(sessionMatcher !== undefined ? { sessionMatcher } : {}),
	};

	if (!rawFlags || typeof rawFlags !== "object" || Array.isArray(rawFlags)) {
		return {
			ok: true,
			rule: { ...baseRule, hasFlagsTable: false, flags: {} },
		};
	}

	const overriddenFlags = extractOverriddenFlags(ompEntry.changes);
	const flags: Record<string, RexTrustFlagRule> = {};
	for (const [k, v] of Object.entries(rawFlags as Record<string, unknown>)) {
		const parsed = parseFlagRuleEntry(v, overriddenFlags.has(k));
		if (parsed) flags[k] = parsed;
	}
	return {
		ok: true,
		rule: { ...baseRule, hasFlagsTable: true, flags },
	};
}

export function parseResumeRecords(rawJson: string, ownerPid: number): ResumeRecordsQueryResult {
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
			chosen: typeof rec.chosen === "boolean" ? rec.chosen : undefined,
			source: typeof rec.source === "string" ? rec.source : undefined,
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

export function detectRuleDrift(
	rule: RexTrustRule,
	expected: RuleGenerationOptions = {},
): string[] {
	const diffs: string[] = [];
	const expectedBin = expected.ompBinPath ? resolveOmpBinPath(expected.ompBinPath) : undefined;
	if (rule.program !== undefined && expectedBin && rule.program !== expectedBin) {
		diffs.push(
			`command[0] is ${JSON.stringify(rule.program)} (expected ${JSON.stringify(expectedBin)} for omp >= 19.3.0; run /rex rule --write)`,
		);
	}
	if (rule.allowedVerbs !== undefined && !rule.allowedVerbs.includes("--restore")) {
		diffs.push("command does not permit --restore");
	}
	if (rule.sessionMatcher !== undefined) {
		if (rule.sessionMatcher.kind !== "under") {
			diffs.push(
				`session matcher is ${rule.sessionMatcher.kind} (expected rex.match.under for omp >= 19.3.0; run /rex rule --write)`,
			);
		} else if (expected.sessionsDir && rule.sessionMatcher.dir !== expected.sessionsDir) {
			diffs.push(
				`session dir is ${JSON.stringify(rule.sessionMatcher.dir)} (expected ${JSON.stringify(expected.sessionsDir)})`,
			);
		}
	}

	if (!rule.hasFlagsTable) return diffs;
	for (const spec of OMP_FLAG_SPECS) {
		if (spec.category === "refuse") continue;
		const live = rule.flags[spec.name];
		if (!live) {
			diffs.push(`missing ${spec.name} in Rex rule`);
		} else if (live.action === "refuse") {
			continue;
		} else if (live.values !== undefined && live.values !== spec.values) {
			diffs.push(`${spec.name} arity differs (rule=${live.values}, catalog=${spec.values})`);
		} else if (spec.category === "drop" && live.action === "keep") {
			diffs.push(`${spec.name} action differs (rule=keep, catalog=drop)`);
		}
	}
	for (const [flagName, live] of Object.entries(rule.flags)) {
		const spec = getOmpFlagSpec(flagName);
		if (!spec) {
			diffs.push(`extra unknown flag ${flagName} in Rex rule`);
		} else if (spec.category === "refuse" && live.action !== "refuse") {
			diffs.push(`refused flag ${flagName} should not be in Rex rule`);
		}
	}
	return diffs;
}

function resolveRexConfigDir(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith("/")
		? path.join(env.XDG_CONFIG_HOME, "rex")
		: path.join(homeDir, ".config", "rex");
}

export function resolveRexRuleFilePath(
	env: Readonly<NodeJS.ProcessEnv> = process.env,
	homeDir: string = os.homedir(),
): string {
	return path.join(resolveRexConfigDir(env, homeDir), "omp-resume.lua");
}

export function writeRexRuleFile(
	variant: RuleVariant,
	targetPath?: string,
	options: RuleGenerationOptions = {},
): string {
	const dest = targetPath ?? resolveRexRuleFilePath();
	const dir = path.dirname(dest);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

	try {
		const existing = fs.lstatSync(dest);
		if (existing.isSymbolicLink()) {
			throw new Error(`Refusing to overwrite symlink: ${dest}`);
		}
		if (!existing.isFile()) {
			throw new Error(`Refusing to overwrite non-regular file: ${dest}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
			throw err;
		}
	}

	const content = Buffer.from(generateRexRuleLua(variant, options), "utf8");
	const tmpPath = path.join(
		dir,
		`.${path.basename(dest)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
	);
	const flags =
		fs.constants.O_WRONLY |
		fs.constants.O_CREAT |
		fs.constants.O_EXCL |
		(fs.constants.O_NOFOLLOW ?? 0);

	let fd: number | null = null;
	let renamed = false;
	try {
		fd = fs.openSync(tmpPath, flags, 0o600);
		fs.fchmodSync(fd, 0o600);
		let offset = 0;
		while (offset < content.length) {
			const written = fs.writeSync(fd, content, offset, content.length - offset);
			if (written <= 0) {
				throw new Error(`Short write while writing Rex rule temp file: ${tmpPath}`);
			}
			offset += written;
		}
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(tmpPath, dest);
		renamed = true;
		return dest;
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort cleanup.
			}
		}
		if (!renamed) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup.
			}
		}
	}
}

function parseBlockInfo(raw: unknown): RexBlockInfo | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.block_id !== "string" || rec.block_id.length === 0) return null;
	return {
		blockId: rec.block_id,
		label: typeof rec.label === "string" ? rec.label : "",
		creatorName: typeof rec.creator_name === "string" ? rec.creator_name : "",
		flavor: typeof rec.flavor === "string" ? rec.flavor : "",
		placement: typeof rec.placement === "string" ? rec.placement : "",
		...(typeof rec.window_id === "string" ? { windowId: rec.window_id } : {}),
	};
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
	try {
		const data = JSON.parse(raw);
		return data && typeof data === "object" && !Array.isArray(data)
			? (data as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function splitDirectionForPlacement(
	placement: Exclude<PaneSpawnPlacement, "window" | "float">,
): string {
	switch (placement) {
		case "split-right":
			return "right";
		case "split-left":
			return "left";
		case "split-above":
			return "above";
		case "split-below":
			return "below";
	}
}

const DEFAULT_REX_TIMEOUT_MS = 2500;
const SPAWN_REX_TIMEOUT_MS = 5000;
const DEFAULT_FLOAT_BOUNDS: readonly [number, number, number, number] = [0.15, 0.12, 0.7, 0.7];

export interface RexClientOptions {
	readonly processPort?: RexProcessPort;
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly homeDir?: string;
	readonly execPath?: string;
}

export interface RexClient {
	queryTrustRule(): Promise<RexTrustRuleQueryResult>;
	queryResumeRecords(rexBlock: string, ownerPid: number): Promise<ResumeRecordsQueryResult>;
	renderRule(variant?: RuleVariant): { readonly lua: string; readonly initLuaHint: string };
	detectRuleDrift(rule: RexTrustRule): string[];
	writeRuleFile(
		variant: RuleVariant,
		targetPath?: string,
	): { readonly path: string; readonly initLuaPath: string };
	inspectBlock(blockId: string): Promise<RexBlockInspectResult>;
	listBlocks(sessionId: string): Promise<RexBlockListResult>;
	spawnBlock(options: RexSpawnOptions): Promise<RexSpawnResult>;
	captureBlock(blockId: string): Promise<RexCaptureResult>;
	sendText(blockId: string, text: string): Promise<RexSimpleResult>;
	sendKeys(blockId: string, keys: readonly string[]): Promise<RexSimpleResult>;
	closeBlocks(blockIds: readonly string[]): Promise<RexSimpleResult>;
	queryBlockProcess(blockId: string): Promise<RexBlockProcessResult>;
	queryBlockPorts(blockId: string): Promise<RexBlockPortsResult>;
	queryBlockProgramStatus(blockId: string): Promise<RexBlockProgramStatusResult>;
	subscribeSessionEvents(sessionId: string): RexEventStreamHandle;
}

export function createRexClient(options: RexClientOptions = {}): RexClient {
	const processPort = options.processPort ?? nodeRexProcessAdapter;
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const ruleOptions: RuleGenerationOptions = {
		ompBinPath: resolveOmpBinPath(options.execPath ?? process.execPath),
		sessionsDir: resolveOmpSessionsDir(env),
	};
	let resolvedBin = "rex";

	async function runRex(
		args: readonly string[],
		timeoutMs: number = DEFAULT_REX_TIMEOUT_MS,
	): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly error: string }> {
		const first = await processPort.exec(resolvedBin, args, timeoutMs);
		if (first.ok) return first;
		if (
			first.enoent &&
			resolvedBin === "rex" &&
			processPort.platform === "darwin" &&
			processPort.hasBinary(MAC_APP_REX_BIN)
		) {
			resolvedBin = MAC_APP_REX_BIN;
			const fallback = await processPort.exec(MAC_APP_REX_BIN, args, timeoutMs);
			if (fallback.ok) return fallback;
			return { ok: false, error: fallback.error };
		}
		return { ok: false, error: first.error };
	}

	return {
		async queryTrustRule(): Promise<RexTrustRuleQueryResult> {
			const res = await runRex(["config", "check", "--json"]);
			if (!res.ok) return res;
			return parseRexConfigCheck(res.stdout);
		},

		async queryResumeRecords(
			rexBlock: string,
			ownerPid: number,
		): Promise<ResumeRecordsQueryResult> {
			if (!isValidRexBlock(rexBlock)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "call", "-b", rexBlock, "program_resume_records"]);
			if (!res.ok) return res;
			return parseResumeRecords(res.stdout, ownerPid);
		},

		renderRule(variant: RuleVariant = "full") {
			const initLuaHint = env.XDG_CONFIG_HOME?.startsWith("/")
				? path.join(resolveRexConfigDir(env, homeDir), "init.lua")
				: "~/.config/rex/init.lua";
			return { lua: generateRexRuleLua(variant, ruleOptions), initLuaHint };
		},

		detectRuleDrift(rule: RexTrustRule) {
			return detectRuleDrift(rule, ruleOptions);
		},

		writeRuleFile(variant: RuleVariant, targetPath?: string) {
			const dest = writeRexRuleFile(
				variant,
				targetPath ?? resolveRexRuleFilePath(env, homeDir),
				ruleOptions,
			);
			return { path: dest, initLuaPath: path.join(path.dirname(dest), "init.lua") };
		},

		async inspectBlock(blockId: string): Promise<RexBlockInspectResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "inspect", blockId, "--json"]);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			const sessionId = typeof obj?.session_id === "string" ? obj.session_id : null;
			const block = parseBlockInfo(obj?.block);
			if (!sessionId || !block) {
				return { ok: false, error: "invalid_rex_json" };
			}
			return { ok: true, sessionId, block };
		},

		async listBlocks(sessionId: string): Promise<RexBlockListResult> {
			if (!isValidRexBlock(sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			const res = await runRex(["block", "ls", "-s", sessionId, "--json", "--short=false"]);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			const rawBlocks = obj?.blocks;
			if (!Array.isArray(rawBlocks)) {
				return { ok: false, error: "invalid_rex_json" };
			}
			const blocks: RexBlockInfo[] = [];
			for (const entry of rawBlocks) {
				const parsed = parseBlockInfo(entry);
				if (parsed) blocks.push(parsed);
			}
			return { ok: true, blocks };
		},

		async spawnBlock(opts: RexSpawnOptions): Promise<RexSpawnResult> {
			if (!isValidRexBlock(opts.sessionId)) {
				return { ok: false, error: "invalid_rex_session" };
			}
			if (!isValidRexBlock(opts.anchorBlockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (opts.command.length === 0 || opts.command.some((t) => t.includes("\0"))) {
				return { ok: false, error: "invalid_command" };
			}

			const isWindow = opts.placement === "window";
			const isFloat = opts.placement === "float";
			const args: string[] = isWindow
				? ["run", "-s", opts.sessionId]
				: [
						"split",
						"-s",
						opts.sessionId,
						"-b",
						opts.anchorBlockId,
						`--split=${isFloat ? "right" : splitDirectionForPlacement(opts.placement)}`,
					];

			if (!isWindow && !isFloat && opts.ratio !== undefined && Number.isFinite(opts.ratio)) {
				const clampedRatio = Math.max(10, Math.min(90, Math.trunc(opts.ratio)));
				args.push(`--ratio=${clampedRatio}`);
			}

			args.push("-c", opts.cwd, "--label", opts.label);

			const spawnFocus = isFloat ? false : opts.focus === true;
			args.push(`--focus=${spawnFocus ? "true" : "false"}`);

			if (opts.keepOpen !== false) {
				args.push("--keep-open");
			}
			if (opts.shell === "interactive") {
				args.push("--interactive");
			} else if (opts.shell === "none") {
				args.push("--shell=none");
			}

			args.push("--json", "--", ...opts.command);

			const created = await runRex(args, SPAWN_REX_TIMEOUT_MS);
			if (!created.ok) return created;

			const obj = parseJsonObject(created.stdout);
			const blockIds = obj?.block_ids;
			const blockId =
				Array.isArray(blockIds) && typeof blockIds[0] === "string" ? blockIds[0] : null;
			if (!blockId) {
				return { ok: false, error: "invalid_rex_json" };
			}

			if (!isFloat) {
				return { ok: true, blockId, placement: opts.placement };
			}

			const floatPayload = JSON.stringify({
				session_id: opts.sessionId,
				block_id: blockId,
				bounds: DEFAULT_FLOAT_BOUNDS,
			});
			const floated = await runRex(["api", "call", "session.float_block", floatPayload]);
			if (!floated.ok) {
				return {
					ok: true,
					blockId,
					placement: "split-right",
					warning: `Could not float pane (${floated.error}); kept as split-right.`,
				};
			}

			if (opts.focus === true) {
				await runRex(["block", "focus", blockId]);
			}

			return { ok: true, blockId, placement: "float" };
		},

		async captureBlock(blockId: string): Promise<RexCaptureResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["capture", "-b", blockId, "--trim", "--unwrap"]);
			if (!res.ok) return res;
			return { ok: true, text: res.stdout };
		},

		async sendText(blockId: string, text: string): Promise<RexSimpleResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["send", "-b", blockId, "--", text]);
			return res.ok ? { ok: true } : res;
		},

		async sendKeys(blockId: string, keys: readonly string[]): Promise<RexSimpleResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			if (keys.length === 0) {
				return { ok: false, error: "empty_keys" };
			}
			const res = await runRex(["send-key", "-b", blockId, "--", ...keys]);
			return res.ok ? { ok: true } : res;
		},

		async closeBlocks(blockIds: readonly string[]): Promise<RexSimpleResult> {
			if (blockIds.length === 0) return { ok: true };
			for (const id of blockIds) {
				if (!isValidRexBlock(id)) {
					return { ok: false, error: "invalid_rex_block" };
				}
			}
			const res = await runRex(["block", "close", ...blockIds]);
			return res.ok ? { ok: true } : res;
		},

		async queryBlockProcess(blockId: string): Promise<RexBlockProcessResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "call", "-b", blockId, "process"]);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			if (!obj) return { ok: false, error: "invalid_rex_json" };
			const fg = obj.foreground;
			if (!fg || typeof fg !== "object" || Array.isArray(fg)) {
				return { ok: true, foreground: null };
			}
			const fgRec = fg as Record<string, unknown>;
			if (typeof fgRec.pid !== "number" || typeof fgRec.name !== "string") {
				return { ok: true, foreground: null };
			}
			return {
				ok: true,
				foreground: {
					pid: fgRec.pid,
					name: fgRec.name,
					...(typeof fgRec.cwd === "string" ? { cwd: fgRec.cwd } : {}),
				},
			};
		},

		async queryBlockPorts(blockId: string): Promise<RexBlockPortsResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "call", "-b", blockId, "ports"]);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			if (!obj) return { ok: false, error: "invalid_rex_json" };
			const rawPorts = Array.isArray(obj.ports) ? obj.ports : [];
			const ports: RexListeningPort[] = [];
			for (const item of rawPorts) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const rec = item as Record<string, unknown>;
				if (
					typeof rec.address === "string" &&
					typeof rec.port === "number" &&
					typeof rec.protocol === "string"
				) {
					ports.push({
						address: rec.address,
						port: rec.port,
						protocol: rec.protocol,
						...(typeof rec.pid === "number" ? { pid: rec.pid } : {}),
					});
				}
			}
			return { ok: true, ports };
		},

		async queryBlockProgramStatus(blockId: string): Promise<RexBlockProgramStatusResult> {
			if (!isValidRexBlock(blockId)) {
				return { ok: false, error: "invalid_rex_block" };
			}
			const res = await runRex(["block", "call", "-b", blockId, "program_status"]);
			if (!res.ok) return res;
			const obj = parseJsonObject(res.stdout);
			if (!obj) return { ok: false, error: "invalid_rex_json" };
			const records = Array.isArray(obj.records) ? obj.records : [];
			const first = records[0];
			if (!first || typeof first !== "object" || Array.isArray(first)) {
				return { ok: true, status: null };
			}
			const rec = first as Record<string, unknown>;
			if (typeof rec.state !== "string") {
				return { ok: true, status: null };
			}
			return {
				ok: true,
				status: {
					state: rec.state,
					app:
						typeof rec.effective_app === "string"
							? rec.effective_app
							: typeof rec.app === "string"
								? rec.app
								: undefined,
					message: typeof rec.message === "string" ? rec.message : undefined,
				},
			};
		},

		subscribeSessionEvents(sessionId: string): RexEventStreamHandle {
			return processPort.spawnEvents(resolvedBin, ["events", "-s", sessionId, "--json"]);
		},
	};
}
