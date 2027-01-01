import { WORKER_MODES, isValidWorkerMode, type WorkerMode } from "./pane-registry.ts";
import { validateWorktreeName } from "./rex-worktrees.ts";

export const WORKER_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"auto",
] as const;
export type WorkerThinkingLevel = (typeof WORKER_THINKING_LEVELS)[number];

export const WORKER_APPROVAL_MODES = [
	"always-ask",
	"always-ask-cached",
	"write",
	"yolo",
] as const;
export type WorkerApprovalMode = (typeof WORKER_APPROVAL_MODES)[number];

/**
 * Non-secret variables that select which omp profile and data dir a worker uses. Rex saves
 * `--env` values with the terminal, so credentials must come from the login shell instead.
 */
export const WORKER_ENV_NAMES = ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"] as const;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WORKTREE_BASE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const VALID_WORKER_THINKING_LEVELS: ReadonlySet<string> = new Set(WORKER_THINKING_LEVELS);
const VALID_WORKER_APPROVAL_MODES: ReadonlySet<string> = new Set(WORKER_APPROVAL_MODES);

function isValidWorkerThinkingLevel(v: unknown): v is WorkerThinkingLevel {
	return typeof v === "string" && VALID_WORKER_THINKING_LEVELS.has(v);
}

function isValidWorkerApprovalMode(v: unknown): v is WorkerApprovalMode {
	return typeof v === "string" && VALID_WORKER_APPROVAL_MODES.has(v);
}

export interface OmpWorkerOptions {
	readonly prompt: string;
	readonly mode: WorkerMode;
	readonly model?: string;
	readonly thinking?: WorkerThinkingLevel;
	readonly approvalMode?: WorkerApprovalMode;
	readonly noSession?: boolean;
	readonly maxTime?: string;
	readonly maxCost?: number;
	readonly worktree?: true | string;
	readonly worktreeBase?: string;
}

export type ParseOmpWorkerOptionsResult =
	| { readonly ok: true; readonly options: OmpWorkerOptions }
	| { readonly ok: false; readonly error: string };

