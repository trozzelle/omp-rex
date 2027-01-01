import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPaneRegistry, type PaneRegistry } from "../src/pane-registry.ts";
import { PATTERN_POLL_MS, PORT_FALLBACK_POLL_MS, type PaneWaitTimers } from "../src/pane-wait-primitives.ts";
import type { BlockEventListener, BlockStreamEvent, ReleaseBlockSuppression } from "../src/pane-watcher.ts";
import {
	compilePresetLayout,
	formatLayoutTreePreview,
	formatPresetsList,
	isValidLayoutDirection,
	isValidLayoutOp,
	isValidLayoutSide,
	launchLayoutPreset,
	loadProjectPresets,
	MAX_LAYOUT_PRESETS,
	parseProjectPresets,
	resolveProjectPresetsPath,
	saveProjectPreset,
	snapshotWindowToLayoutPreset,
	type LaunchLayoutPresetDeps,
	type LaunchLayoutPresetResult,
	type LayoutPreset,
	type LayoutPresetPaneSpec,
	type SerializedLayoutPreset,
} from "../src/rex-layout.ts";
import {
	REX_TERMINAL_CREATOR,
	type RexBlockInfo,
	type RexBlockProcessResult,
	type RexCreateWindowLayoutResult,
	type RexLayoutNode,
	type RexListeningPort,
	type RexSessionWindowLayoutNode,
	type RexSessionWindowView,
} from "../src/rex.ts";
import { flushAsync } from "./helpers.ts";

const PROJECT = "/work/app";
const PRESETS_FILE = "/work/app/.omp/omp-rex.json";

type Json = Record<string, unknown>;

function paneNode(label: string, extra: Json = {}): Json {
	return { pane: { label, ...extra } };
}

function splitNode(before: Json, after: Json, extra: Json = {}): Json {
	return { split: { direction: "horizontal", before, after, ...extra } };
}

function fileWith(presets: Json): Json {
	return { version: 1, presets };
}

function parse(raw: unknown) {
	return parseProjectPresets(raw, PROJECT, PRESETS_FILE);
}

function parsedPresets(raw: unknown): readonly LayoutPreset[] {
	const res = parse(raw);
	if (!res.ok) throw new Error(`expected the presets to parse: ${res.error}`);
	return res.presets;
}

/** Asserts the file is rejected cleanly: one safe line that names every `context` fragment. */
function expectRejection(raw: unknown, ...context: string[]): string {
	const res = parse(raw);
	if (res.ok) throw new Error("expected the presets file to be rejected");
	expect(res.path).toBe(PRESETS_FILE);
	expect(res.error.length).toBeGreaterThan(0);
	expect(res.error).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
	for (const fragment of context) expect(res.error).toContain(fragment);
	return res.error;
}

/** Parses `{ dev: { layout: <pane "api"> } }` and returns that one pane's spec. */
function parsedPane(extra: Json): LayoutPresetPaneSpec {
	const [preset] = parsedPresets(fileWith({ dev: { layout: paneNode("api", extra) } }));
	const node = preset!.layout;
	if (node.kind !== "pane") throw new Error("expected a pane layout");
	return node.pane;
}

function expectPaneRejection(extra: Json): string {
	return expectRejection(fileWith({ dev: { layout: paneNode("api", extra) } }), "dev", "api");
}

/** A balanced split tree over `count` panes labelled p1..pN. */
function balancedLayout(count: number, offset = 0): Json {
	if (count === 1) return paneNode(`p${offset + 1}`);
	const half = Math.ceil(count / 2);
	return splitNode(balancedLayout(half, offset), balancedLayout(count - half, offset + half));
}

/** `depth` levels of nodes: depth - 1 nested splits, each with a pane beside the next level. */
function chainLayout(depth: number): Json {
	if (depth === 1) return paneNode("leaf");
	return splitNode(paneNode(`n${depth}`), chainLayout(depth - 1));
}

describe("layout vocabulary guards", () => {
	test("isValidLayoutOp accepts exactly the layout ops", () => {
		for (const op of ["zoom", "resize", "float", "dock", "move", "swap", "park", "presets"]) {
			expect(isValidLayoutOp(op)).toBe(true);
		}
		for (const bad of ["ZOOM", "", "toString", "__proto__", "constructor", "spawn", undefined, null, 1, ["zoom"]]) {
			expect(isValidLayoutOp(bad)).toBe(false);
		}
	});

	test("isValidLayoutDirection and isValidLayoutSide accept only their own words", () => {
		expect(isValidLayoutDirection("horizontal")).toBe(true);
		expect(isValidLayoutDirection("vertical")).toBe(true);
		expect(isValidLayoutSide("before")).toBe(true);
		expect(isValidLayoutSide("after")).toBe(true);
		for (const bad of ["Horizontal", "before", "", "toString", undefined, null, 0]) {
			expect(isValidLayoutDirection(bad)).toBe(false);
		}
		for (const bad of ["After", "horizontal", "", "hasOwnProperty", undefined, null, 0]) {
			expect(isValidLayoutSide(bad)).toBe(false);
		}
	});
});

describe("resolveProjectPresetsPath", () => {
	test("places the presets file under the project's .omp directory", () => {
		expect(resolveProjectPresetsPath("/work/app")).toBe("/work/app/.omp/omp-rex.json");
		expect(resolveProjectPresetsPath("/work/app/")).toBe("/work/app/.omp/omp-rex.json");
	});
});

describe("parseProjectPresets: valid files", () => {
	test("a single-pane preset gets every documented default", () => {
		const res = parse(fileWith({ shell: { layout: paneNode("shell") } }));
		expect(res).toStrictEqual({
			ok: true,
			found: true,
			path: PRESETS_FILE,
			presets: [
				{
					name: "shell",
					focus: false,
					layout: {
						kind: "pane",
						pane: { label: "shell", cwd: PROJECT, shell: "login", keepOpen: true, wakeOnFail: false },
					},
					paneCount: 1,
					paneLabels: ["shell"],
					readyCount: 0,
				},
			],
		});
	});

	test("a split tree keeps its shape, resolves each pane's settings, and lists panes in pre-order", () => {
		const raw = fileWith({
			dev: {
				description: "API and web",
				windowLabel: "Dev Stack",
				focus: true,
				layout: splitNode(
					paneNode("api", { command: ["bun", "run", "api"], cwd: "services/api", ready: { port: 3000 } }),
					splitNode(
						paneNode("web", {
							command: ["bun", "run", "web"],
							shell: "interactive",
							keepOpen: false,
							wakeOnFail: true,
							ready: { pattern: "ready in", ignoreCase: true, timeoutSeconds: 120 },
						}),
						paneNode("logs", { cwd: "/var/log" }),
						{ direction: "vertical", ratio: 0.3 },
					),
				),
			},
		});
		expect(parsedPresets(raw)).toStrictEqual([
			{
				name: "dev",
				description: "API and web",
				windowLabel: "Dev Stack",
				focus: true,
				layout: {
					kind: "split",
					direction: "horizontal",
					ratio: 0.5,
					before: {
						kind: "pane",
						pane: {
							label: "api",
							command: ["bun", "run", "api"],
							cwd: "/work/app/services/api",
							shell: "login",
							keepOpen: true,
							wakeOnFail: false,
							ready: { kind: "port", port: 3000, timeoutSeconds: 60 },
						},
					},
					after: {
						kind: "split",
						direction: "vertical",
						ratio: 0.3,
						before: {
							kind: "pane",
							pane: {
								label: "web",
								command: ["bun", "run", "web"],
								cwd: "/work/app",
								shell: "interactive",
								keepOpen: false,
								wakeOnFail: true,
								ready: { kind: "pattern", pattern: "ready in", ignoreCase: true, timeoutSeconds: 120 },
							},
						},
						after: {
							kind: "pane",
							pane: { label: "logs", cwd: "/var/log", shell: "login", keepOpen: true, wakeOnFail: false },
						},
					},
				},
				paneCount: 3,
				paneLabels: ["api", "web", "logs"],
				readyCount: 2,
			},
		]);
	});

	test("presets come back in file order", () => {
		const names = parsedPresets(
			fileWith({
				zeta: { layout: paneNode("a") },
				alpha: { layout: paneNode("a") },
				mid: { layout: paneNode("a") },
			}),
		).map((p) => p.name);
		expect(names).toEqual(["zeta", "alpha", "mid"]);
	});

	test("an empty presets object is a valid, empty file", () => {
		expect(parse(fileWith({}))).toStrictEqual({ ok: true, found: true, path: PRESETS_FILE, presets: [] });
	});

	test("relative cwd resolves against the project, absolute cwd is kept", () => {
		expect(parsedPane({ cwd: "packages/web" }).cwd).toBe("/work/app/packages/web");
		expect(parsedPane({ cwd: "." }).cwd).toBe("/work/app");
		expect(parsedPane({ cwd: "../sibling" }).cwd).toBe("/work/sibling");
		expect(parsedPane({ cwd: "/srv/data" }).cwd).toBe("/srv/data");
		expect(parsedPane({}).cwd).toBe("/work/app");
	});

	test("command arguments may be empty strings or contain newlines, only the program must be non-empty", () => {
		expect(parsedPane({ command: ["sh", "-c", "echo a\necho b", ""] }).command).toEqual([
			"sh",
			"-c",
			"echo a\necho b",
			"",
		]);
	});

	test("shell none needs a command; login and interactive do not", () => {
		expect(parsedPane({ shell: "none", command: ["bun", "run", "dev"] }).shell).toBe("none");
		expect(parsedPane({ shell: "interactive" }).shell).toBe("interactive");
		expect(parsedPane({ shell: "login" }).shell).toBe("login");
	});

	test("label, description and windowLabel are cleaned to one bounded display line", () => {
		expect(parsedPane({}).label).toBe("api");
		const cleaned = parsedPresets(
			fileWith({
				dev: {
					description: "hello\u001b[31m   world",
					windowLabel: "  Dev \u200bStack  ",
					layout: paneNode("  api   server\u200b  "),
				},
			}),
		)[0]!;
		expect(cleaned.description).toBe("hello world");
		expect(cleaned.windowLabel).toBe("Dev Stack");
		expect(cleaned.paneLabels).toEqual(["api server"]);

		const long = parsedPresets(
			fileWith({
				dev: {
					description: "d".repeat(400),
					windowLabel: "w".repeat(400),
					layout: paneNode("l".repeat(400)),
				},
			}),
		)[0]!;
		expect(long.description).toBe(`${"d".repeat(159)}…`);
		expect(long.windowLabel).toBe(`${"w".repeat(127)}…`);
		expect(long.paneLabels).toEqual([`${"l".repeat(63)}…`]);
	});

	test("a description that cleans to nothing is dropped", () => {
		const [preset] = parsedPresets(fileWith({ dev: { description: " \u200b ", layout: paneNode("api") } }));
		expect(preset!).not.toHaveProperty("description");
	});

	test("ready checks default to a 60s timeout and a case-sensitive pattern, and accept their bounds", () => {
		expect(parsedPane({ ready: { pattern: "listening" } }).ready).toStrictEqual({
			kind: "pattern",
			pattern: "listening",
			ignoreCase: false,
			timeoutSeconds: 60,
		});
		expect(parsedPane({ ready: { port: 1, timeoutSeconds: 1 } }).ready).toStrictEqual({
			kind: "port",
			port: 1,
			timeoutSeconds: 1,
		});
		expect(parsedPane({ ready: { port: 65535, timeoutSeconds: 3600 } }).ready).toStrictEqual({
			kind: "port",
			port: 65535,
			timeoutSeconds: 3600,
		});
	});

	test("a ready pattern is accepted whenever the wait machinery can compile it", () => {
		// `\-` is only valid in legacy (non-unicode) mode; the wait compiles it, so the file must load.
		expect(parsedPane({ ready: { pattern: "ready\\-now" } }).ready).toMatchObject({
			kind: "pattern",
			pattern: "ready\\-now",
		});
	});

	test("split ratios accept their 0.1 and 0.9 bounds", () => {
		for (const ratio of [0.1, 0.9]) {
			const [preset] = parsedPresets(
				fileWith({ dev: { layout: splitNode(paneNode("a"), paneNode("b"), { ratio }) } }),
			);
			expect(preset!.layout).toMatchObject({ kind: "split", ratio });
		}
	});

	test("limits are inclusive: 32 presets, 16 panes, and 8 levels of nesting are accepted", () => {
		const presets: Json = {};
		for (let i = 0; i < 32; i++) presets[`preset-${i}`] = { layout: paneNode("a") };
		expect(parsedPresets(fileWith(presets))).toHaveLength(32);

		const [sixteen] = parsedPresets(fileWith({ dev: { layout: balancedLayout(16) } }));
		expect(sixteen!.paneCount).toBe(16);
		expect(sixteen!.paneLabels).toEqual(Array.from({ length: 16 }, (_, i) => `p${i + 1}`));

		const [deep] = parsedPresets(fileWith({ dev: { layout: chainLayout(8) } }));
		expect(deep!.paneCount).toBe(8);
	});

	test("preset names may be 64 characters and may merely contain or end in list", () => {
		for (const name of ["a".repeat(64), "dev-2", "dev.api_v2", "list2", "my-list", "开发", "_x"]) {
			expect(parsedPresets(fileWith({ [name]: { layout: paneNode("a") } })).map((p) => p.name)).toEqual([name]);
		}
	});
});

