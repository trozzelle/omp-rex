import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, loadConfig, resolveConfigPath } from "../src/config.ts";

describe("config loader", () => {
	test("returns defaults when file does not exist", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cfg-"));
		try {
			const { config, warning } = loadConfig(path.join(dir, "missing.json"));
			expect(config).toEqual(DEFAULT_CONFIG);
			expect(warning).toBeUndefined();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("loads valid overrides and ignores invalid field values", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cfg-"));
		try {
			const p = path.join(dir, "config.json");
			fs.writeFileSync(
				p,
				JSON.stringify({
					resumeMode: "restore",
					sessionContext: false,
					allowEnvVars: ["OMP_PROFILE", 123],
				}),
			);
			const { config, warning } = loadConfig(p);
			expect(config).toEqual({
				resumeMode: "restore",
				sessionContext: false,
				allowEnvVars: ["OMP_PROFILE"],
			});
			expect(warning).toBeUndefined();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("recovers gracefully from malformed JSON with warning", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cfg-"));
		try {
			const p = path.join(dir, "config.json");
			fs.writeFileSync(p, "{not json");
			const { config, warning } = loadConfig(p);
			expect(config).toEqual(DEFAULT_CONFIG);
			expect(warning).toBeDefined();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("respects PI_CODING_AGENT_DIR when resolving path", () => {
		const p = resolveConfigPath({ PI_CODING_AGENT_DIR: "/custom/agent" }, "/home/u");
		expect(p).toBe("/custom/agent/omp-rex/config.json");
	});
});
