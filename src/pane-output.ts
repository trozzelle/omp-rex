import { MAX_CAPTURE_OUTPUT_CHARS, sanitizeSingleLine, tailBoundedLines } from "./text.ts";

export const MAX_PATTERN_CHARS = 512;
export const READ_CURSOR_ANCHOR_LINES = 16;
export const MIN_ROLLOVER_ANCHOR_LINES = 3;

export interface PaneReadCursor {
	readonly tailAnchor: readonly string[];
	readonly totalLines: number;
	readonly truncated: boolean;
}

export interface CompiledOutputPattern {
	readonly regex: RegExp;
	readonly source: string;
	readonly ignoreCase: boolean;
}

export type CompilePatternResult =
	| { readonly ok: true; readonly compiled: CompiledOutputPattern }
	| { readonly ok: false; readonly error: string };

export type IncrementalCaptureKind = "first" | "unchanged" | "delta" | "reset";

export interface IncrementalCaptureResult {
	readonly kind: IncrementalCaptureKind;
	/** The new lines: always the suffix `allLines.slice(start)`. */
	readonly lines: readonly string[];
	readonly allLines: readonly string[];
	readonly start: number;
	readonly nextCursor: PaneReadCursor;
}

export interface FormattedPaneRead {
	readonly banner?: string;
	readonly text: string;
	readonly matchCount?: number;
}

export function formatPatternDisplay(pattern: Pick<CompiledOutputPattern, "source" | "ignoreCase">): string {
	const flags = pattern.ignoreCase ? "i" : "";
	return `/${sanitizeSingleLine(pattern.source, 80)}/${flags}`;
}

/**
 * Compiles in Unicode mode (`u`, so `\p{L}` and astral characters work) whenever the pattern is
 * valid there, else in legacy mode, which accepts identity escapes such as `\-` outside a class.
 */
export function compileOutputPattern(pattern: unknown, ignoreCase = false): CompilePatternResult {
	if (typeof pattern !== "string" || pattern.length === 0) {
		return { ok: false, error: "pattern must be a non-empty string." };
	}
	if (pattern.length > MAX_PATTERN_CHARS) {
		return { ok: false, error: `pattern exceeds maximum length of ${MAX_PATTERN_CHARS} characters.` };
	}
	const flags = ignoreCase ? "i" : "";
	let regex: RegExp;
	try {
		regex = new RegExp(pattern, `${flags}u`);
	} catch {
		try {
			regex = new RegExp(pattern, flags);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			return { ok: false, error: `Invalid regex pattern: ${detail}` };
		}
	}
	return { ok: true, compiled: { regex, source: pattern, ignoreCase } };
}

export function normalizeCaptureLines(text: string): string[] {
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
	if (normalized.length === 0) return [];
	return normalized.split("\n");
}

function slicesEqual(lines: readonly string[], start: number, anchor: readonly string[], count = anchor.length): boolean {
	if (start < 0 || start + count > lines.length) return false;
	for (let i = 0; i < count; i++) {
		if (lines[start + i] !== anchor[i]) return false;
	}
	return true;
}

/** Cursor positioned after `lines[end - 1]` (after every line by default). */
export function cursorFromLines(lines: readonly string[], truncated: boolean, end = lines.length): PaneReadCursor {
	return {
		tailAnchor: lines.slice(Math.max(0, end - READ_CURSOR_ANCHOR_LINES), end),
		totalLines: end,
		truncated,
	};
}

/**
 * Locates the cursor in a new capture. The anchor (the last lines before the cursor) is first
 * checked at its old position, tolerating redrawn trailing lines (a progress bar or a multi-line
 * status block) as long as MIN_ROLLOVER_ANCHOR_LINES of it still match; redrawn lines are returned
 * again as new. Otherwise the whole anchor is searched for once scrollback has rolled over. An
 * anchor found more than once is ambiguous and, like an anchor not found at all, gives `reset`.
 */
