import { describe, expect, test } from "bun:test";
import {
	checkSendSafety,
	formatPaneInspection,
	getActiveNonDefaultModes,
	isPasswordPrompt,
} from "../src/pane-introspection.ts";
import type { PaneEntry } from "../src/pane-registry.ts";
import type { RexServerScope } from "../src/rex.ts";

function makePane(overrides: Partial<PaneEntry> = {}): PaneEntry {
	return {
		blockId: "block:01a2-pane01",
		label: "dev",
		role: "owned",
		writable: true,
		wakeOnFail: false,
		placement: "split-right",
		createdAt: 1,
		state: "running",
		ports: [],
		unreadEvents: [],
		...overrides,
	};
}

describe("pane-introspection", () => {
	test("isPasswordPrompt matches cooked no-echo only, not raw-mode TUIs", () => {
		expect(isPasswordPrompt({ canonical: true, echo: false, signals: true })).toBe(true);
		expect(isPasswordPrompt({ canonical: true, echo: true, signals: true })).toBe(false);
		expect(isPasswordPrompt({ canonical: false, echo: false, signals: false })).toBe(false);
		expect(isPasswordPrompt({ canonical: false, echo: false, signals: true })).toBe(false);
	});

	test("getActiveNonDefaultModes filters to enabled non-default modes and deduplicates", () => {
		const active = getActiveNonDefaultModes({
			screen: "alternate",
			modes: [
				{ name: "auto_wrap", number: 7, set: true, default: true },
				{ name: "bracketed_paste", number: 2004, set: true },
				{ name: "alt_screen_save_cursor_clear_enter", number: 1049, set: true },
				{ name: "bracketed_paste", number: 2004, set: true },
				{ name: "mouse_tracking", number: 1000, set: false },
			],
		});
		expect(active).toEqual(["bracketed_paste", "alt_screen_save_cursor_clear_enter"]);
	});

	test("checkSendSafety blocks text on password prompt, allows keys-only, and allows override", async () => {
		const entry = makePane();
		let inputModeCalls = 0;
		const deps = {
			resolveSessionId: async () => "session:s1",
			rex: {
				queryBlockInputMode: async () => {
					inputModeCalls++;
					return {
						ok: true as const,
						inputMode: { canonical: true, echo: false, signals: true },
					};
				},
				queryBlockModes: async () => ({
					ok: true as const,
					modes: { screen: "primary" as const, modes: [] },
				}),
			},
		};

		const blocked = await checkSendSafety(deps, entry, {
			hasText: true,
			allowHiddenInput: false,
		});
		expect(blocked.allowed).toBe(false);
		if (!blocked.allowed) {
			expect(blocked.reason).toBe("password_prompt");
			expect(blocked.message).toContain("allowHiddenInput: true");
			expect(blocked.message).toContain("/rex focus pane01");
		}
		expect(inputModeCalls).toBe(1);

		// Keys-only bypasses password block and skips input_mode probe
		const keysOnly = await checkSendSafety(deps, entry, {
			hasText: false,
			allowHiddenInput: false,
		});
		expect(keysOnly).toEqual({ allowed: true, screen: "primary" });
		expect(inputModeCalls).toBe(1);

		// Explicit allowHiddenInput bypasses password block
		const overridden = await checkSendSafety(deps, entry, {
			hasText: true,
			allowHiddenInput: true,
		});
		expect(overridden).toEqual({ allowed: true, screen: "primary" });
		expect(inputModeCalls).toBe(1);
	});

	test("checkSendSafety fails open when input_mode is unsupported and warns on alternate screen", async () => {
		const scopes: Array<RexServerScope | undefined> = [];
		const entry = makePane({ host: "studio", sessionId: "session:rs1" });
		const res = await checkSendSafety(
			{
				resolveSessionId: async () => null,
				rex: {
					queryBlockInputMode: async (_s, _b, _sig, scope) => {
						scopes.push(scope);
						return { ok: false, error: "not_found" };
					},
					queryBlockModes: async (_s, _b, _sig, scope) => {
						scopes.push(scope);
						return { ok: true, modes: { screen: "alternate", modes: [] } };
					},
				},
			},
			entry,
			{ hasText: true, allowHiddenInput: false },
		);

		expect(res).toEqual({
			allowed: true,
			screen: "alternate",
			warning: "Note: pane is in alternate-screen mode (fullscreen TUI).",
		});
		expect(scopes).toEqual([{ server: "studio" }, { server: "studio" }]);
	});

	test("formatPaneInspection renders summary, cwd, password badge, screen, and active modes", () => {
		const text = formatPaneInspection(makePane({ cwd: "/repo/app" }), {
			inputMode: { canonical: true, echo: false, signals: true },
			modes: {
				screen: "alternate",
				modes: [
					{ name: "auto_wrap", number: 7, set: true, default: true },
					{ name: "bracketed_paste", number: 2004, set: true },
				],
			},
		});
		expect(text).toContain("dev");
		expect(text).toContain("cwd: /repo/app");
		expect(text).toContain("input mode: canonical=true, echo=false, signals=true [password prompt]");
		expect(text).toContain("screen: alternate");
		expect(text).toContain("active modes: bracketed_paste");
	});

	test("checkSendSafety never sends local sessionId to a remote host without a recorded session", async () => {
		let probed = false;
		const entry = makePane({ host: "studio", sessionId: undefined });
		const res = await checkSendSafety(
			{
				resolveSessionId: async () => "session:local-should-not-leak",
				rex: {
					queryBlockInputMode: async () => {
						probed = true;
						return { ok: true, inputMode: { canonical: true, echo: false, signals: true } };
					},
					queryBlockModes: async () => {
						probed = true;
						return { ok: true, modes: { screen: "primary", modes: [] } };
					},
				},
			},
			entry,
			{ hasText: true, allowHiddenInput: false },
		);
		expect(res).toEqual({ allowed: true });
		expect(probed).toBe(false);
	});
});
