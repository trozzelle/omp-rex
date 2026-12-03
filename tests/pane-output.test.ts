import { describe, expect, test } from "bun:test";
import {
	MAX_PATTERN_CHARS,
	buildReadCursor,
	compileOutputPattern,
	computeIncrementalCapture,
	formatPaneLines,
	normalizeCaptureLines,
} from "../src/pane-output.ts";
import { formatBoundedCapture } from "../src/text.ts";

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
		const cursor = buildReadCursor({ text: initial, truncated: true });
		// Top 10 lines scrolled off, 3 new lines appended
		const rolled = Array.from({ length: 23 }, (_, i) => `line-${i + 10}`).join("\n");
		const res = computeIncrementalCapture(cursor, { text: rolled, truncated: true });
		expect(res.kind).toBe("delta");
		expect(res.lines).toEqual(["line-30", "line-31", "line-32"]);
	});

	test("falls back to reset when screen cleared or short anchor rolled over", () => {
		const shortCursor = buildReadCursor({ text: "a\nb", truncated: false });
		const rolledShort = computeIncrementalCapture(shortCursor, {
			text: "x\ny\na\nb\nc",
			truncated: true,
		});
		expect(rolledShort.kind).toBe("reset");

		const longCursor = buildReadCursor({ text: "l1\nl2\nl3\nl4\nl5" });
		const cleared = computeIncrementalCapture(longCursor, { text: "fresh screen\nline 2" });
		expect(cleared.kind).toBe("reset");
		expect(cleared.lines).toEqual(["fresh screen", "line 2"]);
	});
});

describe("formatPaneLines & formatBoundedCapture", () => {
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

	test("formatBoundedCapture honors custom maxChars cap", () => {
		const res = formatBoundedCapture({ text: "a".repeat(200) }, 50, 50);
		expect(res.text.length).toBe(50);
		expect(res.banner).toContain("last 50 chars");
	});
});
