import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import type { PaneEntry } from "../src/pane-registry.ts";
import type { AgentRadarEntry } from "../src/rex-agents.ts";
import type { LayoutPreset } from "../src/rex-layout.ts";
import type { ManagedWorktreeStatus } from "../src/rex-worktrees.ts";
import {
	buildFocusPickerItems,
	buildLayoutPresetPickerItems,
	buildRemoteWatchPickerItems,
	buildServerFocusPickerItems,
	buildUnwatchPickerItems,
	buildWatchPickerItems,
	clipCells,
	createAgentsOverlay,
	createLayoutOverlay,
	createPeekOverlay,
	createWorktreesOverlay,
	DEFAULT_PEEK_VIEWPORT_ROWS,
	displayCellWidth,
	formatRexStatusBar,
	MAX_WIDGET_PANES,
	renderPaneEventCard,
	renderRexPaneCall,
	renderRexPaneResult,
	renderRexPaneWidget,
	renderRexRemoteCall,
	renderRexRemoteResult,
	type AgentsOverlayResult,
	type AgentsRefreshResult,
	type LayoutOverlayResult,
	type PeekOverlayResult,
	type PeekRefreshResult,
	type RexUiHostLike,
	type RexUiTheme,
	type ToolResultLike,
	type WorktreesOverlayResult,
	type WorktreesRefreshResult,
} from "../src/rex-ui.ts";
import { REX_TERMINAL_CREATOR, type RexBlockInfo, type RexProgramStatus } from "../src/rex.ts";

function pane(blockId: string, overrides: Partial<PaneEntry> = {}): PaneEntry {
	return {
		blockId,
		label: blockId.slice(-6),
		role: "owned",
		writable: false,
		wakeOnFail: false,
		placement: "split-right",
		createdAt: 1,
		state: "running",
		ports: [],
		unreadEvents: [],
		...overrides,
	};
}

function withStatus(blockId: string, state: string, overrides: Partial<PaneEntry> = {}): PaneEntry {
	return pane(blockId, { programStatus: { state }, ...overrides });
}

function sibling(blockId: string, label = blockId.slice(-6)): RexBlockInfo {
	return {
		blockId,
		label,
		creatorName: REX_TERMINAL_CREATOR,
		flavor: "terminal",
		placement: "tiled",
	};
}

function agent(
	blockId: string,
	state: AgentRadarEntry["state"],
	status: Partial<RexProgramStatus> = {},
	overrides: Partial<AgentRadarEntry> = {},
): AgentRadarEntry {
	return {
		sessionId: "session:s1",
		sessionLabel: "main",
		blockId,
		label: blockId.slice(-6),
		isSelf: false,
		trackedRole: null,
		state,
		status: { state, ...status },
		...overrides,
	};
}

const markerTheme: RexUiTheme = { fg: (color, text) => `<${color}>${text}</${color}>` };

describe("formatRexStatusBar", () => {
	test("returns undefined when no panes are tracked, regardless of watcher status", () => {
		expect(formatRexStatusBar([], "idle")).toBeUndefined();
		expect(formatRexStatusBar([], "reconnecting", markerTheme)).toBeUndefined();
	});

	test("calm count is dim and pluralises", () => {
		expect(formatRexStatusBar([pane("block:a1")], "running")).toBe("rex: 1 pane");
		expect(formatRexStatusBar([pane("block:a1"), pane("block:a2")], "running", markerTheme)).toBe(
			"<dim>rex: 2 panes</dim>",
		);
	});

	test("working is accent", () => {
		const entries = [withStatus("block:a1", "working"), withStatus("block:a2", "WORKING"), pane("block:a3")];
		expect(formatRexStatusBar(entries, "running", markerTheme)).toBe(
			"<accent>rex: 3 panes · 2 working</accent>",
		);
	});

	test("reconnecting is a warning that outranks calm but not working", () => {
		expect(formatRexStatusBar([pane("block:a1")], "reconnecting", markerTheme)).toBe(
			"<warning>rex: 1 pane (reconnecting)</warning>",
		);
		expect(formatRexStatusBar([withStatus("block:a1", "working")], "reconnecting")).toBe(
			"rex: 1 pane · 1 working",
		);
	});

	test("error status and non-zero exits count as errors; clean exits do not", () => {
		const entries = [
			withStatus("block:a1", "error"),
			pane("block:a2", { state: "exited", lastExit: { exitCode: 3, at: 1 } }),
			pane("block:a3", { state: "exited", lastExit: { exitCode: 0, at: 1 } }),
			withStatus("block:a4", "working"),
		];
		expect(formatRexStatusBar(entries, "running", markerTheme)).toBe(
			"<error>rex: 4 panes · 2 errors</error>",
		);
		expect(
			formatRexStatusBar([pane("block:a2", { state: "exited", lastExit: { exitCode: 3, at: 1 } })], "idle"),
		).toBe("rex: 1 pane · 1 error");
		expect(
			formatRexStatusBar([pane("block:a3", { state: "exited", lastExit: { exitCode: 0, at: 1 } })], "idle"),
		).toBe("rex: 1 pane");
	});

	test("blocked outranks error and working", () => {
		const entries = [
			withStatus("block:a1", "blocked"),
			withStatus("block:a2", "error"),
			withStatus("block:a3", "working"),
		];
		expect(formatRexStatusBar(entries, "reconnecting", markerTheme)).toBe(
			"<warning>rex: 3 panes · 1 blocked!</warning>",
		);
	});

	test("unknown or missing program status is calm", () => {
		const entries = [withStatus("block:a1", "mystery"), pane("block:a2", { programStatus: null })];
		expect(formatRexStatusBar(entries, "running")).toBe("rex: 2 panes");
	});

	test("a theme without fg falls back to plain text", () => {
		expect(formatRexStatusBar([pane("block:a1")], "idle", {})).toBe("rex: 1 pane");
	});

	test("surfaces ambient blocked and errored agents when no panes are tracked", () => {
		expect(
			formatRexStatusBar([], "idle", markerTheme, { otherBlocked: 0, otherErrored: 0 }),
		).toBeUndefined();
		expect(
			formatRexStatusBar([], "idle", markerTheme, { otherBlocked: 2, otherErrored: 1 }),
		).toBe("<warning>rex: 2 other blocked!</warning>");
		expect(
			formatRexStatusBar([], "idle", markerTheme, { otherBlocked: 0, otherErrored: 1 }),
		).toBe("<error>rex: 1 other error</error>");
		expect(
			formatRexStatusBar([], "idle", markerTheme, { otherBlocked: 0, otherErrored: 3 }),
		).toBe("<error>rex: 3 other errors</error>");
	});

	test("combines tracked pane summary with ambient blocked/errored counts", () => {
		expect(
			formatRexStatusBar([withStatus("block:a1", "blocked")], "running", markerTheme, {
				otherBlocked: 2,
				otherErrored: 0,
			}),
		).toBe("<warning>rex: 1 pane · 1 blocked! (+2 other)</warning>");
		expect(
			formatRexStatusBar([pane("block:a1")], "running", markerTheme, {
				otherBlocked: 1,
				otherErrored: 0,
			}),
		).toBe("<warning>rex: 1 pane · 1 other blocked!</warning>");
		expect(
			formatRexStatusBar([withStatus("block:a1", "error")], "running", markerTheme, {
				otherBlocked: 1,
				otherErrored: 2,
			}),
		).toBe("<warning>rex: 1 pane · 1 error · 1 other blocked!</warning>");
		expect(
			formatRexStatusBar([withStatus("block:a1", "error")], "running", markerTheme, {
				otherBlocked: 0,
				otherErrored: 2,
			}),
		).toBe("<error>rex: 1 pane · 1 error (+2 other)</error>");
		expect(
			formatRexStatusBar([withStatus("block:a1", "working")], "running", markerTheme, {
				otherBlocked: 0,
				otherErrored: 1,
			}),
		).toBe("<error>rex: 1 pane · 1 other error</error>");
	});
});

describe("renderPaneEventCard", () => {
	const base = {
		blockId: "block:01a2-abc123",
		label: "tests",
		role: "owned",
		reason: "exited with code 1",
	} as const;

	test("returns undefined for malformed details", () => {
		expect(renderPaneEventCard(undefined, false)).toBeUndefined();
		expect(renderPaneEventCard(null, true)).toBeUndefined();
		expect(renderPaneEventCard("text", false)).toBeUndefined();
		expect(renderPaneEventCard({ ...base, blockId: 7 }, false)).toBeUndefined();
		expect(renderPaneEventCard({ ...base, label: undefined }, false)).toBeUndefined();
		expect(renderPaneEventCard({ blockId: "b", label: "l" }, false)).toBeUndefined();
	});

	test("collapsed card is one line with icon, role, label, short id, reason, and expand hint", () => {
		const lines = renderPaneEventCard({ ...base, tail: "FAIL x\n" }, false)?.render(200);
		expect(lines).toEqual([
			'⚠ Rex companion pane "tests" [abc123] exited with code 1 (expand for output tail)',
		]);
	});

	test("collapsed card omits the hint without a tail and labels watched panes", () => {
		const lines = renderPaneEventCard({ ...base, role: "watched", tail: "  \n" }, false)?.render(200);
		expect(lines).toEqual(['⚠ Rex watched pane "tests" [abc123] exited with code 1']);
	});

	test("collapsed card clips to the width and keeps the reason intact when it fits", () => {
		const card = renderPaneEventCard({ ...base, tail: "x" }, false);
		for (const width of [10, 20, 40, 60]) {
			const [line] = card?.render(width) ?? [];
			expect(Array.from(line).length).toBeLessThanOrEqual(width);
		}
		expect(card?.render(20)?.[0].endsWith("…")).toBe(true);
	});

	test("themed collapsed card colors the header and dims the hint without breaking the clip", () => {
		const [line] = renderPaneEventCard({ ...base, tail: "x" }, false, markerTheme)?.render(200) ?? [];
		expect(line).toBe(
			'<warning>⚠ Rex companion pane "tests" [abc123] exited with code 1</warning><dim> (expand for output tail)</dim>',
		);
		const [narrow] = renderPaneEventCard({ ...base, tail: "x" }, false, markerTheme)?.render(30) ?? [];
		expect(narrow.replace(/<\/?\w+>/g, "").length).toBeLessThanOrEqual(30);
		expect(narrow.startsWith("<warning>")).toBe(true);
	});

	test("expanded card shows a header plus indented, clipped tail lines", () => {
		const tail = ["first", "second line that is quite long indeed", "third"].join("\n");
		const lines = renderPaneEventCard({ ...base, tail }, true)?.render(24) ?? [];
		expect(lines).toHaveLength(4);
		expect(lines[0].startsWith("⚠ Rex companion pane")).toBe(true);
		expect(lines[1]).toBe("  first");
		expect(lines[2]).toHaveLength(24);
		expect(lines[2].endsWith("…")).toBe(true);
		expect(lines[3]).toBe("  third");
		for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(24);
	});

	test("expanded card without a tail is just the header and notes truncation only with output", () => {
		expect(renderPaneEventCard(base, true)?.render(200)).toHaveLength(1);
		const truncated = renderPaneEventCard({ ...base, tail: "a", truncated: true }, true)?.render(200) ?? [];
		expect(truncated[0]).toContain("(output truncated)");
		const plain = renderPaneEventCard({ ...base, tail: "a" }, true)?.render(200) ?? [];
		expect(plain[0]).not.toContain("truncated");
	});

	test("expanded card caps the tail to the last 40 lines", () => {
		const tail = Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n");
		const lines = renderPaneEventCard({ ...base, tail }, true)?.render(200) ?? [];
		expect(lines).toHaveLength(41);
		expect(lines[1]).toBe("  row 60");
		expect(lines.at(-1)).toBe("  row 99");
	});

	test("expanded themed lines use toolOutput color", () => {
		const lines = renderPaneEventCard({ ...base, tail: "out" }, true, markerTheme)?.render(80) ?? [];
		expect(lines[1]).toBe("<toolOutput>  out</toolOutput>");
	});

	test("strips ANSI, control, and format characters from every untrusted field", () => {
		const evil = {
			blockId: "block:x-\u001b[31mabc123\u0007",
			label: "ev\u001b]0;title\u0007il\u202e\n\rlabel",
			role: "watched",
			reason: "died\u0000\u009b with\u200b code\u001b[2J 9",
			tail: "ok\u001b[31m red\u001b[0m\nbell\u0007 line\r\n\u202ehidden\u2066",
		};
		for (const expanded of [false, true]) {
			const lines = renderPaneEventCard(evil, expanded)?.render(300) ?? [];
			for (const line of lines) {
				expect(line).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u202e\u2066]/);
				expect(line).not.toContain("\u001b");
			}
		}
		const expanded = renderPaneEventCard(evil, true)?.render(300) ?? [];
		expect(expanded[0]).toBe('⚠ Rex watched pane "ev il label" [abc123] died with code 9');
		expect(expanded.slice(1)).toEqual(["  ok red", "  bell line", "  hidden"]);
	});

	test("an empty sanitized label falls back to the short id and unknown roles read as watched", () => {
		const [line] =
			renderPaneEventCard({ ...base, label: "\u001b[0m", role: "bogus" }, false)?.render(200) ?? [];
		expect(line).toBe('⚠ Rex watched pane "abc123" [abc123] exited with code 1');
	});

	test("render is repeatable and invalidate is safe", () => {
		const card = renderPaneEventCard({ ...base, tail: "a\nb" }, true);
		const first = card?.render(80);
		card?.invalidate();
		expect(card?.render(80)).toEqual(first);
	});

	test("never emits a line wider than a tiny width, and tolerates non-finite widths", () => {
		const card = renderPaneEventCard({ ...base, tail: "abcdefgh" }, true);
		for (const line of card?.render(3) ?? []) expect(Array.from(line).length).toBeLessThanOrEqual(3);
		expect(card?.render(Number.NaN).length).toBe(2);
	});
});

