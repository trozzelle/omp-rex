import { MAX_CAPTURE_OUTPUT_CHARS, sanitizeSingleLine, tailBoundedOutput } from "./text.ts";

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
	readonly lines: readonly string[];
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

export function compileOutputPattern(pattern: unknown, ignoreCase = false): CompilePatternResult {
	if (typeof pattern !== "string" || pattern.length === 0) {
		return { ok: false, error: "pattern must be a non-empty string." };
	}
	if (pattern.length > MAX_PATTERN_CHARS) {
		return { ok: false, error: `pattern exceeds maximum length of ${MAX_PATTERN_CHARS} characters.` };
	}
	try {
		const regex = new RegExp(pattern, ignoreCase ? "i" : "");
		return { ok: true, compiled: { regex, source: pattern, ignoreCase } };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Invalid regex pattern: ${detail}` };
	}
}

export function normalizeCaptureLines(text: string): string[] {
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
	if (normalized.length === 0) return [];
	return normalized.split("\n");
}

function slicesEqual(lines: readonly string[], start: number, anchor: readonly string[]): boolean {
	if (start < 0 || start + anchor.length > lines.length) return false;
	for (let i = 0; i < anchor.length; i++) {
		if (lines[start + i] !== anchor[i]) return false;
	}
	return true;
}

export function buildReadCursor(captured: {
	readonly text: string;
	readonly truncated?: boolean;
}): PaneReadCursor {
	const lines = normalizeCaptureLines(captured.text);
	return {
		tailAnchor: lines.slice(-READ_CURSOR_ANCHOR_LINES),
		totalLines: lines.length,
		truncated: captured.truncated === true,
	};
}

export function computeIncrementalCapture(
	prev: PaneReadCursor | undefined,
	captured: { readonly text: string; readonly truncated?: boolean },
): IncrementalCaptureResult {
	const allLines = normalizeCaptureLines(captured.text);
	const nextCursor: PaneReadCursor = {
		tailAnchor: allLines.slice(-READ_CURSOR_ANCHOR_LINES),
		totalLines: allLines.length,
		truncated: captured.truncated === true,
	};

	if (!prev) {
		return { kind: "first", lines: allLines, nextCursor };
	}
	if (prev.totalLines === 0) {
		return allLines.length === 0
			? { kind: "unchanged", lines: [], nextCursor }
			: { kind: "delta", lines: allLines, nextCursor };
	}

	const anchor = prev.tailAnchor;
	const k = anchor.length;
	if (!prev.truncated && !nextCursor.truncated && k > 0) {
		const expectedStart = prev.totalLines - k;
		if (expectedStart >= 0 && allLines.length >= prev.totalLines) {
			if (slicesEqual(allLines, expectedStart, anchor)) {
				return allLines.length === prev.totalLines
					? { kind: "unchanged", lines: [], nextCursor }
					: { kind: "delta", lines: allLines.slice(prev.totalLines), nextCursor };
			}
			if (k >= 2 && slicesEqual(allLines, expectedStart, anchor.slice(0, -1))) {
				return { kind: "delta", lines: allLines.slice(prev.totalLines - 1), nextCursor };
			}
		}
	}

	if (k >= MIN_ROLLOVER_ANCHOR_LINES) {
		for (let start = allLines.length - k; start >= 0; start--) {
			if (slicesEqual(allLines, start, anchor)) {
				const end = start + k;
				return end === allLines.length
					? { kind: "unchanged", lines: [], nextCursor }
					: { kind: "delta", lines: allLines.slice(end), nextCursor };
			}
		}
	}

	return { kind: "reset", lines: allLines, nextCursor };
}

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
		const bounded = tailBoundedOutput(matched.join("\n"), options.maxLines, maxChars);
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
		return {
			banner: `[${notes.join("; ")}]`,
			text: bounded.text,
			matchCount: matched.length,
		};
	}

	const bounded = tailBoundedOutput(lines.join("\n"), options.maxLines, maxChars);
	if (bounded.charTruncated) {
		notes.push(
			`output truncated to last ${maxChars} chars; showing last ${bounded.shownLines} of ${bounded.totalLines} lines`,
		);
	} else if (options.scrollbackTruncated && incrementalKind !== "delta") {
		notes.push(`output truncated from large scrollback; showing last ${bounded.shownLines} lines`);
	} else if (bounded.truncated) {
		notes.push(`showing last ${bounded.shownLines} of ${bounded.totalLines} lines`);
	}

	return {
		...(notes.length > 0 ? { banner: `[${notes.join("; ")}]` } : {}),
		text: bounded.text,
	};
}
