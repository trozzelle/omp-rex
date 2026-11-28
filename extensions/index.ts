import type { OmpRexConfig } from "../src/config.ts";
import { getProcessLedger, type ProcessLedger } from "../src/process-ledger.ts";
import {
	createProgramResume,
	createProgramResumeForTest,
	nodeHostAdapter,
	type HostPort,
	type NotifyFn,
	type ProgramResume,
	type SessionTarget,
} from "../src/program-resume.ts";
import { appendRexContext } from "../src/rex-context.ts";
import { runRexDiagnostics } from "../src/rex-diagnostics.ts";
import { createRexClient, type RexClient, type RexProcessPort } from "../src/rex.ts";
import { nodeTerminalAdapter, type TerminalPort } from "../src/terminal.ts";

// Capture and scrub OSC7577_TOKEN immediately at module evaluation time.
const PROCESS_LEDGER = getProcessLedger();

export interface OmpExtensionContext {
	hasUI?: boolean;
	cwd?: string;
	sessionManager?: {
		getSessionId?: () => string | undefined;
		getSessionFile?: () => string | undefined;
	};
	ui?: {
		notify?: NotifyFn;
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

export interface ExtensionOptions {
	readonly ledger?: ProcessLedger;
	readonly config?: OmpRexConfig;
	readonly configWarning?: string;
	readonly host?: HostPort;
	readonly terminal?: TerminalPort;
	readonly rexProcess?: RexProcessPort;
}

export interface OmpRexTestHandle {
	readonly extension: (pi: OmpExtensionApi) => void;
	settle(): Promise<void>;
}

function toSessionTarget(ctx: OmpExtensionContext): SessionTarget {
	return {
		hasUI: Boolean(ctx?.hasUI),
		sessionId: ctx?.sessionManager?.getSessionId?.() ?? "",
		sessionFile: ctx?.sessionManager?.getSessionFile?.() ?? "",
		cwd: ctx?.cwd,
		notify: ctx?.ui?.notify,
	};
}

function bindExtension(programResume: ProgramResume, rex: RexClient): (pi: OmpExtensionApi) => void {
	return function extension(pi: OmpExtensionApi): void {
		pi.on("session_start", async (_event, ctx) => {
			await programResume.report(toSessionTarget(ctx), "lifecycle");
		});

		pi.on("session_switch", async (_event, ctx) => {
			await programResume.report(toSessionTarget(ctx), "lifecycle");
		});

		const flushDeferred = async (_event: unknown, ctx: OmpExtensionContext) => {
			await programResume.report(toSessionTarget(ctx), "deferred_flush");
		};
		pi.on("agent_start", flushDeferred);
		pi.on("agent_end", flushDeferred);

		pi.on("before_agent_start", (event, ctx) => {
			if (
				!ctx?.hasUI ||
				!programResume.config.sessionContext ||
				!programResume.rexBlock ||
				programResume.hasNoTools
			) {
				return;
			}
			const promptEvent = event as OmpBeforeAgentStartEvent | undefined;
			const next = appendRexContext(promptEvent?.systemPrompt, programResume.rexBlock);
			if (next !== undefined && next !== promptEvent?.systemPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.registerCommand("rex", {
			description:
				"Inspect Rex integration status, print or write resume.trust.omp rule, or force OSC 7577 report",
			handler: async (rawArgs: string, ctx: OmpExtensionContext) => {
				const note = await runRexDiagnostics(rawArgs, toSessionTarget(ctx), {
					programResume,
					rex,
				});
				ctx.ui?.notify?.(note.message, note.level);
			},
		});
	};
}

export function createOmpRexTestHandle(options: ExtensionOptions = {}): OmpRexTestHandle {
	const ledger = options.ledger ?? PROCESS_LEDGER;
	const host = options.host ?? nodeHostAdapter;
	const terminal = options.terminal ?? nodeTerminalAdapter;
	const rex = createRexClient({
		processPort: options.rexProcess,
		env: host.env,
		homeDir: host.homeDir,
	});
	const { programResume, settle } = createProgramResumeForTest({
		ledger,
		config: options.config,
		configWarning: options.configWarning,
		host,
		terminal,
		rex,
	});
	return { extension: bindExtension(programResume, rex), settle };
}

const defaultRex = createRexClient({ env: nodeHostAdapter.env, homeDir: nodeHostAdapter.homeDir });
export default bindExtension(
	createProgramResume({ ledger: PROCESS_LEDGER, rex: defaultRex }),
	defaultRex,
);
