import { describe, expect, test } from "bun:test";
import {
	MAX_PATTERN_CHARS,
	READ_CURSOR_ANCHOR_LINES,
	compileOutputPattern,
	computeIncrementalCapture,
	cursorFromLines,
	formatPaneLines,
	normalizeCaptureLines,
	type PaneReadCursor,
} from "../src/pane-output.ts";

function cursorOf(text: string, truncated = false): PaneReadCursor {
	return cursorFromLines(normalizeCaptureLines(text), truncated);
}

const numbered = (prefix: string, count: number, from = 0): string[] =>
	Array.from({ length: count }, (_, i) => `${prefix}-${i + from}`);

describe("compileOutputPattern", () => {
	test("compiles valid case-sensitive and case-insensitive patterns", () => {
		const cs = compileOutputPattern("Ready in \\d+ms");
		expect(cs.ok).toBe(true);
		if (cs.ok) {
			expect(cs.compiled.ignoreCase).toBe(false);
			expect(cs.compiled.regex.test("Ready in 42ms")).toBe(true);
			expect(cs.compiled.regex.test("ready in 42ms")).toBe(false);
		}

		const ci = compileOutputPattern("ready in \\d+ms", true);
		expect(ci.ok).toBe(true);
		if (ci.ok) {
			expect(ci.compiled.ignoreCase).toBe(true);
			expect(ci.compiled.regex.test("READY IN 5ms")).toBe(true);
		}
	});

	test("rejects empty, overly long, non-string, and invalid regex patterns", () => {
		expect(compileOutputPattern("").ok).toBe(false);
		expect(compileOutputPattern(123).ok).toBe(false);
		expect(compileOutputPattern("a".repeat(MAX_PATTERN_CHARS + 1)).ok).toBe(false);
		const invalid = compileOutputPattern("[unterminated");
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.error).toContain("Invalid regex");
	});

	test("uses Unicode mode when the pattern allows it and legacy mode otherwise", () => {
		const unicode = compileOutputPattern("^\\p{Lu}\\p{Ll}+ ready$");
		if (!unicode.ok) throw new Error(unicode.error);
		expect(unicode.compiled.regex.test("Héllo ready")).toBe(true);
		expect(unicode.compiled.regex.test("p{Lu}")).toBe(false);

		// `\-` outside a class is a syntax error in Unicode mode but a plain "-" in legacy mode.
		const legacy = compileOutputPattern("build\\-ok");
		if (!legacy.ok) throw new Error(legacy.error);
		expect(legacy.compiled.regex.test("build-ok")).toBe(true);
	});
});

