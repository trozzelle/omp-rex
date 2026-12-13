import { describe, expect, test } from "bun:test";
import {
	listRemoteHostBlocks,
	parseHostSessionFlags,
	resolveRemoteSessionsForHost,
} from "../src/rex-remote-commands.ts";
import { REX_TERMINAL_CREATOR, type RexBlockInfo, type RexServerScope } from "../src/rex.ts";

function block(blockId: string, label: string): RexBlockInfo {
	return {
		blockId,
		label,
		creatorName: REX_TERMINAL_CREATOR,
		flavor: "terminal",
		placement: "tiled",
	};
}

describe("parseHostSessionFlags", () => {
	test("parses --host and --session in split or equals forms from any position", () => {
		expect(
			parseHostSessionFlags(["--host", "studio", "--session", "dev", "api", "--writable"]),
		).toEqual({
			ok: true,
			host: "studio",
			session: "dev",
			rest: ["api", "--writable"],
		});

		expect(
			parseHostSessionFlags(["api", "--host=gpu-box", "--wake", "--session=session:s1"]),
		).toEqual({
			ok: true,
			host: "gpu-box",
			session: "session:s1",
			rest: ["api", "--wake"],
		});

		expect(parseHostSessionFlags(["api", "--writable"])).toEqual({
			ok: true,
			rest: ["api", "--writable"],
		});
	});

	test("rejects missing values, invalid hosts, duplicates, and --session without --host", () => {
		expect(parseHostSessionFlags(["--host"])).toMatchObject({ ok: false });
		expect(parseHostSessionFlags(["--host", "--writable"])).toMatchObject({ ok: false });
		expect(parseHostSessionFlags(["--host=-bad"])).toMatchObject({ ok: false });
		expect(parseHostSessionFlags(["--host", "a", "--host", "b"])).toMatchObject({ ok: false });
		expect(parseHostSessionFlags(["--session", "dev"])).toEqual({
			ok: false,
			error: "--session requires --host <host>.",
		});
		expect(parseHostSessionFlags(["--host", "studio", "--session"])).toMatchObject({ ok: false });
		expect(parseHostSessionFlags(["--host", "studio", "--session="])).toMatchObject({ ok: false });
		expect(
			parseHostSessionFlags(["--host", "studio", "--session", "a", "--session", "b"]),
		).toMatchObject({ ok: false });
	});
});

describe("resolveRemoteSessionsForHost & listRemoteHostBlocks", () => {
	test("matches exact session ID or case-insensitive label and rejects missing/ambiguous labels", async () => {
		const scopes: Array<RexServerScope | undefined> = [];
		const rex = {
			listSessions: async (_signal?: AbortSignal, scope?: RexServerScope) => {
				scopes.push(scope);
				return {
					ok: true as const,
					sessions: [
						{ sessionId: "session:s1", label: "Work" },
						{ sessionId: "session:s2", label: "Dup" },
						{ sessionId: "session:s3", label: "dup" },
					],
				};
			},
		};

		expect(await resolveRemoteSessionsForHost(rex, "studio", "session:s2")).toEqual({
			ok: true,
			sessions: [{ sessionId: "session:s2", label: "Dup" }],
		});
		expect(await resolveRemoteSessionsForHost(rex, "studio", "work")).toEqual({
			ok: true,
			sessions: [{ sessionId: "session:s1", label: "Work" }],
		});
		expect(scopes).toEqual([{ server: "studio" }, { server: "studio" }]);

		const missing = await resolveRemoteSessionsForHost(rex, "studio", "nope");
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error).toContain("has no session");

		const ambiguous = await resolveRemoteSessionsForHost(rex, "studio", "dup");
		expect(ambiguous.ok).toBe(false);
		if (!ambiguous.ok) expect(ambiguous.error).toContain("matches 2 sessions");
	});

	test("lists blocks across all remote sessions and surfaces partial warnings without failing", async () => {
		const rex = {
			listSessions: async () => ({
				ok: true as const,
				sessions: [
					{ sessionId: "session:s1", label: "main" },
					{ sessionId: "session:s2", label: "broken" },
				],
			}),
			listBlocks: async (sessionId: string) => {
				if (sessionId === "session:s1") {
					return { ok: true as const, blocks: [block("block:b1", "train")] };
				}
				return { ok: false as const, error: "timeout" };
			},
		};

		const res = await listRemoteHostBlocks(rex, "gpu");
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.blocks).toHaveLength(1);
			expect(res.blocks[0]).toEqual({
				block: block("block:b1", "train"),
				sessionId: "session:s1",
				sessionLabel: "main",
			});
			expect(res.warnings).toHaveLength(1);
			expect(res.warnings[0]).toContain("broken");
		}
	});
});
