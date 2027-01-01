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

/** Removes unpaired UTF-16 surrogates while preserving valid surrogate pairs. */
export function stripUnpairedSurrogates(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				out += text[i]! + text[i + 1]!;
				i++;
			}
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) continue;
		out += text[i]!;
	}
	return out;
}

/** Truncates a clean UTF-16 string to at most `maxChars` code units without splitting surrogate pairs. */
function truncateUtf16Safe(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const limit = maxChars <= 1 ? maxChars : maxChars - 1;
	let end = limit;
	if (end > 0) {
		const lastCode = text.charCodeAt(end - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			end--;
		}
	}
	const head = text.slice(0, end);
	return maxChars <= 1 ? head : `${head}…`;
}

/** One display line from untrusted text: escapes, C0/C1 controls, format characters, and unpaired surrogates removed. */
export function sanitizeSingleLine(raw: string, maxChars = 160): string {
	const cleaned = stripUnpairedSurrogates(
		raw
			.replace(ANSI_ESCAPE_RE, " ")
			.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
			.replace(FORMAT_CHAR_RE, "")
			.replace(/\s+/g, " ")
			.trim(),
	);
	return truncateUtf16Safe(cleaned, maxChars);
}

/** One expanded body line from untrusted text: strips ANSI/controls/format chars/unpaired surrogates while preserving indentation and spacing. */
export function sanitizeBodyLine(raw: string, maxChars = 1000): string {
	const cleaned = stripUnpairedSurrogates(
		raw
			.replace(ANSI_ESCAPE_RE, "")
			.replace(/\t/g, "  ")
			.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]+/g, "")
			.replace(FORMAT_CHAR_RE, "")
			.replace(/[ \t]+$/, ""),
	);
	return truncateUtf16Safe(cleaned, maxChars);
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