describe("computeIncrementalCapture", () => {
	test("handles first read, unchanged read, and exact append", () => {
		const first = computeIncrementalCapture(undefined, { text: "l1\nl2\nl3\n" });
		expect(first.kind).toBe("first");
		expect(first.lines).toEqual(["l1", "l2", "l3"]);

		const same = computeIncrementalCapture(first.nextCursor, { text: "l1\nl2\nl3\n" });
		expect(same.kind).toBe("unchanged");
		expect(same.lines).toEqual([]);

		const appended = computeIncrementalCapture(first.nextCursor, { text: "l1\nl2\nl3\nl4\nl5\n" });
		expect(appended.kind).toBe("delta");
		expect(appended.lines).toEqual(["l4", "l5"]);
	});

	test("preserves exact append even when identical repeated lines appear later", () => {
		const block = Array.from({ length: 20 }, (_, i) => `tick ${i % 4}`).join("\n");
		const first = computeIncrementalCapture(undefined, { text: block });
		const second = computeIncrementalCapture(first.nextCursor, { text: `${block}\n${block}` });
		expect(second.kind).toBe("delta");
		expect(second.lines).toEqual(normalizeCaptureLines(block));
	});

	test("handles in-place update of the last line", () => {
		const first = computeIncrementalCapture(undefined, { text: "step 1\nstep 2\nbuilding 50%" });
		const updated = computeIncrementalCapture(first.nextCursor, {
			text: "step 1\nstep 2\nbuilding 100%\ndone",
		});
		expect(updated.kind).toBe("delta");
		expect(updated.lines).toEqual(["building 100%", "done"]);
	});

	test("handles empty initial capture transitioning to non-empty", () => {
		const first = computeIncrementalCapture(undefined, { text: "" });
		expect(first.kind).toBe("first");
		expect(first.lines).toEqual([]);
		const stillEmpty = computeIncrementalCapture(first.nextCursor, { text: "" });
		expect(stillEmpty.kind).toBe("unchanged");
		const next = computeIncrementalCapture(first.nextCursor, { text: "hello\n" });
		expect(next.kind).toBe("delta");
		expect(next.lines).toEqual(["hello"]);
	});

	test("handles scrollback rollover when anchor has at least 3 lines", () => {
		const initial = Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n");
		const cursor = cursorOf(initial, true);
		// Top 10 lines scrolled off, 3 new lines appended
		const rolled = Array.from({ length: 23 }, (_, i) => `line-${i + 10}`).join("\n");
		const res = computeIncrementalCapture(cursor, { text: rolled, truncated: true });
		expect(res.kind).toBe("delta");
		expect(res.lines).toEqual(["line-30", "line-31", "line-32"]);
	});

	test("falls back to reset when screen cleared or short anchor rolled over", () => {
		const shortCursor = cursorOf("a\nb");
		const rolledShort = computeIncrementalCapture(shortCursor, {
			text: "x\ny\na\nb\nc",
			truncated: true,
		});
		expect(rolledShort.kind).toBe("reset");

		const longCursor = cursorOf("l1\nl2\nl3\nl4\nl5");
		const cleared = computeIncrementalCapture(longCursor, { text: "fresh screen\nline 2" });
		expect(cleared.kind).toBe("reset");
		expect(cleared.lines).toEqual(["fresh screen", "line 2"]);
	});

	test("a redrawn multi-line block at the tail returns the redrawn lines as new, not a reset", () => {
		const log = numbered("log", 15);
		const before = [...log, ...numbered("progress 10%", 5)];
		const cursor = cursorFromLines(before, false);
		const after = [...log, ...numbered("progress 60%", 5), "Build complete", "$"];
		const res = computeIncrementalCapture(cursor, { text: after.join("\n") });
		expect(res.kind).toBe("delta");
		expect(res.lines).toEqual([...numbered("progress 60%", 5), "Build complete", "$"]);
		expect([...res.allLines.slice(res.start)]).toEqual([...res.lines]);
	});

	test("resets once fewer than MIN_ROLLOVER_ANCHOR_LINES of the anchor survive at its old position", () => {
		const log = numbered("log", 4);
		const before = [...log, ...numbered("old", READ_CURSOR_ANCHOR_LINES - 2)];
		const cursor = cursorFromLines(before, false);
		expect(cursor.tailAnchor).toHaveLength(READ_CURSOR_ANCHOR_LINES);
		// Only the first two anchor lines (log-2, log-3) are still in place.
		const after = [...log, ...numbered("new", READ_CURSOR_ANCHOR_LINES - 2)];
		expect(computeIncrementalCapture(cursor, { text: after.join("\n") }).kind).toBe("reset");
	});

	test("an anchor found more than once after rollover is ambiguous and resets", () => {
		const anchor = numbered("frame", READ_CURSOR_ANCHOR_LINES);
		const cursor = cursorFromLines(["header", ...anchor], true);
		const rerun = ["header", ...anchor, "rerun", ...anchor, "tail"];
		const res = computeIncrementalCapture(cursor, { text: rerun.join("\n"), truncated: true });
		expect(res.kind).toBe("reset");
		expect(res.lines).toEqual(rerun);
	});

	test("follows a sliding scrollback window that never reports truncation", () => {
		const window = numbered("line", 30);
		const cursor = cursorFromLines(window, false);
		// Rex dropped the oldest 5 lines to make room for 5 new ones; the total stays 30.
		const slid = numbered("line", 30, 5);
		const res = computeIncrementalCapture(cursor, { text: slid.join("\n") });
		expect(res.kind).toBe("delta");
		expect(res.lines).toEqual(numbered("line", 5, 30));
	});

	test("cursorFromLines can stop after any line", () => {
		const lines = numbered("l", 40);
		const cursor = cursorFromLines(lines, false, 25);
		expect(cursor.totalLines).toBe(25);
		expect(cursor.tailAnchor).toEqual(lines.slice(25 - READ_CURSOR_ANCHOR_LINES, 25));
		const res = computeIncrementalCapture(cursor, { text: lines.join("\n") });
		expect(res).toMatchObject({ kind: "delta", start: 25 });
		expect(res.lines).toEqual(lines.slice(25));
	});
});

describe("formatPaneLines", () => {
	test("formats unchanged incremental read and regex filtering", () => {
		const unchanged = formatPaneLines([], { maxLines: 50, incrementalKind: "unchanged" });
		expect(unchanged.text).toBe("(no new output since last read)");

		const pat = compileOutputPattern("err", true);
		expect(pat.ok).toBe(true);
		if (!pat.ok) return;

		const filtered = formatPaneLines(["ok 1", "ERROR one", "ok 2", "err two", "Err three"], {
			maxLines: 2,
			pattern: pat.compiled,
		});
		expect(filtered.matchCount).toBe(3);
		expect(filtered.banner).toContain("matched 3 lines for /err/i");
		expect(filtered.banner).toContain("showing last 2");
		expect(filtered.text).toBe("err two\nErr three");

		const noMatch = formatPaneLines(["ok 1", "ok 2"], {
			maxLines: 10,
			incrementalKind: "delta",
			pattern: pat.compiled,
		});
		expect(noMatch.matchCount).toBe(0);
		expect(noMatch.text).toBe("(no new lines matched /err/i since last read)");
	});

	test("honors a custom maxChars cap", () => {
		const res = formatPaneLines(["a".repeat(200)], { maxLines: 50, maxChars: 50 });
		expect(res.text.length).toBe(50);
		expect(res.banner).toContain("last 50 chars");
	});

	test("incremental reads say how many new lines were cut while the cursor moved past them", () => {
		const lines = numbered("new", 10);
		const delta = formatPaneLines(lines, { maxLines: 3, incrementalKind: "delta" });
		expect(delta.text).toBe("new-7\nnew-8\nnew-9");
		expect(delta.banner).toContain("cursor moved past 7 earlier lines not shown");

		const plain = formatPaneLines(lines, { maxLines: 3 });
		expect(plain.banner).not.toContain("cursor moved past");
	});
});
