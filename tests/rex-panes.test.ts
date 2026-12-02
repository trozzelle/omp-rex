import { describe, expect, test } from "bun:test";
import { MAC_APP_REX_BIN, createRexClient, nodeRexProcessAdapter } from "../src/rex.ts";
import { createMemoryRexProcessAdapter } from "./adapters.ts";

describe("RexClient pane and event operations", () => {
	test("inspects a block and lists session blocks", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "block" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							block: {
								block_id: "block:b1",
								label: "shell",
								creator_name: "com.superlogical.terminal",
								flavor: "com.superlogical.terminal.shell",
								placement: "placed",
								window_id: "window:w1",
							},
						}),
					};
				}
				if (args[0] === "block" && args[1] === "ls") {
					return {
						ok: true,
						stdout: JSON.stringify({
							blocks: [
								{
									block_id: "block:b1",
									label: "shell",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
								{
									block_id: "block:b2",
									label: "dev",
									creator_name: "com.superlogical.terminal",
									flavor: "com.superlogical.terminal.shell",
									placement: "placed",
								},
							],
						}),
					};
				}
				return { ok: false, error: "unexpected" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const inspected = await rex.inspectBlock("block:b1");
		expect(inspected).toEqual({
			ok: true,
			sessionId: "session:s1",
			block: {
				blockId: "block:b1",
				label: "shell",
				creatorName: "com.superlogical.terminal",
				flavor: "com.superlogical.terminal.shell",
				placement: "placed",
				windowId: "window:w1",
			},
		});
		const listed = await rex.listBlocks("session:s1");
		expect(listed.ok).toBe(true);
		if (listed.ok) expect(listed.blocks).toHaveLength(2);
		expect(proc.calls[1].args).toEqual(["block", "ls", "-s", "session:s1", "--json", "--short=false"]);
	});

	test("spawns split, window, and float panes with expected CLI flags", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split" || args[0] === "run") {
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:new1"] }) };
				}
				if (args[0] === "api" && args[1] === "call" && args[2] === "session.float_block") {
					return { ok: true, stdout: JSON.stringify({ layer_id: "layer:1", revision: 2 }) };
				}
				if (args[0] === "block" && args[1] === "focus") {
					return { ok: true, stdout: "" };
				}
				return { ok: false, error: "unexpected" };
			},
		});
		const rex = createRexClient({ processPort: proc });

		const splitRes = await rex.spawnBlock({
			sessionId: "session:s1",
			anchorBlockId: "block:self",
			command: ["bun", "run", "dev"],
			cwd: "/repo",
			label: "dev",
			placement: "split-below",
			ratio: 35,
			focus: false,
			keepOpen: true,
			shell: "login",
		});
		expect(splitRes).toEqual({ ok: true, blockId: "block:new1", placement: "split-below" });
		expect(proc.calls[0].args).toEqual([
			"split",
			"-s",
			"session:s1",
			"-b",
			"block:self",
			"--split=below",
			"--ratio=35",
			"--cwd=/repo",
			"--label=dev",
			"--focus=false",
			"--keep-open",
			"--json",
			"--",
			"bun",
			"run",
			"dev",
		]);

		const windowRes = await rex.spawnBlock({
			sessionId: "session:s1",
			anchorBlockId: "block:self",
			command: ["htop"],
			cwd: "/repo",
			label: "top",
			placement: "window",
			focus: false,
			keepOpen: false,
			shell: "none",
		});
		expect(windowRes).toEqual({ ok: true, blockId: "block:new1", placement: "window" });
		expect(proc.calls[1].args).toEqual([
			"run",
			"-s",
			"session:s1",
			"--cwd=/repo",
			"--label=top",
			"--focus=false",
			"--shell=none",
			"--json",
			"--",
			"htop",
		]);

		const floatRes = await rex.spawnBlock({
			sessionId: "session:s1",
			anchorBlockId: "block:self",
			command: ["git", "rebase", "-i"],
			cwd: "/repo",
			label: "rebase",
			placement: "float",
			focus: true,
			keepOpen: true,
			shell: "interactive",
		});
		expect(floatRes).toEqual({ ok: true, blockId: "block:new1", placement: "float" });
		expect(proc.calls.some((c) => c.args[2] === "session.float_block")).toBe(true);
		expect(proc.calls.some((c) => c.args[0] === "block" && c.args[1] === "focus")).toBe(true);
	});

	test("falls back to split-right cleanly when session.float_block fails", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split")
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:new2"] }) };
				if (args[0] === "api") return { ok: false, error: "bad_request" };
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const res = await rex.spawnBlock({
			sessionId: "session:s1",
			anchorBlockId: "block:self",
			command: ["htop"],
			cwd: "/repo",
			label: "htop",
			placement: "float",
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.blockId).toBe("block:new2");
			expect(res.placement).toBe("split-right");
			expect(res.warning).toContain("float");
		}
	});

	test("captures output, sends text/keys, closes blocks, and queries process/ports/status", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") return { ok: true, stdout: "line1\nline2\n" };
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return {
						ok: true,
						stdout: JSON.stringify({ foreground: { pid: 12, name: "node", cwd: "/repo" } }),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "ports") {
					return {
						ok: true,
						stdout: JSON.stringify({
							status: "ok",
							ports: [{ address: "127.0.0.1", port: 3000, protocol: "tcp", pid: 12 }],
						}),
					};
				}
				if (args[0] === "block" && args[1] === "call" && args[4] === "program_status") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [{ state: "error", app: "omp", msg: "build failed" }],
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		expect(await rex.captureBlock("block:b2")).toEqual({ ok: true, text: "line1\nline2\n" });
		expect(await rex.sendText("block:b2", "hello\n")).toEqual({ ok: true });
		expect(await rex.sendKeys("block:b2", ["ctrl+c"])).toEqual({ ok: true });
		expect(await rex.closeBlocks(["block:b2"])).toEqual({ ok: true });
		expect(await rex.queryBlockProcess("block:b2")).toEqual({
			ok: true,
			foreground: { pid: 12, name: "node", cwd: "/repo" },
		});
		expect(await rex.queryBlockPorts("block:b2")).toEqual({
			ok: true,
			ports: [{ address: "127.0.0.1", port: 3000, protocol: "tcp", pid: 12 }],
		});
		expect(await rex.queryBlockProgramStatus("block:b2")).toEqual({
			ok: true,
			status: { state: "error", app: "omp", message: "build failed" },
		});
		expect(proc.calls.find((c) => c.args[0] === "send")?.args).toEqual([
			"send",
			"-b",
			"block:b2",
			"--",
			"hello\n",
		]);
		expect(proc.calls.find((c) => c.args[0] === "send-key")?.args).toEqual([
			"send-key",
			"-b",
			"block:b2",
			"--",
			"ctrl+c",
		]);
	});

	test("rejects invalid block/session IDs and empty inputs", async () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const rex = createRexClient({ processPort: proc });
		expect(await rex.inspectBlock("-bad")).toEqual({ ok: false, error: "invalid_rex_block" });
		expect(await rex.listBlocks("-bad")).toEqual({ ok: false, error: "invalid_rex_session" });
		expect(await rex.sendKeys("block:b1", [])).toEqual({ ok: false, error: "empty_keys" });
		expect(await rex.closeBlocks([])).toEqual({ ok: true });
		expect(await rex.closeBlocks(["-bad"])).toEqual({ ok: false, error: "invalid_rex_block" });
		expect(proc.calls).toHaveLength(0);
	});

	test("rejects NUL bytes in cwd, label, text, and keys and rejects invalid sessionId in subscribeSessionEvents", async () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const rex = createRexClient({ processPort: proc });
		expect(
			await rex.spawnBlock({
				sessionId: "session:s1",
				anchorBlockId: "block:self",
				command: ["bun", "dev"],
				cwd: "/repo\0bad",
				label: "dev",
				placement: "split-right",
			}),
		).toEqual({ ok: false, error: "invalid_input" });
		expect(
			await rex.spawnBlock({
				sessionId: "session:s1",
				anchorBlockId: "block:self",
				command: ["bun", "dev"],
				cwd: "/repo",
				label: "dev\0bad",
				placement: "split-right",
			}),
		).toEqual({ ok: false, error: "invalid_input" });
		expect(await rex.sendText("block:b1", "hi\0there")).toEqual({
			ok: false,
			error: "invalid_input",
		});
		expect(await rex.sendKeys("block:b1", ["ctrl+c\0"])).toEqual({
			ok: false,
			error: "invalid_input",
		});
		expect(proc.calls).toHaveLength(0);

		const closedErrors: Array<string | undefined> = [];
		const badStream = rex.subscribeSessionEvents("-bad");
		badStream.onClose((_code, err) => closedErrors.push(err));
		expect(proc.eventStreams).toHaveLength(0);
		expect(closedErrors).toEqual(["invalid_rex_session"]);
	});

	test("subscribeSessionEvents switches to MAC_APP_REX_BIN after ENOENT on macOS", () => {
		const proc = createMemoryRexProcessAdapter({
			platform: "darwin",
			binaries: [MAC_APP_REX_BIN],
			exec: () => ({ ok: true, stdout: "" }),
		});
		const rex = createRexClient({ processPort: proc });
		const s1 = rex.subscribeSessionEvents("session:s1");
		expect(proc.eventStreams[0].bin).toBe("rex");
		proc.eventStreams[0].emitClose(null, "spawn rex ENOENT");
		s1.kill();
		const s2 = rex.subscribeSessionEvents("session:s1");
		expect(proc.eventStreams[1].bin).toBe(MAC_APP_REX_BIN);
		s2.kill();
	});

	test("nodeRexProcessAdapter catches synchronous NUL throws and suppresses lines after kill()", async () => {
		const nulRes = await nodeRexProcessAdapter.exec(process.execPath, ["\0bad"], 1000);
		expect(nulRes.ok).toBe(false);

		const lines: string[] = [];
		const stream = nodeRexProcessAdapter.spawnEvents(process.execPath, [
			"-e",
			'process.stdout.write("partial-without-newline"); setTimeout(() => {}, 5000);',
		]);
		stream.onLine((l) => lines.push(l));
		await new Promise((r) => setTimeout(r, 80));
		stream.kill();
		await new Promise((r) => setTimeout(r, 80));
		expect(lines).toEqual([]);
	});

	test("subscribes to session events via spawnEvents", () => {
		const proc = createMemoryRexProcessAdapter({ exec: () => ({ ok: true, stdout: "" }) });
		const rex = createRexClient({ processPort: proc });
		const lines: string[] = [];
		const stream = rex.subscribeSessionEvents("session:s1");
		stream.onLine((line) => lines.push(line));
		proc.eventStreams[0].emitLine('{"type":"session_event"}');
		expect(lines).toEqual(['{"type":"session_event"}']);
		expect(proc.eventStreams[0].args).toEqual(["events", "-s", "session:s1", "--json"]);
		stream.kill();
		expect(proc.eventStreams[0].killed).toBe(true);
	});
});