/** The one validation layer for model-supplied worker arguments. */
export function parseOmpWorkerOptions(
	raw: Readonly<Record<string, unknown>>,
): ParseOmpWorkerOptionsResult {
	const fail = (error: string): ParseOmpWorkerOptionsResult => ({ ok: false, error });

	if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
		return fail("worker requires a non-empty string prompt.");
	}
	if (raw.prompt.includes("\0")) {
		return fail("worker prompt must not contain null bytes.");
	}
	if (raw.mode !== undefined && !isValidWorkerMode(raw.mode)) {
		return fail(`Invalid worker mode "${String(raw.mode)}". Expected one of: ${WORKER_MODES.join(", ")}.`);
	}

	let model: string | undefined;
	if (raw.model !== undefined) {
		if (typeof raw.model !== "string" || CONTROL_CHAR_RE.test(raw.model)) {
			return fail("worker model must be a string without control characters or newlines.");
		}
		model = raw.model.trim();
		if (model.length === 0) return fail("worker model must not be empty.");
	}

	if (raw.thinking !== undefined && !isValidWorkerThinkingLevel(raw.thinking)) {
		return fail(
			`Invalid worker thinking level "${String(raw.thinking)}". Expected one of: ${WORKER_THINKING_LEVELS.join(", ")}.`,
		);
	}
	if (raw.approvalMode !== undefined && !isValidWorkerApprovalMode(raw.approvalMode)) {
		return fail(
			`Invalid worker approval mode "${String(raw.approvalMode)}". Expected one of: ${WORKER_APPROVAL_MODES.join(", ")}.`,
		);
	}
	if (raw.noSession !== undefined && typeof raw.noSession !== "boolean") {
		return fail("worker noSession must be a boolean.");
	}

	let maxTime: string | undefined;
	if (raw.maxTime !== undefined) {
		if (typeof raw.maxTime !== "string" || CONTROL_CHAR_RE.test(raw.maxTime)) {
			return fail("worker maxTime must be a string without control characters.");
		}
		maxTime = raw.maxTime.trim();
		if (maxTime.length === 0 || /\s/.test(maxTime)) {
			return fail("worker maxTime must be a non-empty duration without whitespace.");
		}
	}

	if (
		raw.maxCost !== undefined &&
		(typeof raw.maxCost !== "number" || !Number.isFinite(raw.maxCost) || raw.maxCost <= 0)
	) {
		return fail("worker maxCost must be a finite number greater than 0.");
	}

	let worktree: true | string | undefined;
	if (raw.worktree !== undefined) {
		if (typeof raw.worktree === "boolean") {
			if (raw.worktree) worktree = true;
		} else if (typeof raw.worktree === "string") {
			const validated = validateWorktreeName(raw.worktree);
			if (!validated.ok) return fail(validated.error);
			worktree = validated.slug;
		} else {
			return fail("worker worktree must be a boolean or a non-empty string.");
		}
	}

	let worktreeBase: string | undefined;
	if (raw.worktreeBase !== undefined) {
		if (worktree === undefined) {
			return fail("worktreeBase requires worktree to be enabled.");
		}
		if (typeof raw.worktreeBase !== "string" || WORKTREE_BASE_CONTROL_CHAR_RE.test(raw.worktreeBase)) {
			return fail("worktreeBase must be a string without control characters.");
		}
		const trimmedBase = raw.worktreeBase.trim();
		if (trimmedBase.length === 0 || /\s/.test(trimmedBase)) {
			return fail("worktreeBase must be a non-empty Git ref without whitespace.");
		}
		if (trimmedBase.startsWith("-")) {
			return fail('worktreeBase must not start with "-".');
		}
		if (trimmedBase.includes("..")) {
			return fail('worktreeBase must be a single commit/branch ref, not a range ("..").');
		}
		worktreeBase = trimmedBase;
	}

	return {
		ok: true,
		options: {
			prompt: raw.prompt,
			mode: raw.mode ?? "interactive",
			...(model !== undefined ? { model } : {}),
			...(raw.thinking !== undefined ? { thinking: raw.thinking } : {}),
			...(raw.approvalMode !== undefined ? { approvalMode: raw.approvalMode } : {}),
			...(raw.noSession !== undefined ? { noSession: raw.noSession } : {}),
			...(maxTime !== undefined ? { maxTime } : {}),
			...(raw.maxCost !== undefined ? { maxCost: raw.maxCost } : {}),
			...(worktree !== undefined ? { worktree } : {}),
			...(worktreeBase !== undefined ? { worktreeBase } : {}),
		},
	};
}

/** argv for a visible omp worker: flags as `--flag=value` tokens and `--` before the prompt. */
export function buildOmpWorkerCommand(ompBinPath: string, options: OmpWorkerOptions): readonly string[] {
	const flags: string[] = [];
	if (options.model !== undefined) flags.push(`--model=${options.model}`);
	if (options.thinking !== undefined) flags.push(`--thinking=${options.thinking}`);
	if (options.approvalMode !== undefined) flags.push(`--approval-mode=${options.approvalMode}`);
	if (options.noSession) flags.push("--no-session");
	if (options.maxTime !== undefined) flags.push(`--max-time=${options.maxTime}`);
	if (options.maxCost !== undefined) flags.push(`--max-cost=${options.maxCost}`);
	return [ompBinPath, ...(options.mode === "print" ? ["-p"] : []), ...flags, "--", options.prompt];
}

/** The set, non-empty `WORKER_ENV_NAMES` values to forward to a worker terminal. */
export function pickWorkerEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const picked: Record<string, string> = {};
	for (const name of WORKER_ENV_NAMES) {
		const value = env[name];
		if (value !== undefined && value.length > 0) picked[name] = value;
	}
	return picked;
}