describe("parseProjectPresets: rejected files", () => {
	const topLevel: ReadonlyArray<readonly [string, unknown]> = [
		["a top-level array", []],
		["a top-level null", null],
		["a top-level string", "presets"],
		["a missing version", { presets: {} }],
		["version 2", { version: 2, presets: {} }],
		["a string version", { version: "1", presets: {} }],
		["a boolean version", { version: true, presets: {} }],
		["a fractional version", { version: 1.5, presets: {} }],
		["missing presets", { version: 1 }],
		["array presets", { version: 1, presets: [] }],
		["null presets", { version: 1, presets: null }],
		["string presets", { version: 1, presets: "dev" }],
		["an unknown top-level field", { version: 1, presets: {}, extra: true }],
	];
	for (const [name, raw] of topLevel) {
		test(`rejects ${name}`, () => {
			expectRejection(raw);
		});
	}

	test("rejects a class instance where a plain object is required", () => {
		expectRejection(new Map([["version", 1]]));
		expectRejection({ version: 1, presets: new Map() });
	});

	test("rejects 33 presets", () => {
		const presets: Json = {};
		for (let i = 0; i < 33; i++) presets[`preset-${i}`] = { layout: paneNode("a") };
		expectRejection(fileWith(presets));
	});

	test("rejects unsafe preset names and names the offender", () => {
		const names = [
			"",
			"a".repeat(65),
			"has space",
			"tab\tname",
			"new\nline",
			"bell\u0007",
			"zero\u200bwidth",
			"\u00a0nbsp",
			"-dash",
			"list",
			"LIST",
			"List",
			"save",
			"SAVE",
			"Save",
		];
		for (const name of names) {
			expectRejection(fileWith({ [name]: { layout: paneNode("a") } }));
		}
		expectRejection(fileWith({ "-dash": { layout: paneNode("a") } }), "-dash");
		expectRejection(fileWith({ list: { layout: paneNode("a") } }), "list");
		expectRejection(fileWith({ save: { layout: paneNode("a") } }), "save");
	});

	test("never echoes control characters from the file into the error", () => {
		const hostile = "\u001b[31mred\u001b[0m\n\u0007";
		expectRejection(fileWith({ [`x${hostile}`]: { layout: paneNode("a") } }));
		expectRejection(fileWith({ dev: { layout: paneNode(`p${hostile}`) } }));
		expectRejection(fileWith({ dev: { layout: { pane: { label: "a", [`bad${hostile}`]: 1 } } } }));
		expectRejection(fileWith({ dev: { [`bad${hostile}`]: 1, layout: paneNode("a") } }));
		expectRejection({ version: 1, presets: {}, [`bad${hostile}`]: 1 });
	});

	const presetBodies: ReadonlyArray<readonly [string, unknown]> = [
		["a null preset", null],
		["an array preset", []],
		["a string preset", "layout"],
		["a preset without a layout", { description: "no layout" }],
		["a numeric description", { description: 5, layout: paneNode("a") }],
		["a numeric windowLabel", { windowLabel: 5, layout: paneNode("a") }],
		["a whitespace-only windowLabel", { windowLabel: "  \u200b ", layout: paneNode("a") }],
		["a non-boolean focus", { focus: "yes", layout: paneNode("a") }],
		["an unknown preset field", { autostart: true, layout: paneNode("a") }],
	];
	for (const [name, body] of presetBodies) {
		test(`rejects ${name} and names the preset`, () => {
			expectRejection(fileWith({ dev: body }), "dev");
		});
	}

	const layoutNodes: ReadonlyArray<readonly [string, unknown]> = [
		["a string layout", "pane"],
		["an array layout", []],
		["a null layout", null],
		["a node with neither pane nor split", {}],
		["a node with both pane and split", { pane: { label: "a" }, split: splitNode(paneNode("a"), paneNode("b")).split }],
		["a node with an unknown field", { pane: { label: "a" }, flex: 1 }],
		["a split with an unknown field", splitNode(paneNode("a"), paneNode("b"), { gap: 2 })],
		["a split with a bad direction", splitNode(paneNode("a"), paneNode("b"), { direction: "diagonal" })],
		["a split with a capitalised direction", splitNode(paneNode("a"), paneNode("b"), { direction: "Horizontal" })],
		["a split without before", { split: { direction: "horizontal", after: paneNode("b") } }],
		["a split without after", { split: { direction: "horizontal", before: paneNode("a") } }],
		["a split that is not an object", { split: "horizontal" }],
		["a split inside a split with a bad child", splitNode(paneNode("a"), { split: {} })],
	];
	for (const [name, layout] of layoutNodes) {
		test(`rejects ${name} and names the preset`, () => {
			expectRejection(fileWith({ dev: { layout } }), "dev");
		});
	}

	test("rejects split ratios outside 0.1..0.9 or that are not finite numbers", () => {
		for (const ratio of [0.09, 0.91, 0, 1, -0.5, 5, "0.5", null, Number.NaN, Number.POSITIVE_INFINITY]) {
			expectRejection(fileWith({ dev: { layout: splitNode(paneNode("a"), paneNode("b"), { ratio }) } }), "dev");
		}
	});

	test("rejects 17 panes", () => {
		expectRejection(fileWith({ dev: { layout: balancedLayout(17) } }), "dev");
	});

	test("rejects a layout nested 9 levels deep", () => {
		expectRejection(fileWith({ dev: { layout: chainLayout(9) } }), "dev");
	});

	test("rejects a pane that is not an object", () => {
		for (const pane of ["api", [], null, 5]) {
			expectRejection(fileWith({ dev: { layout: { pane } } }), "dev");
		}
	});

	test("rejects missing, empty, non-string and control-character labels", () => {
		for (const label of [undefined, "", "   ", "\u200b", 5, null, "a\nb", "a\u0000b", "a\u001b[31mb", "tab\tlabel"]) {
			expectRejection(fileWith({ dev: { layout: { pane: { ...(label === undefined ? {} : { label }) } } } }), "dev");
		}
	});

	test("rejects a windowLabel with control characters instead of quietly rewriting it", () => {
		for (const windowLabel of ["Dev\nStack", "a\u0000b", "red\u001b[31m", "tab\there", "bad\u007f", "\u0085next"]) {
			expectRejection(fileWith({ dev: { windowLabel, layout: paneNode("a") } }), "dev", "windowLabel");
		}
	});

	test("rejects an unknown pane field and names the pane", () => {
		expectPaneRejection({ keep_open: false });
	});

	test("rejects a command that is not a non-empty array of strings with a program and no NUL", () => {
		for (const command of [
			"bun run dev",
			[],
			[""],
			["", "x"],
			["bun", 5],
			["bun", null],
			[["bun"]],
			["bun\u0000"],
			["bun", "a\u0000b"],
		]) {
			expectPaneRejection({ command });
		}
	});

	test("rejects a cwd that is empty, not a string, has control characters, or is too long", () => {
		for (const cwd of [5, "", "a\nb", "a\u0000b", "a".repeat(4097)]) {
			expectPaneRejection({ cwd });
		}
	});

	test("rejects a relative cwd whose resolved path exceeds the length cap", () => {
		// "/work/app/" + 4090 characters is 4100 characters long; the raw value alone is within the cap.
		expectPaneRejection({ cwd: "d".repeat(4090) });
	});

	test("rejects unknown shells, and shell none without a command", () => {
		for (const shell of ["zsh", "LOGIN", 5, null]) expectPaneRejection({ shell });
		expectPaneRejection({ shell: "none" });
	});

	test("rejects non-boolean keepOpen and wakeOnFail", () => {
		for (const value of ["yes", 1, null]) {
			expectPaneRejection({ keepOpen: value });
			expectPaneRejection({ wakeOnFail: value });
		}
	});

	test("rejects malformed ready checks and names the pane", () => {
		const readies: unknown[] = [
			"3000",
			[],
			null,
			{},
			{ timeoutSeconds: 10 },
			{ port: 3000, pattern: "x" },
			{ port: 0 },
			{ port: 65536 },
			{ port: 80.5 },
			{ port: "80" },
			{ pattern: "" },
			{ pattern: 5 },
			{ pattern: "(" },
			{ pattern: "a".repeat(513) },
			{ port: 80, ignoreCase: true },
			{ port: 80, ignoreCase: false },
			{ pattern: "x", ignoreCase: "yes" },
			{ pattern: "x", timeoutSeconds: 0 },
			{ port: 80, timeoutSeconds: 3601 },
			{ port: 80, timeoutSeconds: 1.5 },
			{ port: 80, timeoutSeconds: "10" },
			{ port: 80, timeoutSeconds: Number.POSITIVE_INFINITY },
			{ port: 80, extra: 1 },
		];
		for (const ready of readies) expectPaneRejection({ ready });
	});

	test("the error names the preset and the one pane that is wrong, wherever it sits in the tree", () => {
		const layout = splitNode(
			paneNode("api", { ready: { port: 3000 } }),
			splitNode(paneNode("web", { ready: { port: 3000, pattern: "x" } }), paneNode("logs")),
		);
		const error = expectRejection(fileWith({ good: { layout: paneNode("a") }, dev: { layout } }), "dev", "web");
		expect(error).not.toContain("good");
		expect(error).not.toContain("logs");
	});
});

