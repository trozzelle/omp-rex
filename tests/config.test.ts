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

	test("loads valid overrides and warns on invalid field values", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cfg-"));
		try {
			const p = path.join(dir, "config.json");
			fs.writeFileSync(
				p,
				JSON.stringify({
					resumeMode: "restore",
					sessionContext: false,
					allowEnvVars: ["OMP_PROFILE", 123, "UNKNOWN_VAR"],
				}),
			);
			const { config, warning } = loadConfig(p);
			expect(config).toEqual({
				resumeMode: "restore",
				sessionContext: false,
				allowEnvVars: ["OMP_PROFILE", "UNKNOWN_VAR"],
			});
			expect(warning).toContain("ignored invalid allowEnvVars entry");
			expect(warning).toContain("unrecognized allowEnvVars entry");

			fs.writeFileSync(
				p,
				JSON.stringify({
					resumeMode: "resotre",
					sessionContext: "yes",
					allowEnvVars: "OMP_PROFILE",
				}),
			);
			const bad = loadConfig(p);
			expect(bad.config).toEqual(DEFAULT_CONFIG);
			expect(bad.warning).toContain('invalid resumeMode "resotre"');
			expect(bad.warning).toContain("sessionContext must be a boolean");
			expect(bad.warning).toContain("allowEnvVars must be an array");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("recovers gracefully from malformed JSON, non-object JSON, and unreadable config paths", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cfg-"));
		try {
			const p = path.join(dir, "config.json");
			fs.writeFileSync(p, "{not json");
			const malformed = loadConfig(p);
			expect(malformed.config).toEqual(DEFAULT_CONFIG);
			expect(malformed.warning).toContain("Invalid JSON");

			for (const nonObj of ["[]", "null", "42"]) {
				fs.writeFileSync(p, nonObj);
				const res = loadConfig(p);
				expect(res.config).toEqual(DEFAULT_CONFIG);
				expect(res.warning).toContain("must be a JSON object");
			}

			// Directory path triggers a read error (EISDIR), NOT an "Invalid JSON" error.
			const dirTarget = path.join(dir, "as-dir");
			fs.mkdirSync(dirTarget);
			const readErr = loadConfig(dirTarget);
			expect(readErr.config).toEqual(DEFAULT_CONFIG);
			expect(readErr.warning).toContain("Failed to read config");
			expect(readErr.warning).not.toContain("Invalid JSON");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("respects PI_CODING_AGENT_DIR when resolving path", () => {
		const p = resolveConfigPath({ PI_CODING_AGENT_DIR: "/custom/agent" }, "/home/u");
		expect(p).toBe("/custom/agent/omp-rex/config.json");
	});
});
