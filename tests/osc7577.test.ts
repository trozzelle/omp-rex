import { describe, expect, test } from "bun:test";
import {
	OSC7577_MAX_ARGS,
	OSC7577_MAX_BYTES,
	computeOsc7577Mac,
	formatOsc7577Clear,
	formatOsc7577Report,
	hasDisallowedControlChars,
	isValidUtf8RoundTrip,
	isValidUuid,
} from "../src/osc7577.ts";

const SPEC_TOKEN = "dummy-token-replace-me";

describe("OSC 7577 official specification test vectors", () => {
	test("matches Neovim report vector byte-for-byte", () => {
		const res = formatOsc7577Report({
			pid: 74877,
			time: 1795543200,
			argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"],
			token: SPEC_TOKEN,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.sequence).toBe(
				"\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\",
			);
		}
	});

	test("matches Neovim clear vector byte-for-byte", () => {
		const res = formatOsc7577Clear({
			pid: 74877,
			time: 1795543200,
			token: SPEC_TOKEN,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.sequence).toBe(
				"\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\",
			);
		}
	});

	test("matches lazygit report with cwd byte-for-byte", () => {
		const res = formatOsc7577Report({
			pid: 74877,
			time: 1795543200,
			argv: ["lazygit"],
			cwd: "/home/user/src/project",
			token: SPEC_TOKEN,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.sequence).toBe(
				"\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\",
			);
		}
	});
});

describe("OSC 7577 validation and limits", () => {
	test("accepts multi-byte UTF-8 such as ß (C3 9F) without false C1 control rejection", () => {
		expect(hasDisallowedControlChars("/tmp/straße/project")).toBe(false);
		const res = formatOsc7577Report({
			pid: 100,
			time: 1795543200,
			argv: ["omp", "--resume", "01a165a8-7467-71cb-b28d-0704b3a35a64"],
			cwd: "/tmp/straße/project",
			token: SPEC_TOKEN,
		});
		expect(res.ok).toBe(true);
	});

	test("rejects C0, DEL, C1 control code points and lone surrogates", () => {
		expect(hasDisallowedControlChars("hello\nworld")).toBe(true);
		expect(hasDisallowedControlChars("hello\x7fworld")).toBe(true);
		expect(hasDisallowedControlChars("hello\u0085world")).toBe(true);
		expect(isValidUtf8RoundTrip("bad\uD800surrogate")).toBe(false);

		const res = formatOsc7577Report({
			pid: 100,
			time: 1795543200,
			argv: ["omp", "--system-prompt", "line1\nline2"],
			token: SPEC_TOKEN,
		});
		expect(res.ok).toBe(false);
	});

	test("rejects relative argv[0], leading dash argv[0], and relative cwd", () => {
		expect(
			formatOsc7577Report({ pid: 10, time: 1795543200, argv: ["./omp"], token: SPEC_TOKEN }).ok,
		).toBe(false);
		expect(
			formatOsc7577Report({ pid: 10, time: 1795543200, argv: ["-omp"], token: SPEC_TOKEN }).ok,
		).toBe(false);
		expect(
			formatOsc7577Report({
				pid: 10,
				time: 1795543200,
				argv: ["omp"],
				cwd: "relative/dir",
				token: SPEC_TOKEN,
			}).ok,
		).toBe(false);
	});

	test("enforces 64-arg and 2048-byte minimums", () => {
		const tooManyArgs = Array.from({ length: OSC7577_MAX_ARGS + 1 }, (_, i) => `a${i}`);
		tooManyArgs[0] = "omp";
		expect(
			formatOsc7577Report({ pid: 10, time: 1795543200, argv: tooManyArgs, token: SPEC_TOKEN }).ok,
		).toBe(false);

		const oversized = formatOsc7577Report({
			pid: 10,
			time: 1795543200,
			argv: ["omp", "--system-prompt", "x".repeat(1600)],
			cwd: "/tmp",
			token: SPEC_TOKEN,
		});
		expect(oversized.ok).toBe(false);
		expect(OSC7577_MAX_BYTES).toBe(2048);
	});

	test("validates UUIDv7 and standard UUIDs strictly", () => {
		expect(isValidUuid("01a165a8-7467-71cb-b28d-0704b3a35a64")).toBe(true);
		expect(isValidUuid("01A165A8-7467-71CB-B28D-0704B3A35A64")).toBe(true);
		expect(isValidUuid("not-a-uuid")).toBe(false);
		expect(isValidUuid("01a165a8-7467-71cb-b28d-0704b3a35a64-extra")).toBe(false);
	});

	test("computes plain SHA-256 with :token appended", () => {
		expect(computeOsc7577Mac("pid=74877:time=1795543200:clear=1", SPEC_TOKEN)).toBe(
			"c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93",
		);
	});
});