describe("loadProjectPresets", () => {
	const tmpDirs: string[] = [];
	afterEach(() => {
		while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	});

	function mkProject(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-layout-"));
		tmpDirs.push(dir);
		return dir;
	}

	/** Writes the presets file of `projectDir` and returns its path. */
	function writePresets(projectDir: string, content: string): string {
		const file = path.join(projectDir, ".omp", "omp-rex.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		return file;
	}

	/** Valid presets JSON padded with whitespace to exactly `bytes` bytes. */
	function paddedPresets(bytes: number): string {
		const minimal = '{"version":1,"presets":{}}';
		return minimal + " ".repeat(bytes - minimal.length);
	}

	test("a project without a presets file is not an error", () => {
		const dir = mkProject();
		const file = path.join(dir, ".omp", "omp-rex.json");
		expect(loadProjectPresets(dir)).toStrictEqual({ ok: true, found: false, path: file, presets: [] });

		fs.mkdirSync(path.join(dir, ".omp"));
		expect(loadProjectPresets(dir)).toStrictEqual({ ok: true, found: false, path: file, presets: [] });

		expect(loadProjectPresets(path.join(dir, "no-such-project"))).toMatchObject({
			ok: true,
			found: false,
			presets: [],
		});
	});

	test("loads and validates the file, resolving relative cwd against the project directory", () => {
		const dir = mkProject();
		const file = writePresets(
			dir,
			JSON.stringify(fileWith({ dev: { description: "Web", layout: paneNode("web", { cwd: "apps/web" }) } })),
		);
		const res = loadProjectPresets(dir);
		expect(res).toMatchObject({ ok: true, found: true, path: file });
		if (!res.ok) throw new Error(res.error);
		expect(res.presets).toHaveLength(1);
		expect(res.presets[0]).toMatchObject({ name: "dev", description: "Web", paneLabels: ["web"] });
		expect(res.presets[0]!.layout).toMatchObject({
			kind: "pane",
			pane: { cwd: path.join(dir, "apps", "web") },
		});
	});

	test("malformed JSON is reported as an error, never thrown, and never echoes control characters", () => {
		const dir = mkProject();
		const file = writePresets(dir, "{ \u001b[31mnot json\n");
		const res = loadProjectPresets(dir);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.path).toBe(file);
		expect(res.error).toMatch(/JSON/i);
		expect(res.error).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
	});

	test("a file that parses but breaks the schema reports the validation error with its path", () => {
		const dir = mkProject();
		const file = writePresets(dir, JSON.stringify(fileWith({ dev: { layout: paneNode("api", { shell: "none" }) } })));
		const res = loadProjectPresets(dir);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.path).toBe(file);
		expect(res.error).toContain("dev");
		expect(res.error).toContain("api");
	});

	test("a file of 256 KiB is accepted and one byte more is refused", () => {
		const dir = mkProject();
		writePresets(dir, paddedPresets(256 * 1024));
		expect(loadProjectPresets(dir)).toMatchObject({ ok: true, found: true, presets: [] });

		writePresets(dir, paddedPresets(256 * 1024 + 1));
		const res = loadProjectPresets(dir);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("256 KiB");
	});

	test("a presets path that is not a regular file is an error, not a crash", () => {
		const dir = mkProject();
		const file = path.join(dir, ".omp", "omp-rex.json");
		fs.mkdirSync(file, { recursive: true });
		const res = loadProjectPresets(dir);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.path).toBe(file);
	});

	test("a project directory that is itself a file has no presets, rather than a read error", () => {
		const dir = mkProject();
		const notADirectory = path.join(dir, "project.txt");
		fs.writeFileSync(notADirectory, "not a project directory");
		expect(loadProjectPresets(notADirectory)).toStrictEqual({
			ok: true,
			found: false,
			path: path.join(notADirectory, ".omp", "omp-rex.json"),
			presets: [],
		});
	});

	test("a presets file that is a symlink is refused, and nothing behind it is read", () => {
		const dir = mkProject();
		const elsewhere = mkProject();
		const target = writePresets(elsewhere, JSON.stringify(fileWith({ dev: { layout: paneNode("api") } })));
		const file = path.join(dir, ".omp", "omp-rex.json");
		fs.mkdirSync(path.dirname(file));
		fs.symlinkSync(target, file);
		expect(loadProjectPresets(dir)).toStrictEqual({
			ok: false,
			path: file,
			error: "presets file must be a regular file, not a symlink",
		});
	});

	test("a dangling symlink in place of the presets file is refused, not mistaken for a missing file", () => {
		const dir = mkProject();
		const file = path.join(dir, ".omp", "omp-rex.json");
		fs.mkdirSync(path.dirname(file));
		fs.symlinkSync(path.join(dir, "nowhere.json"), file);
		expect(loadProjectPresets(dir)).toStrictEqual({
			ok: false,
			path: file,
			error: "presets file must be a regular file, not a symlink",
		});
	});

	test("a symlinked .omp directory is refused, so a repository cannot aim presets at files elsewhere", () => {
		const dir = mkProject();
		const elsewhere = mkProject();
		writePresets(elsewhere, JSON.stringify(fileWith({ dev: { layout: paneNode("api") } })));
		fs.symlinkSync(path.join(elsewhere, ".omp"), path.join(dir, ".omp"));
		expect(loadProjectPresets(dir)).toStrictEqual({
			ok: false,
			path: path.join(dir, ".omp", "omp-rex.json"),
			error: "refusing to read presets through a symlink or non-directory .omp path",
		});
	});

	test("a .omp that is a regular file is refused too", () => {
		const dir = mkProject();
		fs.writeFileSync(path.join(dir, ".omp"), "not a directory");
		expect(loadProjectPresets(dir)).toStrictEqual({
			ok: false,
			path: path.join(dir, ".omp", "omp-rex.json"),
			error: "refusing to read presets through a symlink or non-directory .omp path",
		});
	});

	/** Makes every stat report a size of 0, as the files of `/proc` do and as a file does once it grows after being checked. */
	function withHiddenFileSizes<T>(run: () => T): T {
		// The real functions are taken before they are spied on, or each spy would call itself.
		const real = { statSync: fs.statSync, lstatSync: fs.lstatSync, fstatSync: fs.fstatSync };
		const hide =
			(statOf: unknown) =>
			(...args: unknown[]) => {
				const stat = (statOf as (...a: unknown[]) => fs.Stats)(...args);
				stat.size = 0;
				return stat;
			};
		const spies = [
			spyOn(fs, "statSync").mockImplementation(hide(real.statSync) as never),
			spyOn(fs, "lstatSync").mockImplementation(hide(real.lstatSync) as never),
			spyOn(fs, "fstatSync").mockImplementation(hide(real.fstatSync) as never),
		];
		try {
			return run();
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	}

	test("a file that claims to be empty is still never read past the 256 KiB limit", () => {
		const dir = mkProject();
		writePresets(dir, paddedPresets(256 * 1024));
		expect(withHiddenFileSizes(() => loadProjectPresets(dir))).toMatchObject({ ok: true, found: true, presets: [] });

		writePresets(dir, paddedPresets(256 * 1024 + 1));
		const res = withHiddenFileSizes(() => loadProjectPresets(dir));
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("256 KiB");
	});

	test("a presets file swapped for a symlink after it was checked is still refused", () => {
		const dir = mkProject();
		const elsewhere = mkProject();
		const target = writePresets(elsewhere, JSON.stringify(fileWith({ dev: { layout: paneNode("api") } })));
		const file = path.join(dir, ".omp", "omp-rex.json");
		fs.mkdirSync(path.dirname(file));
		fs.symlinkSync(target, file);

		// The check is shown the regular file the link leads to, as it would be just before the swap.
		const realLstat = fs.lstatSync as (...args: unknown[]) => fs.Stats;
		const spy = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
			String(p) === file ? fs.statSync(p) : realLstat(p, ...rest)) as never);
		try {
			expect(loadProjectPresets(dir)).toStrictEqual({
				ok: false,
				path: file,
				error: "presets file must be a regular file, not a symlink",
			});
		} finally {
			spy.mockRestore();
		}
	});

	test.skipIf(process.platform === "win32")("a named pipe in place of the presets file is refused without being opened", () => {
		const dir = mkProject();
		const file = path.join(dir, ".omp", "omp-rex.json");
		fs.mkdirSync(path.dirname(file));
		execFileSync("mkfifo", [file]);
		expect(loadProjectPresets(dir)).toStrictEqual({
			ok: false,
			path: file,
			error: "The presets file is not a regular file.",
		});
	});
});

describe("compilePresetLayout", () => {
	const SHELL_FLAVOR = "com.superlogical.terminal.shell";

	function presetFrom(layout: Json): LayoutPreset {
		return parsedPresets(fileWith({ dev: { layout } }))[0]!;
	}

	/** The Rex block a default pane (login shell, kept open, in the project) compiles to. */
	function defaultBlock(label: string): RexLayoutNode {
		return {
			block: {
				flavor: SHELL_FLAVOR,
				label,
				options: { cwd: PROJECT, login: true, exit: { on_completion: false } },
			},
		};
	}

	test("a single pane compiles to one terminal shell block", () => {
		const { rexLayout, leaves } = compilePresetLayout(presetFrom(paneNode("shell")), new Set());
		expect(rexLayout).toStrictEqual(defaultBlock("shell"));
		expect(leaves).toHaveLength(1);
		expect(leaves[0]!.label).toBe("shell");
		expect(leaves[0]!.spec).toMatchObject({ label: "shell", cwd: PROJECT, shell: "login" });
	});

	test("splits keep their direction and ratio, and panes are listed before-subtree first", () => {
		const layout = splitNode(
			splitNode(paneNode("a"), paneNode("b"), { direction: "vertical", ratio: 0.3 }),
			splitNode(paneNode("c"), paneNode("d")),
			{ ratio: 0.6 },
		);
		const { rexLayout, leaves } = compilePresetLayout(presetFrom(layout), new Set());
		expect(leaves.map((leaf) => leaf.label)).toEqual(["a", "b", "c", "d"]);
		expect(rexLayout).toStrictEqual({
			split: {
				direction: "horizontal",
				ratio: 0.6,
				before: {
					split: { direction: "vertical", ratio: 0.3, before: defaultBlock("a"), after: defaultBlock("b") },
				},
				after: {
					split: { direction: "horizontal", ratio: 0.5, before: defaultBlock("c"), after: defaultBlock("d") },
				},
			},
		});
	});

	const optionCases: ReadonlyArray<readonly [string, Json, Json]> = [
		["a login shell with no command", {}, { cwd: PROJECT, login: true, exit: { on_completion: false } }],
		[
			"a command run through a login shell",
			{ command: ["bun", "run", "dev"] },
			{ cwd: PROJECT, command: ["bun", "run", "dev"], login: true, exit: { on_completion: false } },
		],
		[
			"an interactive login shell",
			{ shell: "interactive", command: ["bun", "test", "--watch"] },
			{
				cwd: PROJECT,
				command: ["bun", "test", "--watch"],
				login: true,
				interactive: true,
				exit: { on_completion: false },
			},
		],
		[
			"no shell at all",
			{ shell: "none", command: ["tail", "-f", "app.log"], cwd: "logs" },
			{ cwd: "/work/app/logs", command: ["tail", "-f", "app.log"], shell: "none", exit: { on_completion: false } },
		],
		[
			"a pane that closes when its command finishes",
			{ keepOpen: false, command: ["make"] },
			{ cwd: PROJECT, command: ["make"], login: true },
		],
	];
	for (const [name, paneExtra, options] of optionCases) {
		test(`maps ${name} to the Rex shell options`, () => {
			const { rexLayout } = compilePresetLayout(presetFrom(paneNode("p", paneExtra)), new Set());
			expect(rexLayout).toStrictEqual({ block: { flavor: SHELL_FLAVOR, label: "p", options } });
		});
	}

	test("repeated labels get -2, -3 suffixes, compared case-insensitively", () => {
		const layout = splitNode(paneNode("api"), splitNode(paneNode("API"), paneNode("Api")));
		const { rexLayout, leaves } = compilePresetLayout(presetFrom(layout), new Set());
		expect(leaves.map((leaf) => leaf.label)).toEqual(["api", "API-2", "Api-3"]);
		expect(rexLayout).toMatchObject({
			split: {
				before: { block: { label: "api" } },
				after: { split: { before: { block: { label: "API-2" } }, after: { block: { label: "Api-3" } } } },
			},
		});
	});

	test("labels already tracked are avoided, whatever case the set holds them in", () => {
		const layout = splitNode(paneNode("api"), paneNode("web"));
		expect(compilePresetLayout(presetFrom(layout), new Set(["api"])).leaves.map((l) => l.label)).toEqual([
			"api-2",
			"web",
		]);
		expect(compilePresetLayout(presetFrom(layout), new Set(["Api", "WEB"])).leaves.map((l) => l.label)).toEqual([
			"api-2",
			"web-2",
		]);
		expect(compilePresetLayout(presetFrom(paneNode("api")), new Set(["api", "api-2"])).leaves[0]!.label).toBe("api-3");
	});

	test("a suffix never pushes a label past 64 characters", () => {
		const long = "x".repeat(64);
		const layout = splitNode(paneNode(long), splitNode(paneNode(long), paneNode(long)));
		const labels = compilePresetLayout(presetFrom(layout), new Set()).leaves.map((leaf) => leaf.label);
		expect(labels).toEqual([long, `${"x".repeat(62)}-2`, `${"x".repeat(62)}-3`]);
	});

	test("every compiled label is unique even when a later label equals an earlier generated one", () => {
		const layout = splitNode(
			splitNode(paneNode("api"), paneNode("api")),
			splitNode(paneNode("api-2"), splitNode(paneNode("API"), paneNode("Api-2"))),
		);
		const labels = compilePresetLayout(presetFrom(layout), new Set(["db"])).leaves.map((leaf) => leaf.label);
		expect(labels).toHaveLength(5);
		expect(new Set(labels.map((label) => label.toLowerCase())).size).toBe(5);
	});

	test("compiling leaves the caller's label set alone", () => {
		const existing = new Set(["api"]);
		compilePresetLayout(presetFrom(splitNode(paneNode("api"), paneNode("api"))), existing);
		expect([...existing]).toEqual(["api"]);
	});
});