describe("buildFocusPickerItems", () => {
	test("ranks blocked, error, working, then others, followed by untracked siblings", () => {
		const tracked = [
			pane("block:idle01", { label: "idle" }),
			withStatus("block:work01", "working", { label: "work" }),
			pane("block:exit01", { label: "crash", state: "exited", lastExit: { exitCode: 2, at: 1 } }),
			withStatus("block:blck01", "blocked", { label: "ask" }),
			withStatus("block:erro01", "error", { label: "err" }),
		];
		const items = buildFocusPickerItems(tracked, [sibling("block:sib001", "extra")]);
		expect(items.map((i) => i.id)).toEqual([
			"block:blck01",
			"block:exit01",
			"block:erro01",
			"block:work01",
			"block:idle01",
			"block:sib001",
		]);
		expect(items[0].label).toContain("blocked");
		expect(items[1].label).toContain("exited(2)");
		expect(items[5].label).toContain("untracked");
	});

	test("excludes siblings that are already tracked and dedupes repeated blocks", () => {
		const items = buildFocusPickerItems(
			[pane("block:aaa111", { label: "one" }), pane("block:aaa111", { label: "one" })],
			[sibling("block:aaa111", "one"), sibling("block:bbb222", "two"), sibling("block:bbb222", "two")],
		);
		expect(items.map((i) => i.id)).toEqual(["block:aaa111", "block:bbb222"]);
	});

	test("labels are unique, carry [shortId], and survive identical names and colliding short ids", () => {
		const items = buildFocusPickerItems(
			[pane("block:one-abc123", { label: "dev" }), pane("block:two-abc123", { label: "dev" })],
			[sibling("block:three-abc123", "dev")],
		);
		expect(new Set(items.map((i) => i.label)).size).toBe(3);
		for (const item of items) expect(item.label).toContain("[abc123]");
	});

	test("labels are sanitized single lines", () => {
		const items = buildFocusPickerItems(
			[pane("block:aaa111", { label: "bad\u001b[31m\nname\u202e" })],
			[sibling("block:bbb222", "\u0007\u001b[0m")],
		);
		expect(items[0].label).toMatch(/^bad name \[aaa111\]/);
		expect(items[1].label).toContain("(unlabeled) [bbb222]");
		for (const item of items) expect(item.label).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
	});

	test("empty input yields no items", () => {
		expect(buildFocusPickerItems([], [])).toEqual([]);
	});

	test("shows worker mode and foreground process", () => {
		const [item] = buildFocusPickerItems(
			[pane("block:wrk111", { label: "w", workerMode: "interactive", foreground: { pid: 3, name: "omp" } })],
			[],
		);
		expect(item.label).toBe("w [wrk111] (worker:interactive, running: omp)");
	});

	test("lists a local sibling that shares its block ID with a tracked remote pane, each item naming its own host", () => {
		const items = buildFocusPickerItems(
			[pane("block:dup111", { label: "train", host: "gpu-box", sessionId: "session:r1" })],
			[sibling("block:dup111", "logs")],
		);

		expect(items.map(({ id, host }) => ({ id, host }))).toEqual([
			{ id: "block:dup111", host: "gpu-box" },
			{ id: "block:dup111", host: undefined },
		]);
		expect(items[0].label).toContain("train");
		expect(items[1].label).toContain("logs");
		expect(items[1]).not.toHaveProperty("host");
		expect(new Set(items.map((i) => i.label)).size).toBe(2);
	});

	test("a remote pane's label names its host, which a local pane's does not", () => {
		const items = buildFocusPickerItems(
			[
				pane("block:loc111", { label: "train" }),
				pane("block:rem222", { label: "train", host: "gpu-box", sessionId: "session:r1" }),
				pane("block:rem333", { label: "bad", host: "far\u0007box", sessionId: "session:r2" }),
			],
			[],
		);

		expect(items.map((i) => i.label)).toEqual([
			"train [loc111] (owned, running)",
			"train [rem222] (owned, running, host: gpu-box)",
			"bad [rem333] (owned, running, host: far box)",
		]);
	});

	test("panes that share a block ID on different hosts are each listed under their own host", () => {
		const items = buildFocusPickerItems(
			[
				pane("block:dup111", { label: "logs" }),
				pane("block:dup111", { label: "train", host: "gpu-box", sessionId: "session:r1" }),
				pane("block:dup111", { label: "build", host: "ci-box", sessionId: "session:c1" }),
				pane("block:dup111", { label: "train again", host: "GPU-BOX", sessionId: "session:r1" }),
			],
			[],
		);

		expect(items.map(({ id, host }) => ({ id, host }))).toEqual([
			{ id: "block:dup111", host: undefined },
			{ id: "block:dup111", host: "gpu-box" },
			{ id: "block:dup111", host: "ci-box" },
		]);
	});
});

describe("buildServerFocusPickerItems", () => {
	test("keeps scan order, shows state/app/session/detail, and appends only untracked-by-scan panes", () => {
		const agents = [
			agent("block:blck01", "blocked", { kind: "permission", app: "claude", title: "Approve edit" }, {
				label: "agent-a",
				sessionLabel: "work",
			}),
			agent("block:work01", "working", { owner: { pid: 1, name: "omp" } }, { label: "agent-b" }),
		];
		const tracked = [
			withStatus("block:work01", "working", { label: "agent-b" }),
			pane("block:calm01", { label: "shell" }),
			withStatus("block:erro01", "error", { label: "broken" }),
		];
		const items = buildServerFocusPickerItems(agents, tracked);
		expect(items.map((i) => i.id)).toEqual([
			"block:blck01",
			"block:work01",
			"block:erro01",
			"block:calm01",
		]);
		expect(items[0].label).toBe(
			"agent-a [blck01] (blocked(permission), claude, session work): Approve edit",
		);
		expect(items[1].label).toContain("omp");
		expect(items[1].label).toContain("working");
	});

	test("names the child that drives the urgency when the root status is calmer", () => {
		const [driven, rootDriven, unmatched] = buildServerFocusPickerItems(
			[
				agent("block:aaa111", "blocked", {}, {
					status: { state: "working" },
					children: [
						{ id: "c1", state: "idle" },
						{ id: "c2", state: "blocked", kind: "permission" },
						{ id: "c3", state: "blocked", kind: "input" },
					],
				}),
				agent("block:bbb222", "blocked", { kind: "permission" }, {
					children: [{ id: "c1", state: "idle" }],
				}),
				agent("block:ccc333", "error", {}, { status: { state: "idle" } }),
			],
			[],
		);
		expect(driven.label).toBe("aaa111 [aaa111] (working, agent, child blocked(permission), session main)");
		expect(rootDriven.label).not.toContain("child");
		expect(unmatched.label).toContain("idle, agent, child error");
	});

	test("dedupes repeated agents and keeps labels unique", () => {
		const items = buildServerFocusPickerItems(
			[
				agent("block:one-abc123", "idle", {}, { label: "x" }),
				agent("block:one-abc123", "idle", {}, { label: "x" }),
				agent("block:two-abc123", "idle", {}, { label: "x" }),
			],
			[],
		);
		expect(items).toHaveLength(2);
		expect(new Set(items.map((i) => i.label)).size).toBe(2);
	});

	test("sanitizes untrusted title, message, label, and session text", () => {
		const [item] = buildServerFocusPickerItems(
			[
				agent(
					"block:aaa111",
					"blocked",
					{ title: "\u001b[31mtitle\u001b[0m", message: "mes\nsage\u202e" },
					{ label: "l\u0007bl", sessionLabel: "se\u001b]0;x\u0007ss" },
				),
			],
			[],
		);
		expect(item.label).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
		expect(item.label).toContain("[aaa111]");
		expect(item.label).toContain("title — mes sage");
	});

	test("with no agents falls back to tracked panes alone", () => {
		const items = buildServerFocusPickerItems([], [pane("block:aaa111", { label: "only" })]);
		expect(items.map((i) => i.id)).toEqual(["block:aaa111"]);
	});

	test("lists a tracked remote pane that shares its block ID with a local agent, next to the agent", () => {
		const items = buildServerFocusPickerItems(
			[agent("block:dup111", "working", {}, { label: "agent-a" })],
			[
				pane("block:dup111", { label: "train", host: "gpu-box", sessionId: "session:r1" }),
				pane("block:own222", { label: "dev" }),
			],
		);

		expect(items.map(({ id, host }) => ({ id, host }))).toEqual([
			{ id: "block:dup111", host: undefined },
			{ id: "block:dup111", host: "gpu-box" },
			{ id: "block:own222", host: undefined },
		]);
		expect(items[0].label).toContain("agent-a");
		expect(items[1].label).toContain("train");
		expect(items[0]).not.toHaveProperty("host");
	});

	test("a tracked remote pane is labelled with its host, and remote panes that share a block ID are each listed", () => {
		const items = buildServerFocusPickerItems(
			[],
			[
				pane("block:dup111", { label: "train", host: "gpu-box", sessionId: "session:r1" }),
				pane("block:dup111", { label: "build", host: "ci-box", sessionId: "session:c1" }),
			],
		);

		expect(items.map((i) => i.label)).toEqual([
			"train [dup111] (owned, running, host: gpu-box)",
			"build [dup111] (owned, running, host: ci-box)",
		]);
		expect(items.map((i) => i.host)).toEqual(["gpu-box", "ci-box"]);
	});
});

describe("buildWatchPickerItems", () => {
	test("lists untracked siblings first and ignores watched panes while any exist", () => {
		const items = buildWatchPickerItems(
			[sibling("block:sib001", "api"), sibling("block:sib002", "web")],
			[pane("block:w00001", { role: "watched" })],
		);
		expect(items.map((i) => i.id)).toEqual(["block:sib001", "block:sib002"]);
		expect(items[0].label).toBe("api [sib001] (untracked)");
	});

	test("falls back to watched panes with their flags when nothing is untracked", () => {
		const items = buildWatchPickerItems(
			[],
			[
				pane("block:w00001", { label: "api", role: "watched", writable: true, wakeOnFail: true }),
				pane("block:w00002", { label: "web", role: "watched" }),
			],
		);
		expect(items.map((i) => i.label)).toEqual([
			"api [w00001] (watched, rw, wake)",
			"web [w00002] (watched, ro)",
		]);
	});

	test("returns empty when there is nothing to watch", () => {
		expect(buildWatchPickerItems([], [])).toEqual([]);
	});

	test("labels stay unique for duplicate names and sanitized", () => {
		const items = buildWatchPickerItems(
			[sibling("block:a-abc123", "dev\u001b[0m"), sibling("block:b-abc123", "dev")],
			[],
		);
		expect(new Set(items.map((i) => i.label)).size).toBe(2);
		for (const item of items) {
			expect(item.label).toContain("[abc123]");
			expect(item.label).not.toContain("\u001b");
		}
	});
});

describe("buildUnwatchPickerItems", () => {
	test("lists only watched panes with short id and flags", () => {
		const items = buildUnwatchPickerItems([
			pane("block:own001", { label: "mine" }),
			pane("block:wat001", { label: "theirs", role: "watched", writable: true }),
		]);
		expect(items).toEqual([{ id: "block:wat001", label: "theirs [wat001] (watched, rw)" }]);
	});

	test("returns empty with no watched panes and keeps duplicate names distinguishable", () => {
		expect(buildUnwatchPickerItems([pane("block:own001")])).toEqual([]);
		const items = buildUnwatchPickerItems([
			pane("block:a-abc123", { label: "dev", role: "watched" }),
			pane("block:b-abc123", { label: "dev", role: "watched" }),
		]);
		expect(new Set(items.map((i) => i.label)).size).toBe(2);
	});

	test("watched panes on other hosts name their host and carry it on their item, even beside a local pane with their block ID", () => {
		const items = buildUnwatchPickerItems([
			pane("block:dup111", { label: "logs", role: "watched" }),
			pane("block:dup111", { label: "far-logs", role: "watched", host: "gpu-box", sessionId: "session:r1" }),
		]);

		expect(items).toEqual([
			{ id: "block:dup111", label: "logs [dup111] (watched, ro)" },
			{ id: "block:dup111", label: "far-logs [dup111] (watched, ro, host: gpu-box)", host: "gpu-box" },
		]);
	});
});

describe("buildLayoutPresetPickerItems", () => {
	function preset(name: string, paneLabels: string[], extra: Partial<LayoutPreset> = {}): LayoutPreset {
		return {
			name,
			focus: false,
			layout: { kind: "pane", pane: { label: paneLabels[0] ?? "x", cwd: "/work", shell: "login", keepOpen: true, wakeOnFail: false } },
			paneCount: paneLabels.length,
			paneLabels,
			readyCount: 0,
			...extra,
		};
	}

	test("names the preset, its panes and its description, and maps each item back to its preset name", () => {
		const items = buildLayoutPresetPickerItems([
			preset("dev", ["api", "web", "tests"], { description: "API server, frontend, and test watcher" }),
			preset("solo", ["shell"]),
		]);
		expect(items).toEqual([
			{ id: "dev", label: "dev (3 panes: api, web, tests) — API server, frontend, and test watcher" },
			{ id: "solo", label: "solo (1 pane: shell)" },
		]);
	});

	test("returns nothing for no presets", () => {
		expect(buildLayoutPresetPickerItems([])).toEqual([]);
	});

	test("hand-built presets cannot put control characters or runaway text in a label", () => {
		const [item] = buildLayoutPresetPickerItems([
			preset("ev\u001b[31mil", ["a\r\nb", "c\u200bd"], { description: `line1\nline2\u0007${"x".repeat(500)}` }),
		]);
		expect(item!.label).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
		expect(item!.label).toContain("(2 panes: a b, cd)");
		expect(item!.label.length).toBeLessThan(300);
	});

	test("a preset with many panes lists the first few and counts the rest", () => {
		const labels = Array.from({ length: 12 }, (_, i) => `p${i + 1}`);
		const [item] = buildLayoutPresetPickerItems([preset("big", labels)]);
		expect(item!.label).toBe("big (12 panes: p1, p2, p3, p4, p5, p6, p7, p8, +4 more)");
	});

	test("labels that sanitize to the same text stay unique so a choice maps to one preset", () => {
		const items = buildLayoutPresetPickerItems([preset("dev\u200b", ["a"]), preset("dev\u200c", ["a"])]);
		expect(items).toHaveLength(2);
		expect(new Set(items.map((i) => i.label)).size).toBe(2);
		expect(items.map((i) => i.id)).toEqual(["dev\u200b", "dev\u200c"]);
	});
});

describe("formatRexStatusBar terminal progress", () => {
	const prog = (blockId: string, progress: PaneEntry["progress"], overrides: Partial<PaneEntry> = {}) =>
		pane(blockId, { progress, ...overrides });

	test("a single determinate OSC 9;4 pane is shown as a percentage in accent", () => {
		expect(formatRexStatusBar([prog("block:a1", { state: "set", progress: 42 })], "running", markerTheme)).toBe(
			"<accent>rex: 1 pane · 42%</accent>",
		);
	});

	test("indeterminate, set-without-number, and multiple progress panes count as busy", () => {
		expect(formatRexStatusBar([prog("block:a1", { state: "indeterminate" })], "running", markerTheme)).toBe(
			"<accent>rex: 1 pane · 1 busy</accent>",
		);
		expect(formatRexStatusBar([prog("block:a1", { state: "set" })], "running")).toBe("rex: 1 pane · 1 busy");
		const two = [prog("block:a1", { state: "set", progress: 10 }), prog("block:a2", { state: "set", progress: 20 })];
		expect(formatRexStatusBar(two, "running", markerTheme)).toBe("<accent>rex: 2 panes · 2 busy</accent>");
		const mixed = [prog("block:a1", { state: "set", progress: 10 }), prog("block:a2", { state: "indeterminate" })];
		expect(formatRexStatusBar(mixed, "running")).toBe("rex: 2 panes · 2 busy");
	});

	test("paused panes are dim and only shown when nothing is busy", () => {
		expect(formatRexStatusBar([prog("block:a1", { state: "pause", progress: 5 })], "running", markerTheme)).toBe(
			"<dim>rex: 1 pane · 1 paused</dim>",
		);
		const entries = [prog("block:a1", { state: "pause" }), prog("block:a2", { state: "indeterminate" })];
		expect(formatRexStatusBar(entries, "running")).toBe("rex: 2 panes · 1 busy");
	});

	test("progress outranks reconnecting but not working, errors, or blocked", () => {
		const p = prog("block:a1", { state: "set", progress: 7 });
		expect(formatRexStatusBar([p], "reconnecting")).toBe("rex: 1 pane · 7%");
		expect(formatRexStatusBar([p, withStatus("block:a2", "working")], "reconnecting")).toBe(
			"rex: 2 panes · 1 working (7%)",
		);
		expect(formatRexStatusBar([p, withStatus("block:a2", "error")], "running")).toBe("rex: 2 panes · 1 error");
		expect(formatRexStatusBar([p, withStatus("block:a2", "blocked")], "running")).toBe(
			"rex: 2 panes · 1 blocked!",
		);
	});

	test("an OSC 9;4 error counts as an error and outranks working", () => {
		expect(
			formatRexStatusBar([prog("block:a1", { state: "error" }), withStatus("block:a2", "working")], "running", markerTheme),
		).toBe("<error>rex: 2 panes · 1 error</error>");
	});

	test("working appends the percentage only when exactly one pane reports one", () => {
		expect(
			formatRexStatusBar([withStatus("block:a1", "working", { programStatus: { state: "working", progress: 30 } })], "running"),
		).toBe("rex: 1 pane · 1 working (30%)");
		const two = [
			withStatus("block:a1", "working", { programStatus: { state: "working", progress: 30 } }),
			withStatus("block:a2", "working", { programStatus: { state: "working", progress: 60 } }),
		];
		expect(formatRexStatusBar(two, "running")).toBe("rex: 2 panes · 2 working");
		const none = [withStatus("block:a1", "working"), withStatus("block:a2", "working")];
		expect(formatRexStatusBar(none, "running")).toBe("rex: 2 panes · 2 working");
	});

	test("working takes its percentage from the program status, else from OSC 9;4 set progress", () => {
		const both = withStatus("block:a1", "working", {
			programStatus: { state: "working", progress: 30 },
			progress: { state: "set", progress: 99 },
		});
		expect(formatRexStatusBar([both], "running")).toBe("rex: 1 pane · 1 working (30%)");
		const osc = withStatus("block:a1", "working", { progress: { state: "set", progress: 55 } });
		expect(formatRexStatusBar([osc], "running")).toBe("rex: 1 pane · 1 working (55%)");
		const indeterminate = withStatus("block:a1", "working", { progress: { state: "indeterminate" } });
		expect(formatRexStatusBar([indeterminate], "running")).toBe("rex: 1 pane · 1 working");
	});
});

