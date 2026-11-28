#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
omp_bin="${OMP_BIN:-$(command -v omp || true)}"
[[ -n "$omp_bin" ]] || { echo "FAIL: omp not found on PATH" >&2; exit 1; }

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/home"

# Copy plugin without node_modules to mirror marketplace install layout.
mkdir -p "$scratch/plugin"
cp package.json "$scratch/plugin/"
cp -R extensions src "$scratch/plugin/"

# Probe extension loaded after omp-rex to positively verify omp-rex evaluated and scrubbed token.
mkdir -p "$scratch/probe"
cat >"$scratch/probe/index.ts" <<'EOF'
export default function () {
	const state = (globalThis as Record<symbol, { tokenCaptured?: boolean } | undefined>)[
		Symbol.for("omp-rex.ledger.v2")
	];
	if (!state?.tokenCaptured || process.env.OSC7577_TOKEN !== undefined) {
		process.stderr.write("SMOKE_LOAD_PROBE=fail\n");
		process.exit(42);
	}
	process.stderr.write("SMOKE_LOAD_PROBE=ok\n");
}
EOF

echo "smoke: loading $scratch/plugin in $(HOME="$scratch/home" "$omp_bin" --version 2>/dev/null || echo omp)"
if ! env -u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u PI_CONFIG_FILES -u OMP_PROFILE -u PI_PROFILE \
	-u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME \
	HOME="$scratch/home" OSC7577_TOKEN="smoke-load-token-1234567890" \
	"$omp_bin" models find __nonexistent__ --json --no-extensions -e "$scratch/plugin" -e "$scratch/probe" \
	>"$scratch/stdout" 2>"$scratch/stderr"; then
	cat "$scratch/stderr" >&2
	echo "FAIL: omp exited with non-zero status while loading plugin" >&2
	exit 1
fi

if grep -qiE "failed to load extension|syntaxerror|cannot find module|referenceerror|typeerror" "$scratch/stderr"; then
	cat "$scratch/stderr" >&2
	echo "FAIL: extension load error detected" >&2
	exit 1
fi

if ! grep -q "^SMOKE_LOAD_PROBE=ok$" "$scratch/stderr"; then
	cat "$scratch/stderr" >&2
	echo "FAIL: omp-rex extension did not initialize as expected" >&2
	exit 1
fi

echo "smoke: verifying CLI flag catalog against omp --help"
HOME="$scratch/home" "$omp_bin" --help >"$scratch/help.txt" 2>&1
bun -e '
import fs from "node:fs";
import { OMP_FLAG_SPECS } from "./src/cli-flags.ts";

const rawHelp = fs.readFileSync(process.argv[1], "utf8");
const help = rawHelp.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const known = new Set(OMP_FLAG_SPECS.map((s) => s.name));
const lines = help.split("\n");
let inFlags = false;
let checkedFlags = 0;
const missing: string[] = [];
for (const line of lines) {
	if (/^(FLAGS|Plugin Options:)\s*$/.test(line.trim())) { inFlags = true; continue; }
	if (/^[A-Z][A-Z ]+$/.test(line.trim()) || /^Built-in Tools|^Useful Commands|^Environment Variables/.test(line.trim())) {
		inFlags = false;
		continue;
	}
	if (!inFlags) continue;
	const m = line.match(/^\s+(?:(-[a-zA-Z]),\s*)?(--[a-z0-9-]+)/);
	if (!m) continue;
	if (m[1]) {
		checkedFlags++;
		if (!known.has(m[1])) missing.push(m[1]);
	}
	if (m[2]) {
		checkedFlags++;
		if (!known.has(m[2])) missing.push(m[2]);
	}
}
if (checkedFlags === 0) {
	console.error("FAIL: parsed 0 flags from omp --help (format changed?)");
	process.exit(1);
}
if (missing.length > 0) {
	console.error("FAIL: OMP flags missing from OMP_FLAG_SPECS:", missing);
	process.exit(1);
}
console.log(`smoke: OK (${checkedFlags} omp --help flags accounted for)`);
' "$scratch/help.txt"