describe("formatPresetsList", () => {
	function presetFrom(name: string, layout: Json, extra: Json = {}): LayoutPreset {
		return parsedPresets(fileWith({ [name]: { layout, ...extra } }))[0]!;
	}

	test("lists every preset with its panes, ready checks and description, then how to launch one", () => {
		const dev = presetFrom(
			"dev",
			splitNode(
				paneNode("api", { ready: { port: 3000 } }),
				splitNode(paneNode("web", { ready: { pattern: "ready" } }), paneNode("tests")),
			),
			{ description: "API server, frontend, and test watcher" },
		);
		const docs = presetFrom("docs", paneNode("docs"));
		const web = presetFrom("web", paneNode("web", { ready: { port: 8080 } }));
		expect(formatPresetsList([dev, docs, web], PRESETS_FILE)).toBe(
			[
				"Layout presets in /work/app/.omp/omp-rex.json:",
				"- dev (3 panes: api, web, tests; 2 ready checks) — API server, frontend, and test watcher",
				"- docs (1 pane: docs)",
				"- web (1 pane: web; 1 ready check)",
				"Run /rex layout <name> to launch a preset.",
			].join("\n"),
		);
	});

	test("an empty list says nothing is defined and offers no launch hint", () => {
		expect(formatPresetsList([], PRESETS_FILE)).toBe("No layout presets defined in /work/app/.omp/omp-rex.json.");
	});

	test("hand-built presets cannot smuggle control characters or extra lines into the listing", () => {
		const base = presetFrom("dev", paneNode("api"));
		const hostile: LayoutPreset = {
			...base,
			name: "ev\u001b[31mil",
			description: `line1\nline2\u0007${"x".repeat(500)}`,
			paneLabels: ["a\r\nb", "c\u200bd"],
			paneCount: 2,
		};
		const text = formatPresetsList([hostile], "/work/\u001b]0;pwn\u0007/.omp/omp-rex.json");
		expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
		const lines = text.split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[1]).toStartWith("- ev");
		expect(lines[1]).toContain("(2 panes: a b, cd)");
		expect(lines[1]!.length).toBeLessThan(260);
	});
});

interface FakeTimer {
	readonly fn: () => void;
	readonly delayMs: number;
	cleared: boolean;
}

interface FakeTimers extends PaneWaitTimers {
	pending(delayMs?: number): FakeTimer[];
	fire(delayMs: number): void;
}

const NOW = 1_700_000_000_000;

function createFakeTimers(): FakeTimers {
	const all: FakeTimer[] = [];
	const pending = (delayMs?: number): FakeTimer[] =>
		all.filter((t) => !t.cleared && (delayMs === undefined || t.delayMs === delayMs));
	return {
		nowMs: () => NOW,
		setTimer(fn: () => void, delayMs: number): unknown {
			all.push({ fn, delayMs, cleared: false });
			return all.length - 1;
		},
		clearTimer(handle: unknown): void {
			const timer = all[handle as number];
			if (timer) timer.cleared = true;
		},
		pending,
		fire(delayMs: number): void {
			const timer = pending(delayMs)[0];
			if (!timer) throw new Error(`no pending ${delayMs}ms timer`);
			timer.cleared = true;
			timer.fn();
		},
	};
}

