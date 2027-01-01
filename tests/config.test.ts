import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	DEFAULT_CONFIG,
	DEFAULT_SHORTCUTS,
	isValidPaneWidgetMode,
	isValidShortcutKey,
	loadConfig,
	resolveConfigPath,
} from "../src/config.ts";

const tmpDirs: string[] = [];
function mkTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-cfg-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

describe("config v2", () => {
	test("resolves default and trimmed PI_CODING_AGENT_DIR paths", () => {
		expect(resolveConfigPath({}, "/home/u")).toBe("/home/u/.omp/agent/omp-rex/config.json");
		expect(resolveConfigPath({ PI_CODING_AGENT_DIR: "  /custom/agent  " }, "/home/u")).toBe(
			"/custom/agent/omp-rex/config.json",
		);
		expect(resolveConfigPath({ PI_CODING_AGENT_DIR: "   " }, "/home/u")).toBe(
			"/home/u/.omp/agent/omp-rex/config.json",
		);
	});

	test("returns defaults when file is missing", () => {
		const res = loadConfig(path.join(mkTmpDir(), "missing.json"));
		expect(res.config).toEqual(DEFAULT_CONFIG);
		expect(res.warning).toBeUndefined();
	});

	test("loads valid v2 fields and clamps numeric bounds", () => {
		const file = path.join(mkTmpDir(), "config.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				sessionContext: false,
				closeOwnedOnExit: true,
				defaultPlacement: "float",
				captureMaxLines: 5000,
				wakeCooldownMs: -10,
			}),
		);
		const res = loadConfig(file);
		expect(res.config).toEqual({
			sessionContext: false,
			closeOwnedOnExit: true,
			defaultPlacement: "float",
			captureMaxLines: 2000,
			wakeCooldownMs: 0,
			autoRename: "block",
			statusBar: true,
			paneWidget: "auto",
			ambientRadar: "off",
			ambientRadarIntervalMs: 30_000,
			shortcuts: DEFAULT_SHORTCUTS,
		});
		expect(res.warning).toBeUndefined();
	});

	test("warns cleanly on deprecated v1 fields without failing", () => {
		const file = path.join(mkTmpDir(), "config.json");
		fs.writeFileSync(
			file,
			JSON.stringify({ resumeMode: "restore", allowEnvVars: ["OMP_PROFILE"] }),
		);
		const res = loadConfig(file);
		expect(res.config).toEqual(DEFAULT_CONFIG);
		expect(res.warning).toContain("resumeMode");
		expect(res.warning).toContain("allowEnvVars");
		expect(res.warning).toContain("19.3.0");
	});

	test("warns and falls back on invalid field types", () => {
		const file = path.join(mkTmpDir(), "config.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				defaultPlacement: "sideways",
				captureMaxLines: "nope",
				closeOwnedOnExit: 1,
				wakeCooldownMs: "fast",
			}),
		);
		const res = loadConfig(file);
		expect(res.config).toEqual(DEFAULT_CONFIG);
		expect(res.warning).toContain("defaultPlacement");
		expect(res.warning).toContain("captureMaxLines");
		expect(res.warning).toContain("closeOwnedOnExit");
		expect(res.warning).toContain("wakeCooldownMs");
	});

	test("defaults statusBar to true, accepts false, and warns on non-boolean", () => {
		expect(DEFAULT_CONFIG.statusBar).toBe(true);

		const off = path.join(mkTmpDir(), "off.json");
		fs.writeFileSync(off, JSON.stringify({ statusBar: false }));
		const offRes = loadConfig(off);
		expect(offRes.config.statusBar).toBe(false);
		expect(offRes.warning).toBeUndefined();

		const bad = path.join(mkTmpDir(), "bad-status-bar.json");
		fs.writeFileSync(bad, JSON.stringify({ statusBar: "yes" }));
		const badRes = loadConfig(bad);
		expect(badRes.config.statusBar).toBe(true);
		expect(badRes.warning).toBe("statusBar must be a boolean");
	});

	test("warns and falls back to defaults on malformed JSON or non-object config", () => {
		const badJson = path.join(mkTmpDir(), "bad.json");
		fs.writeFileSync(badJson, "{not valid json");
		const res1 = loadConfig(badJson);
		expect(res1.config).toEqual(DEFAULT_CONFIG);
		expect(res1.warning).toContain("Invalid JSON");

		const arrayJson = path.join(mkTmpDir(), "arr.json");
		fs.writeFileSync(arrayJson, "[]");
		const res2 = loadConfig(arrayJson);
		expect(res2.config).toEqual(DEFAULT_CONFIG);
		expect(res2.warning).toContain("JSON object");
	});

	test("loads valid autoRename modes and warns on invalid values", () => {
		expect(DEFAULT_CONFIG.autoRename).toBe("block");
		for (const mode of ["block", "session", "off"] as const) {
			const file = path.join(mkTmpDir(), `cfg-${mode}.json`);
			fs.writeFileSync(file, JSON.stringify({ autoRename: mode }));
			const res = loadConfig(file);
			expect(res.config.autoRename).toBe(mode);
			expect(res.warning).toBeUndefined();
		}
		const bad = path.join(mkTmpDir(), "cfg-bad-rename.json");
		fs.writeFileSync(bad, JSON.stringify({ autoRename: "window" }));
		const badRes = loadConfig(bad);
		expect(badRes.config.autoRename).toBe("block");
		expect(badRes.warning).toContain("autoRename");
	});

	test("loads valid ambientRadar modes and clamps ambientRadarIntervalMs", () => {
		expect(DEFAULT_CONFIG.ambientRadar).toBe("off");
		expect(DEFAULT_CONFIG.ambientRadarIntervalMs).toBe(30_000);
		for (const mode of ["off", "session", "server"] as const) {
			const file = path.join(mkTmpDir(), `cfg-ambient-${mode}.json`);
			fs.writeFileSync(file, JSON.stringify({ ambientRadar: mode, ambientRadarIntervalMs: 45_000 }));
			const res = loadConfig(file);
			expect(res.config.ambientRadar).toBe(mode);
			expect(res.config.ambientRadarIntervalMs).toBe(45_000);
			expect(res.warning).toBeUndefined();
		}

		const low = path.join(mkTmpDir(), "cfg-ambient-low.json");
		fs.writeFileSync(low, JSON.stringify({ ambientRadarIntervalMs: 500 }));
		expect(loadConfig(low).config.ambientRadarIntervalMs).toBe(10_000);

		const high = path.join(mkTmpDir(), "cfg-ambient-high.json");
		fs.writeFileSync(high, JSON.stringify({ ambientRadarIntervalMs: 999_999 }));
		expect(loadConfig(high).config.ambientRadarIntervalMs).toBe(300_000);

		const bad = path.join(mkTmpDir(), "cfg-ambient-bad.json");
		fs.writeFileSync(bad, JSON.stringify({ ambientRadar: "global", ambientRadarIntervalMs: "fast" }));
		const badRes = loadConfig(bad);
		expect(badRes.config.ambientRadar).toBe("off");
		expect(badRes.config.ambientRadarIntervalMs).toBe(30_000);
		expect(badRes.warning).toContain("ambientRadar");
		expect(badRes.warning).toContain("ambientRadarIntervalMs");
	});

	test("validates shortcut key syntax and rejects unsupported/duplicate modifiers or malformed values", () => {
		expect(isValidShortcutKey("ctrl+alt+r")).toBe(true);
		expect(isValidShortcutKey("Ctrl+Shift+9")).toBe(true);
		expect(isValidShortcutKey("shift+super+ctrl+alt+a")).toBe(true);

		// OMP only supports ctrl/alt/shift/super (not cmd or meta)
		expect(isValidShortcutKey("cmd+r")).toBe(false);
		expect(isValidShortcutKey("meta+r")).toBe(false);
		expect(isValidShortcutKey("cmd+meta+super+a")).toBe(false);
		expect(isValidShortcutKey("r")).toBe(false);
		expect(isValidShortcutKey("ctrl+")).toBe(false);
		expect(isValidShortcutKey("ctrl+enter")).toBe(false);
		expect(isValidShortcutKey("ctrl+ctrl+r")).toBe(false);
		expect(isValidShortcutKey("Ctrl+ctrl+r")).toBe(false);
		expect(isValidShortcutKey("win+r")).toBe(false);
		expect(isValidShortcutKey(" ctrl+r ")).toBe(false);
		expect(isValidShortcutKey(false)).toBe(false);
		expect(isValidShortcutKey(null)).toBe(false);
	});

	test("loads valid paneWidget modes and warns on invalid values", () => {
		expect(DEFAULT_CONFIG.paneWidget).toBe("auto");
		expect(isValidPaneWidgetMode("auto")).toBe(true);
		expect(isValidPaneWidgetMode("always")).toBe(true);
		expect(isValidPaneWidgetMode("off")).toBe(true);
		expect(isValidPaneWidgetMode("never")).toBe(false);
		expect(isValidPaneWidgetMode(true)).toBe(false);

		for (const mode of ["auto", "always", "off"] as const) {
			const file = path.join(mkTmpDir(), `cfg-widget-${mode}.json`);
			fs.writeFileSync(file, JSON.stringify({ paneWidget: mode }));
			const res = loadConfig(file);
			expect(res.config.paneWidget).toBe(mode);
			expect(res.warning).toBeUndefined();
		}

		const bad = path.join(mkTmpDir(), "cfg-widget-bad.json");
		fs.writeFileSync(bad, JSON.stringify({ paneWidget: "floating" }));
		const badRes = loadConfig(bad);
		expect(badRes.config.paneWidget).toBe("auto");
		expect(badRes.warning).toContain("paneWidget");
	});

	test("loads shortcuts defaults, false, 'off', valid overrides, and warns on invalid entries", () => {
		expect(DEFAULT_SHORTCUTS).toEqual({
			focus: "ctrl+alt+r",
			blocked: "ctrl+alt+b",
			widget: "ctrl+alt+w",
		});
		expect(DEFAULT_CONFIG.shortcuts).toEqual(DEFAULT_SHORTCUTS);

		const allOff = path.join(mkTmpDir(), "shortcuts-false.json");
		fs.writeFileSync(allOff, JSON.stringify({ shortcuts: false }));
		const allOffRes = loadConfig(allOff);
		expect(allOffRes.config.shortcuts).toEqual({
			focus: false,
			blocked: false,
			widget: false,
		});
		expect(allOffRes.warning).toBeUndefined();

		const mixed = path.join(mkTmpDir(), "shortcuts-mixed.json");
		fs.writeFileSync(
			mixed,
			JSON.stringify({
				shortcuts: { focus: "Ctrl+Shift+R", blocked: "OFF", widget: "Alt+Shift+W" },
			}),
		);
		const mixedRes = loadConfig(mixed);
		expect(mixedRes.config.shortcuts).toEqual({
			focus: "ctrl+shift+r",
			blocked: false,
			widget: "alt+shift+w",
		});
		expect(mixedRes.warning).toBeUndefined();

		const partialFalse = path.join(mkTmpDir(), "shortcuts-partial-false.json");
		fs.writeFileSync(partialFalse, JSON.stringify({ shortcuts: { focus: false, widget: "off" } }));
		const partialFalseRes = loadConfig(partialFalse);
		expect(partialFalseRes.config.shortcuts).toEqual({
			focus: false,
			blocked: DEFAULT_SHORTCUTS.blocked,
			widget: false,
		});
		expect(partialFalseRes.warning).toBeUndefined();

		// Canonicalizes modifier order and warns/disables on colliding chords
		const reordered = path.join(mkTmpDir(), "shortcuts-reordered.json");
		fs.writeFileSync(
			reordered,
			JSON.stringify({
				shortcuts: { focus: "Alt+Ctrl+R", blocked: "Super+Shift+B", widget: "Shift+Ctrl+W" },
			}),
		);
		const reorderedRes = loadConfig(reordered);
		expect(reorderedRes.config.shortcuts).toEqual({
			focus: "ctrl+alt+r",
			blocked: "shift+super+b",
			widget: "ctrl+shift+w",
		});
		expect(reorderedRes.warning).toBeUndefined();

		const collidingFocusBlocked = path.join(mkTmpDir(), "shortcuts-colliding-fb.json");
		fs.writeFileSync(
			collidingFocusBlocked,
			JSON.stringify({ shortcuts: { focus: "alt+ctrl+b", blocked: "ctrl+alt+b" } }),
		);
		const collidingFBRes = loadConfig(collidingFocusBlocked);
		expect(collidingFBRes.config.shortcuts).toEqual({
			focus: "ctrl+alt+b",
			blocked: false,
			widget: DEFAULT_SHORTCUTS.widget,
		});
		expect(collidingFBRes.warning).toContain("shortcuts.focus and shortcuts.blocked");

		const collidingFocusWidget = path.join(mkTmpDir(), "shortcuts-colliding-fw.json");
		fs.writeFileSync(
			collidingFocusWidget,
			JSON.stringify({ shortcuts: { focus: "alt+ctrl+w", widget: "ctrl+alt+w" } }),
		);
		const collidingFWRes = loadConfig(collidingFocusWidget);
		expect(collidingFWRes.config.shortcuts).toEqual({
			focus: "ctrl+alt+w",
			blocked: DEFAULT_SHORTCUTS.blocked,
			widget: false,
		});
		expect(collidingFWRes.warning).toContain("shortcuts.focus and shortcuts.widget");

		const collidingBlockedWidget = path.join(mkTmpDir(), "shortcuts-colliding-bw.json");
		fs.writeFileSync(
			collidingBlockedWidget,
			JSON.stringify({ shortcuts: { blocked: "alt+ctrl+w", widget: "ctrl+alt+w" } }),
		);
		const collidingBWRes = loadConfig(collidingBlockedWidget);
		expect(collidingBWRes.config.shortcuts).toEqual({
			focus: DEFAULT_SHORTCUTS.focus,
			blocked: "ctrl+alt+w",
			widget: false,
		});
		expect(collidingBWRes.warning).toContain("shortcuts.blocked and shortcuts.widget");

		const collidingAllThree = path.join(mkTmpDir(), "shortcuts-colliding-all.json");
		fs.writeFileSync(
			collidingAllThree,
			JSON.stringify({
				shortcuts: { focus: "ctrl+alt+x", blocked: "alt+ctrl+x", widget: "ctrl+alt+x" },
			}),
		);
		const collidingAllRes = loadConfig(collidingAllThree);
		expect(collidingAllRes.config.shortcuts).toEqual({
			focus: "ctrl+alt+x",
			blocked: false,
			widget: false,
		});
		expect(collidingAllRes.warning).toContain("shortcuts.focus and shortcuts.blocked");
		expect(collidingAllRes.warning).toContain("shortcuts.focus and shortcuts.widget");

		const badEntries = path.join(mkTmpDir(), "shortcuts-bad-entries.json");
		fs.writeFileSync(
			badEntries,
			JSON.stringify({ shortcuts: { focus: "cmd+r", blocked: 42, widget: "meta+w" } }),
		);
		const badEntriesRes = loadConfig(badEntries);
		expect(badEntriesRes.config.shortcuts).toEqual(DEFAULT_SHORTCUTS);
		expect(badEntriesRes.warning).toContain("shortcuts.focus");
		expect(badEntriesRes.warning).toContain("shortcuts.blocked");
		expect(badEntriesRes.warning).toContain("shortcuts.widget");

		for (const invalidTop of [true, null, "off", 123, ["ctrl+alt+r"]]) {
			const badTop = path.join(mkTmpDir(), "shortcuts-bad-top.json");
			fs.writeFileSync(badTop, JSON.stringify({ shortcuts: invalidTop }));
			const badTopRes = loadConfig(badTop);
			expect(badTopRes.config.shortcuts).toEqual(DEFAULT_SHORTCUTS);
			expect(badTopRes.warning).toContain("shortcuts");
		}
	});
});
