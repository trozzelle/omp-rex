import { describe, expect, test } from "bun:test";
import { OMP_FLAG_SPECS, getOmpFlagSpec, hasNoToolsFlag } from "../src/cli-flags.ts";

describe("cli-flags catalog", () => {
	test("includes omp 19.4+ flags --preset and --prepaint with arity 1", () => {
		expect(getOmpFlagSpec("--preset")).toMatchObject({ category: "keep", values: 1 });
		expect(getOmpFlagSpec("--prepaint")).toMatchObject({ category: "keep", values: 1 });
	});

	test("classifies omp 19.4.6 session and MCP flags: the session ID is dropped from relaunches, the others kept", () => {
		expect(getOmpFlagSpec("--session-id")).toMatchObject({ category: "drop", values: 1 });
		expect(getOmpFlagSpec("--agent-name")).toMatchObject({ category: "keep", values: 1 });
		expect(getOmpFlagSpec("--only-mcp")).toMatchObject({ category: "keep", values: 1 });
	});

	test("includes omp 19.4.10 --skill flag as keep with arity 1", () => {
		expect(getOmpFlagSpec("--skill")).toMatchObject({ category: "keep", values: 1 });
	});

	test("classifies omp 19.5.1 import and headless output-schema flags", () => {
		expect(getOmpFlagSpec("--from-agy")).toMatchObject({ category: "drop", values: 0 });
		expect(getOmpFlagSpec("--output-schema")).toMatchObject({ category: "refuse", values: 1 });
		expect(getOmpFlagSpec("--output-schema-mode")).toMatchObject({ category: "refuse", values: 1 });
	});

	test("contains unique flag names", () => {
		const names = OMP_FLAG_SPECS.map((s) => s.name);
		expect(new Set(names).size).toBe(names.length);
	});

	test("detects --no-tools before -- delimiter only", () => {
		expect(hasNoToolsFlag(["omp", "cli.ts", "--no-tools"])).toBe(true);
		expect(hasNoToolsFlag(["omp", "cli.ts", "--model", "--no-tools"])).toBe(false);
		expect(hasNoToolsFlag(["omp", "cli.ts", "--", "--no-tools"])).toBe(false);
		expect(hasNoToolsFlag(["omp", "cli.ts", "--model", "opus"])).toBe(false);
	});
});