describe("launchLayoutPreset", () => {
	const SESSION = "session:s1";
	type LaunchedOk = Extract<LaunchLayoutPresetResult, { ok: true }>;

	/** A pane whose process is still running, so the exit probe never ends a check. */
	const RUNNING: RexBlockProcessResult = { ok: true, foreground: { pid: 1, name: "node" }, lastExit: null };

	function exitedProcess(exitCode: number): RexBlockProcessResult {
		return { ok: true, foreground: null, lastExit: { exitCode } };
	}

	function tcp(port: number): RexListeningPort {
		return { address: "127.0.0.1", port, protocol: "tcp" };
	}

	function presetFrom(layout: Json, extra: Json = {}): LayoutPreset {
		return parsedPresets(fileWith({ dev: { layout, ...extra } }))[0]!;
	}

	/** api (cwd + command), web (command, wakes on failure), logs; in a window labelled "Dev Stack". */
	function stackPreset(): LayoutPreset {
		return presetFrom(
			splitNode(
				paneNode("api", { command: ["bun", "run", "api"], cwd: "services/api" }),
				splitNode(paneNode("web", { command: ["bun", "run", "web"], wakeOnFail: true }), paneNode("logs")),
			),
			{ windowLabel: "Dev Stack", focus: true },
		);
	}

	interface HarnessOptions {
		/** Panes the registry already tracks. */
		readonly existing?: ReadonlyArray<{ readonly blockId: string; readonly label: string }>;
		/** What Rex reports; defaults to block:b1..bN for the preset's N panes. */
		readonly blockIds?: readonly string[];
		readonly create?: RexCreateWindowLayoutResult;
		readonly ports?: (blockId: string) => readonly RexListeningPort[];
		/** The pane's visible output; `nth` counts this block's captures from 1. */
		readonly capture?: (blockId: string, nth: number) => string | Promise<string>;
		readonly process?: (blockId: string) => RexBlockProcessResult;
		/** Replaces the watcher's event tap; `false` leaves it out, as a headless caller would. */
		readonly subscribe?: false | LaunchLayoutPresetDeps["subscribeBlockEvents"];
		readonly suppress?: false;
		readonly timers?: false;
		/** Holds Rex's reply to the window creation until this settles. */
		readonly createGate?: Promise<void>;
	}

	interface Harness {
		readonly deps: LaunchLayoutPresetDeps;
		readonly registry: PaneRegistry;
		readonly timers: FakeTimers;
		/** Everything the launch asked of Rex and the watcher, in order. */
		readonly log: string[];
		readonly created: Array<{
			readonly sessionId: string;
			readonly opts: { readonly windowLabel?: string; readonly focus?: boolean; readonly layout: RexLayoutNode };
			readonly signal?: AbortSignal;
		}>;
		/** How many panes the registry tracked each time `onRegistryChanged` fired. */
		readonly registryChanges: number[];
		/** The block IDs of each `onBlocksClosed` call. */
		readonly closedBlocks: string[][];
		emit(blockId: string, event: BlockStreamEvent): void;
		liveListeners(): number;
	}

	function createHarness(preset: LayoutPreset, options: HarnessOptions = {}): Harness {
		const timers = createFakeTimers();
		const registry = createPaneRegistry("block:self");
		for (const pane of options.existing ?? []) {
			registry.addOwned({ blockId: pane.blockId, label: pane.label, placement: "split-right", createdAt: 1 });
		}
		const log: string[] = [];
		const created: Harness["created"] = [];
		const registryChanges: number[] = [];
		const closedBlocks: string[][] = [];
		const listeners = new Map<string, Set<BlockEventListener>>();
		const captures = new Map<string, number>();
		const blockIds = options.blockIds ?? Array.from({ length: preset.paneCount }, (_, i) => `block:b${i + 1}`);

		const rex = {
			createWindowLayout: async (sessionId: string, opts: Harness["created"][number]["opts"], signal?: AbortSignal) => {
				log.push("create");
				created.push({ sessionId, opts, signal });
				if (options.createGate) await options.createGate;
				return options.create ?? { ok: true, windowId: "window:w1", blockIds };
			},
			queryBlockPorts: async (blockId: string) => {
				log.push(`ports:${blockId}`);
				return { ok: true, ports: options.ports?.(blockId) ?? [] };
			},
			captureBlock: async (blockId: string) => {
				log.push(`capture:${blockId}`);
				const nth = (captures.get(blockId) ?? 0) + 1;
				captures.set(blockId, nth);
				return { ok: true, text: (await options.capture?.(blockId, nth)) ?? "" };
			},
			queryBlockProcess: async (blockId: string) => {
				log.push(`process:${blockId}`);
				return options.process?.(blockId) ?? RUNNING;
			},
			waitBlock: async () => ({ ok: true, outcome: "timed_out" }),
			queryBlockProgramStatus: async () => ({ ok: true, root: null }),
		} as unknown as LaunchLayoutPresetDeps["rex"];

		const suppressBlockEvents = (blockId: string): ReleaseBlockSuppression => {
			log.push(`suppress:${blockId}`);
			return (release) => {
				log.push(`release:${blockId}:${release?.exitHandled === true}`);
			};
		};
		const subscribeBlockEvents: NonNullable<LaunchLayoutPresetDeps["subscribeBlockEvents"]> = (blockId, listener) => {
			log.push(`subscribe:${blockId}`);
			const set = listeners.get(blockId) ?? new Set<BlockEventListener>();
			listeners.set(blockId, set);
			set.add(listener);
			return () => {
				set.delete(listener);
			};
		};

		const deps: LaunchLayoutPresetDeps = {
			rex,
			registry,
			onRegistryChanged: () => {
				registryChanges.push(registry.list().length);
				log.push("registry-changed");
			},
			onBlocksClosed: (blockIds) => {
				closedBlocks.push([...blockIds]);
			},
			...(options.timers === false ? {} : { timers }),
			...(options.suppress === false ? {} : { suppressBlockEvents }),
			...(options.subscribe === false ? {} : { subscribeBlockEvents: options.subscribe ?? subscribeBlockEvents }),
		};
		return {
			deps,
			registry,
			timers,
			log,
			created,
			registryChanges,
			closedBlocks,
			emit(blockId, event) {
				for (const listener of [...(listeners.get(blockId) ?? [])]) listener(event);
			},
			liveListeners: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
		};
	}

	function launch(h: Harness, preset: LayoutPreset, signal?: AbortSignal): Promise<LaunchLayoutPresetResult> {
		return launchLayoutPreset(h.deps, preset, { sessionId: SESSION, ...(signal ? { signal } : {}) });
	}

	async function launchOk(h: Harness, preset: LayoutPreset): Promise<LaunchedOk> {
		const res = await launch(h, preset);
		if (!res.ok) throw new Error(`expected the launch to succeed: ${res.error}`);
		return res;
	}

	/** A promise that never settles: a probe or capture still in flight when the pane exits. */
	function hang<T>(): Promise<T> {
		return Promise.withResolvers<T>().promise;
	}

	/**
	 * Starts a launch and lets every ready check begin. The launch promise is returned inside an object
	 * so that awaiting this helper does not wait for the checks themselves.
	 */
	async function startWaiting(h: Harness, preset: LayoutPreset, signal?: AbortSignal) {
		const pending = launch(h, preset, signal);
		await flushAsync();
		return { pending };
	}

	function releases(h: Harness): string[] {
		return h.log.filter((entry) => entry.startsWith("release:")).sort();
	}

	test("creates the whole window in one Rex call and tracks every pane as an owned window pane", async () => {
		const preset = stackPreset();
		const h = createHarness(preset);
		const controller = new AbortController();
		const res = await launchLayoutPreset(h.deps, preset, { sessionId: SESSION, signal: controller.signal });
		if (!res.ok) throw new Error(res.error);

		expect(h.created).toHaveLength(1);
		expect(h.created[0]).toMatchObject({ sessionId: SESSION, opts: { windowLabel: "Dev Stack", focus: true } });
		expect(h.created[0]!.signal).toBe(controller.signal);
		expect(h.created[0]!.opts.layout).toMatchObject({
			split: {
				before: { block: { label: "api" } },
				after: { split: { before: { block: { label: "web" } }, after: { block: { label: "logs" } } } },
			},
		});

		expect(res).toMatchObject({ presetName: "dev", windowId: "window:w1", readyChecks: [], warnings: [] });
		expect(res.panes.map((pane) => [pane.blockId, pane.label])).toEqual([
			["block:b1", "api"],
			["block:b2", "web"],
			["block:b3", "logs"],
		]);
		const [api, web, logs] = h.registry.list();
		expect(api).toMatchObject({
			blockId: "block:b1",
			role: "owned",
			writable: true,
			placement: "window",
			command: ["bun", "run", "api"],
			cwd: "/work/app/services/api",
			wakeOnFail: false,
			state: "running",
			createdAt: NOW,
		});
		expect(web).toMatchObject({ blockId: "block:b2", command: ["bun", "run", "web"], wakeOnFail: true });
		expect(logs).toMatchObject({ blockId: "block:b3", cwd: "/work/app" });
		expect(logs!.command).toBeUndefined();
	});

	test("announces the registry change once, after every pane is tracked, and probes nothing without ready checks", async () => {
		const preset = stackPreset();
		const h = createHarness(preset);
		await launchOk(h, preset);
		expect(h.registryChanges).toEqual([3]);
		expect(h.log).toEqual(["create", "registry-changed"]);
	});

	test("the window is labelled with the preset name and left unfocused unless the preset says otherwise", async () => {
		const preset = presetFrom(paneNode("api"));
		const h = createHarness(preset);
		await launchOk(h, preset);
		expect(h.created[0]!.opts.windowLabel).toBe("dev");
		expect(h.created[0]!.opts.focus).toBe(false);
	});

	test("panes are stamped with the wall clock when no timers are supplied", async () => {
		const preset = presetFrom(paneNode("api"));
		const h = createHarness(preset, { timers: false });
		const before = Date.now();
		const res = await launchOk(h, preset);
		expect(res.panes[0]!.createdAt).toBeGreaterThanOrEqual(before);
		expect(res.panes[0]!.createdAt).toBeLessThanOrEqual(Date.now());
	});

	test("the summary names the preset, the window, and every pane with its block", async () => {
		const preset = stackPreset();
		const h = createHarness(preset);
		const res = await launchOk(h, preset);
		expect(res.summary).toContain("dev");
		expect(res.summary).toContain("Dev Stack");
		expect(res.summary).toContain("window:w1");
		for (const [label, id] of [["api", "b1"], ["web", "b2"], ["logs", "b3"]]) {
			const line = res.summary.split("\n").find((l) => l.includes(`[${id}]`));
			expect(line).toContain(label!);
		}
	});

	test("labels already tracked are suffixed in both the registry and the layout Rex receives", async () => {
		const preset = presetFrom(splitNode(paneNode("api"), paneNode("web")));
		const h = createHarness(preset, { existing: [{ blockId: "block:old1", label: "API" }] });
		const res = await launchOk(h, preset);
		expect(res.panes.map((pane) => pane.label)).toEqual(["api-2", "web"]);
		expect(h.registry.get("block:b1")?.label).toBe("api-2");
		expect(h.registry.get("block:old1")?.label).toBe("API");
		expect(h.created[0]!.opts.layout).toMatchObject({ split: { before: { block: { label: "api-2" } } } });
	});

	test("a failed window creation tracks nothing and reports the Rex error on one line", async () => {
		const preset = stackPreset();
		const h = createHarness(preset, { create: { ok: false, error: "invalid_rex_session\nsecond line" } });
		const res = await launch(h, preset);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.error).toContain("dev");
		expect(res.error).toContain("invalid_rex_session");
		expect(res.error).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
		expect(h.registry.list()).toEqual([]);
		expect(h.log).toEqual(["create"]);
	});

	test("a ready pattern that cannot compile fails before any pane is created", async () => {
		const base = presetFrom(paneNode("api"));
		const broken: LayoutPreset = {
			...base,
			layout: {
				kind: "pane",
				pane: {
					label: "api",
					cwd: PROJECT,
					shell: "login",
					keepOpen: true,
					wakeOnFail: false,
					ready: { kind: "pattern", pattern: "(", ignoreCase: false, timeoutSeconds: 5 },
				},
			},
			readyCount: 1,
		};
		const h = createHarness(broken);
		const res = await launch(h, broken);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.error).toContain("api");
		expect(res.error).toMatch(/pattern/i);
		expect(h.created).toHaveLength(0);
		expect(h.registry.list()).toEqual([]);
	});

	test("fewer block IDs than panes: tracks the matched panes, warns, and checks only those", async () => {
		const preset = presetFrom(
			splitNode(paneNode("api"), splitNode(paneNode("web"), paneNode("logs", { ready: { port: 9 } }))),
		);
		const h = createHarness(preset, { blockIds: ["block:b1", "block:b2"] });
		const res = await launchOk(h, preset);
		expect(res.panes.map((pane) => pane.label)).toEqual(["api", "web"]);
		expect(h.registry.list().map((pane) => pane.blockId)).toEqual(["block:b1", "block:b2"]);
		expect(res.warnings).toHaveLength(1);
		expect(res.warnings[0]).toMatch(/\b2\b.*\b3\b/);
		expect(res.summary).toContain(res.warnings[0]!);
		expect(res.readyChecks).toEqual([]);
		expect(h.log.some((entry) => entry.startsWith("ports:"))).toBe(false);
	});

	test("more block IDs than panes: tracks one block per pane and warns about the surplus", async () => {
		const preset = stackPreset();
		const h = createHarness(preset, { blockIds: ["block:b1", "block:b2", "block:b3", "block:b4"] });
		const res = await launchOk(h, preset);
		expect(res.panes.map((pane) => pane.blockId)).toEqual(["block:b1", "block:b2", "block:b3"]);
		expect(h.registry.has("block:b4")).toBe(false);
		expect(res.warnings).toHaveLength(1);
		expect(res.warnings[0]).toMatch(/\b4\b.*\b3\b/);
	});

	test("a launch that is already aborted creates nothing", async () => {
		const preset = stackPreset();
		const h = createHarness(preset);
		const controller = new AbortController();
		controller.abort();
		expect(await launch(h, preset, controller.signal)).toEqual({ ok: false, error: "aborted" });
		expect(h.created).toEqual([]);
		expect(h.registry.list()).toEqual([]);
		expect(h.registryChanges).toEqual([]);
	});

	test("an abort while Rex is creating the window tracks nothing, even when Rex then reports success", async () => {
		const preset = stackPreset();
		const gate = Promise.withResolvers<void>();
		const h = createHarness(preset, { createGate: gate.promise });
		const controller = new AbortController();
		const pending = launch(h, preset, controller.signal);
		await flushAsync();
		expect(h.created).toHaveLength(1);

		controller.abort();
		gate.resolve();
		expect(await pending).toEqual({ ok: false, error: "aborted" });
		expect(h.registry.list()).toEqual([]);
		expect(h.registryChanges).toEqual([]);
		expect(h.log).toEqual(["create"]);
	});

	test("a block Rex reports as this OMP pane is not tracked, and the other panes keep their own ready checks", async () => {
		const preset = presetFrom(
			splitNode(paneNode("api"), splitNode(paneNode("web"), paneNode("db", { ready: { port: 5432 } }))),
		);
		const h = createHarness(preset, {
			blockIds: ["block:b1", "block:self", "block:b3"],
			ports: (id) => (id === "block:b3" ? [tcp(5432)] : []),
		});
		const res = await launchOk(h, preset);

		expect(res.panes.map((pane) => [pane.label, pane.blockId])).toEqual([
			["api", "block:b1"],
			["db", "block:b3"],
		]);
		expect(h.registry.has("block:self")).toBe(false);
		expect(res.warnings).toHaveLength(1);
		expect(res.warnings[0]).toContain('"web"');
		expect(res.warnings[0]).toContain("block:self");
		expect(res.summary).toContain(res.warnings[0]!);
		expect(res.readyChecks).toMatchObject([{ blockId: "block:b3", label: "db", outcome: "port_ready", ok: true }]);
	});

	describe("ready checks", () => {
		/** api waits on port 3000 (default 60s); web on a compiled line (90s); logs has no check. */
		function readyPreset(): LayoutPreset {
			return presetFrom(
				splitNode(
					paneNode("api", { ready: { port: 3000 } }),
					splitNode(paneNode("web", { ready: { pattern: "compiled", timeoutSeconds: 90 } }), paneNode("logs")),
				),
			);
		}

		test("port and pattern checks run side by side, muted for the watcher while they wait", async () => {
			const preset = readyPreset();
			let apiListening = false;
			let webOutput = "starting";
			const h = createHarness(preset, {
				ports: (id) => (id === "block:b1" && apiListening ? [tcp(3000)] : []),
				capture: (id) => (id === "block:b2" ? webOutput : ""),
			});
			const pending = launch(h, preset);
			let settled = false;
			void pending.then(() => {
				settled = true;
			});
			await flushAsync();

			// Both checks have begun and neither has finished: they are not run one after the other.
			expect(settled).toBe(false);
			expect(h.log).toContain("ports:block:b1");
			expect(h.log).toContain("capture:block:b2");
			expect(h.log).not.toContain("suppress:block:b3");
			expect(h.log).not.toContain("subscribe:block:b3");
			// Muted before the first probe, and each check keeps its own timeout.
			expect(h.log.indexOf("suppress:block:b1")).toBeLessThan(h.log.indexOf("ports:block:b1"));
			expect(h.log.indexOf("suppress:block:b2")).toBeLessThan(h.log.indexOf("capture:block:b2"));
			expect(h.timers.pending(60_000)).toHaveLength(1);
			expect(h.timers.pending(90_000)).toHaveLength(1);

			apiListening = true;
			webOutput = "compiled successfully in 3s";
			h.timers.fire(PORT_FALLBACK_POLL_MS);
			h.timers.fire(PATTERN_POLL_MS);
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks.map(({ blockId, label, outcome, ok }) => ({ blockId, label, outcome, ok }))).toEqual([
				{ blockId: "block:b1", label: "api", outcome: "port_ready", ok: true },
				{ blockId: "block:b2", label: "web", outcome: "pattern_matched", ok: true },
			]);
			expect(res.readyChecks[0]!.detail).toContain("3000");
			expect(res.readyChecks[1]!.detail).toContain("compiled successfully in 3s");
			expect(h.registry.get("block:b1")?.ports).toEqual([tcp(3000)]);
			expect(releases(h)).toEqual(["release:block:b1:false", "release:block:b2:false"]);
			expect(h.timers.pending()).toHaveLength(0);
			expect(h.liveListeners()).toBe(0);
		});

		test("a check that times out is reported and leaves the pane tracked and running", async () => {
			const preset = presetFrom(paneNode("api", { ready: { port: 3000, timeoutSeconds: 45 } }));
			const h = createHarness(preset);
			const { pending } = await startWaiting(h, preset);
			h.timers.fire(45_000);
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks).toMatchObject([{ blockId: "block:b1", label: "api", outcome: "timed_out", ok: false }]);
			expect(res.readyChecks[0]!.detail).toContain("45");
			expect(res.readyChecks[0]!.detail).toContain("3000");
			expect(h.registry.get("block:b1")).toMatchObject({ state: "running" });
			expect(releases(h)).toEqual(["release:block:b1:false"]);
			expect(h.timers.pending()).toHaveLength(0);
		});

		test("a pattern check names what it was waiting for when it times out", async () => {
			const preset = presetFrom(paneNode("web", { ready: { pattern: "Listening on", ignoreCase: true } }));
			const h = createHarness(preset);
			const { pending } = await startWaiting(h, preset);
			h.timers.fire(60_000);
			const res = await pending;
			if (!res.ok) throw new Error(res.error);
			expect(res.readyChecks[0]).toMatchObject({ outcome: "timed_out", ok: false });
			expect(res.readyChecks[0]!.detail).toContain("Listening on");
			expect(res.readyChecks[0]!.detail).toContain("60");
		});

		test("ignoreCase decides whether a differently-cased ready line matches", async () => {
			const preset = presetFrom(
				splitNode(
					paneNode("loose", { ready: { pattern: "listening", ignoreCase: true } }),
					paneNode("strict", { ready: { pattern: "listening", timeoutSeconds: 61 } }),
				),
			);
			const h = createHarness(preset, { capture: () => "Server Listening on 3000" });
			const { pending } = await startWaiting(h, preset);
			h.timers.fire(61_000);
			const res = await pending;
			if (!res.ok) throw new Error(res.error);
			expect(res.readyChecks.map((check) => [check.label, check.outcome])).toEqual([
				["loose", "pattern_matched"],
				["strict", "timed_out"],
			]);
		});

		test("a pane that exits before it is ready is reported as exited and recorded as exited", async () => {
			const preset = presetFrom(paneNode("api", { ready: { port: 3000 } }));
			const h = createHarness(preset);
			const { pending } = await startWaiting(h, preset);
			h.emit("block:b1", { kind: "child_exited", blockId: "block:b1", exitCode: 1, error: "boom" });
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks).toMatchObject([{ blockId: "block:b1", outcome: "exited", ok: false }]);
			expect(res.readyChecks[0]!.detail).toContain("1");
			expect(res.readyChecks[0]!.detail).toContain("boom");
			expect(h.registry.get("block:b1")).toMatchObject({ state: "exited", lastExit: { exitCode: 1, error: "boom" } });
			// The check reported the exit, so the watcher is told not to announce it again.
			expect(releases(h)).toEqual(["release:block:b1:true"]);
		});

		test("a pane that had already exited when its check began is reported as exited", async () => {
			const preset = presetFrom(paneNode("api", { ready: { port: 3000 } }));
			const h = createHarness(preset, { process: () => exitedProcess(2) });
			const res = await launchOk(h, preset);
			expect(res.readyChecks).toMatchObject([{ outcome: "exited", ok: false }]);
			expect(res.readyChecks[0]!.detail).toContain("2");
			expect(h.registry.get("block:b1")).toMatchObject({ state: "exited", lastExit: { exitCode: 2 } });
		});

		test("a pane closed before it is ready is reported as closed and dropped from the registry", async () => {
			const preset = presetFrom(splitNode(paneNode("api", { ready: { port: 3000 } }), paneNode("logs")));
			const h = createHarness(preset);
			const { pending } = await startWaiting(h, preset);
			h.emit("block:b1", { kind: "block_closed", blockId: "block:b1" });
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks).toMatchObject([{ blockId: "block:b1", outcome: "closed", ok: false }]);
			expect(h.registry.has("block:b1")).toBe(false);
			expect(h.registry.has("block:b2")).toBe(true);
			expect(h.registryChanges).toEqual([2, 1]);
			expect(h.closedBlocks).toEqual([["block:b1"]]);
			expect(res.panes.map((pane) => pane.blockId)).toEqual(["block:b1", "block:b2"]);
		});

		test("a pane that prints its ready line and then fails is not reported as healthy", async () => {
			const preset = presetFrom(paneNode("web", { ready: { pattern: "ready" } }));
			const h = createHarness(preset, {
				// The first capture is still in flight when the pane exits; the final capture sees the ready line.
				capture: (_id, nth) => (nth === 1 ? hang<string>() : "server ready"),
			});
			const { pending } = await startWaiting(h, preset);
			h.emit("block:b1", { kind: "child_exited", blockId: "block:b1", exitCode: 2 });
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks).toMatchObject([{ outcome: "pattern_matched", ok: false }]);
			expect(res.readyChecks[0]!.detail).toContain("2");
			const line = res.summary.split("\n").find((l) => l.includes("[b1]"));
			expect(line).toBe('- "web" [b1]: exited (matched /ready/: "server ready"; then exited with code 2)');
			expect(releases(h)).toEqual(["release:block:b1:true"]);
		});

		test("a pane that prints its ready line and then exits cleanly is ready", async () => {
			const preset = presetFrom(paneNode("job", { ready: { pattern: "done" } }));
			const h = createHarness(preset, {
				capture: (_id, nth) => (nth === 1 ? hang<string>() : "all done"),
			});
			const { pending } = await startWaiting(h, preset);
			h.emit("block:b1", { kind: "child_exited", blockId: "block:b1", exitCode: 0 });
			const res = await pending;
			if (!res.ok) throw new Error(res.error);
			expect(res.readyChecks).toMatchObject([{ outcome: "pattern_matched", ok: true }]);
			const line = res.summary.split("\n").find((l) => l.includes("[b1]"));
			expect(line).toBe('- "job" [b1]: ready (matched /done/: "all done"; then exited with code 0)');
		});

		test("a recorded exit is announced once the checks settle, and the returned panes carry it", async () => {
			const preset = presetFrom(splitNode(paneNode("api", { ready: { port: 3000 } }), paneNode("logs")));
			const h = createHarness(preset);
			const { pending } = await startWaiting(h, preset);
			expect(h.registryChanges).toEqual([2]);

			h.emit("block:b1", { kind: "child_exited", blockId: "block:b1", exitCode: 3, error: "boom" });
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			// The launch announced two running panes; the exit the check recorded is announced as well.
			expect(h.registryChanges).toEqual([2, 2]);
			expect(res.panes.map((pane) => [pane.blockId, pane.state])).toEqual([
				["block:b1", "exited"],
				["block:b2", "running"],
			]);
			expect(res.panes[0]).toMatchObject({ lastExit: { exitCode: 3, error: "boom" } });
		});

		test("the listening ports a port check recorded are announced and returned with the pane", async () => {
			const preset = presetFrom(paneNode("api", { ready: { port: 3000 } }));
			const h = createHarness(preset, { ports: () => [tcp(3000)] });
			const res = await launchOk(h, preset);

			expect(res.readyChecks).toMatchObject([{ outcome: "port_ready", ok: true }]);
			expect(h.registryChanges).toEqual([1, 1]);
			expect(res.panes[0]!.ports).toEqual([tcp(3000)]);
		});

		test("aborting ends every check, keeps the panes tracked, and releases the watcher", async () => {
			const preset = readyPreset();
			const h = createHarness(preset);
			const controller = new AbortController();
			const { pending } = await startWaiting(h, preset, controller.signal);
			controller.abort();
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks.map((check) => [check.label, check.outcome, check.ok])).toEqual([
				["api", "aborted", false],
				["web", "aborted", false],
			]);
			expect(h.registry.list().map((pane) => pane.label)).toEqual(["api", "web", "logs"]);
			expect(releases(h)).toEqual(["release:block:b1:false", "release:block:b2:false"]);
			expect(h.timers.pending()).toHaveLength(0);
			expect(h.liveListeners()).toBe(0);
		});

		test("the watcher is released for every checked pane even when the wait machinery throws", async () => {
			const preset = readyPreset();
			const h = createHarness(preset, {
				subscribe: () => {
					throw new Error("watcher down");
				},
			});
			await launch(h, preset).catch(() => undefined);
			await flushAsync();
			expect(releases(h)).toEqual(["release:block:b1:false", "release:block:b2:false"]);
			expect(h.timers.pending()).toHaveLength(0);
		});

		test("checks still complete by polling when the caller has no watcher to mute or subscribe to", async () => {
			const preset = presetFrom(paneNode("api", { ready: { port: 3000 } }));
			let listening = false;
			const h = createHarness(preset, {
				subscribe: false,
				suppress: false,
				ports: () => (listening ? [tcp(3000)] : []),
			});
			const { pending } = await startWaiting(h, preset);
			listening = true;
			h.timers.fire(PORT_FALLBACK_POLL_MS);
			const res = await pending;
			if (!res.ok) throw new Error(res.error);
			expect(res.readyChecks).toMatchObject([{ outcome: "port_ready", ok: true }]);
			expect(h.log.some((entry) => entry.startsWith("suppress:") || entry.startsWith("subscribe:"))).toBe(false);
		});

		test("results follow pane order whatever order the checks finish in, and the summary reports each", async () => {
			const preset = presetFrom(
				splitNode(
					paneNode("api", { ready: { port: 3000 } }),
					splitNode(
						paneNode("web", { ready: { port: 3001, timeoutSeconds: 61 } }),
						paneNode("db", { ready: { port: 5432, timeoutSeconds: 62 } }),
					),
				),
			);
			let apiListening = false;
			const h = createHarness(preset, { ports: (id) => (id === "block:b1" && apiListening ? [tcp(3000)] : []) });
			const { pending } = await startWaiting(h, preset);

			// Finish in reverse order: db exits, web times out, api becomes ready.
			h.emit("block:b3", { kind: "child_exited", blockId: "block:b3", exitCode: 7 });
			await flushAsync();
			h.timers.fire(61_000);
			await flushAsync();
			apiListening = true;
			h.timers.fire(PORT_FALLBACK_POLL_MS);
			const res = await pending;
			if (!res.ok) throw new Error(res.error);

			expect(res.readyChecks.map((check) => [check.label, check.outcome, check.ok])).toEqual([
				["api", "port_ready", true],
				["web", "timed_out", false],
				["db", "exited", false],
			]);
			const line = (id: string) => res.summary.split("\n").find((l) => l.includes(`[${id}]`));
			expect(line("b1")).toContain("ready");
			expect(line("b2")).toContain("timed_out");
			expect(line("b3")).toContain("exited");
		});
	});
});

