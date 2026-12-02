import { describe, expect, test } from "bun:test";
import { sanitizeSingleLine } from "../src/text.ts";

describe("sanitizeSingleLine", () => {
	test("strips escapes, C0/C1 controls, bidi overrides, and zero-width characters from untrusted text", () => {
		// U+202E reverses display order; U+200B/U+2060 hide text; U+009B is a C1 CSI introducer
		expect(sanitizeSingleLine("safe\u202Etxt.exe\u202C name")).toBe("safetxt.exe name");
		expect(sanitizeSingleLine("ig\u200Bnore\u2060 me\uFEFF")).toBe("ignore me");
		expect(sanitizeSingleLine("a\u009B31mb\u0085c")).toBe("a 31mb c");
		expect(sanitizeSingleLine("\x1b[31mred\x1b[0m\nnext\tline")).toBe("red next line");
		expect(sanitizeSingleLine("abcdef", 4)).toBe("abc…");
	});
});
