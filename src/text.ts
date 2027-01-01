export interface TailBoundedOutput {
	readonly text: string;
	readonly totalLines: number;
	readonly shownLines: number;
	readonly truncated: boolean;
	readonly charTruncated: boolean;
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// Format characters (bidi overrides, zero-width spaces/joiners) render invisibly or reorder text.
const FORMAT_CHAR_RE = /\p{Cf}+/gu;

/** One display line from untrusted text: escapes, C0/C1 controls, and format characters removed. */
export function sanitizeSingleLine(raw: string, maxChars = 160): string {
	const cleaned = raw
		.replace(ANSI_ESCAPE_RE, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
		.replace(FORMAT_CHAR_RE, "")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return maxChars <= 1 ? cleaned.slice(0, maxChars) : `${cleaned.slice(0, maxChars - 1)}…`;
}

/** One expanded body line from untrusted text: strips ANSI/controls/format chars while preserving indentation and spacing. */
export function sanitizeBodyLine(raw: string, maxChars = 1000): string {
	const cleaned = raw
		.replace(ANSI_ESCAPE_RE, "")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]+/g, "")
		.replace(FORMAT_CHAR_RE, "")
		.replace(/[ \t]+$/, "");
	if (cleaned.length <= maxChars) return cleaned;
	return maxChars <= 1 ? cleaned.slice(0, maxChars) : `${cleaned.slice(0, maxChars - 1)}…`;
}

export function safeMarkdownFence(content: string): string {
	let maxRun = 2;
	const matches = content.match(/`+/g);
	if (matches) {
		for (const run of matches) {
			if (run.length > maxRun) maxRun = run.length;
		}
	}
	return "`".repeat(maxRun + 1);
}

export function tailBoundedOutput(
	text: string,
	maxLines: number,
	maxChars: number,
): TailBoundedOutput {
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
	if (normalized.length === 0) {
		return { text: "", totalLines: 0, shownLines: 0, truncated: false, charTruncated: false };
	}
	return tailBoundedLines(normalized.split("\n"), maxLines, maxChars);
}

/** `tailBoundedOutput` over lines that are already normalized and split. */
export function tailBoundedLines(
	allLines: readonly string[],
	maxLines: number,
	maxChars: number,
): TailBoundedOutput {
	if (allLines.length === 0) {
		return { text: "", totalLines: 0, shownLines: 0, truncated: false, charTruncated: false };
	}
	let shownLines = Math.min(allLines.length, maxLines);
	let joined = (allLines.length <= maxLines ? allLines : allLines.slice(-maxLines)).join("\n");
	let truncated = allLines.length > maxLines;
	let charTruncated = false;
	if (joined.length > maxChars) {
		joined = joined.slice(joined.length - maxChars);
		shownLines = joined.split("\n").length;
		truncated = true;
		charTruncated = true;
	}
	return {
		text: joined,
		totalLines: allLines.length,
		shownLines,
		truncated,
		charTruncated,
	};
}

export const MAX_CAPTURE_OUTPUT_CHARS = 65_536;