export function computeIncrementalCapture(
	prev: PaneReadCursor | undefined,
	captured: { readonly text: string; readonly truncated?: boolean },
): IncrementalCaptureResult {
	const allLines = normalizeCaptureLines(captured.text);
	const nextCursor = cursorFromLines(allLines, captured.truncated === true);
	const from = (kind: IncrementalCaptureKind, start: number): IncrementalCaptureResult => ({
		kind,
		lines: start === 0 ? allLines : allLines.slice(start),
		allLines,
		start,
		nextCursor,
	});

	if (!prev) return from("first", 0);
	if (prev.totalLines === 0) return from(allLines.length === 0 ? "unchanged" : "delta", 0);

	const anchor = prev.tailAnchor;
	const k = anchor.length;
	if (!prev.truncated && !nextCursor.truncated && k > 0) {
		const expectedStart = prev.totalLines - k;
		if (expectedStart >= 0 && allLines.length >= prev.totalLines) {
			if (slicesEqual(allLines, expectedStart, anchor)) {
				return from(allLines.length === prev.totalLines ? "unchanged" : "delta", prev.totalLines);
			}
			const maxRedrawn = k >= 2 ? Math.max(1, k - MIN_ROLLOVER_ANCHOR_LINES) : 0;
			for (let redrawn = 1; redrawn <= maxRedrawn; redrawn++) {
				if (slicesEqual(allLines, expectedStart, anchor, k - redrawn)) {
					return from("delta", prev.totalLines - redrawn);
				}
			}
		}
	}

	if (k >= MIN_ROLLOVER_ANCHOR_LINES) {
		let found = -1;
		for (let start = allLines.length - k; start >= 0; start--) {
			if (!slicesEqual(allLines, start, anchor)) continue;
			if (found >= 0) return from("reset", 0);
			found = start;
		}
		if (found >= 0) {
			const end = found + k;
			return from(end === allLines.length ? "unchanged" : "delta", end);
		}
	}

	return from("reset", 0);
}

/** Bounded, optionally regex-filtered tail of already split pane lines, with a banner describing what was cut. */
export function formatPaneLines(
	lines: readonly string[],
	options: {
		readonly maxLines: number;
		readonly maxChars?: number;
		readonly scrollbackTruncated?: boolean;
		readonly incrementalKind?: IncrementalCaptureKind;
		readonly pattern?: CompiledOutputPattern;
	},
): FormattedPaneRead {
	const maxChars = options.maxChars ?? MAX_CAPTURE_OUTPUT_CHARS;
	const { incrementalKind, pattern } = options;

	if (incrementalKind === "unchanged") {
		return {
			text: "(no new output since last read)",
			...(pattern ? { matchCount: 0 } : {}),
		};
	}

	const notes: string[] = [];
	if (incrementalKind === "first") {
		notes.push("first incremental read; cursor set");
	} else if (incrementalKind === "reset") {
		notes.push("pane output reset or scrolled past last read");
	}
	// An incremental read moves the cursor past every new line, including ones cut from the reply.
	const skippedNote = (hidden: number): string | undefined =>
		incrementalKind !== undefined && hidden > 0
			? `cursor moved past ${hidden} earlier ${hidden === 1 ? "line" : "lines"} not shown`
			: undefined;

	if (pattern) {
		const patDisplay = formatPatternDisplay(pattern);
		const matched = lines.filter((line) => pattern.regex.test(line));
		if (matched.length === 0) {
			const scopeNote = incrementalKind === "delta" ? "new lines" : "lines";
			const suffix = incrementalKind === "delta" ? " since last read" : "";
			return {
				...(notes.length > 0 ? { banner: `[${notes.join("; ")}]` } : {}),
				text: `(no ${scopeNote} matched ${patDisplay}${suffix})`,
				matchCount: 0,
			};
		}
		const bounded = tailBoundedLines(matched, options.maxLines, maxChars);
		const noun = matched.length === 1 ? "line" : "lines";
		if (bounded.charTruncated) {
			notes.push(
				`matched ${matched.length} ${noun} for ${patDisplay}; truncated to last ${maxChars} chars (${bounded.shownLines} shown)`,
			);
		} else if (bounded.truncated) {
			notes.push(`matched ${matched.length} ${noun} for ${patDisplay}; showing last ${bounded.shownLines}`);
		} else {
			notes.push(`matched ${matched.length} ${noun} for ${patDisplay}`);
		}
		const skipped = skippedNote(matched.length - bounded.shownLines);
		if (skipped) notes.push(skipped);
		return {
			banner: `[${notes.join("; ")}]`,
			text: bounded.text,
			matchCount: matched.length,
		};
	}

	const bounded = tailBoundedLines(lines, options.maxLines, maxChars);
	if (bounded.charTruncated) {
		notes.push(
			`output truncated to last ${maxChars} chars; showing last ${bounded.shownLines} of ${bounded.totalLines} lines`,
		);
	} else if (options.scrollbackTruncated && incrementalKind !== "delta") {
		notes.push(`output truncated from large scrollback; showing last ${bounded.shownLines} lines`);
	} else if (bounded.truncated) {
		notes.push(`showing last ${bounded.shownLines} of ${bounded.totalLines} lines`);
	}
	const skipped = skippedNote(bounded.totalLines - bounded.shownLines);
	if (skipped) notes.push(skipped);

	return {
		...(notes.length > 0 ? { banner: `[${notes.join("; ")}]` } : {}),
		text: bounded.text,
	};
}
