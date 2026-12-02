import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error -- untyped ESM release helper script
import { MARKETPLACE_NAME, PLUGIN_NAME, REPO, buildCatalog } from "../scripts/omp/marketplace-catalog.mjs";

const VALID_SHA = "0123456789abcdef0123456789abcdef01234567";

describe("marketplace-catalog", () => {
	test("builds valid catalog for release and prerelease semver versions", () => {
		const release = buildCatalog({ version: "v1.2.3", ref: "v1.2.3", sha: VALID_SHA });
		expect(release.name).toBe(MARKETPLACE_NAME);
		expect(release.plugins).toHaveLength(1);
		expect(release.plugins[0]).toMatchObject({
			name: PLUGIN_NAME,
			version: "1.2.3",
			source: { source: "github", repo: REPO, ref: "v1.2.3", sha: VALID_SHA },
		});

		const prerelease = buildCatalog({
			version: "v1.2.3-rc.1",
			ref: "v1.2.3-rc.1",
			sha: VALID_SHA,
		});
		expect(prerelease.plugins[0].version).toBe("1.2.3-rc.1");
	});

	test("rejects invalid semver, missing ref, and malformed SHAs", () => {
		expect(() => buildCatalog({ version: "not-a-version", ref: "v1.0.0", sha: VALID_SHA })).toThrow(
			/semver/i,
		);
		expect(() => buildCatalog({ version: "v1.0.0", ref: "", sha: VALID_SHA })).toThrow(/ref/i);
		expect(() => buildCatalog({ version: "v1.0.0", ref: "v1.0.0", sha: "deadbeef" })).toThrow(
			/sha/i,
		);
		expect(() =>
			buildCatalog({ version: "v1.0.0", ref: "v1.0.0", sha: VALID_SHA.toUpperCase() }),
		).toThrow(/sha/i);
	});

	test("does not throw on import when process.argv[1] is a non-file virtual path", () => {
		const scriptPath = path.resolve(import.meta.dir, "../scripts/omp/marketplace-catalog.mjs");
		const res = spawnSync(
			process.execPath,
			[
				"-e",
				`process.argv[1] = "nonexistent-virtual-entry"; import(${JSON.stringify(scriptPath)}).then((m) => { if (m.PLUGIN_NAME !== "omp-rex") process.exit(1); });`,
			],
			{ encoding: "utf8" },
		);
		expect(res.status).toBe(0);
	});

	test("CLI entrypoint writes validated marketplace.json and exits 2 on missing arguments", () => {
		const scriptPath = path.resolve(import.meta.dir, "../scripts/omp/marketplace-catalog.mjs");
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cat-"));
		const outFile = path.join(tmpDir, "marketplace.json");
		try {
			const ok = spawnSync(
				process.execPath,
				[scriptPath, "--version", "v0.2.0", "--ref", "v0.2.0", "--sha", VALID_SHA, "--out", outFile],
				{ encoding: "utf8" },
			);
			expect(ok.status).toBe(0);
			const parsed = JSON.parse(fs.readFileSync(outFile, "utf8"));
			expect(parsed.plugins[0].version).toBe("0.2.0");
			expect(parsed.plugins[0].source.sha).toBe(VALID_SHA);

			const bad = spawnSync(process.execPath, [scriptPath, "--version", "v0.2.0"], {
				encoding: "utf8",
			});
			expect(bad.status).toBe(2);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
