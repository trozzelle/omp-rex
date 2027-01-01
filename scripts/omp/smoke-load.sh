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

omp_version="$(HOME="$scratch/home" "$omp_bin" --version 2>/dev/null || echo omp)"
echo "smoke: loading $scratch/plugin in $omp_version (with REX_BLOCK)"
if ! env -u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u PI_CONFIG_FILES -u OMP_PROFILE -u PI_PROFILE \
	-u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME \
	HOME="$scratch/home" REX_BLOCK="block:01a23398-93af-7eb1-ab9c-538faaaecde3" \
	"$omp_bin" models find __nonexistent__ --json --no-extensions -e "$scratch/plugin" \
	>"$scratch/stdout" 2>"$scratch/stderr"; then
	cat "$scratch/stderr" >&2
	echo "FAIL: omp exited with non-zero status while loading plugin with REX_BLOCK" >&2
	exit 1
fi

if grep -qiE "failed to load extension|syntaxerror|cannot find module|referenceerror|typeerror" "$scratch/stderr"; then
	cat "$scratch/stderr" >&2
	echo "FAIL: extension load error detected (with REX_BLOCK)" >&2
	exit 1
fi

echo "smoke: loading $scratch/plugin in $omp_version (without REX_BLOCK)"
if ! env -u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u PI_CONFIG_FILES -u OMP_PROFILE -u PI_PROFILE \
	-u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME -u REX_BLOCK \
	HOME="$scratch/home" \
	"$omp_bin" models find __nonexistent__ --json --no-extensions -e "$scratch/plugin" \
	>"$scratch/stdout2" 2>"$scratch/stderr2"; then
	cat "$scratch/stderr2" >&2
	echo "FAIL: omp exited with non-zero status while loading plugin without REX_BLOCK" >&2
	exit 1
fi

if grep -qiE "failed to load extension|syntaxerror|cannot find module|referenceerror|typeerror" "$scratch/stderr2"; then
	cat "$scratch/stderr2" >&2
	echo "FAIL: extension load error detected (without REX_BLOCK)" >&2
	exit 1
fi

echo "smoke: verifying isolated registration with and without REX_BLOCK"
env -u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u PI_CONFIG_FILES -u OMP_PROFILE -u PI_PROFILE \
	-u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME -u REX_BLOCK \
	HOME="$scratch/home" \
	bun -e '
const mod = await import(process.argv[1]);
const homeDir = process.argv[2];
function collect(env: Record<string, string>) {
	const tools: string[] = [];
	const commands: string[] = [];
	const shortcuts: string[] = [];
	const ext = mod.createOmpRexExtension({ env, homeDir, argv: ["omp", "cli.ts"] });
	ext({
		on() {},
		registerCommand(name: string) { commands.push(name); },
		registerTool(tool: { name: string }) { tools.push(tool.name); },
		registerShortcut(shortcut: string) { shortcuts.push(shortcut); },
	});
	return { tools, commands, shortcuts };
}
const inside = collect({ REX_BLOCK: "block:01a23398-93af-7eb1-ab9c-538faaaecde3" });
if (!inside.commands.includes("rex") || !inside.tools.includes("rex_pane") || !inside.tools.includes("rex_remote") || inside.shortcuts.length !== 2) {
	console.error("FAIL: expected /rex, rex_pane, rex_remote, and 2 shortcuts inside Rex, got:", inside);
	process.exit(1);
}
const outside = collect({});
if (!outside.commands.includes("rex") || outside.tools.includes("rex_pane") || outside.tools.includes("rex_remote") || outside.shortcuts.length !== 0) {
	console.error("FAIL: expected only /rex and 0 shortcuts outside Rex, got:", outside);
	process.exit(1);
}
console.log("smoke: isolated registration OK");
' "$scratch/plugin/extensions/index.ts" "$scratch/home"

echo "smoke: verifying CLI flag catalog against omp --help"
env -u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u PI_CONFIG_FILES -u OMP_PROFILE -u PI_PROFILE \
	-u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME -u REX_BLOCK \
	HOME="$scratch/home" "$omp_bin" --help >"$scratch/help.txt" 2>&1
# shellcheck disable=SC2016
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