describe("formatLayoutTreePreview", () => {
	test("renders a single pane without tree connectors", () => {
		const [preset] = parsedPresets(
			fileWith({
				single: {
					layout: paneNode("shell", {
						command: ["bun", "run", "dev"],
						cwd: "apps/web",
						ready: { port: 3000 },
						wakeOnFail: true,
					}),
				},
			}),
		);
		expect(formatLayoutTreePreview(preset!.layout, PROJECT)).toEqual([
			"shell  [bun run dev]  (apps/web)  ready :3000  wake",
		]);
	});

	test("omits cwd when identical to projectCwd or when projectCwd is omitted", () => {
		const [preset] = parsedPresets(
			fileWith({
				single: { layout: paneNode("api", { cwd: "services/api" }) },
			}),
		);
		expect(formatLayoutTreePreview(preset!.layout)).toEqual(["api"]);

		const [sameCwd] = parsedPresets(fileWith({ same: { layout: paneNode("api") } }));
		expect(formatLayoutTreePreview(sameCwd!.layout, PROJECT)).toEqual(["api"]);
	});

	test("renders nested splits with rounded percentages, tree connectors, and sanitized pane badges", () => {
		const [preset] = parsedPresets(
			fileWith({
				dev: {
					layout: splitNode(
						paneNode("api", { command: ["bun", "run", "api"], cwd: "services/api", ready: { port: 3000 } }),
						splitNode(
							paneNode("web", {
								command: ["bun", "run", "web"],
								wakeOnFail: true,
								ready: { pattern: "ready in", ignoreCase: true },
							}),
							paneNode("logs", { cwd: "/var/log" }),
							{ direction: "vertical", ratio: 0.333 },
						),
					),
				},
			}),
		);

		expect(formatLayoutTreePreview(preset!.layout, PROJECT)).toEqual([
			"split horizontal (50% / 50%)",
			"├─ api  [bun run api]  (services/api)  ready :3000",
			"└─ split vertical (33% / 67%)",
			"   ├─ web  [bun run web]  ready /ready in/i  wake",
			"   └─ logs  (/var/log)",
		]);
	});

	test("sanitizes ANSI and control characters from untrusted pane fields", () => {
		const lines = formatLayoutTreePreview(
			{
				kind: "pane",
				pane: {
					label: "api\u001b[31m\n\t1",
					command: ["bun", "\u001b[32mdev\n"],
					cwd: "/work/app/sub\u0007dir",
					shell: "login",
					keepOpen: true,
					wakeOnFail: false,
					ready: { kind: "pattern", pattern: "ok\u001b[0m", ignoreCase: false, timeoutSeconds: 60 },
				},
			},
			PROJECT,
		);
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
		expect(lines[0]).toContain("api 1");
		expect(lines[0]).toContain("[bun dev]");
		expect(lines[0]).toContain("(sub dir)");
		expect(lines[0]).toContain("ready /ok/");
	});
});

