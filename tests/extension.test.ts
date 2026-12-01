import { describe, expect, test } from "bun:test";
import { createOmpRexExtension, type OmpExtensionApi } from "../extensions/index.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { REX_CONTEXT_MARKER } from "../src/rex-context.ts";

describe("omp-rex extension v2 foundation", () => {
	test("injects REX_BLOCK context and registers /rex command", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const commands = new Map<string, (rawArgs: string, ctx: unknown) => Promise<void> | void>();
		const pi: OmpExtensionApi = {
			on(event, handler) {
				handlers.set(event, handler as (event: unknown, ctx: unknown) => unknown);
			},
			registerCommand(name, def) {
				commands.set(name, def.handler as (rawArgs: string, ctx: unknown) => Promise<void> | void);
			},
		};

		const ext = createOmpRexExtension({
			config: DEFAULT_CONFIG,
			env: { REX_BLOCK: "block:01a23398-93af-7eb1-ab9c-538faaaecde3" },
			argv: ["omp", "cli.ts"],
		});
		ext(pi);

		expect(commands.has("rex")).toBe(true);
		const res = handlers.get("before_agent_start")?.(
			{ systemPrompt: "System." },
			{ hasUI: true },
		) as { systemPrompt?: string } | undefined;
		expect(res?.systemPrompt).toContain(REX_CONTEXT_MARKER);
	});
});
