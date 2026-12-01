import { hasNoToolsFlag } from "../src/cli-flags.ts";
import { loadConfig, type OmpRexConfig } from "../src/config.ts";
import { appendRexContext } from "../src/rex-context.ts";
import { createRexClient, isValidRexBlock, type RexProcessPort } from "../src/rex.ts";

export interface OmpExtensionContext {
	hasUI?: boolean;
	cwd?: string;
	sessionManager?: {
		getSessionId?: () => string | undefined;
		getSessionFile?: () => string | undefined;
		getBranch?: () => readonly unknown[];
		getEntries?: () => readonly unknown[];
	};
	ui?: {
		notify?: (message: string, level: "info" | "warning" | "error") => void;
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
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
			handler: (rawArgs: string, ctx: OmpExtensionContext) => Promise<void> | void;
		},
	) => void;
}

export interface ExtensionOptions {
	readonly config?: OmpRexConfig;
	readonly env?: Readonly<NodeJS.ProcessEnv>;
	readonly argv?: readonly string[];
	readonly rexProcess?: RexProcessPort;
}

export function createOmpRexExtension(options: ExtensionOptions = {}): (pi: OmpExtensionApi) => void {
	const env = options.env ?? process.env;
	const loaded = options.config ? { config: options.config } : loadConfig();
	const rexBlock = isValidRexBlock(env.REX_BLOCK) ? env.REX_BLOCK : null;
	const noTools = hasNoToolsFlag(options.argv ?? process.argv);
	const rex = createRexClient({ processPort: options.rexProcess, env });

	return function extension(pi: OmpExtensionApi): void {
		pi.on("before_agent_start", (event, ctx) => {
			if (!ctx?.hasUI || !loaded.config.sessionContext || !rexBlock || noTools) {
				return;
			}
			const promptEvent = event as OmpBeforeAgentStartEvent | undefined;
			const next = appendRexContext(promptEvent?.systemPrompt, rexBlock);
			if (next !== undefined && next !== promptEvent?.systemPrompt) {
				return { systemPrompt: next };
			}
		});

		pi.registerCommand("rex", {
			description: "Inspect Rex integration status or generate resume.trust.omp rule",
			handler: async (rawArgs: string, ctx: OmpExtensionContext) => {
				const sub = (rawArgs ?? "").trim().split(/\s+/)[0] || "status";
				if (sub === "rule") {
					const rendered = rex.renderRule("full");
					ctx.ui?.notify?.(rendered.lua.trimEnd(), "info");
					return;
				}
				ctx.ui?.notify?.(`omp-rex status\n  REX_BLOCK: ${rexBlock ?? "(unset)"}`, "info");
			},
		});
	};
}

export default createOmpRexExtension();