describe("snapshotWindowToLayoutPreset", () => {
	function terminalBlock(blockId: string, label: string): RexBlockInfo {
		return {
			blockId,
			label,
			creatorName: REX_TERMINAL_CREATOR,
			flavor: `${REX_TERMINAL_CREATOR}.shell`,
			placement: "tiled",
			windowId: "win:1",
		};
	}

	function otherBlock(blockId: string, label: string): RexBlockInfo {
		return {
			blockId,
			label,
			creatorName: "com.superlogical.browser",
			flavor: "com.superlogical.browser.page",
			placement: "tiled",
			windowId: "win:1",
		};
	}

	function makeWindowView(overrides: Partial<RexSessionWindowView> = {}): RexSessionWindowView {
		return {
			windowId: "win:1",
			label: "Dev Stack",
			tiledLayout: { kind: "block", blockId: "block:1" },
			blocks: [terminalBlock("block:1", "shell")],
			...overrides,
		};
	}

	test("snapshots splits, clamps and rounds ratios, normalizes portable cwds, and never includes command", () => {
		const view = makeWindowView({
			label: "  Dev\u001b[31m Stack  ",
			tiledLayout: {
				kind: "split",
				direction: "horizontal",
				ratio: 0.3333,
				before: { kind: "block", blockId: "block:1" },
				after: {
					kind: "split",
					direction: "vertical",
					ratio: 0.99,
					before: { kind: "block", blockId: "block:2" },
					after: {
						kind: "split",
						direction: "horizontal",
						ratio: 0.02,
						before: { kind: "block", blockId: "block:3" },
						after: { kind: "block", blockId: "block:4" },
					},
				},
			},
			blocks: [
				terminalBlock("block:1", "api"),
				terminalBlock("block:2", "web"),
				terminalBlock("block:3", "logs"),
				terminalBlock("block:4", "badcwd"),
			],
		});
		const cwds = new Map<string, string>([
			["block:1", `${PROJECT}/`],
			["block:2", `${PROJECT}/services/web`],
			["block:3", "/var/log"],
			["block:4", "/tmp/bad\u0007cwd"],
		]);

		const res = snapshotWindowToLayoutPreset(view, {
			projectCwd: `${PROJECT}/`,
			description: "  My\nstack  ",
			cwdsByBlockId: cwds,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.paneCount).toBe(4);
		expect(res.warnings).toEqual([]);
		expect(res.preset).toStrictEqual({
			description: "My stack",
			windowLabel: "Dev Stack",
			layout: {
				split: {
					direction: "horizontal",
					ratio: 0.33,
					before: { pane: { label: "api" } },
					after: {
						split: {
							direction: "vertical",
							ratio: 0.9,
							before: { pane: { label: "web", cwd: "services/web" } },
							after: {
								split: {
									direction: "horizontal",
									ratio: 0.1,
									before: { pane: { label: "logs", cwd: "/var/log" } },
									after: { pane: { label: "badcwd" } },
								},
							},
						},
					},
				},
			},
		});
		expect(JSON.stringify(res.preset)).not.toContain('"command"');
		expect(res.parsed.paneLabels).toEqual(["api", "web", "logs", "badcwd"]);
	});

	test("omits auto-generated Window <hex> labels and empty labels", () => {
		for (const label of ["", "   ", "Window a1b2c3", "window DEADBEEF12"]) {
			const res = snapshotWindowToLayoutPreset(makeWindowView({ label }), { projectCwd: PROJECT });
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect("windowLabel" in res.preset).toBe(false);
		}
		const custom = snapshotWindowToLayoutPreset(makeWindowView({ label: "Window 12" }), { projectCwd: PROJECT });
		expect(custom.ok).toBe(true);
		if (custom.ok) expect(custom.preset.windowLabel).toBe("Window 12");
	});

	test("prunes non-terminal and missing-metadata blocks, collapsing splits and recording warnings", () => {
		const view = makeWindowView({
			tiledLayout: {
				kind: "split",
				direction: "horizontal",
				ratio: 0.5,
				before: { kind: "block", blockId: "block:browser" },
				after: {
					kind: "split",
					direction: "vertical",
					ratio: 0.4,
					before: { kind: "block", blockId: "block:term" },
					after: { kind: "block", blockId: "block:missing" },
				},
			},
			blocks: [otherBlock("block:browser", "docs"), terminalBlock("block:term", "api")],
		});
		const res = snapshotWindowToLayoutPreset(view, { projectCwd: PROJECT });
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.paneCount).toBe(1);
		expect(res.warnings).toEqual(["Skipped 2 non-terminal blocks."]);
		expect(res.preset).toStrictEqual({
			windowLabel: "Dev Stack",
			layout: { pane: { label: "api" } },
		});
	});

	test("returns an error when tiledLayout is missing or no terminal blocks remain", () => {
		const noTiled = snapshotWindowToLayoutPreset(makeWindowView({ tiledLayout: undefined }), {
			projectCwd: PROJECT,
		});
		expect(noTiled.ok).toBe(false);

		const onlyBrowser = snapshotWindowToLayoutPreset(
			makeWindowView({
				tiledLayout: { kind: "block", blockId: "block:browser" },
				blocks: [otherBlock("block:browser", "docs")],
			}),
			{ projectCwd: PROJECT },
		);
		expect(onlyBrowser.ok).toBe(false);
		if (!onlyBrowser.ok) expect(onlyBrowser.error).toContain("1 non-terminal block");
	});

	test("sanitizes empty labels to pane and deduplicates duplicate labels case-insensitively", () => {
		const view = makeWindowView({
			tiledLayout: {
				kind: "split",
				direction: "horizontal",
				ratio: 0.5,
				before: {
					kind: "split",
					direction: "vertical",
					ratio: 0.5,
					before: { kind: "block", blockId: "b1" },
					after: { kind: "block", blockId: "b2" },
				},
				after: {
					kind: "split",
					direction: "vertical",
					ratio: 0.5,
					before: { kind: "block", blockId: "b3" },
					after: { kind: "block", blockId: "b4" },
				},
			},
			blocks: [
				terminalBlock("b1", "   \u001b[31m  "),
				terminalBlock("b2", "pane"),
				terminalBlock("b3", "API"),
				terminalBlock("b4", "api"),
			],
		});
		const res = snapshotWindowToLayoutPreset(view, { projectCwd: PROJECT });
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.parsed.paneLabels).toEqual(["pane", "pane-2", "API", "api-2"]);
	});

	test("enforces MAX_PRESET_PANES (16) and MAX_LAYOUT_DEPTH (8)", () => {
		function makeBalancedWindowTree(count: number, offset = 0): {
			node: RexSessionWindowLayoutNode;
			blocks: RexBlockInfo[];
		} {
			if (count === 1) {
				const id = `b${offset + 1}`;
				return { node: { kind: "block", blockId: id }, blocks: [terminalBlock(id, id)] };
			}
			const half = Math.ceil(count / 2);
			const left = makeBalancedWindowTree(half, offset);
			const right = makeBalancedWindowTree(count - half, offset + half);
			return {
				node: { kind: "split", direction: "horizontal", ratio: 0.5, before: left.node, after: right.node },
				blocks: [...left.blocks, ...right.blocks],
			};
		}

		function makeChainWindowTree(depth: number): {
			node: RexSessionWindowLayoutNode;
			blocks: RexBlockInfo[];
		} {
			if (depth === 1) {
				return { node: { kind: "block", blockId: "leaf" }, blocks: [terminalBlock("leaf", "leaf")] };
			}
			const rest = makeChainWindowTree(depth - 1);
			const id = `n${depth}`;
			return {
				node: {
					kind: "split",
					direction: "horizontal",
					ratio: 0.5,
					before: { kind: "block", blockId: id },
					after: rest.node,
				},
				blocks: [terminalBlock(id, id), ...rest.blocks],
			};
		}

		const ok16 = makeBalancedWindowTree(16);
		expect(
			snapshotWindowToLayoutPreset(makeWindowView({ tiledLayout: ok16.node, blocks: ok16.blocks }), {
				projectCwd: PROJECT,
			}).ok,
		).toBe(true);

		const fail17 = makeBalancedWindowTree(17);
		const res17 = snapshotWindowToLayoutPreset(makeWindowView({ tiledLayout: fail17.node, blocks: fail17.blocks }), {
			projectCwd: PROJECT,
		});
		expect(res17.ok).toBe(false);
		if (!res17.ok) expect(res17.error).toContain("16");

		const okDepth8 = makeChainWindowTree(8);
		expect(
			snapshotWindowToLayoutPreset(makeWindowView({ tiledLayout: okDepth8.node, blocks: okDepth8.blocks }), {
				projectCwd: PROJECT,
			}).ok,
		).toBe(true);

		const failDepth9 = makeChainWindowTree(9);
		const resDepth9 = snapshotWindowToLayoutPreset(
			makeWindowView({ tiledLayout: failDepth9.node, blocks: failDepth9.blocks }),
			{ projectCwd: PROJECT },
		);
		expect(resDepth9.ok).toBe(false);
		if (!resDepth9.ok) expect(resDepth9.error).toContain("8");
	});
});

