#!/usr/bin/env node
import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const MARKETPLACE_NAME = "trozzelle";
export const PLUGIN_NAME = "omp-rex";
export const REPO = "trozzelle/omp-rex";

export function buildCatalog({ version, ref, sha }) {
	const bare = version.replace(/^v/, "");
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(bare)) {
		throw new Error(`not a semver version: ${version}`);
	}
	if (!ref) throw new Error("ref is required");
	if (!/^[0-9a-f]{40}$/.test(sha)) {
		throw new Error(`sha must be a full 40-hex commit id: ${sha}`);
	}
	return {
		name: MARKETPLACE_NAME,
		owner: { name: "trozzelle" },
		metadata: { description: "OMP plugins by trozzelle" },
		plugins: [
			{
				name: PLUGIN_NAME,
				description:
					"Rex terminal multiplexer harness integration for OMP: managed companion panes, multi-host remote panes/forwards/cp, workspace layouts & presets, Agent Radar, live events & client awareness, OMP lifecycle bridges, and guided /rex doctor & setup.",
				version: bare,
				source: { source: "github", repo: REPO, ref, sha },
				homepage: `https://github.com/${REPO}#readme`,
				license: "MIT",
				category: "development",
			},
		],
	};
}

function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return false;
	}
}

if (isMainModule()) {
	const { values } = parseArgs({
		options: {
			version: { type: "string" },
			ref: { type: "string" },
			sha: { type: "string" },
			out: { type: "string", default: "marketplace.json" },
		},
	});
	if (!values.version || !values.ref || !values.sha) {
		console.error(
			"usage: marketplace-catalog.mjs --version <version> --ref <ref> --sha <sha> [--out marketplace.json]",
		);
		process.exit(2);
	}
	writeFileSync(
		values.out,
		`${JSON.stringify(buildCatalog({ version: values.version, ref: values.ref, sha: values.sha }), null, 2)}\n`,
	);
}