describe("pane picker state text with terminal progress", () => {
	const labelOf = (entry: PaneEntry): string => buildFocusPickerItems([entry], [])[0]!.label;

	test("running panes without a program status show the OSC 9;4 progress suffix", () => {
		const fg = { pid: 1, name: "cargo" };
		expect(labelOf(pane("block:a1", { foreground: fg, progress: { state: "set", progress: 42 } }))).toContain(
			"running: cargo (42%)",
		);
		expect(labelOf(pane("block:a1", { progress: { state: "pause" } }))).toContain("running (paused)");
		expect(labelOf(pane("block:a1", { progress: { state: "error" } }))).toContain("running (error)");
		expect(labelOf(pane("block:a1", { progress: { state: "indeterminate" } }))).toContain("running (busy)");
		expect(labelOf(pane("block:a1"))).toContain("(owned, running)");
	});

	test("program status text wins over OSC progress", () => {
		const label = labelOf(withStatus("block:a1", "working", { progress: { state: "set", progress: 42 } }));
		expect(label).not.toContain("42%");
	});
});

describe("buildRemoteWatchPickerItems", () => {
	test("lists untracked remote candidates with host and optional session label, falling back to watched panes", () => {
		const items = buildRemoteWatchPickerItems(
			"gpu-box",
			[
				{ block: sibling("block:01a2-rem111", "train"), sessionId: "session:rs1", sessionLabel: "ml" },
				{ block: sibling("block:01a2-rem222", "logs"), sessionId: "session:rs2", sessionLabel: "ops" },
			],
			[pane("block:01a2-old111", { label: "old", role: "watched", host: "gpu-box", sessionId: "session:rs1" })],
			true,
		);
		expect(items).toEqual([
			{
				id: "block:01a2-rem111",
				label: "train [rem111] (untracked, session ml, host: gpu-box)",
				host: "gpu-box",
				sessionId: "session:rs1",
			},
			{
				id: "block:01a2-rem222",
				label: "logs [rem222] (untracked, session ops, host: gpu-box)",
				host: "gpu-box",
				sessionId: "session:rs2",
			},
		]);

		const fallback = buildRemoteWatchPickerItems(
			"gpu-box",
			[],
			[pane("block:01a2-old111", { label: "old", role: "watched", host: "gpu-box", sessionId: "session:rs1" })],
			false,
		);
		expect(fallback).toEqual([
			{
				id: "block:01a2-old111",
				label: "old [old111] (watched, ro, host: gpu-box)",
				host: "gpu-box",
				sessionId: "session:rs1",
			},
		]);

		const sanitized = buildRemoteWatchPickerItems(
			"gpu-box",
			[{ block: sibling("block:01a2-rem333", "job"), sessionId: "session:\x1b[31mbad\nid", sessionLabel: "" }],
			[],
			true,
		);
		expect(sanitized[0]?.label).toBe("job [rem333] (untracked, session session: bad id, host: gpu-box)");
	});
});

function stripThemeTags(text: string): string {
	return text.replace(/<\/?\w+>/g, "");
}

describe("renderRexPaneCall", () => {
	test("returns undefined when args is not a plain object with a non-empty string action", () => {
		expect(renderRexPaneCall(undefined, undefined)).toBeUndefined();
		expect(renderRexPaneCall(null, undefined)).toBeUndefined();
		expect(renderRexPaneCall("spawn", undefined)).toBeUndefined();
		expect(renderRexPaneCall(["spawn"], undefined)).toBeUndefined();
		expect(renderRexPaneCall({}, undefined)).toBeUndefined();
		expect(renderRexPaneCall({ action: 42 }, undefined)).toBeUndefined();
		expect(renderRexPaneCall({ action: "" }, undefined)).toBeUndefined();
		expect(renderRexPaneCall({ action: "  \u001b[0m" }, undefined)).toBeUndefined();
	});

	test("formats spawn, worker, and handoff calls concisely with optional host and flags", () => {
		expect(
			renderRexPaneCall(
				{
					action: "spawn",
					label: "tests",
					placement: "split-right",
					host: "gpu-box",
					command: ["bun", "test", "tests/rex-ui.test.ts"],
					wait: true,
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane spawn "tests" [split-right] @gpu-box · bun test tests/rex-ui.test.ts (wait)']);

		expect(
			renderRexPaneCall(
				{
					action: "worker",
					label: "reviewer",
					mode: "interactive",
					placement: "tab",
					host: "dev-vm",
					wait: true,
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane worker "reviewer" (interactive) [tab] @dev-vm (wait)']);

		expect(
			renderRexPaneCall(
				{
					action: "worker",
					label: "fixer",
					mode: "print",
					placement: "split-right",
					worktree: true,
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane worker "fixer" (print) [split-right] wt']);

		expect(
			renderRexPaneCall(
				{
					action: "worker",
					label: "auth",
					worktree: "fix\u001b[31m-auth\u202e\n",
					wait: true,
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane worker "auth" wt:fix -auth (wait)']);

		expect(
			renderRexPaneCall(
				{
					action: "worker",
					label: "clean",
					worktree: "   \u001b[0m",
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane worker "clean"']);

		expect(
			renderRexPaneCall(
				{
					action: "worker",
					label: "no-wt",
					worktree: false,
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane worker "no-wt"']);

		expect(
			renderRexPaneCall(
				{
					action: "handoff",
					label: "auth",
					command: ["gh", "auth", "login"],
				},
				undefined,
			)?.render(200),
		).toEqual(['rex_pane handoff "auth" [float] · gh auth login']);
	});

	test("formats wait calls for single target, fan-in targets, and wait conditions", () => {
		expect(
			renderRexPaneCall({ action: "wait", target: "abc123", port: 3000 }, undefined)?.render(200),
		).toEqual(["rex_pane wait abc123 (port 3000)"]);
		expect(
			renderRexPaneCall(
				{ action: "wait", targets: ["api", "web"], pattern: "READY", host: "gpu-box" },
				undefined,
			)?.render(200),
		).toEqual(['rex_pane wait [api, web] @gpu-box (pattern "READY")']);
		expect(
			renderRexPaneCall({ action: "wait", target: "worker1", waitFor: "status" }, undefined)?.render(200),
		).toEqual(["rex_pane wait worker1 (status)"]);
		expect(
			renderRexPaneCall({ action: "wait", target: "job1", waitFor: "exit" }, undefined)?.render(200),
		).toEqual(["rex_pane wait job1 (exit)"]);
	});

	test("formats read, send, inspect, reset, clipboard, close, layout, agents, and list", () => {
		expect(
			renderRexPaneCall(
				{ action: "read", target: "abc123", sinceLastRead: true, lines: 40 },
				undefined,
			)?.render(200),
		).toEqual(["rex_pane read abc123 (sinceLastRead, 40 lines)"]);
		expect(
			renderRexPaneCall({ action: "read", target: "abc123", lines: 1 }, undefined)?.render(200),
		).toEqual(["rex_pane read abc123 (1 line)"]);
		expect(
			renderRexPaneCall(
				{ action: "send", target: "abc123", text: "ls", keys: ["Enter"] },
				undefined,
			)?.render(200),
		).toEqual(["rex_pane send abc123 (text, 1 key)"]);
		expect(
			renderRexPaneCall({ action: "send", target: "abc123", keys: ["C-c", "Enter"] }, undefined)?.render(200),
		).toEqual(["rex_pane send abc123 (2 keys)"]);
		expect(
			renderRexPaneCall({ action: "clipboard", target: "abc123", clipboardId: 3 }, undefined)?.render(200),
		).toEqual(["rex_pane clipboard abc123 (id 3)"]);
		expect(
			renderRexPaneCall({ action: "inspect", target: "abc123", host: "box" }, undefined)?.render(200),
		).toEqual(["rex_pane inspect abc123 @box"]);
		expect(
			renderRexPaneCall({ action: "reset", target: "abc123" }, undefined)?.render(200),
		).toEqual(["rex_pane reset abc123"]);
		expect(
			renderRexPaneCall({ action: "close", target: "abc123" }, undefined)?.render(200),
		).toEqual(["rex_pane close abc123"]);
		expect(
			renderRexPaneCall({ action: "layout", op: "dock", target: "abc123", anchor: "self" }, undefined)?.render(200),
		).toEqual(["rex_pane layout dock abc123 -> self"]);
		expect(
			renderRexPaneCall(
				{ action: "agents", scope: "server", state: "blocked", host: "gpu-box" },
				undefined,
			)?.render(200),
		).toEqual(["rex_pane agents server blocked @gpu-box"]);
		expect(
			renderRexPaneCall({ action: "list", host: "gpu-box" }, undefined)?.render(200),
		).toEqual(["rex_pane list @gpu-box"]);
	});

	test("paints action header in accent and details in dim, clips width, and sanitizes control chars", () => {
		const [themed] =
			renderRexPaneCall(
				{ action: "spawn", label: "ev\u001b[31mil\u202e\nlab", command: ["echo", "\u0007hi"] },
				undefined,
				markerTheme,
			)?.render(200) ?? [];
		expect(themed).toBe('<accent>rex_pane spawn</accent><dim> "ev il lab" · echo hi</dim>');

		const comp = renderRexPaneCall(
			{ action: "spawn", label: "long-label", command: ["very-long-command-arg"] },
			undefined,
			markerTheme,
		);
		for (const width of [1, 8, 16, 28]) {
			const [line] = comp?.render(width) ?? [];
			expect(Array.from(stripThemeTags(line)).length).toBeLessThanOrEqual(width);
		}
		expect(stripThemeTags(comp?.render(10)?.[0] ?? "")).toBe("rex_pane …");
		expect(comp?.render(10)?.[0]).toBe("<accent>rex_pane …</accent>");
		expect(comp?.render(Number.NaN)).toHaveLength(1);
	});
});

describe("renderRexPaneResult", () => {
	test("renders partial and progress updates as a single clipped accent line", () => {
		const partial = renderRexPaneResult(
			{ content: [{ type: "text", text: "Waiting\u001b[31m for\nready\u202e" }] },
			{ isPartial: true, spinnerFrame: 2 },
			markerTheme,
		);
		expect(partial?.render(80)).toEqual(["<accent>Waiting for ready</accent>"]);
		expect(stripThemeTags(partial?.render(10)?.[0] ?? "")).toBe("Waiting f…");

		const progress = renderRexPaneResult(
			{ content: [{ type: "text", text: "" }], details: { progress: true } },
			{ expanded: true },
			markerTheme,
			{ action: "wait" },
		);
		expect(progress?.render(80)).toEqual(["<accent>rex_pane wait</accent>"]);
	});

	test("collapsed card shows status glyph, headline, optional expand hint, and trims blank outer lines", () => {
		const single: ToolResultLike = {
			content: [{ type: "text", text: "\r\n  Spawned pane [abc123]\r\n\r\n" }],
		};
		expect(renderRexPaneResult(single, { expanded: false }, markerTheme)?.render(200)).toEqual([
			"<success>✓ Spawned pane [abc123]</success>",
		]);

		const multi: ToolResultLike = {
			content: [{ type: "text", text: "Output:\nline 1\nline 2\nline 3\n" }],
		};
		expect(renderRexPaneResult(multi, undefined, markerTheme)?.render(200)).toEqual([
			"<success>✓ Output:</success><dim> (expand for 3 lines)</dim>",
		]);

		const oneBody: ToolResultLike = {
			content: [{ type: "text", text: "Header\nonly body" }],
		};
		expect(renderRexPaneResult(oneBody, undefined, markerTheme)?.render(200)).toEqual([
			"<success>✓ Header</success><dim> (expand for 1 line)</dim>",
		]);

		const emptyWithArgs: ToolResultLike = { content: [{ type: "text", text: "  \n" }] };
		expect(renderRexPaneResult(emptyWithArgs, undefined, markerTheme, { action: "close" })?.render(200)).toEqual([
			"<success>✓ rex_pane close</success>",
		]);
		expect(renderRexPaneResult({ content: [] }, undefined, markerTheme)?.render(200)).toEqual([
			"<success>✓ done</success>",
		]);
	});

	test("distinguishes error, non-zero exit, clean exit, and warning outcomes", () => {
		expect(
			renderRexPaneResult(
				{ content: [{ type: "text", text: "boom" }], isError: true },
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<error>✗ boom</error>"]);
		expect(
			renderRexPaneResult(
				{ content: [{ type: "text", text: "failed" }], details: { outcome: "status_error" } },
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<error>✗ failed</error>"]);
		expect(
			renderRexPaneResult(
				{ content: [{ type: "text", text: "exited 2" }], details: { outcome: "exited", exitCode: 2 } },
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<error>✗ exited 2</error>"]);
		expect(
			renderRexPaneResult(
				{ content: [{ type: "text", text: "exited 0" }], details: { outcome: "exited", exitCode: 0 } },
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<success>✓ exited 0</success>"]);
		expect(
			renderRexPaneResult(
				{ content: [{ type: "text", text: "timed out" }], details: { outcome: "timed_out" } },
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<warning>⚠ timed out</warning>"]);
		expect(
			renderRexPaneResult(
				{ content: [{ type: "text", text: "waiting for input" }], details: { outcome: "status_blocked" } },
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<warning>⚠ waiting for input</warning>"]);
		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "aborted" }],
					isError: true,
					details: { outcome: "timed_out" },
				},
				undefined,
				markerTheme,
			)?.render(120),
		).toEqual(["<error>✗ aborted</error>"]);
	});

	test("expanded card indents body lines in toolOutput, caps at 60 lines, and shows truncation notice", () => {
		const body = Array.from({ length: 75 }, (_, i) => `row ${i + 1}`);
		const result: ToolResultLike = {
			content: [{ type: "text", text: ["Headline", ...body].join("\n") }],
		};
		const comp = renderRexPaneResult(result, { expanded: true }, markerTheme);
		const lines = comp?.render(120) ?? [];
		expect(lines).toHaveLength(62);
		expect(lines[0]).toBe("<success>✓ Headline</success>");
		expect(lines[1]).toBe("<toolOutput>  row 1</toolOutput>");
		expect(lines[60]).toBe("<toolOutput>  row 60</toolOutput>");
		expect(lines[61]).toBe("<dim>  … (+15 more lines)</dim>");

		comp?.invalidate();
		expect(comp?.render(120)).toEqual(lines);
	});

	test("clips lines to width and strips ANSI, control, and format characters", () => {
		const result: ToolResultLike = {
			content: [
				{
					type: "text",
					text: "Head\u001b[31m line\u0007\u202e\r\nbody \u001b]0;t\u0007line\u200b very long output here",
				},
			],
		};
		for (const expanded of [false, true]) {
			const lines = renderRexPaneResult(result, { expanded }, markerTheme)?.render(18) ?? [];
			for (const line of lines) {
				const plain = stripThemeTags(line);
				expect(Array.from(plain).length).toBeLessThanOrEqual(18);
				expect(plain).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u202e]/);
				expect(plain).not.toContain("\u001b");
			}
		}
	});

	test("includes sanitized wt:<branch> badge in collapsed and expanded summaries when details.worktree.branch is present", () => {
		const workerResult: ToolResultLike = {
			content: [
				{
					type: "text",
					text: 'Started worker "auth" [abc123] (interactive)\nworktree: /tmp/wt/auth (branch omp-rex/auth)',
				},
			],
			details: {
				worktree: {
					branch: "omp-rex/\x1b[31mauth\u202e\n",
					path: "/tmp/wt/auth",
				},
			},
		};

		expect(renderRexPaneResult(workerResult, { expanded: false }, markerTheme)?.render(200)).toEqual([
			'<success>✓ Started worker "auth" [abc123] (interactive) · wt:omp-rex/ auth</success><dim> (expand for 1 line)</dim>',
		]);
		expect(renderRexPaneResult(workerResult, { expanded: true }, markerTheme)?.render(200)).toEqual([
			'<success>✓ Started worker "auth" [abc123] (interactive) · wt:omp-rex/ auth</success>',
			'<toolOutput>  worktree: /tmp/wt/auth (branch omp-rex/auth)</toolOutput>',
		]);

		// Ignores null/blank/non-string branches and non-record details.worktree
		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "Started worker" }],
					details: { worktree: { branch: null } },
				},
				{ expanded: false },
				markerTheme,
			)?.render(200),
		).toEqual(["<success>✓ Started worker</success>"]);
		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "Started worker" }],
					details: { worktree: "omp-rex/ignored" },
				},
				{ expanded: false },
				markerTheme,
			)?.render(200),
		).toEqual(["<success>✓ Started worker</success>"]);
		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "Started worker" }],
					details: { worktree: { branch: "   \x1b[0m" } },
				},
				{ expanded: false },
				markerTheme,
			)?.render(200),
		).toEqual(["<success>✓ Started worker</success>"]);
		// Does not attach rex_pane worktree badge to rex_remote results
		expect(
			renderRexRemoteResult(
				{
					content: [{ type: "text", text: "Remote ok" }],
					details: { worktree: { branch: "omp-rex/auth" } },
				},
				{ expanded: false },
				markerTheme,
			)?.render(200),
		).toEqual(["<success>✓ Remote ok</success>"]);
	});
});

describe("renderRexRemoteCall", () => {
	test("returns undefined for non-object or missing action", () => {
		expect(renderRexRemoteCall(undefined, undefined)).toBeUndefined();
		expect(renderRexRemoteCall({ action: "" }, undefined)).toBeUndefined();
	});

	test("formats hosts, open, forward, and cp actions", () => {
		expect(renderRexRemoteCall({ action: "hosts", check: true }, undefined)?.render(200)).toEqual([
			"rex_remote hosts --check",
		]);
		expect(
			renderRexRemoteCall({ action: "open", url: "https://localhost:3000", host: "gpu-box" }, undefined)?.render(200),
		).toEqual(["rex_remote open https://localhost:3000 @gpu-box"]);
		expect(
			renderRexRemoteCall({ action: "open", path: "/var/log/app.log", host: "gpu-box" }, undefined)?.render(200),
		).toEqual(["rex_remote open /var/log/app.log @gpu-box"]);
		expect(
			renderRexRemoteCall({ action: "open", target: "api", port: 8080, host: "gpu-box" }, undefined)?.render(200),
		).toEqual(["rex_remote open api:8080 @gpu-box"]);
		expect(
			renderRexRemoteCall(
				{
					action: "forward",
					op: "start",
					host: "gpu-box",
					local: ["3000:localhost:3000", "8080:localhost:8080"],
					remote: "9000:localhost:9000",
				},
				undefined,
			)?.render(200),
		).toEqual(["rex_remote forward start @gpu-box -L 3000:localhost:3000,8080:localhost:8080 -R 9000:localhost:9000"]);
		expect(
			renderRexRemoteCall(
				{ action: "forward", op: "close", host: "gpu-box", forwardId: "fwd-1", all: true, orphaned: true },
				undefined,
			)?.render(200),
		).toEqual(["rex_remote forward close @gpu-box fwd-1 --all --orphaned"]);
		expect(
			renderRexRemoteCall(
				{
					action: "cp",
					direction: "to-host",
					host: "gpu-box",
					recursive: true,
					source: "./dist",
					destination: "/srv/dist",
				},
				undefined,
			)?.render(200),
		).toEqual(["rex_remote cp to-host @gpu-box -r ./dist -> /srv/dist"]);
	});

	test("paints action in accent and detail in dim, clips width, and sanitizes control chars", () => {
		const [line] =
			renderRexRemoteCall(
				{ action: "cp", direction: "from-host", host: "box\u001b[31m", source: "a\nb", destination: "c\u202ed" },
				undefined,
				markerTheme,
			)?.render(200) ?? [];
		expect(line).toBe("<accent>rex_remote cp</accent><dim> from-host @box a b -> cd</dim>");
		const [clipped] =
			renderRexRemoteCall({ action: "hosts", check: true }, undefined, markerTheme)?.render(12) ?? [];
		expect(stripThemeTags(clipped)).toBe("rex_remote …");
	});
});

describe("renderRexPaneResult fan-in and status_idle outcomes", () => {
	test("renders error/warning badges for fan-in failures, timeouts, and status_idle", () => {
		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "Waited on 2 panes: 1 failed, 1 settled." }],
					details: { failedCount: 1, timedOut: false, results: [{ outcome: "exited", exitCode: 1 }] },
				},
				{ expanded: false },
				markerTheme,
			)?.render(120),
		).toEqual(["<error>✗ Waited on 2 panes: 1 failed, 1 settled.</error>"]);

		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "Waited on 2 panes: 2 timed out." }],
					details: { failedCount: 0, timedOut: true, timedOutCount: 2, results: [{ outcome: "timed_out" }] },
				},
				{ expanded: false },
				markerTheme,
			)?.render(120),
		).toEqual(["<warning>⚠ Waited on 2 panes: 2 timed out.</warning>"]);

		expect(
			renderRexPaneResult(
				{
					content: [{ type: "text", text: "Pane worker [abc123] became idle without reporting done." }],
					details: { outcome: "status_idle" },
				},
				{ expanded: false },
				markerTheme,
			)?.render(120),
		).toEqual(["<warning>⚠ Pane worker [abc123] became idle without reporting done.</warning>"]);
	});
});

