export type FlagValuesArity = 0 | 1 | "optional";
export type FlagCategory = "keep" | "drop" | "refuse";

export interface OmpFlagSpec {
	readonly name: string;
	readonly category: FlagCategory;
	readonly values: FlagValuesArity;
}

export const OMP_FLAG_SPECS: readonly OmpFlagSpec[] = [
	// Keep (value = 1)
	{ name: "--model", category: "keep", values: 1 },
	{ name: "--smol", category: "keep", values: 1 },
	{ name: "--slow", category: "keep", values: 1 },
	{ name: "--preset", category: "keep", values: 1 },
	{ name: "--provider", category: "keep", values: 1 },
	{ name: "--service-tier", category: "keep", values: 1 },
	{ name: "--thinking", category: "keep", values: 1 },
	{ name: "--approval-mode", category: "keep", values: 1 },
	{ name: "--profile", category: "keep", values: 1 },
	{ name: "--session-dir", category: "keep", values: 1 },
	{ name: "--models", category: "keep", values: 1 },
	{ name: "--tools", category: "keep", values: 1 },
	{ name: "--skills", category: "keep", values: 1 },
	{ name: "--skill", category: "keep", values: 1 },
	{ name: "--config", category: "keep", values: 1 },
	{ name: "--add-dir", category: "keep", values: 1 },
	{ name: "--extension", category: "keep", values: 1 },
	{ name: "-e", category: "keep", values: 1 },
	{ name: "--trusted-extension", category: "keep", values: 1 },
	{ name: "--plugin-dir", category: "keep", values: 1 },
	{ name: "--hook", category: "keep", values: 1 },
	{ name: "--cwd", category: "keep", values: 1 },
	{ name: "--max-time", category: "keep", values: 1 },
	{ name: "--warn-cost", category: "keep", values: 1 },
	{ name: "--max-cost", category: "keep", values: 1 },
	{ name: "--spinner-interval", category: "keep", values: 1 },
	{ name: "--max-fps", category: "keep", values: 1 },
	{ name: "--motion", category: "keep", values: 1 },
	{ name: "--prepaint", category: "keep", values: 1 },
	{ name: "--system-prompt", category: "keep", values: 1 },
	{ name: "--system-prompt-template", category: "keep", values: 1 },
	{ name: "--append-system-prompt", category: "keep", values: 1 },
	{ name: "--prompt-cache-key", category: "keep", values: 1 },
	{ name: "--agent-name", category: "keep", values: 1 },
	{ name: "--only-mcp", category: "keep", values: 1 },

	// Keep (optional value)
	{ name: "--plan", category: "keep", values: "optional" },

	// Keep (boolean)
	{ name: "--allow-home", category: "keep", values: 0 },
	{ name: "--no-tools", category: "keep", values: 0 },
	{ name: "--no-judge", category: "keep", values: 0 },
	{ name: "--no-spotlight", category: "keep", values: 0 },
	{ name: "--offline", category: "keep", values: 0 },
	{ name: "--no-lsp", category: "keep", values: 0 },
	{ name: "--no-pty", category: "keep", values: 0 },
	{ name: "--hide-thinking", category: "keep", values: 0 },
	{ name: "--advisor", category: "keep", values: 0 },
	{ name: "--external-thinking", category: "keep", values: 0 },
	{ name: "--no-prewalk", category: "keep", values: 0 },
	{ name: "--no-extensions", category: "keep", values: 0 },
	{ name: "--no-skills", category: "keep", values: 0 },
	{ name: "--no-rules", category: "keep", values: 0 },
	{ name: "--no-context-files", category: "keep", values: 0 },
	{ name: "--no-title", category: "keep", values: 0 },
	{ name: "--auto-approve", category: "keep", values: 0 },
	{ name: "--yolo", category: "keep", values: 0 },

	// Drop (optional value)
	{ name: "--resume", category: "drop", values: "optional" },
	{ name: "-r", category: "drop", values: "optional" },
	{ name: "--restore", category: "drop", values: "optional" },
	{ name: "--session", category: "drop", values: "optional" },

	// Drop (value = 1)
	{ name: "--fork", category: "drop", values: 1 },
	{ name: "--provider-session-id", category: "drop", values: 1 },
	{ name: "--session-id", category: "drop", values: 1 },

	// Drop (boolean)
	{ name: "--continue", category: "drop", values: 0 },
	{ name: "-c", category: "drop", values: 0 },
	{ name: "--from-claude", category: "drop", values: 0 },
	{ name: "--from-codex", category: "drop", values: 0 },
	{ name: "--from-agy", category: "drop", values: 0 },

	// Refuse
	{ name: "-p", category: "refuse", values: 0 },
	{ name: "--print", category: "refuse", values: 0 },
	{ name: "--print-thoughts", category: "refuse", values: 0 },
	{ name: "--output-schema", category: "refuse", values: 1 },
	{ name: "--output-schema-mode", category: "refuse", values: 1 },
	{ name: "--no-session", category: "refuse", values: 0 },
	{ name: "--no-ui", category: "refuse", values: 0 },
	{ name: "--mode", category: "refuse", values: 1 },
	{ name: "--export", category: "refuse", values: 1 },
	{ name: "--goal", category: "refuse", values: 1 },
	{ name: "--api-key", category: "refuse", values: 1 },
	{ name: "--alias", category: "refuse", values: 1 },
	{ name: "--help", category: "refuse", values: 0 },
	{ name: "--version", category: "refuse", values: 0 },
	{ name: "--wait-async", category: "refuse", values: 0 },
	{ name: "--prewalk", category: "refuse", values: 0 },
	{ name: "--prewalk-into", category: "refuse", values: 1 },
	{ name: "--plan-yolo", category: "refuse", values: 0 },
	{ name: "--plan-yolo-into", category: "refuse", values: 1 },
];

const SPEC_MAP = new Map<string, OmpFlagSpec>(OMP_FLAG_SPECS.map((s) => [s.name, s]));

export function getOmpFlagSpec(name: string): OmpFlagSpec | undefined {
	return SPEC_MAP.get(name);
}

export function hasNoToolsFlag(rawArgv: readonly string[]): boolean {
	const userArgs = rawArgv.length >= 2 ? rawArgv.slice(2) : [];
	for (let i = 0; i < userArgs.length; i++) {
		const tok = userArgs[i];
		if (tok === "--") break;
		if (!tok.startsWith("-") || tok === "-") continue;

		const eqIdx = tok.startsWith("--") ? tok.indexOf("=") : -1;
		const name = eqIdx !== -1 ? tok.slice(0, eqIdx) : tok;
		const hasInlineValue = eqIdx !== -1;

		if (name === "--no-tools" && !hasInlineValue) return true;

		const spec = SPEC_MAP.get(name);
		if (!hasInlineValue && spec) {
			if (spec.values === 1 && i + 1 < userArgs.length) {
				i++;
			} else if (
				spec.values === "optional" &&
				i + 1 < userArgs.length &&
				!userArgs[i + 1].startsWith("-")
			) {
				i++;
			}
		}
	}
	return false;
}
