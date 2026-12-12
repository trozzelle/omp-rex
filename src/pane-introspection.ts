import {
	formatPaneRef,
	formatPaneSummary,
	paneServerScope,
	shortBlockId,
	type PaneEntry,
} from "./pane-registry.ts";
import type {
	RexClient,
	RexTerminalInputMode,
	RexTerminalModes,
	RexTerminalScreen,
} from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

const MAX_CWD_DISPLAY_CHARS = 240;
const MAX_MODE_NAME_CHARS = 64;
const MAX_DISPLAY_MODES = 24;

export interface SendSafetyDeps {
	readonly rex: Pick<RexClient, "queryBlockInputMode" | "queryBlockModes">;
	readonly resolveSessionId: () => Promise<string | null>;
}

export interface SendSafetyOptions {
	readonly hasText: boolean;
	readonly allowHiddenInput: boolean;
	readonly signal?: AbortSignal;
}

export type SendSafetyResult =
	| {
			readonly allowed: true;
			readonly inputMode?: RexTerminalInputMode;
			readonly screen?: RexTerminalScreen;
			readonly warning?: string;
	  }
	| {
			readonly allowed: false;
			readonly reason: "password_prompt";
			readonly message: string;
			readonly inputMode: RexTerminalInputMode;
			readonly screen?: RexTerminalScreen;
	  };

export interface PaneInspectionProbe {
	readonly inputMode?: RexTerminalInputMode;
	readonly modes?: RexTerminalModes;
	readonly activeModes?: readonly string[];
	readonly inputModeError?: string;
	readonly modesError?: string;
}

/**
 * Cooked-mode (`canonical === true`) with `echo === false` is the standard Unix signal for a
 * password or passphrase prompt (`sudo`, `ssh`, `gpg`, `read -s`). Raw-mode TUIs (`vim`, `omp`,
 * `claude`) disable both `canonical` and `echo`, so they are not flagged as password prompts.
 */
export function isPasswordPrompt(inputMode: RexTerminalInputMode): boolean {
	return inputMode.canonical && !inputMode.echo;
}

/**
 * Returns sanitized names of terminal modes that are currently enabled (`set: true`) and were
 * turned on by a program rather than on by default (`default !== true`).
 */
export function getActiveNonDefaultModes(modes: RexTerminalModes): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of modes.modes) {
		if (!entry.set || entry.default === true) continue;
		const clean = sanitizeSingleLine(entry.name, MAX_MODE_NAME_CHARS);
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= MAX_DISPLAY_MODES) break;
	}
	return out;
}

export async function checkSendSafety(
	deps: SendSafetyDeps,
	entry: PaneEntry,
	options: SendSafetyOptions,
): Promise<SendSafetyResult> {
	if (options.signal?.aborted) return { allowed: true };
	const sessionId = entry.host !== undefined ? (entry.sessionId ?? null) : (await deps.resolveSessionId());
	if (!sessionId || options.signal?.aborted) return { allowed: true };

	const scope = paneServerScope(entry);
	const needInputModeCheck = options.hasText && !options.allowHiddenInput;

	let inputMode: RexTerminalInputMode | undefined;
	let screen: RexTerminalScreen | undefined;

	if (needInputModeCheck) {
		const [inputRes, modesRes] = await Promise.all([
			deps.rex.queryBlockInputMode(sessionId, entry.blockId, options.signal, scope),
			deps.rex.queryBlockModes(sessionId, entry.blockId, options.signal, scope),
		]);
		if (inputRes.ok) inputMode = inputRes.inputMode;
		if (modesRes.ok) screen = modesRes.modes.screen;

		if (inputMode && isPasswordPrompt(inputMode)) {
			const paneRef = formatPaneRef(entry.label, entry.blockId);
			const shortId = shortBlockId(entry.blockId);
			return {
				allowed: false,
				reason: "password_prompt",
				inputMode,
				...(screen ? { screen } : {}),
				message:
					`Refusing to send text to ${paneRef}: terminal has echo disabled in canonical mode (likely a password or passphrase prompt). ` +
					`Use keys (e.g. ["ctrl+c"]) to cancel, hand off to the user (/rex focus ${shortId} or rex_pane handoff), or pass allowHiddenInput: true to override.`,
			};
		}
	} else {
		const modesRes = await deps.rex.queryBlockModes(sessionId, entry.blockId, options.signal, scope);
		if (modesRes.ok) screen = modesRes.modes.screen;
	}

	const warning =
		screen === "alternate"
			? "Note: pane is in alternate-screen mode (fullscreen TUI)."
			: undefined;

	return {
		allowed: true,
		...(inputMode ? { inputMode } : {}),
		...(screen ? { screen } : {}),
		...(warning ? { warning } : {}),
	};
}

export function formatPaneInspection(entry: PaneEntry, probe: PaneInspectionProbe): string {
	const lines: string[] = [formatPaneSummary(entry)];
	if (entry.cwd) {
		lines.push(`cwd: ${sanitizeSingleLine(entry.cwd, MAX_CWD_DISPLAY_CHARS)}`);
	}
	if (probe.inputMode) {
		const { canonical, echo, signals } = probe.inputMode;
		const badge = isPasswordPrompt(probe.inputMode) ? " [password prompt]" : "";
		lines.push(`input mode: canonical=${canonical}, echo=${echo}, signals=${signals}${badge}`);
	} else if (probe.inputModeError) {
		lines.push(`input mode: unavailable (${sanitizeSingleLine(probe.inputModeError, 120)})`);
	}
	if (probe.modes) {
		lines.push(`screen: ${probe.modes.screen}`);
		const activeModes = probe.activeModes ?? getActiveNonDefaultModes(probe.modes);
		if (activeModes.length > 0) {
			lines.push(`active modes: ${activeModes.join(", ")}`);
		}
	} else if (probe.modesError) {
		lines.push(`screen: unavailable (${sanitizeSingleLine(probe.modesError, 120)})`);
	}
	return lines.join("\n");
}