describe("renderRexRemoteResult", () => {
	test("renders partial, collapsed success/error, and expanded results", () => {
		expect(
			renderRexRemoteResult(
				{ content: [{ type: "text", text: "Checking hosts..." }] },
				{ isPartial: true },
				markerTheme,
			)?.render(80),
		).toEqual(["<accent>Checking hosts...</accent>"]);

		expect(
			renderRexRemoteResult(
				{ content: [{ type: "text", text: "Copied 3 files\n./a -> /b\n./c -> /d" }] },
				{ expanded: false },
				markerTheme,
			)?.render(120),
		).toEqual(["<success>✓ Copied 3 files</success><dim> (expand for 2 lines)</dim>"]);

		expect(
			renderRexRemoteResult(
				{ content: [{ type: "text", text: "ssh unreachable" }], isError: true },
				{ expanded: false },
				markerTheme,
			)?.render(120),
		).toEqual(["<error>✗ ssh unreachable</error>"]);

		const lines =
			renderRexRemoteResult(
				{ content: [{ type: "text", text: "Hosts:\nalpha (ok)\nbeta (ok)" }] },
				{ expanded: true },
				markerTheme,
			)?.render(120) ?? [];
		expect(lines).toEqual([
			"<success>✓ Hosts:</success>",
			"<toolOutput>  alpha (ok)</toolOutput>",
			"<toolOutput>  beta (ok)</toolOutput>",
		]);

		// Expanded output preserves leading indentation and consecutive spaces while stripping ANSI/controls
		const indented =
			renderRexPaneResult(
				{
					content: [
						{
							type: "text",
							text: "Header\n  function f() {\n    const x   = \x1b[32m1\x1b[0m;\n  }",
						},
					],
				},
				{ expanded: true },
				markerTheme,
			)?.render(120) ?? [];
		expect(indented).toEqual([
			"<success>✓ Header</success>",
			"<toolOutput>    function f() {</toolOutput>",
			"<toolOutput>      const x   = 1;</toolOutput>",
			"<toolOutput>    }</toolOutput>",
		]);
	});
});

describe("renderRexPaneWidget", () => {
	test("respects off, auto, and always visibility modes", () => {
		const sample = [pane("block:a1")];
		expect(
			renderRexPaneWidget(sample, "running", {
				mode: "off",
				ambient: { otherBlocked: 2, otherErrored: 1 },
			}),
		).toBeUndefined();

		expect(
			renderRexPaneWidget([], "reconnecting", {
				mode: "auto",
				ambient: { otherBlocked: 0, otherErrored: 0 },
			}),
		).toBeUndefined();

		const alwaysEmpty = renderRexPaneWidget([], "idle", { mode: "always" }, markerTheme);
		expect(alwaysEmpty?.render(80)).toEqual(["<dim>Rex panes: none tracked (/rex watch)</dim>"]);
		expect(stripThemeTags(alwaysEmpty?.render(20)?.[0] ?? "")).toBe("Rex panes: none tra…");

		const autoAmbient = renderRexPaneWidget(
			[],
			"running",
			{ mode: "auto", ambient: { otherBlocked: 2, otherErrored: 0 } },
			markerTheme,
		);
		expect(autoAmbient?.render(120)).toEqual([
			"<accent>Rex panes</accent><warning> · 2 other blocked!</warning>",
			"<dim>/rex peek <pane></dim>",
		]);

		const alwaysErrorAmbient = renderRexPaneWidget(
			[],
			"reconnecting",
			{ mode: "always", ambient: { otherBlocked: 0, otherErrored: 1 } },
			markerTheme,
		);
		expect(alwaysErrorAmbient?.render(120)).toEqual([
			"<accent>Rex panes</accent><warning> (reconnecting)</warning><error> · 1 other error</error>",
			"<dim>/rex peek <pane></dim>",
		]);
	});

	test("sorts by urgency with stable ties and caps at MAX_WIDGET_PANES with overflow hint", () => {
		expect(MAX_WIDGET_PANES).toBe(5);
		const entries = [
			pane("block:calm-1", { label: "calm-1" }),
			withStatus("block:work-1", "working", { label: "work-1" }),
			pane("block:err-1", { label: "err-1", state: "exited", lastExit: { exitCode: 2, at: 1 } }),
			withStatus("block:calm-2", "done", { label: "calm-2" }),
			withStatus("block:blk-1", "blocked", { label: "blk-1", programStatus: { state: "blocked", kind: "permission" } }),
			withStatus("block:work-2", "working", { label: "work-2" }),
			withStatus("block:err-2", "error", { label: "err-2" }),
		];

		const widget = renderRexPaneWidget(
			entries,
			"running",
			{
				mode: "auto",
				shortcuts: { focus: "ctrl+alt+r", blocked: "ctrl+alt+b", widget: "ctrl+alt+w" },
			},
			markerTheme,
		);
		const lines = widget?.render(200) ?? [];
		expect(lines).toHaveLength(7);
		expect(lines[0]).toBe("<accent>Rex panes (7)</accent>");
		expect(lines.slice(1, 6).map(stripThemeTags)).toEqual([
			"  ! blk-1 [blk-1] · blocked(permission)",
			"  ✗ err-1 [err-1] · exited(2)",
			"  ✗ err-2 [err-2] · error",
			"  ● work-1 [work-1] · working",
			"  ● work-2 [work-2] · working",
		]);
		expect(lines[6]).toBe(
			"<dim>… +2 more · ctrl+alt+r focus · /rex peek <pane> · ctrl+alt+w hide</dim>",
		);
	});

	test("renders glyphs, colors, tags, up to 3 ports, and respects disabled shortcuts", () => {
		const entries = [
			withStatus("block:b1", "blocked", {
				label: "agent",
				role: "owned",
				workerMode: "interactive",
				host: "gpu-box",
				programStatus: { state: "blocked", kind: "input", title: "Need input" },
			}),
			pane("block:e1", {
				label: "ci",
				role: "watched",
				progress: { state: "error" },
			}),
			pane("block:p1", {
				label: "dev",
				progress: { state: "set", progress: 65 },
				ports: [
					{ address: "127.0.0.1", port: 3000, protocol: "tcp" },
					{ address: "127.0.0.1", port: 5173, protocol: "tcp" },
					{ address: "127.0.0.1", port: 8080, protocol: "tcp" },
					{ address: "127.0.0.1", port: 9222, protocol: "tcp" },
				],
			}),
			pane("block:p2", {
				label: "indet",
				progress: { state: "indeterminate" },
			}),
			pane("block:c1", {
				label: "shell",
				foreground: { pid: 10, name: "zsh" },
			}),
		];

		const widget = renderRexPaneWidget(
			entries,
			"reconnecting",
			{
				mode: "auto",
				ambient: { otherBlocked: 0, otherErrored: 2 },
				shortcuts: { focus: false, blocked: "ctrl+alt+b", widget: "ctrl+alt+w" },
			},
			markerTheme,
		);
		const lines = widget?.render(200) ?? [];
		expect(lines).toEqual([
			"<accent>Rex panes (5)</accent><warning> (reconnecting)</warning><error> · 2 other errors</error>",
			"<warning>  ! agent [b1] worker @gpu-box</warning><dim> · blocked(input): Need input</dim>",
			"<error>  ✗ ci [e1] watched</error><dim> · running (error)</dim>",
			"<accent>  ● dev [p1]</accent><dim> · running (65%) · ports: 3000,5173,8080</dim>",
			"<accent>  ● indet [p2]</accent><dim> · running (busy)</dim>",
			"<dim>  ○ shell [c1] · running: zsh</dim>",
			"<dim>/rex peek <pane> · ctrl+alt+w hide</dim>",
		]);
	});

	test("sanitizes untrusted pane strings and clips every line to width", () => {
		const evil = withStatus("block:evil123", "blocked", {
			label: "bad\u001b[31m\n\rname\u202e",
			host: "h\u0007ost\u001b]0;x\u0007",
			programStatus: { state: "blocked", title: "hi\u0000\u200bthere" },
		});
		const widget = renderRexPaneWidget(
			[evil],
			"reconnecting",
			{ mode: "always", ambient: { otherBlocked: 1, otherErrored: 0 } },
			markerTheme,
		);
		for (const width of [1, 10, 20, 40, 80]) {
			const lines = widget?.render(width) ?? [];
			for (const line of lines) {
				const plain = stripThemeTags(line);
				expect(Array.from(plain).length).toBeLessThanOrEqual(width);
				expect(plain).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b\u202e]/);
				expect(plain).not.toContain("\u001b");
			}
		}
	});
});