describe("saveProjectPreset", () => {
	const tmpDirs: string[] = [];
	afterEach(() => {
		while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	});

	function mkProject(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rex-save-"));
		tmpDirs.push(dir);
		return dir;
	}

	const basicPreset: SerializedLayoutPreset = {
		description: "Saved layout",
		layout: {
			split: {
				direction: "horizontal",
				ratio: 0.5,
				before: { pane: { label: "api", cwd: "services/api" } },
				after: { pane: { label: "web" } },
			},
		},
	};

	test("creates .omp and omp-rex.json when missing and round-trips through loadProjectPresets", () => {
		const dir = mkProject();
		const res = saveProjectPreset(dir, "dev", basicPreset);
		expect(res).toStrictEqual({
			ok: true,
			path: resolveProjectPresetsPath(dir),
			overwritten: false,
			presetCount: 1,
		});
		const loaded = loadProjectPresets(dir);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		expect(loaded.presets).toHaveLength(1);
		expect(loaded.presets[0]!.name).toBe("dev");
		expect(loaded.presets[0]!.paneLabels).toEqual(["api", "web"]);
	});

	test("preserves existing sibling presets verbatim including commands and ready checks", () => {
		const dir = mkProject();
		const file = resolveProjectPresetsPath(dir);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const existingPreset = {
			description: "Hand-crafted",
			focus: true,
			layout: {
				pane: {
					label: "server",
					command: ["bun", "run", "server"],
					cwd: "apps/server",
					shell: "interactive",
					keepOpen: false,
					wakeOnFail: true,
					ready: { port: 8080, timeoutSeconds: 45 },
				},
			},
		};
		fs.writeFileSync(file, JSON.stringify({ version: 1, presets: { existing: existingPreset } }, null, 2));

		const res = saveProjectPreset(dir, "snap", basicPreset);
		expect(res).toStrictEqual({ ok: true, path: file, overwritten: false, presetCount: 2 });

		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { version: number; presets: Record<string, unknown> };
		expect(raw.version).toBe(1);
		expect(raw.presets.existing).toStrictEqual(existingPreset);
		expect(raw.presets.snap).toStrictEqual(basicPreset);
	});

	test("refuses overwrite without force and allows overwrite with force: true", () => {
		const dir = mkProject();
		expect(saveProjectPreset(dir, "dev", basicPreset).ok).toBe(true);

		const updated: SerializedLayoutPreset = { layout: { pane: { label: "solo" } } };
		const refused = saveProjectPreset(dir, "dev", updated);
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error).toContain("--force");

		const loadedBefore = loadProjectPresets(dir);
		expect(loadedBefore.ok && loadedBefore.presets[0]!.paneLabels).toEqual(["api", "web"]);

		const forced = saveProjectPreset(dir, "dev", updated, { force: true });
		expect(forced).toStrictEqual({
			ok: true,
			path: resolveProjectPresetsPath(dir),
			overwritten: true,
			presetCount: 1,
		});
		const loadedAfter = loadProjectPresets(dir);
		expect(loadedAfter.ok && loadedAfter.presets[0]!.paneLabels).toEqual(["solo"]);
	});

	test("rejects reserved and invalid preset names without creating files", () => {
		const dir = mkProject();
		for (const badName of ["save", "SAVE", "list", "-flag", "bad name", ""]) {
			const res = saveProjectPreset(dir, badName, basicPreset);
			expect(res.ok).toBe(false);
		}
		expect(fs.existsSync(resolveProjectPresetsPath(dir))).toBe(false);
	});

	test("refuses symlinked .omp directory, non-directory .omp, and symlinked omp-rex.json", () => {
		const dir1 = mkProject();
		const elsewhere = mkProject();
		fs.mkdirSync(path.join(elsewhere, ".omp"), { recursive: true });
		fs.symlinkSync(path.join(elsewhere, ".omp"), path.join(dir1, ".omp"));
		expect(saveProjectPreset(dir1, "dev", basicPreset).ok).toBe(false);

		const dir2 = mkProject();
		fs.writeFileSync(path.join(dir2, ".omp"), "file");
		expect(saveProjectPreset(dir2, "dev", basicPreset).ok).toBe(false);

		const dir3 = mkProject();
		const file3 = resolveProjectPresetsPath(dir3);
		fs.mkdirSync(path.dirname(file3), { recursive: true });
		const target = path.join(elsewhere, "target.json");
		fs.writeFileSync(target, JSON.stringify({ version: 1, presets: {} }));
		fs.symlinkSync(target, file3);
		const res3 = saveProjectPreset(dir3, "dev", basicPreset);
		expect(res3.ok).toBe(false);
		expect(fs.readFileSync(target, "utf8")).toBe(JSON.stringify({ version: 1, presets: {} }));
		expect(fs.readdirSync(path.dirname(file3))).toEqual(["omp-rex.json"]);
	});

	test("cleans up temp file and refuses rename if target becomes a symlink before rename", () => {
		const dir = mkProject();
		const elsewhere = mkProject();
		const target = path.join(elsewhere, "target.json");
		fs.writeFileSync(target, "untouched");
		const file = resolveProjectPresetsPath(dir);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.symlinkSync(target, file);

		const realLstat = fs.lstatSync as (...args: unknown[]) => fs.Stats;
		let targetChecks = 0;
		const spy = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
			if (String(p) === file) {
				targetChecks++;
				if (targetChecks === 1) {
					const err = new Error("ENOENT") as NodeJS.ErrnoException;
					err.code = "ENOENT";
					throw err;
				}
			}
			return realLstat(p, ...rest);
		}) as never);
		const realOpen = fs.openSync;
		const openSpy = spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, flags: number, mode?: fs.Mode) => {
			// Skip readPresetsText's O_RDONLY check by pretending file doesn't exist yet.
			if (String(p) === file) {
				const err = new Error("ENOENT") as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			}
			return realOpen(p, flags, mode);
		}) as never);

		try {
			const res = saveProjectPreset(dir, "dev", basicPreset);
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toContain("symlink");
			expect(fs.readFileSync(target, "utf8")).toBe("untouched");
			expect(fs.readdirSync(path.dirname(file))).toEqual(["omp-rex.json"]);
		} finally {
			openSpy.mockRestore();
			spy.mockRestore();
		}
	});

	test("enforces MAX_LAYOUT_PRESETS (32) and MAX_PRESETS_FILE_BYTES (256 KiB)", () => {
		const dir = mkProject();
		const file = resolveProjectPresetsPath(dir);
		fs.mkdirSync(path.dirname(file), { recursive: true });

		const presets: Record<string, unknown> = {};
		for (let i = 0; i < MAX_LAYOUT_PRESETS; i++) {
			presets[`p${i}`] = { layout: { pane: { label: `p${i}` } } };
		}
		fs.writeFileSync(file, JSON.stringify({ version: 1, presets }));

		const overCount = saveProjectPreset(dir, "p32", { layout: { pane: { label: "p32" } } });
		expect(overCount.ok).toBe(false);
		if (!overCount.ok) expect(overCount.error).toContain(String(MAX_LAYOUT_PRESETS));

		// Updating an existing preset at the 32-preset limit is still allowed.
		const forceExisting = saveProjectPreset(dir, "p0", { layout: { pane: { label: "updated" } } }, { force: true });
		expect(forceExisting).toMatchObject({ ok: true, overwritten: true, presetCount: MAX_LAYOUT_PRESETS });

		// Enforce 256 KiB serialized byte limit across presets.
		const largeDir = mkProject();
		const largeFile = resolveProjectPresetsPath(largeDir);
		fs.mkdirSync(path.dirname(largeFile), { recursive: true });
		const bigPresets: Record<string, unknown> = {};
		const bigArg = "x".repeat(4000);
		for (let i = 0; i < 6; i++) {
			bigPresets[`big-${i}`] = {
				layout: {
					pane: {
						label: `big-${i}`,
						command: ["echo", bigArg, bigArg, bigArg, bigArg, bigArg, bigArg, bigArg, bigArg, bigArg, bigArg],
					},
				},
			};
		}
		fs.writeFileSync(largeFile, JSON.stringify({ version: 1, presets: bigPresets }));
		const overBytes = saveProjectPreset(largeDir, "extra", {
			layout: {
				pane: {
					label: "extra",
					command: ["echo", bigArg, bigArg, bigArg, bigArg, bigArg, bigArg, bigArg],
				},
			},
		});
		expect(overBytes.ok).toBe(false);
		if (!overBytes.ok) expect(overBytes.error).toContain("256 KiB");
	});

	test("preserves 0600 permissions, blocks concurrent saves via lockfile, and keeps ..cache subdirs relative", () => {
		const dir = mkProject();
		const file = resolveProjectPresetsPath(dir);

		// M1: newly created file has 0600 permissions, and existing 0600 file stays 0600 after update
		const first = saveProjectPreset(dir, "one", { layout: { pane: { label: "a" } } });
		expect(first.ok).toBe(true);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);

		const second = saveProjectPreset(dir, "two", { layout: { pane: { label: "b" } } });
		expect(second.ok).toBe(true);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);

		// M2: active lock file rejects concurrent save cleanly without touching existing presets
		const lockPath = path.join(path.dirname(file), ".omp-rex.json.lock");
		fs.writeFileSync(lockPath, "99999\n", { mode: 0o600 });
		try {
			const busy = saveProjectPreset(dir, "three", { layout: { pane: { label: "c" } } });
			expect(busy.ok).toBe(false);
			if (!busy.ok) expect(busy.error).toContain("already in progress");
		} finally {
			fs.unlinkSync(lockPath);
		}

		// L3: subdirectories beginning with `..` (e.g., `..cache`) stay clean relative paths in both snapshot and preview
		const dotDotSub = path.join(dir, "..cache");
		fs.mkdirSync(dotDotSub, { recursive: true });
		const snap = snapshotWindowToLayoutPreset(
			{
				windowId: "window:w1",
				label: "Window 123456",
				tiledLayout: { kind: "block", blockId: "block:b1" },
				blocks: [
					{
						blockId: "block:b1",
						label: "cache",
						creatorName: "com.superlogical.terminal",
						flavor: "com.superlogical.terminal.shell",
						placement: "placed",
					},
				],
			},
			{
				projectCwd: dir,
				cwdsByBlockId: new Map([["block:b1", dotDotSub]]),
			},
		);
		expect(snap.ok).toBe(true);
		if (snap.ok) {
			expect("pane" in snap.preset.layout && snap.preset.layout.pane.cwd).toBe("..cache");
			expect(formatLayoutTreePreview(snap.parsed.layout, dir).join("\n")).toContain("..cache");
			expect(formatLayoutTreePreview(snap.parsed.layout, dir).join("\n")).not.toContain(dir);
		}

		// Round 2 M1: error during lockfile write returns { ok: false } without throwing and cleans up .omp-rex.json.lock
		const writeSpy = spyOn(fs, "writeSync").mockImplementationOnce(() => {
			throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		});
		try {
			const failed = saveProjectPreset(dir, "enospc-test", { layout: { pane: { label: "x" } } });
			expect(failed.ok).toBe(false);
			if (!failed.ok) expect(failed.error).toContain("no space left on device");
			expect(fs.existsSync(lockPath)).toBe(false);
		} finally {
			writeSpy.mockRestore();
		}
		// Subsequent save succeeds cleanly because the lockfile was removed
		const recovered = saveProjectPreset(dir, "after-enospc", { layout: { pane: { label: "y" } } });
		expect(recovered.ok).toBe(true);

		// Round 3 M1: fstatSync failure right after exclusive lock creation still cleans up lockfile without throwing
		const realFstat = fs.fstatSync.bind(fs);
		let fstatCount = 0;
		const fstatSpy = spyOn(fs, "fstatSync").mockImplementation(((fd: number, opts?: Parameters<typeof fs.fstatSync>[1]) => {
			fstatCount++;
			// Call 1 is pinPresetsDir(dirFd); call 2 is acquirePresetsLock(lockFd)
			if (fstatCount === 2) {
				throw Object.assign(new Error("fstat boom"), { code: "EIO" });
			}
			return realFstat(fd, opts as never);
		}) as typeof fs.fstatSync);
		try {
			const failedFstat = saveProjectPreset(dir, "fstat-fail", { layout: { pane: { label: "z" } } });
			expect(failedFstat.ok).toBe(false);
			expect(fs.existsSync(lockPath)).toBe(false);
		} finally {
			fstatSpy.mockRestore();
		}

		// Round 3 M2: concurrent chmod on target presets file is detected and aborts without undoing tighter permissions
		fs.chmodSync(file, 0o644);
		const realFsync = fs.fsyncSync.bind(fs);
		const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementationOnce((fd: number) => {
			realFsync(fd);
			fs.chmodSync(file, 0o600);
		});
		try {
			const concurrentChmod = saveProjectPreset(dir, "after-chmod", { layout: { pane: { label: "m" } } });
			expect(concurrentChmod.ok).toBe(false);
			if (!concurrentChmod.ok) expect(concurrentChmod.error).toContain("changed while saving");
			expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		} finally {
			fsyncSpy.mockRestore();
		}
	});
});