describe("createPeekOverlay", () => {
	function makeHost(rows = 28, columns = 80): RexUiHostLike & { renderCount: number; rows: number } {
		return {
			renderCount: 0,
			rows,
			requestRender() {
				this.renderCount++;
			},
			size() {
				return { columns, rows: this.rows };
			},
		};
	}

	function makeLines(count: number): string[] {
		return Array.from({ length: count }, (_, i) => `line ${i + 1}`);
	}

	test("renders empty state, omits refresh hint when onRefresh is absent, and sanitizes untrusted text", () => {
		const host = makeHost(28);
		const results: PeekOverlayResult[] = [];
		const overlay = createPeekOverlay({
			title: "ev\u001b[31mil\npane\u202e",
			subtitle: "sub\u0007title",
			initialLines: [],
			host,
			theme: markerTheme,
			done: (r) => results.push(r),
		});

		const lines = overlay.render(80);
		expect(lines).toHaveLength(3);
		expect(stripThemeTags(lines[0]).startsWith("ev il pane · sub title")).toBe(true);
		expect(stripThemeTags(lines[0]).endsWith("empty")).toBe(true);
		expect(Array.from(stripThemeTags(lines[0])).length).toBe(80);
		expect(lines[1]).toBe("<dim>(no output)</dim>");
		expect(lines[2]).toBe("<dim>j/k ↑/↓ scroll · u/d page · g/G top/end · f focus · q/Esc close</dim>");

		const indented = createPeekOverlay({
			title: "code",
			initialLines: ["  if (x) {", "    const a   = \u001b[32m1\u001b[0m;\u202e\u0007", "  }"],
			truncated: true,
			host,
			theme: markerTheme,
			done: () => {},
		});
		const codeLines = indented.render(80);
		expect(stripThemeTags(codeLines[0])).toContain("lines 1-3 of 3 (truncated)");
		expect(codeLines.slice(1, 4)).toEqual([
			"<toolOutput>  if (x) {</toolOutput>",
			"<toolOutput>    const a   = 1;</toolOutput>",
			"<toolOutput>  }</toolOutput>",
		]);
	});

	test("computes viewport height from host rows with clamping and non-finite fallback", () => {
		expect(DEFAULT_PEEK_VIEWPORT_ROWS).toBe(20);
		const makeCountCheck = (rows: number) => {
			const overlay = createPeekOverlay({
				title: "t",
				initialLines: makeLines(50),
				host: makeHost(rows),
				done: () => {},
			});
			// header + viewport body lines + footer
			return overlay.render(80).length - 2;
		};
		expect(makeCountCheck(10)).toBe(6);
		expect(makeCountCheck(18)).toBe(10);
		expect(makeCountCheck(60)).toBe(30);
		expect(makeCountCheck(Number.NaN)).toBe(DEFAULT_PEEK_VIEWPORT_ROWS);
		expect(makeCountCheck(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PEEK_VIEWPORT_ROWS);
	});

	test("starts at tail and handles all scroll keys with requestRender only on change", () => {
		const host = makeHost(18); // viewport = 10
		const overlay = createPeekOverlay({
			title: "logs",
			initialLines: makeLines(30),
			host,
			done: () => {},
		});

		const header = () => overlay.render(80)[0];
		expect(header()).toContain("lines 21-30 of 30");

		// Already at bottom: j / Down should not re-render
		overlay.handleInput("j");
		overlay.handleInput("\x1b[B");
		expect(host.renderCount).toBe(0);

		overlay.handleInput("k");
		expect(host.renderCount).toBe(1);
		expect(header()).toContain("lines 20-29 of 30");

		overlay.handleInput("\x1b[A");
		expect(host.renderCount).toBe(2);
		expect(header()).toContain("lines 19-28 of 30");

		overlay.handleInput("j");
		expect(header()).toContain("lines 20-29 of 30");
		overlay.handleInput("\x1b[B");
		expect(header()).toContain("lines 21-30 of 30");

		// Page up/down (floor(10 / 2) = 5)
		overlay.handleInput("u");
		expect(header()).toContain("lines 16-25 of 30");
		overlay.handleInput("\x1b[5~");
		expect(header()).toContain("lines 11-20 of 30");
		overlay.handleInput("d");
		expect(header()).toContain("lines 16-25 of 30");
		overlay.handleInput("\x1b[6~");
		expect(header()).toContain("lines 21-30 of 30");

		// Top / bottom jumps
		overlay.handleInput("g");
		expect(header()).toContain("lines 1-10 of 30");
		const rendersAtTop = host.renderCount;
		overlay.handleInput("k");
		expect(host.renderCount).toBe(rendersAtTop);

		overlay.handleInput("G");
		expect(header()).toContain("lines 21-30 of 30");
	});

	test("clips header, error, body, and footer cleanly to narrow widths", () => {
		const host = makeHost(14);
		const overlay = createPeekOverlay({
			title: "very-long-pane-title",
			subtitle: "remote-host-name",
			initialLines: ["abcdefghijklmnopqrstuvwxyz0123456789"],
			host,
			theme: markerTheme,
			done: () => {},
		});
		for (const width of [8, 20, 40]) {
			for (const line of overlay.render(width)) {
				expect(Array.from(stripThemeTags(line)).length).toBeLessThanOrEqual(width);
			}
		}
	});

	test("supports single-flight r refresh, stick-to-bottom, scroll preservation, and error banners", async () => {
		const host = makeHost(18); // viewport = 10
		let calls = 0;
		let resolveNext: ((value: PeekRefreshResult) => void) | undefined;
		const overlay = createPeekOverlay({
			title: "worker",
			initialLines: makeLines(20),
			onRefresh: () => {
				calls++;
				return new Promise((resolve) => {
					resolveNext = resolve;
				});
			},
			host,
			theme: markerTheme,
			done: () => {},
		});

		expect(overlay.render(100)[overlay.render(100).length - 1]).toContain("r refresh · f focus");
		expect(stripThemeTags(overlay.render(100)[0])).toContain("lines 11-20 of 20");

		// Trigger single-flight refresh while pinned to bottom
		overlay.handleInput("r");
		overlay.handleInput("r");
		expect(calls).toBe(1);
		expect(host.renderCount).toBe(1);
		expect(stripThemeTags(overlay.render(100)[0])).toContain("refreshing…");

		resolveNext!({ ok: true, lines: makeLines(25), truncated: true });
		await Promise.resolve();
		await Promise.resolve();
		expect(host.renderCount).toBe(2);
		expect(stripThemeTags(overlay.render(100)[0])).toContain("lines 16-25 of 25 (truncated)");
		expect(stripThemeTags(overlay.render(100)[0])).not.toContain("refreshing…");

		// Scroll up so user is no longer pinned to bottom; refresh preserves offset
		overlay.handleInput("g");
		expect(stripThemeTags(overlay.render(100)[0])).toContain("lines 1-10 of 25");
		overlay.handleInput("r");
		resolveNext!({ ok: true, lines: makeLines(35), truncated: false });
		await Promise.resolve();
		await Promise.resolve();
		expect(stripThemeTags(overlay.render(100)[0])).toContain("lines 1-10 of 35");
		expect(stripThemeTags(overlay.render(100)[0])).not.toContain("(truncated)");

		// Error result shows sanitized error banner; subsequent success clears it
		overlay.handleInput("r");
		resolveNext!({ ok: false, error: "pane \u001b[31mclosed\u001b[0m\nnow" });
		await Promise.resolve();
		await Promise.resolve();
		const withErr = overlay.render(100);
		expect(withErr[1]).toBe("<error>pane closed now</error>");

		overlay.handleInput("r");
		resolveNext!({ ok: true, lines: ["recovered"] });
		await Promise.resolve();
		await Promise.resolve();
		const clearedErr = overlay.render(100);
		expect(clearedErr[1]).toBe("<toolOutput>recovered</toolOutput>");

		// Rejected promise also turns into sanitized error banner
		const rejectingOverlay = createPeekOverlay({
			title: "worker",
			initialLines: ["ok"],
			onRefresh: async () => {
				throw new Error("boom\u0007\u202e!");
			},
			host: makeHost(18),
			theme: markerTheme,
			done: () => {},
		});
		rejectingOverlay.handleInput("r");
		await Promise.resolve();
		await Promise.resolve();
		expect(rejectingOverlay.render(100)[1]).toBe("<error>boom !</error>");
	});

	test("f, q, Esc, Ctrl+C close once and abort in-flight refresh; dispose suppresses future callbacks", async () => {
		for (const [key, expected] of [
			["f", { action: "focus" }],
			["q", { action: "close" }],
			["\x1b", { action: "close" }],
			["\x03", { action: "close" }],
		] as const) {
			const host = makeHost(18);
			const results: PeekOverlayResult[] = [];
			let aborted = false;
			let resolveRefresh: ((value: PeekRefreshResult) => void) | undefined;
			const overlay = createPeekOverlay({
				title: "pane",
				initialLines: ["hello"],
				onRefresh: (signal) => {
					signal.addEventListener("abort", () => {
						aborted = true;
					});
					return new Promise((resolve) => {
						resolveRefresh = resolve;
					});
				},
				host,
				done: (r) => results.push(r),
			});

			overlay.handleInput("r");
			overlay.handleInput(key);
			expect(aborted).toBe(true);
			expect(results).toEqual([expected]);

			// Subsequent inputs and delayed resolution are ignored
			const rendersAfterClose = host.renderCount;
			overlay.handleInput("q");
			overlay.handleInput("j");
			overlay.dispose();
			resolveRefresh!({ ok: true, lines: ["late"] });
			await Promise.resolve();
			await Promise.resolve();
			expect(results).toEqual([expected]);
			expect(host.renderCount).toBe(rendersAfterClose);
		}

		// dispose() while refresh is in flight aborts signal and suppresses render/done
		const host = makeHost(18);
		const results: PeekOverlayResult[] = [];
		let aborted = false;
		let rejectRefresh: ((err: unknown) => void) | undefined;
		const overlay = createPeekOverlay({
			title: "pane",
			initialLines: ["hello"],
			onRefresh: (signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise((_, reject) => {
					rejectRefresh = reject;
				});
			},
			host,
			done: (r) => results.push(r),
		});
		overlay.handleInput("r");
		const rendersBeforeDispose = host.renderCount;
		overlay.dispose();
		expect(aborted).toBe(true);
		rejectRefresh!(new Error("aborted"));
		await Promise.resolve();
		await Promise.resolve();
		overlay.handleInput("f");
		expect(host.renderCount).toBe(rendersBeforeDispose);
		expect(results).toEqual([]);
	});

	test("handles wide CJK/emoji/combining cell widths, progress-only widget ranking, control-only blockId fallback, Kitty/app-cursor keys, and short terminal heights", async () => {
		// M5: displayCellWidth and clipCells respect CJK (width 2), combining marks (width 0), emoji, and unpaired surrogates
		expect(displayCellWidth("中文")).toBe(4);
		expect(displayCellWidth("e\u0301")).toBe(1);
		expect(displayCellWidth("🚀")).toBe(2);
		expect(clipCells("中文测试", 5)).toBe("中文…");
		expect(displayCellWidth(clipCells("中文测试", 5))).toBeLessThanOrEqual(5);
		expect(clipCells("e\u0301x", 2)).toBe("e\u0301x");
		// Unpaired surrogate is stripped cleanly
		expect(clipCells("ok\uD800tail", 10)).toBe("oktail");

		// Real ANSI styling theme preserves visible cell width without clipping escape sequences
		const ansiTheme: RexUiTheme = { fg: (_color, text) => `\x1b[36m${text}\x1b[0m` };
		const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

		// H2: control-only blockId never leaks raw escape bytes into widget row
		const evilPane = pane("\x1b[31m\n\x07", { label: "\x1b[32m\u202e" });
		const evilWidget = renderRexPaneWidget([evilPane], "running", { mode: "auto" }, ansiTheme);
		expect(evilWidget).toBeDefined();
		const evilPlain = evilWidget!.render(40).map(stripAnsi).join("\n");
		expect(evilPlain).not.toContain("\x1b");
		expect(evilPlain).not.toContain("\x07");
		expect(evilPlain).not.toContain("\u202e");
		expect(evilPlain).toContain("[pane]");

		// L1: progress-only busy pane ranks ahead of 5 older idle panes
		const idles = Array.from({ length: 5 }, (_, i) => pane(`block:01a2-idl00${i}`, { label: `idle-${i}` }));
		const building = pane("block:01a2-bld001", {
			label: "compiler",
			progress: { state: "set", progress: 42 },
		});
		const rankedWidget = renderRexPaneWidget([...idles, building], "running", { mode: "auto" });
		const rankedLines = rankedWidget!.render(80);
		expect(rankedLines[1]).toContain("compiler");
		expect(rankedLines[1]).toContain("●");
		expect(rankedLines.join("\n")).toContain("+1 more");

		// M5: CJK title in peek header fits exact terminal cell width without pushing status off-screen
		const cjkHost: RexUiHostLike = { requestRender: () => {}, size: () => ({ columns: 50, rows: 16 }) };
		const cjkOverlay = createPeekOverlay({
			title: "中文服务名称",
			initialLines: ["hello"],
			host: cjkHost,
			theme: ansiTheme,
			done: () => {},
		});
		const cjkHeaderPlain = stripAnsi(cjkOverlay.render(50)[0]!);
		expect(displayCellWidth(cjkHeaderPlain)).toBeLessThanOrEqual(50);
		expect(cjkHeaderPlain).toContain("lines 1-1 of 1");

		// M6: Kitty CSI-u Esc/Ctrl+C/f, application-cursor arrows, and rejection of modified chords & bracketed paste
		const keyResults: PeekOverlayResult[] = [];
		const keyHost: RexUiHostLike = { requestRender: () => {}, size: () => ({ columns: 60, rows: 16 }) };
		const scrollLines = Array.from({ length: 30 }, (_, i) => `L${i + 1}`);
		const keyOverlay = createPeekOverlay({
			title: "keys",
			initialLines: scrollLines,
			host: keyHost,
			done: (r) => keyResults.push(r),
		});
		const beforeUp = keyOverlay.render(60)[0]!;
		// Application-cursor Up (\x1bOA) scrolls up
		keyOverlay.handleInput("\x1bOA");
		expect(keyOverlay.render(60)[0]!).not.toBe(beforeUp);
		// Application-cursor Down (\x1bOB) scrolls back down
		keyOverlay.handleInput("\x1bOB");
		expect(keyOverlay.render(60)[0]!).toBe(beforeUp);
		// Bracketed paste containing 'q' or 'f' is ignored
		keyOverlay.handleInput("\x1b[200~qf\x1b[201~");
		// Ctrl+F (\x1b[102;5u) and Kitty release event (\x1b[27;1:3u) are ignored
		keyOverlay.handleInput("\x1b[102;5u");
		keyOverlay.handleInput("\x1b[27;1:3u");
		expect(keyResults).toEqual([]);
		// Kitty Escape (\x1b[27u) closes overlay
		keyOverlay.handleInput("\x1b[27u");
		expect(keyResults).toEqual([{ action: "close" }]);

		// Kitty Ctrl+C (\x1b[99;5u) closes overlay
		const ctrlCResults: PeekOverlayResult[] = [];
		const ctrlCOverlay = createPeekOverlay({
			title: "keys",
			initialLines: ["a"],
			host: keyHost,
			done: (r) => ctrlCResults.push(r),
		});
		ctrlCOverlay.handleInput("\x1b[99;5u");
		expect(ctrlCResults).toEqual([{ action: "close" }]);

		// L3: Very short terminal (6 rows) keeps total rendered lines <= host rows, even with refresh error banner
		const shortHost: RexUiHostLike = { requestRender: () => {}, size: () => ({ columns: 80, rows: 6 }) };
		const shortOverlay = createPeekOverlay({
			title: "short",
			initialLines: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`),
			onRefresh: async () => ({ ok: false, error: "timeout" }),
			host: shortHost,
			done: () => {},
		});
		expect(shortOverlay.render(80).length).toBeLessThanOrEqual(6);
		shortOverlay.handleInput("r");
		await Promise.resolve();
		await Promise.resolve();
		const shortWithError = shortOverlay.render(80);
		expect(shortWithError.length).toBeLessThanOrEqual(6);
		expect(shortWithError.join("\n")).toContain("timeout");
		expect(shortWithError.at(-1)).toContain("close");

		// Round 2 L2: unclipped peek header strips unpaired UTF-16 surrogates
		const surrOverlay = createPeekOverlay({
			title: "pane\uD800ok",
			initialLines: ["x"],
			host: cjkHost,
			done: () => {},
		});
		const surrHeader = surrOverlay.render(80)[0]!;
		expect(surrHeader).toContain("paneok");
		expect(/[\uD800-\uDFFF]/.test(surrHeader)).toBe(false);

		// Round 2 L3: Kitty arrow and PageUp/PageDown sequences work with NumLock/CapsLock active and ignore releases
		const lockHost: RexUiHostLike = { requestRender: () => {}, size: () => ({ columns: 60, rows: 16 }) };
		const lockOverlay = createPeekOverlay({
			title: "lock",
			initialLines: scrollLines,
			host: lockHost,
			done: () => {},
		});
		const bottomHeader = lockOverlay.render(60)[0]!;
		// NumLock (128) -> rawMods = 129; CapsLock+NumLock (192) -> rawMods = 193
		lockOverlay.handleInput("\x1b[1;129A"); // Up + NumLock
		const afterNumLockUp = lockOverlay.render(60)[0]!;
		expect(afterNumLockUp).not.toBe(bottomHeader);
		lockOverlay.handleInput("\x1b[1;193:3B"); // Release Down + CapsLock+NumLock -> ignored
		expect(lockOverlay.render(60)[0]!).toBe(afterNumLockUp);
		lockOverlay.handleInput("\x1b[1;193B"); // Press Down + CapsLock+NumLock
		expect(lockOverlay.render(60)[0]!).toBe(bottomHeader);
		lockOverlay.handleInput("\x1b[5;129~"); // PageUp + NumLock
		expect(lockOverlay.render(60)[0]!).not.toBe(bottomHeader);
		lockOverlay.handleInput("\x1b[6;129~"); // PageDown + NumLock
		expect(lockOverlay.render(60)[0]!).toBe(bottomHeader);
		// Ctrl+Up (rawMods = 5) is ignored
		lockOverlay.handleInput("\x1b[1;5A");
		expect(lockOverlay.render(60)[0]!).toBe(bottomHeader);

		// Round 3 M1: picker labels sanitize malformed blockIds containing escape/control sequences
		const evilPickerItems = buildFocusPickerItems(
			[pane("\x1b[31m\n\x07", { label: "tracked-evil" })],
			[
				{
					blockId: "\x1b[32m\n\u202e",
					label: "sib-evil",
					creatorName: "com.superlogical.terminal",
					flavor: "shell",
					placement: "tiled",
				},
			],
		);
		for (const item of evilPickerItems) {
			expect(item.label).not.toContain("\x1b");
			expect(item.label).not.toContain("\n");
			expect(item.label).not.toContain("\x07");
			expect(item.label).not.toContain("\u202e");
			expect(item.label).toContain("[pane]");
		}

		// Round 3 L4: ultra-short terminals (1, 2, and 3 rows with error) never exceed host height
		for (const rows of [1, 2, 3]) {
			const tinyHost: RexUiHostLike = { requestRender: () => {}, size: () => ({ columns: 60, rows }) };
			const tinyOverlay = createPeekOverlay({
				title: "tiny",
				initialLines: ["l1", "l2", "l3"],
				onRefresh: async () => ({ ok: false, error: "err" }),
				host: tinyHost,
				done: () => {},
			});
			expect(tinyOverlay.render(60).length).toBeLessThanOrEqual(rows);
			tinyOverlay.handleInput("r");
			await Promise.resolve();
			await Promise.resolve();
			expect(tinyOverlay.render(60).length).toBeLessThanOrEqual(rows);
		}

		// Round 3 L5: Unicode supplementary kana (U+1B000) has display cell width 2
		expect(displayCellWidth("\u{1B000}\u{1B000}")).toBe(4);
		expect(clipCells("\u{1B000}\u{1B000}\u{1B000}", 5)).toBe("\u{1B000}\u{1B000}…");

		// Round 3 L6: Kitty CSI-u with empty shifted-key subfield (ESC[102::102;129u) triggers focus
		const emptySubfieldResults: PeekOverlayResult[] = [];
		const emptySubfieldOverlay = createPeekOverlay({
			title: "kitty-empty",
			initialLines: ["a"],
			host: lockHost,
			done: (r) => emptySubfieldResults.push(r),
		});
		emptySubfieldOverlay.handleInput("\x1b[102::102;129u");
		expect(emptySubfieldResults).toEqual([{ action: "focus" }]);
	});
});

describe("createAgentsOverlay", () => {
	function makeHost(rows = 24, columns = 100): RexUiHostLike & { renderCount: number; rows: number } {
		return {
			renderCount: 0,
			rows,
			requestRender() {
				this.renderCount++;
			},
			size() {
				return { columns, rows: this.rows };
			},
		};
	}

	test("renders empty state, warnings, urgency glyphs, relative ages, multi-session labels, and sanitizes untrusted text", () => {
		const host = makeHost(24);
		const emptyOverlay = createAgentsOverlay({
			title: "Rex \x1b[31magents\n\u202e",
			initialAgents: [],
			initialWarnings: ["warn \x1b[33mone\x1b[0m\nline", "warn two"],
			host,
			theme: markerTheme,
			done: () => {},
		});
		const emptyLines = emptyOverlay.render(100);
		expect(stripThemeTags(emptyLines[0]!)).toContain("Rex agents");
		expect(stripThemeTags(emptyLines[0]!)).toContain("0 agents");
		expect(emptyLines[1]).toBe("<warning>Warning: warn one line (+1 more)</warning>");
		expect(emptyLines[2]).toBe("<dim>No active agents found.</dim>");
		expect(emptyLines[3]).toBe("<dim>j/k ↑/↓ move · Enter/f focus · p peek · b blocked · q/Esc close</dim>");

		const now = Date.parse("2027-01-01T12:05:00.000Z");
		const singleSessionOverlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [
				agent(
					"block:blk001",
					"blocked",
					{
						app: "claude",
						kind: "permission",
						title: "Approve \x1b[31medit\x1b[0m\u202e",
						updatedAt: "2027-01-01T12:03:00.000Z",
					},
					{ label: "bad\u0007\nlabel" },
				),
				agent("block:err001", "error", { app: "codex", updatedAt: "2027-01-01T12:04:58.000Z" }),
				agent("block:wrk001", "working", { app: "omp", progress: 42 }),
				agent("block:idl001", "idle", { app: "zsh" }),
			],
			nowMs: () => now,
			host,
			theme: markerTheme,
			done: () => {},
		});
		const singleLines = singleSessionOverlay.render(120);
		expect(stripThemeTags(singleLines[0]!)).toContain("4 agents · 1 blocked · 1 error");
		expect(singleLines[1]).toBe(
			"<accent>▸ </accent><warning>! bad label [blk001]</warning><dim> · claude · blocked(permission) · 2m ago: Approve edit</dim>",
		);
		expect(singleLines[2]).toBe("<error>  ✗ err001 [err001]</error><dim> · codex · error · just now</dim>");
		expect(singleLines[3]).toBe("<accent>  ● wrk001 [wrk001]</accent><dim> · omp · working 42%</dim>");
		expect(singleLines[4]).toBe("<dim>  ○ idl001 [idl001] · zsh · idle</dim>");
		expect(singleLines[1]).not.toContain("session ");

		const multiSessionOverlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [
				agent("block:a1", "blocked", { app: "claude" }, { sessionId: "session:s1", sessionLabel: "work\x1b[32m" }),
				agent("block:a2", "working", { app: "omp" }, { sessionId: "session:s2", sessionLabel: "build" }),
			],
			host,
			done: () => {},
		});
		const multiLines = multiSessionOverlay.render(120);
		expect(multiLines[1]).toContain("session work");
		expect(multiLines[2]).toContain("session build");

		const evilIdOverlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [agent("\x1b[31m\n\x07", "idle", {}, { label: "\uD800\x1b[32m" })],
			host,
			done: () => {},
		});
		const evilRow = evilIdOverlay.render(80)[1]!;
		expect(evilRow).toContain("[pane]");
		expect(evilRow).not.toMatch(/[\x00-\u001f\u007f-\u009f\u202e\uD800-\uDFFF]/);
	});

	test("navigates and scrolls cleanly across j/k/arrows/u/d/PgUp/PgDn/g/G", () => {
		const host = makeHost(10, 100); // computePeekViewportRows(10, 2) = 6 body rows
		const entries = Array.from({ length: 15 }, (_, i) =>
			agent(`block:ag${String(i + 1).padStart(2, "0")}`, "working", { app: "omp" }, { label: `agent-${i + 1}` }),
		);
		const overlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: entries,
			host,
			done: () => {},
		});

		const rows = (): string[] => overlay.render(100).slice(1, -1);
		expect(rows()).toHaveLength(6);
		expect(rows()[0]).toStartWith("▸ ● agent-1 ");
		expect(rows()[5]).toStartWith("  ● agent-6 ");

		overlay.handleInput("j");
		overlay.handleInput("\x1b[B");
		overlay.handleInput("\x1bOB");
		expect(rows()[3]).toStartWith("▸ ● agent-4 ");

		// Scroll down past viewport bottom
		overlay.handleInput("d"); // +3 -> index 6 (agent-7)
		expect(rows()[5]).toStartWith("▸ ● agent-7 ");
		expect(rows()[0]).toStartWith("  ● agent-2 ");

		// Page down with Kitty/VT PgDn and jump to end with G
		overlay.handleInput("\x1b[6~"); // +3 -> index 9 (agent-10)
		expect(rows().some((r) => r.startsWith("▸ ● agent-10 "))).toBe(true);
		overlay.handleInput("G");
		expect(rows()[5]).toStartWith("▸ ● agent-15 ");
		expect(rows()[0]).toStartWith("  ● agent-10 ");

		// Page up and jump to top with g
		overlay.handleInput("u");
		overlay.handleInput("\x1b[5~");
		overlay.handleInput("k");
		overlay.handleInput("\x1b[A");
		overlay.handleInput("\x1bOA");
		overlay.handleInput("g");
		expect(rows()[0]).toStartWith("▸ ● agent-1 ");
	});

	test("toggles blocked-only filter with b, handles empty filtered selection, and supports focus/peek/close", () => {
		const host = makeHost(20, 100);
		const aWork = agent("block:w1", "working", { app: "omp" }, { label: "worker" });
		const aBlock = agent("block:b1", "blocked", { app: "claude" }, { label: "blocked-one" });
		const results: AgentsOverlayResult[] = [];

		const overlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [aWork, aBlock],
			host,
			done: (r) => results.push(r),
		});

		// Select blocked agent, toggle b -> preserves blocked agent selection
		overlay.handleInput("j");
		expect(overlay.render(100)[2]).toStartWith("▸ ! blocked-one");
		overlay.handleInput("b");
		const filteredLines = overlay.render(100);
		expect(filteredLines[0]).toContain("[blocked only]");
		expect(filteredLines).toHaveLength(3);
		expect(filteredLines[1]).toStartWith("▸ ! blocked-one");

		// Toggle b back -> still selects blocked-one
		overlay.handleInput("b");
		expect(overlay.render(100)[0]).not.toContain("[blocked only]");
		expect(overlay.render(100)[2]).toStartWith("▸ ! blocked-one");

		// Start with initialFilterBlocked when none are blocked -> Enter/f/p are no-ops
		const emptyFilterResults: AgentsOverlayResult[] = [];
		const emptyFilterOverlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [aWork],
			initialFilterBlocked: true,
			host,
			done: (r) => emptyFilterResults.push(r),
		});
		expect(emptyFilterOverlay.render(100)[1]).toBe("No blocked agents (press b to show all).");
		emptyFilterOverlay.handleInput("\r");
		emptyFilterOverlay.handleInput("f");
		emptyFilterOverlay.handleInput("p");
		expect(emptyFilterResults).toEqual([]);
		emptyFilterOverlay.handleInput("b");
		emptyFilterOverlay.handleInput("p");
		expect(emptyFilterResults).toEqual([{ action: "peek", agent: aWork }]);

		// Enter / f / p / q / Esc / Ctrl+C outcomes
		overlay.handleInput("g");
		overlay.handleInput("\r");
		expect(results).toEqual([{ action: "focus", agent: aWork }]);

		for (const [key, expected] of [
			["\n", { action: "focus", agent: aWork }],
			["\x1b[13u", { action: "focus", agent: aWork }],
			["f", { action: "focus", agent: aWork }],
			["p", { action: "peek", agent: aWork }],
			["q", { action: "close" }],
			["\x1b", { action: "close" }],
			["\x03", { action: "close" }],
		] as const) {
			const out: AgentsOverlayResult[] = [];
			const ov = createAgentsOverlay({
				title: "Agents",
				initialAgents: [aWork],
				host: makeHost(),
				done: (r) => out.push(r),
			});
			ov.handleInput(key);
			expect(out).toEqual([expected]);
		}
	});

	test("runs single-flight refresh preserving selection by (blockId, sessionId) and handles errors", async () => {
		const host = makeHost(20, 100);
		const a1 = agent("block:dup1", "working", { app: "omp" }, { sessionId: "session:s1", label: "one" });
		const a2 = agent("block:dup1", "blocked", { app: "claude" }, { sessionId: "session:s2", label: "two" });
		let calls = 0;
		let resolveNext: ((res: AgentsRefreshResult) => void) | undefined;

		const overlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [a1, a2],
			onRefresh: () => {
				calls++;
				return new Promise((resolve) => {
					resolveNext = resolve;
				});
			},
			host,
			theme: markerTheme,
			done: () => {},
		});

		// Select second agent (same blockId, different sessionId)
		overlay.handleInput("j");
		expect(stripThemeTags(overlay.render(100)[2]!)).toContain("two");

		// Single-flight guard
		overlay.handleInput("r");
		overlay.handleInput("r");
		expect(calls).toBe(1);
		expect(stripThemeTags(overlay.render(100)[0]!)).toContain("refreshing…");

		// Reordered list keeps (blockId, sessionId) selection on "two"
		const a2Updated = { ...a2, label: "two-reordered" };
		resolveNext!({ ok: true, agents: [a2Updated, a1], warnings: ["scan partial"] });
		await Promise.resolve();
		await Promise.resolve();
		const afterOk = overlay.render(100);
		expect(stripThemeTags(afterOk[0]!)).not.toContain("refreshing…");
		expect(afterOk[1]).toBe("<warning>Warning: scan partial</warning>");
		expect(stripThemeTags(afterOk[2]!)).toStartWith("▸ ! two-reordered");

		// Failed refresh renders sanitized error banner; subsequent ok clears it
		overlay.handleInput("r");
		resolveNext!({ ok: false, error: "daemon \x1b[31mdown\x1b[0m\nnow" });
		await Promise.resolve();
		await Promise.resolve();
		expect(overlay.render(100)[1]).toBe("<error>daemon down now</error>");

		overlay.handleInput("r");
		resolveNext!({ ok: true, agents: [a1] });
		await Promise.resolve();
		await Promise.resolve();
		expect(stripThemeTags(overlay.render(100)[1]!)).toStartWith("▸ ● one");

		// Rejected promise also turns into sanitized error banner
		const rejectOverlay = createAgentsOverlay({
			title: "Agents",
			initialAgents: [a1],
			onRefresh: async () => {
				throw new Error("boom\u0007\u202e!");
			},
			host: makeHost(),
			theme: markerTheme,
			done: () => {},
		});
		rejectOverlay.handleInput("r");
		await Promise.resolve();
		await Promise.resolve();
		expect(rejectOverlay.render(100)[1]).toBe("<error>boom !</error>");
	});

	test("handles Kitty CSI-u lock bits, bracketed paste rejection, CJK clipping, short terminals, and dispose", async () => {
		const lockHost = makeHost(16, 40);
		const a1 = agent("block:a1", "blocked", { app: "claude" }, { label: "中文代理名称" });
		const a2 = agent("block:a2", "working", { app: "omp" }, { label: "worker-2" });
		const results: AgentsOverlayResult[] = [];

		const ansiTheme: RexUiTheme = { fg: (_c, t) => `\x1b[36m${t}\x1b[0m` };
		const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

		const overlay = createAgentsOverlay({
			title: "中文雷达",
			initialAgents: [a1, a2],
			host: lockHost,
			theme: ansiTheme,
			done: (r) => results.push(r),
		});

		for (const width of [1, 10, 25, 40]) {
			for (const line of overlay.render(width)) {
				expect(displayCellWidth(stripAnsi(line))).toBeLessThanOrEqual(width);
			}
		}

		// Bracketed paste, release events, and modified chords are rejected
		overlay.handleInput("\x1b[200~fqpb\x1b[201~");
		overlay.handleInput("\x1b[112;1:3u");
		overlay.handleInput("\x1b[13;5u");
		overlay.handleInput("\x1b[98;5u");
		expect(results).toEqual([]);

		// Lock-bit masked Kitty CSI-u with empty shifted-key subfield works for p, b, Enter
		overlay.handleInput("\x1b[98::98;129u"); // b + NumLock
		expect(stripAnsi(overlay.render(40)[0]!)).toContain("[blocked only]");
		overlay.handleInput("\x1b[112::112;193u"); // p + CapsLock+NumLock
		expect(results).toEqual([{ action: "peek", agent: a1 }]);

		// Ultra-short 1-3 row terminals never exceed hostRows (even with warning/error)
		for (const rows of [1, 2, 3]) {
			const tinyHost = makeHost(rows, 50);
			const tiny = createAgentsOverlay({
				title: "Agents",
				initialAgents: [a1, a2],
				initialWarnings: ["short warning"],
				host: tinyHost,
				done: () => {},
			});
			expect(tiny.render(50).length).toBeLessThanOrEqual(rows);
			const tinyNoWarn = createAgentsOverlay({
				title: "Agents",
				initialAgents: [a1, a2],
				host: tinyHost,
				done: () => {},
			});
			expect(tinyNoWarn.render(50).length).toBeLessThanOrEqual(rows);
		}

		// dispose() aborts in-flight refresh and suppresses late callbacks
		const disposeHost = makeHost();
		const disposeResults: AgentsOverlayResult[] = [];
		let aborted = false;
		let rejectRefresh: ((err: unknown) => void) | undefined;
		const disposable = createAgentsOverlay({
			title: "Agents",
			initialAgents: [a1],
			onRefresh: (signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise((_, reject) => {
					rejectRefresh = reject;
				});
			},
			host: disposeHost,
			done: (r) => disposeResults.push(r),
		});
		disposable.handleInput("r");
		const rendersBefore = disposeHost.renderCount;
		disposable.dispose();
		disposable.dispose(); // idempotent
		expect(aborted).toBe(true);
		rejectRefresh!(new Error("aborted"));
		await Promise.resolve();
		await Promise.resolve();
		disposable.handleInput("f");
		expect(disposeHost.renderCount).toBe(rendersBefore);
		expect(disposeResults).toEqual([]);
	});
});

describe("createLayoutOverlay", () => {
	function makeHost(rows = 24, columns = 80): RexUiHostLike & { renderCount: number; rows: number } {
		return {
			renderCount: 0,
			rows,
			requestRender() {
				this.renderCount++;
			},
			size() {
				return { columns, rows: this.rows };
			},
		};
	}

	function makePreset(name: string, overrides: Partial<LayoutPreset> = {}): LayoutPreset {
		return {
			name,
			focus: true,
			layout: {
				kind: "pane",
				pane: { label: "main", cwd: "/work", shell: "login", keepOpen: true, wakeOnFail: false },
			},
			paneCount: 2,
			paneLabels: ["api", "web"],
			readyCount: 1,
			...overrides,
		};
	}

	test("handles empty preset list cleanly", () => {
		const host = makeHost();
		const results: LayoutOverlayResult[] = [];
		const overlay = createLayoutOverlay({
			presets: [],
			renderPreview: () => [],
			host,
			theme: markerTheme,
			done: (r) => results.push(r),
		});
		const lines = overlay.render(80);
		expect(stripThemeTags(lines[0]!)).toContain("Rex layouts (0)");
		expect(stripThemeTags(lines[0]!)).toContain("empty");
		expect(lines[1]).toBe("<dim>No layout presets found.</dim>");
		expect(lines[2]).toBe("<dim>j/k ↑/↓ select · Enter/l launch · q/Esc cancel</dim>");

		overlay.handleInput("\r");
		overlay.handleInput("l");
		expect(results).toEqual([]);
		overlay.handleInput("q");
		expect(results).toEqual([{ action: "cancel" }]);
	});

	test("renders preset list, divider, live preview, scrolls presets, and clips tall previews vertically", () => {
		const host = makeHost(12, 90);
		const presets = Array.from({ length: 8 }, (_, i) =>
			makePreset(`preset-${i + 1}`, {
				description: `desc ${i + 1}`,
				paneCount: i + 1,
				readyCount: i % 2,
			}),
		);
		const overlay = createLayoutOverlay({
			presets,
			renderPreview: (p) => Array.from({ length: 10 }, (_, i) => `${p.name} tree line ${i + 1}`),
			host,
			theme: markerTheme,
			done: () => {},
		});

		const initial = overlay.render(90);
		expect(initial.length).toBeLessThanOrEqual(12);
		expect(stripThemeTags(initial[0]!)).toContain("Rex layouts (8)");
		expect(stripThemeTags(initial[0]!)).toContain("1/8");
		expect(stripThemeTags(initial[1]!)).toBe("▸ preset-1 (1 pane, 0 ready) — desc 1");
		expect(initial.some((l) => stripThemeTags(l).includes("preset-1 tree line 1"))).toBe(true);
		expect(initial.some((l) => stripThemeTags(l).startsWith("… +") && stripThemeTags(l).includes("more lines"))).toBe(
			true,
		);

		// Navigate with j / arrows / d / G / g and verify preview switches immediately
		overlay.handleInput("j");
		const afterJ = overlay.render(90);
		expect(stripThemeTags(afterJ[0]!)).toContain("2/8");
		expect(afterJ.some((l) => stripThemeTags(l).includes("preset-2 tree line 1"))).toBe(true);

		overlay.handleInput("G");
		const atBottom = overlay.render(90);
		expect(stripThemeTags(atBottom[0]!)).toContain("8/8");
		expect(atBottom.some((l) => stripThemeTags(l).startsWith("▸ preset-8 "))).toBe(true);
		expect(atBottom.some((l) => stripThemeTags(l).includes("preset-8 tree line 1"))).toBe(true);

		overlay.handleInput("u");
		overlay.handleInput("g");
		const backTop = overlay.render(90);
		expect(stripThemeTags(backTop[0]!)).toContain("1/8");
		expect(backTop.some((l) => stripThemeTags(l).includes("preset-1 tree line 1"))).toBe(true);
	});

	test("supports launch (Enter/l), cancel (q/Esc/Ctrl+C), Kitty CSI-u, CJK/control sanitization, short terminals, and dispose", async () => {
		const presets = [
			makePreset("dev\x1b[31m\n", { description: "d\u202ee\u0007sc" }),
			makePreset("中文布局", { description: "中文描述" }),
		];

		for (const [key, expected] of [
			["\r", { action: "launch", presetName: "dev\x1b[31m\n" }],
			["\n", { action: "launch", presetName: "dev\x1b[31m\n" }],
			["\x1b[13u", { action: "launch", presetName: "dev\x1b[31m\n" }],
			["l", { action: "launch", presetName: "dev\x1b[31m\n" }],
			["\x1b[108::108;129u", { action: "launch", presetName: "dev\x1b[31m\n" }],
			["q", { action: "cancel" }],
			["\x1b", { action: "cancel" }],
			["\x03", { action: "cancel" }],
			["\x1b[27u", { action: "cancel" }],
			["\x1b[99;5u", { action: "cancel" }],
		] as const) {
			const results: LayoutOverlayResult[] = [];
			const ov = createLayoutOverlay({
				presets,
				renderPreview: () => ["└─ api\x1b[32m\u0007\u202e\uD800"],
				host: makeHost(),
				done: (r) => results.push(r),
			});
			ov.handleInput(key);
			expect(results).toEqual([expected]);
		}

		// Sanitization and CJK width clipping
		const ansiTheme: RexUiTheme = { fg: (_c, t) => `\x1b[36m${t}\x1b[0m` };
		const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
		const sanOverlay = createLayoutOverlay({
			title: "布局\x1b[31m\uD800",
			presets,
			renderPreview: () => ["├─ 中文预览\x1b[33m\u202e\u0007\uD800"],
			host: makeHost(20, 30),
			theme: ansiTheme,
			done: () => {},
		});
		for (const width of [1, 12, 30]) {
			for (const line of sanOverlay.render(width)) {
				const plain = stripAnsi(line);
				expect(displayCellWidth(plain)).toBeLessThanOrEqual(width);
				expect(plain).not.toMatch(/[\x00-\u001f\u007f-\u009f\u202e\uD800-\uDFFF]/);
			}
		}

		// Rejects bracketed paste, Kitty release, and modified chords
		const guardResults: LayoutOverlayResult[] = [];
		const guardHost = makeHost();
		const guardOverlay = createLayoutOverlay({
			presets,
			renderPreview: () => ["└─ api"],
			host: guardHost,
			done: (r) => guardResults.push(r),
		});
		guardOverlay.handleInput("\x1b[200~lq\x1b[201~");
		guardOverlay.handleInput("\x1b[108;1:3u");
		guardOverlay.handleInput("\x1b[13;5u");
		expect(guardResults).toEqual([]);

		// M7: Ultra-short 1-3 row terminals never exceed hostRows, never allow invisible launch at 1 row,
		// and display the selected preset at 2 and 3 rows before permitting launch
		const oneRowResults: LayoutOverlayResult[] = [];
		const oneRowLayout = createLayoutOverlay({
			presets,
			renderPreview: () => ["line 1"],
			host: makeHost(1, 60),
			done: (r) => oneRowResults.push(r),
		});
		expect(oneRowLayout.render(60).length).toBe(1);
		oneRowLayout.handleInput("\r");
		oneRowLayout.handleInput("l");
		expect(oneRowResults).toEqual([]);

		for (const rows of [2, 3]) {
			const tinyResults: LayoutOverlayResult[] = [];
			const tiny = createLayoutOverlay({
				presets,
				renderPreview: () => ["line 1", "line 2", "line 3"],
				host: makeHost(rows, 60),
				done: (r) => tinyResults.push(r),
			});
			const rendered = tiny.render(60);
			expect(rendered.length).toBeLessThanOrEqual(rows);
			expect(rendered.join("\n")).toContain("▸ dev");
			tiny.handleInput("\r");
			expect(tinyResults).toEqual([{ action: "launch", presetName: presets[0]!.name }]);
		}

		// M6 & M7: Agents overlay distinguishes incomplete empty scans, disables invisible 1-row actions,
		// and shows the selected agent at 2 rows and 3 rows with a warning banner
		const incompleteOverlay = createAgentsOverlay({
			title: "Rex agents",
			initialAgents: [],
			initialFilterBlocked: true,
			initialIncomplete: true,
			initialWarnings: ["Scanned first 64 terminal blocks (1 skipped)."],
			host: makeHost(12, 80),
			done: () => {},
		});
		const incompleteView = incompleteOverlay.render(80).join("\n");
		expect(incompleteView).toContain("(incomplete)");
		expect(incompleteView).toContain("scan incomplete");

		const oneRowAgentsRes: AgentsOverlayResult[] = [];
		const oneRowAgents = createAgentsOverlay({
			title: "Rex agents",
			initialAgents: [
				{
					sessionId: "session:s1",
					sessionLabel: "main",
					blockId: "block:01a2-ag1",
					label: "reviewer",
					state: "blocked",
					isSelf: false,
					trackedRole: null,
					status: { state: "blocked", app: "omp", title: "Approve" },
				},
			],
			host: makeHost(1, 60),
			done: (r) => oneRowAgentsRes.push(r),
		});
		expect(oneRowAgents.render(60).length).toBe(1);
		oneRowAgents.handleInput("\r");
		oneRowAgents.handleInput("p");
		expect(oneRowAgentsRes).toEqual([]);

		const threeRowBannerRes: AgentsOverlayResult[] = [];
		const threeRowBanner = createAgentsOverlay({
			title: "Rex agents",
			initialAgents: [
				{
					sessionId: "session:s1",
					sessionLabel: "main",
					blockId: "block:01a2-ag1",
					label: "reviewer",
					state: "blocked",
					isSelf: false,
					trackedRole: null,
					status: { state: "blocked", app: "omp", title: "Approve" },
				},
			],
			initialWarnings: ["1 pane probe failed."],
			host: makeHost(3, 80),
			done: (r) => threeRowBannerRes.push(r),
		});
		const threeRowView = threeRowBanner.render(80);
		expect(threeRowView.length).toBe(3);
		expect(threeRowView[2]).toContain("reviewer");
		threeRowBanner.handleInput("p");
		expect(threeRowBannerRes[0]?.action).toBe("peek");

		// Round 3 L2: 2-row Agent Radar still indicates refresh failure in header while keeping selected agent visible
		const twoRowErr = createAgentsOverlay({
			title: "Rex agents",
			initialAgents: [
				{
					sessionId: "session:s1",
					sessionLabel: "main",
					blockId: "block:01a2-ag1",
					label: "reviewer",
					state: "blocked",
					isSelf: false,
					trackedRole: null,
					status: { state: "blocked", app: "omp", title: "Approve" },
				},
			],
			onRefresh: async () => ({ ok: false, error: "scan timeout" }),
			host: makeHost(2, 80),
			done: () => {},
		});
		twoRowErr.handleInput("r");
		await Promise.resolve();
		await Promise.resolve();
		const twoRowErrView = twoRowErr.render(80);
		expect(twoRowErrView.length).toBe(2);
		expect(twoRowErrView[0]).toContain("[refresh failed]");
		expect(twoRowErrView[1]).toContain("reviewer");

		// dispose() is idempotent and suppresses subsequent handleInput/done
		const disposeResults: LayoutOverlayResult[] = [];
		const disposeHost = makeHost();
		const disposable = createLayoutOverlay({
			presets,
			renderPreview: () => ["└─ api"],
			host: disposeHost,
			done: (r) => disposeResults.push(r),
		});
		disposable.dispose();
		disposable.dispose();
		const rendersBefore = disposeHost.renderCount;
		disposable.handleInput("j");
		disposable.handleInput("l");
		expect(disposeHost.renderCount).toBe(rendersBefore);
		expect(disposeResults).toEqual([]);
	});
});

describe("createWorktreesOverlay", () => {
	function makeHost(rows = 24, columns = 100): RexUiHostLike & { renderCount: number; rows: number } {
		return {
			renderCount: 0,
			rows,
			requestRender() {
				this.renderCount++;
			},
			size() {
				return { columns, rows: this.rows };
			},
		};
	}

	function wt(slug: string, overrides: Partial<ManagedWorktreeStatus> = {}): ManagedWorktreeStatus {
		return {
			slug,
			path: `/tmp/worktrees/${slug}`,
			branch: `omp-rex/${slug}`,
			headCommit: "abc1234",
			repoRoot: "/tmp/repo",
			locked: false,
			modifiedCount: 0,
			untrackedCount: 0,
			ignoredCount: 0,
			hasSubmodules: false,
			unmergedCommits: 0,
			activePanes: [],
			protectedReasons: [],
			safeToRemove: true,
			...overrides,
		};
	}

	test("renders empty state, warnings, glyphs, counts, shortened homedir paths, and sanitizes untrusted text", () => {
		const host = makeHost(24, 120);
		const emptyOverlay = createWorktreesOverlay({
			title: "Rex \x1b[31mworktrees\n\u202e",
			initialWorktrees: [],
			initialWarnings: ["warn \x1b[33mone\x1b[0m\nline", "warn two"],
			host,
			theme: markerTheme,
			done: () => {},
		});
		const emptyLines = emptyOverlay.render(120);
		expect(stripThemeTags(emptyLines[0]!)).toContain("Rex worktrees");
		expect(stripThemeTags(emptyLines[0]!)).toContain("0 worktrees · 0 clean · 0 protected");
		expect(emptyLines[1]).toBe("<warning>Warning: warn one line (+1 more)</warning>");
		expect(emptyLines[2]).toBe("<dim>No managed worktrees found.</dim>");
		expect(emptyLines[3]).toBe("<dim>j/k ↑/↓ move · Enter/f focus · x remove clean · q/Esc close</dim>");

		const homePath = path.join(os.homedir(), ".omp", "agent", "omp-rex", "worktrees", "repo-1", "active-wt");
		const active = wt("active-\x1b[31mwt\u202e\n", {
			path: homePath,
			branch: "omp-rex/active\u0007",
			activePanes: [{ blockId: "block:a1", label: "worker-1" }],
			protectedReasons: ["active pane (worker-1)"],
			safeToRemove: false,
		});
		const dirty = wt("dirty-wt", {
			path: "/tmp/worktrees/dirty\x1b[31m-wt\n",
			branch: null,
			modifiedCount: 2,
			untrackedCount: 1,
			unmergedCommits: 3,
			protectedReasons: ["uncommitted changes (2 modified, 1 untracked)", "3 unmerged commits"],
			safeToRemove: false,
		});
		const clean = wt("clean-wt", {
			path: "/tmp/worktrees/clean-wt",
			safeToRemove: true,
		});

		const overlay = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [active, dirty, clean],
			onRefresh: async () => ({ ok: true, worktrees: [] }),
			host,
			theme: markerTheme,
			done: () => {},
		});

		const lines = overlay.render(140);
		expect(lines).toHaveLength(5);
		expect(stripThemeTags(lines[0]!)).toContain("3 worktrees · 1 clean · 2 protected");
		expect(lines[1]).toBe(
			`<accent>▸ ● active- wt [omp-rex/active]</accent><dim> · active pane (worker-1) · ~/.omp/agent/omp-rex/worktrees/repo-1/active-wt</dim>`,
		);
		expect(lines[2]).toBe(
			"<warning>  △ dirty-wt [(detached)]</warning><dim> · uncommitted changes (2 modified, 1 untracked); 3 unmerged commits · /tmp/worktrees/dirty -wt</dim>",
		);
		expect(lines[3]).toBe(
			"<dim>  ○ clean-wt [omp-rex/clean-wt] · clean · /tmp/worktrees/clean-wt</dim>",
		);
		expect(lines[4]).toBe(
			"<dim>j/k ↑/↓ move · Enter/f focus · x remove clean · r refresh · q/Esc close</dim>",
		);
	});

	test("navigates with j/k/arrows/u/d/PgUp/PgDn/g/G and clears inline notice when selection moves", () => {
		const host = makeHost(14, 100); // 14 rows => viewport = 6
		const items = Array.from({ length: 15 }, (_, i) => wt(`wt-${i + 1}`, { safeToRemove: false, protectedReasons: ["dirty"] }));
		const results: WorktreesOverlayResult[] = [];
		const overlay = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: items,
			host,
			done: (r) => results.push(r),
		});

		const body = () => overlay.render(100).slice(1, -1);
		expect(body()).toHaveLength(6);
		expect(body()[0]).toStartWith("▸ △ wt-1 ");

		// d pages down and NEVER triggers removal even on clean items
		const cleanHost = makeHost(14, 100);
		const cleanResults: WorktreesOverlayResult[] = [];
		const cleanItems = Array.from({ length: 10 }, (_, i) => wt(`clean-${i + 1}`));
		const cleanOverlay = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: cleanItems,
			host: cleanHost,
			done: (r) => cleanResults.push(r),
		});
		cleanOverlay.handleInput("d");
		expect(cleanResults).toEqual([]);
		expect(cleanOverlay.render(100).slice(1, -1).some((l) => l.startsWith("▸ ○ clean-4 "))).toBe(true);

		// Down navigation variants
		overlay.handleInput("j");
		overlay.handleInput("\x1b[B");
		overlay.handleInput("\x1bOB");
		expect(body()[3]).toStartWith("▸ △ wt-4 ");

		// Set an inline notice on wt-4, then move -> notice disappears
		overlay.handleInput("x");
		expect(overlay.render(100)[1]).toContain("Protected: dirty. Use /rex worktrees rm wt-4 --force");
		overlay.handleInput("j");
		expect(overlay.render(100)[1]).not.toContain("Protected:");

		// Page down, G, u, PgUp, k, Up, g
		overlay.handleInput("d");
		overlay.handleInput("\x1b[6~");
		overlay.handleInput("G");
		expect(body()[5]).toStartWith("▸ △ wt-15 ");
		expect(body()[0]).toStartWith("  △ wt-10 ");

		overlay.handleInput("u");
		overlay.handleInput("\x1b[5~");
		overlay.handleInput("k");
		overlay.handleInput("\x1b[A");
		overlay.handleInput("\x1bOA");
		overlay.handleInput("g");
		expect(body()[0]).toStartWith("▸ △ wt-1 ");
		expect(results).toEqual([]);
	});

	test("handles f/Enter focus, inactive pane inline notice, x safe remove vs protected warning, and close keys", () => {
		const host = makeHost(20, 120);
		const active = wt("active-wt", {
			activePanes: [{ blockId: "block:a1", label: "worker-1" }],
			protectedReasons: ["active pane (worker-1)"],
			safeToRemove: false,
		});
		const prot = wt("prot-wt", {
			modifiedCount: 1,
			protectedReasons: ["uncommitted changes (1 modified)"],
			safeToRemove: false,
		});
		const clean = wt("clean-wt", { safeToRemove: true });

		// Focus active pane via f, \r, \n, Kitty Enter
		for (const key of ["f", "\r", "\n", "\x1b[13u"]) {
			const out: WorktreesOverlayResult[] = [];
			const ov = createWorktreesOverlay({
				title: "Worktrees",
				initialWorktrees: [active],
				host: makeHost(),
				done: (r) => out.push(r),
			});
			ov.handleInput(key);
			expect(out).toEqual([{ action: "focus", blockId: "block:a1", label: "worker-1" }]);
		}

		// f/Enter on worktree with no active pane sets inline notice without closing
		const inactiveResults: WorktreesOverlayResult[] = [];
		const inactiveOv = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [prot, clean],
			initialWarnings: ["stale warning"],
			host,
			theme: markerTheme,
			done: (r) => inactiveResults.push(r),
		});
		const rendersBeforeFocus = host.renderCount;
		inactiveOv.handleInput("f");
		expect(inactiveResults).toEqual([]);
		expect(host.renderCount).toBe(rendersBeforeFocus + 1);
		expect(inactiveOv.render(120)[1]).toBe("<warning>No active pane in prot-wt.</warning>");

		// x on protected worktree sets inline warning notice and stays open
		inactiveOv.handleInput("x");
		expect(inactiveResults).toEqual([]);
		expect(host.renderCount).toBe(rendersBeforeFocus + 2);
		expect(inactiveOv.render(120)[1]).toBe(
			"<warning>Protected: uncommitted changes (1 modified). Use /rex worktrees rm prot-wt --force</warning>",
		);

		// Move to clean-wt and press x -> remove
		inactiveOv.handleInput("j");
		inactiveOv.handleInput("x");
		expect(inactiveResults).toEqual([{ action: "remove", worktree: clean }]);

		// Unmodified Kitty CSI-u x (codepoint 120) works with lock bits
		const kittyRemoveOut: WorktreesOverlayResult[] = [];
		const kittyOv = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [clean],
			host: makeHost(),
			done: (r) => kittyRemoveOut.push(r),
		});
		kittyOv.handleInput("\x1b[120::120;129u");
		expect(kittyRemoveOut).toEqual([{ action: "remove", worktree: clean }]);

		// Close keys: q, Esc, Ctrl+C, Kitty Esc, Kitty Ctrl+C
		for (const closeKey of ["q", "\x1b", "\x03", "\x1b[27u", "\x1b[99;5u"]) {
			const out: WorktreesOverlayResult[] = [];
			const ov = createWorktreesOverlay({
				title: "Worktrees",
				initialWorktrees: [clean],
				host: makeHost(),
				done: (r) => out.push(r),
			});
			ov.handleInput(closeKey);
			expect(out).toEqual([{ action: "close" }]);
		}
	});

	test("runs single-flight refresh preserving selection by path and handles errors", async () => {
		const host = makeHost(20, 120);
		const w1 = wt("one", { path: "/tmp/wt/one" });
		const w2 = wt("two", { path: "/tmp/wt/two" });
		let calls = 0;
		let resolveNext: ((res: WorktreesRefreshResult) => void) | undefined;

		const overlay = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [w1, w2],
			onRefresh: () => {
				calls++;
				return new Promise((resolve) => {
					resolveNext = resolve;
				});
			},
			host,
			theme: markerTheme,
			done: () => {},
		});

		// Select second worktree
		overlay.handleInput("j");
		expect(stripThemeTags(overlay.render(120)[2]!)).toContain("two");

		// Single-flight guard
		overlay.handleInput("r");
		overlay.handleInput("r");
		expect(calls).toBe(1);
		expect(stripThemeTags(overlay.render(120)[0]!)).toContain("refreshing…");

		// Reordered list keeps selection by path on /tmp/wt/two
		const w2Updated = wt("two-renamed", { path: "/tmp/wt/two", safeToRemove: false, protectedReasons: ["dirty"] });
		resolveNext!({ ok: true, worktrees: [w2Updated, w1], warnings: ["scan partial"] });
		await Promise.resolve();
		await Promise.resolve();
		const afterOk = overlay.render(120);
		expect(stripThemeTags(afterOk[0]!)).not.toContain("refreshing…");
		expect(stripThemeTags(afterOk[0]!)).toContain("2 worktrees · 1 clean · 1 protected");
		expect(afterOk[1]).toBe("<warning>Warning: scan partial</warning>");
		expect(stripThemeTags(afterOk[2]!)).toStartWith("▸ △ two-renamed");

		// Failed refresh renders error banner and [refresh failed] header
		overlay.handleInput("r");
		resolveNext!({ ok: false, error: "git \x1b[31mfailed\x1b[0m\nnow" });
		await Promise.resolve();
		await Promise.resolve();
		const afterErr = overlay.render(120);
		expect(stripThemeTags(afterErr[0]!)).toContain("[refresh failed]");
		expect(afterErr[1]).toBe("<error>git failed now</error>");

		// Subsequent successful refresh clears error and clamps if selected path disappeared
		overlay.handleInput("r");
		resolveNext!({ ok: true, worktrees: [w1] });
		await Promise.resolve();
		await Promise.resolve();
		const afterRecover = overlay.render(120);
		expect(stripThemeTags(afterRecover[0]!)).not.toContain("[refresh failed]");
		expect(stripThemeTags(afterRecover[1]!)).toStartWith("▸ ○ one");

		// Rejected promise also turns into sanitized error banner
		const rejectOverlay = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [w1],
			onRefresh: async () => {
				throw new Error("boom\u0007\u202e!");
			},
			host: makeHost(),
			theme: markerTheme,
			done: () => {},
		});
		rejectOverlay.handleInput("r");
		await Promise.resolve();
		await Promise.resolve();
		expect(rejectOverlay.render(120)[1]).toBe("<error>boom !</error>");
	});

	test("rejects bracketed paste, Kitty release, and modified chords; enforces CJK clipping, short 1-3 row terminals, and idempotent dispose", async () => {
		const cjkWt = wt("中文工作树", {
			path: "/tmp/工作树/中文路径",
			branch: "omp-rex/中文分支",
			activePanes: [{ blockId: "block:cjk1", label: "中文" }],
			protectedReasons: ["active pane (中文)"],
			safeToRemove: false,
		});
		const cleanWt = wt("clean-2");
		const guardResults: WorktreesOverlayResult[] = [];
		const ansiTheme: RexUiTheme = { fg: (_c, t) => `\x1b[36m${t}\x1b[0m` };
		const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

		const overlay = createWorktreesOverlay({
			title: "中文工作树",
			initialWorktrees: [cleanWt, cjkWt],
			host: makeHost(16, 40),
			theme: ansiTheme,
			done: (r) => guardResults.push(r),
		});

		for (const width of [1, 10, 25, 40]) {
			for (const line of overlay.render(width)) {
				expect(displayCellWidth(stripAnsi(line))).toBeLessThanOrEqual(width);
			}
		}

		// Bracketed paste, Kitty key release, and modified chords are rejected
		overlay.handleInput("\x1b[200~xfq\x1b[201~");
		overlay.handleInput("\x1b[120;1:3u"); // x release
		overlay.handleInput("\x1b[120;5u"); // Ctrl+x
		overlay.handleInput("\x1b[120;2u"); // Shift+x
		overlay.handleInput("\x1b[13;5u"); // Ctrl+Enter
		overlay.handleInput("\x1b[102;5u"); // Ctrl+f
		expect(guardResults).toEqual([]);

		// 1-row terminal renders [headerLine] only and disables selection actions
		const oneRowResults: WorktreesOverlayResult[] = [];
		const oneRow = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [cleanWt],
			host: makeHost(1, 80),
			done: (r) => oneRowResults.push(r),
		});
		expect(oneRow.render(80)).toHaveLength(1);
		oneRow.handleInput("j");
		oneRow.handleInput("\r");
		oneRow.handleInput("f");
		oneRow.handleInput("x");
		expect(oneRowResults).toEqual([]);
		oneRow.handleInput("q");
		expect(oneRowResults).toEqual([{ action: "close" }]);

		// 2-row terminal renders [headerLine, selectedRow] and prioritizes [refresh failed] even at narrow widths
		const twoRowErr = createWorktreesOverlay({
			title: "Very Long Worktrees Title",
			initialWorktrees: [cleanWt],
			onRefresh: async () => ({ ok: false, error: "git timeout" }),
			host: makeHost(2, 24),
			done: () => {},
		});
		twoRowErr.handleInput("r");
		await Promise.resolve();
		await Promise.resolve();
		const twoRowView = twoRowErr.render(24);
		expect(twoRowView).toHaveLength(2);
		expect(twoRowView[0]).toStartWith("[refresh failed]");
		expect(twoRowView[1]).toContain("clean-2");

		// Narrow terminal (< 12 cols) disables x/Enter/f so users never act on unreadable clipped rows
		const narrowResults: WorktreesOverlayResult[] = [];
		const narrowOv = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [cleanWt],
			host: makeHost(10, 6),
			done: (r) => narrowResults.push(r),
		});
		narrowOv.render(6);
		narrowOv.handleInput("x");
		narrowOv.handleInput("\r");
		narrowOv.handleInput("f");
		narrowOv.handleInput("j");
		expect(narrowResults).toEqual([]);
		narrowOv.handleInput("q");
		expect(narrowResults).toEqual([{ action: "close" }]);

		// 2-row empty with banner renders [headerLine, banner]
		const twoRowEmptyBanner = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [],
			initialWarnings: ["warn empty"],
			host: makeHost(2, 80),
			done: () => {},
		});
		const twoRowEmptyView = twoRowEmptyBanner.render(80);
		expect(twoRowEmptyView).toHaveLength(2);
		expect(twoRowEmptyView[1]).toBe("Warning: warn empty");

		// 3-row terminal with banner renders [headerLine, banner, selectedRow]
		const threeRowBannerOut: WorktreesOverlayResult[] = [];
		const threeRowBanner = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [cleanWt],
			initialWarnings: ["1 warning"],
			host: makeHost(3, 80),
			done: (r) => threeRowBannerOut.push(r),
		});
		const threeRowView = threeRowBanner.render(80);
		expect(threeRowView).toHaveLength(3);
		expect(threeRowView[1]).toBe("Warning: 1 warning");
		expect(threeRowView[2]).toContain("clean-2");
		threeRowBanner.handleInput("x");
		expect(threeRowBannerOut).toEqual([{ action: "remove", worktree: cleanWt }]);

		// dispose() is idempotent, aborts in-flight refresh, and suppresses late callbacks
		const disposeHost = makeHost();
		const disposeResults: WorktreesOverlayResult[] = [];
		let aborted = false;
		let rejectRefresh: ((err: unknown) => void) | undefined;
		const disposable = createWorktreesOverlay({
			title: "Worktrees",
			initialWorktrees: [cleanWt],
			onRefresh: (signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise((_, reject) => {
					rejectRefresh = reject;
				});
			},
			host: disposeHost,
			done: (r) => disposeResults.push(r),
		});
		disposable.handleInput("r");
		const rendersBefore = disposeHost.renderCount;
		disposable.dispose();
		disposable.dispose();
		expect(aborted).toBe(true);
		rejectRefresh!(new Error("aborted"));
		await Promise.resolve();
		await Promise.resolve();
		disposable.handleInput("x");
		disposable.handleInput("q");
		expect(disposeHost.renderCount).toBe(rendersBefore);
		expect(disposeResults).toEqual([]);
	});
});
