import { describe, expect, test } from "bun:test";
import {
	MAC_APP_REX_BIN,
	createRexClient,
	nodeRexProcessAdapter,
	parseProgramStatus,
	parseSessionEventLine,
	sanitizeRexLabel,
} from "../src/rex.ts";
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

	test("falls back to split-right cleanly when session.float_block fails and preserves focus: true", async () => {
		const focused: string[] = [];
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "split")
					return { ok: true, stdout: JSON.stringify({ block_ids: ["block:new2"] }) };
				if (args[0] === "api") return { ok: false, error: "bad_request" };
				if (args[0] === "block" && args[1] === "focus") {
					focused.push(args[2]);
					return { ok: true, stdout: "" };
				}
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
			focus: true,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.blockId).toBe("block:new2");
			expect(res.placement).toBe("split-right");
			expect(res.warning).toContain("float");
		}
		expect(focused).toEqual(["block:new2"]);
	});

	test("captures output, sends text/keys, closes blocks, and queries process/last_exit/ports", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "capture") return { ok: true, stdout: "line1\nline2\n" };
				if (args[0] === "block" && args[1] === "call" && args[4] === "process") {
					return {
						ok: true,
						stdout: JSON.stringify({
							foreground: { pid: 12, name: "node", cwd: "/repo" },
							last_exit: { exit_code: 1, error: "exit status 1" },
						}),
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
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });
		expect(await rex.captureBlock("block:b2")).toEqual({ ok: true, text: "line1\nline2\n" });
		expect(proc.calls[0].options?.maxTailBytes).toBeGreaterThan(0);
		expect(await rex.sendText("block:b2", "hello\n")).toEqual({ ok: true });
		expect(await rex.sendKeys("block:b2", ["ctrl+c"])).toEqual({ ok: true });
		expect(await rex.closeBlocks(["block:b2"], undefined, 1500)).toEqual({ ok: true });
		expect(proc.calls.find((c) => c.args[0] === "block" && c.args[1] === "close")?.timeoutMs).toBe(
			1500,
		);
		expect(await rex.queryBlockProcess("block:b2")).toEqual({
			ok: true,
			foreground: { pid: 12, name: "node", cwd: "/repo" },
			lastExit: { exitCode: 1, error: "exit status 1" },
		});
		expect(await rex.queryBlockPorts("block:b2")).toEqual({
			ok: true,
			ports: [{ address: "127.0.0.1", port: 3000, protocol: "tcp", pid: 12 }],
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

	test("concurrent runRex calls both fall back to MAC_APP_REX_BIN on macOS ENOENT", async () => {
		let releaseFirst!: () => void;
		let releaseSecond!: () => void;
		const firstGate = new Promise<void>((r) => {
			releaseFirst = r;
		});
		const secondGate = new Promise<void>((r) => {
			releaseSecond = r;
		});
		let rexCalls = 0;
		const proc = createMemoryRexProcessAdapter({
			platform: "darwin",
			binaries: [MAC_APP_REX_BIN],
			exec: async (bin, args) => {
				if (bin === "rex") {
					rexCalls++;
					if (rexCalls === 1) await firstGate;
					else await secondGate;
					return { ok: false, error: "rex_not_found", enoent: true };
				}
				if (args[0] === "config") return { ok: true, stdout: JSON.stringify({ resume_rules: [] }) };
				return { ok: true, stdout: JSON.stringify({ records: [] }) };
			},
		});
		const rex = createRexClient({ processPort: proc });
		const p1 = rex.queryTrustRule();
		const p2 = rex.queryResumeRecords("block:b1", 42);
		releaseFirst();
		await Promise.resolve();
		releaseSecond();
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1).toEqual({ ok: true, rule: null });
		expect(r2).toEqual({ ok: true, records: [] });
	});

	test("subscribeSessionEvents switches to MAC_APP_REX_BIN after ENOENT on macOS (including real Bun ENOENT)", async () => {
		const proc = createMemoryRexProcessAdapter({
			platform: "darwin",
			binaries: [MAC_APP_REX_BIN],
			exec: () => ({ ok: true, stdout: "" }),
		});
		const rex = createRexClient({ processPort: proc });
		const s1 = rex.subscribeSessionEvents("session:s1");
		expect(proc.eventStreams[0].bin).toBe("rex");
		proc.eventStreams[0].emitClose(null, 'ENOENT: Executable not found in $PATH: "rex"');
		s1.kill();
		const s2 = rex.subscribeSessionEvents("session:s1");
		expect(proc.eventStreams[1].bin).toBe(MAC_APP_REX_BIN);
		s2.kill();

		// Real nodeRexProcessAdapter.spawnEvents propagates ENOENT even on Bun where err.message omits "ENOENT"
		const realError = await new Promise<string | undefined>((resolve) => {
			const missing = nodeRexProcessAdapter.spawnEvents("__omp_rex_missing_bin_xyz__", []);
			missing.onClose((_code, err) => resolve(err));
		});
		expect(realError).toContain("ENOENT");
	});

	test("nodeRexProcessAdapter exec handles happy path, ENOENT, AbortSignal, timeout, maxBuffer, and streaming tail >4 MiB", async () => {
		const nulRes = await nodeRexProcessAdapter.exec(process.execPath, ["\0bad"], 1000);
		expect(nulRes.ok).toBe(false);

		const okRes = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", 'process.stdout.write("hello")'],
			2000,
		);
		expect(okRes).toEqual({ ok: true, stdout: "hello" });

		const missingRes = await nodeRexProcessAdapter.exec("__omp_rex_missing_bin_xyz__", [], 1000);
		expect(missingRes).toEqual({ ok: false, error: "rex_not_found", enoent: true });

		const ac = new AbortController();
		const abortPromise = nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", "setTimeout(() => {}, 5000)"],
			5000,
			ac.signal,
		);
		ac.abort();
		expect(await abortPromise).toEqual({ ok: false, error: "aborted" });

		const timeoutRes = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", "setTimeout(() => {}, 5000)"],
			50,
		);
		expect(timeoutRes).toEqual({ ok: false, error: "rex_timeout" });

		// Standard exec rejects >4 MiB output with rex_output_too_large
		const maxBufRes = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", 'process.stdout.write("A".repeat(4.5 * 1024 * 1024))'],
			5000,
		);
		expect(maxBufRes).toEqual({ ok: false, error: "rex_output_too_large" });

		// Streaming tail exec handles >4 MiB output cleanly and returns exact tail
		const tailRes = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", 'process.stdout.write("A".repeat(4.5 * 1024 * 1024) + "TAIL_SENTINEL\\n")'],
			5000,
			undefined,
			{ maxTailBytes: 1024 },
		);
		expect(tailRes.ok).toBe(true);
		if (tailRes.ok) {
			expect(tailRes.truncated).toBe(true);
			expect(tailRes.stdout.endsWith("TAIL_SENTINEL\n")).toBe(true);
			expect(Buffer.byteLength(tailRes.stdout, "utf8")).toBeLessThanOrEqual(1024);
		}

		// Streaming tail exec also handles ENOENT, AbortSignal, and timeout
		expect(
			await nodeRexProcessAdapter.exec("__omp_rex_missing_bin_xyz__", [], 1000, undefined, {
				maxTailBytes: 1024,
			}),
		).toEqual({ ok: false, error: "rex_not_found", enoent: true });

		const acTail = new AbortController();
		const abortTail = nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", "setTimeout(() => {}, 5000)"],
			5000,
			acTail.signal,
			{ maxTailBytes: 1024 },
		);
		acTail.abort();
		expect(await abortTail).toEqual({ ok: false, error: "aborted" });

		expect(
			await nodeRexProcessAdapter.exec(
				process.execPath,
				["-e", "setTimeout(() => {}, 5000)"],
				50,
				undefined,
				{ maxTailBytes: 1024 },
			),
		).toEqual({ ok: false, error: "rex_timeout" });
	});

	test("nodeRexProcessAdapter spawnEvents handles chunked NDJSON, deterministic kill(), and MAX_EVENT_LINE_BYTES overflow", async () => {
		// Chunked framing across writes
		const framedLines: string[] = [];
		await new Promise<void>((resolve) => {
			const s = nodeRexProcessAdapter.spawnEvents(process.execPath, [
				"-e",
				'process.stdout.write("{\\"a\\":"); setTimeout(() => { process.stdout.write("1}\\n{\\"b\\":2}"); process.exit(0); }, 10);',
			]);
			s.onLine((l) => framedLines.push(l));
			s.onClose(() => resolve());
		});
		expect(framedLines).toEqual(['{"a":1}', '{"b":2}']);

		// Deterministic sentinel-synchronized kill(): no lines after kill()
		const linesAfterKill: string[] = [];
		await new Promise<void>((resolve) => {
			const s = nodeRexProcessAdapter.spawnEvents(process.execPath, [
				"-e",
				'process.stdout.write("READY\\npartial-without-newline"); setTimeout(() => {}, 5000);',
			]);
			s.onLine((line) => {
				linesAfterKill.push(line);
				if (line === "READY") {
					s.kill();
					queueMicrotask(resolve);
				}
			});
		});
		expect(linesAfterKill).toEqual(["READY"]);

		// MAX_EVENT_LINE_BYTES overflow closes with event_line_too_large and terminates child
		const overflowErr = await new Promise<string | undefined>((resolve) => {
			const s = nodeRexProcessAdapter.spawnEvents(process.execPath, [
				"-e",
				'process.stdout.write("x".repeat(1024 * 1024 + 64)); setTimeout(() => {}, 5000);',
			]);
			s.onClose((_code, err) => resolve(err));
		});
		expect(overflowErr).toBe("event_line_too_large");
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

	test("sanitizeRexLabel trims, strips control chars and leading dashes/spaces before truncation, and caps length", () => {
		expect(sanitizeRexLabel("  Fix\nbuild\tloop  ")).toBe("Fix build loop");
		expect(sanitizeRexLabel("--flag-like")).toBe("flag-like");
		expect(sanitizeRexLabel("- --help")).toBe("help");
		expect(sanitizeRexLabel("-- -s")).toBe("s");
		expect(sanitizeRexLabel("- --force")).toBe("force");
		expect(sanitizeRexLabel("   ---   ")).toBeNull();
		expect(sanitizeRexLabel("-".repeat(70))).toBeNull();
		expect(sanitizeRexLabel(`${"-".repeat(70)} actual title`)).toBe("actual title");
		expect(sanitizeRexLabel("a".repeat(80))?.length).toBe(64);
	});

	test("waitBlock handles exit 0, non-zero exit with stdout JSON, closed, timeout, and abort", async () => {
		let mode = "zero";
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				expect(args[0]).toBe("wait");
				if (mode === "zero") return { ok: true, stdout: JSON.stringify({ exit_code: 0 }) + "\n" };
				if (mode === "nonzero") {
					return {
						ok: false,
						error: "exit status 2",
						exitCode: 2,
						stdout: JSON.stringify({ exit_code: 2, error: "exit status 2" }) + "\n",
					};
				}
				if (mode === "closed") {
					return { ok: true, stdout: JSON.stringify({ type: "block_closed", block_id: "block:b1" }) };
				}
				if (mode === "timeout") {
					return { ok: false, error: "wait timed out" };
				}
				return { ok: false, error: "aborted" };
			},
		});
		const rex = createRexClient({ processPort: proc });

		expect(await rex.waitBlock("session:s1", "block:b1", { timeoutSeconds: 30 })).toEqual({
			ok: true,
			outcome: "exited",
			exitCode: 0,
		});
		expect(proc.calls[0].args).toEqual(["wait", "-s", "session:s1", "block:b1", "--for", "30s", "--json"]);

		mode = "nonzero";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({
			ok: true,
			outcome: "exited",
			exitCode: 2,
			error: "exit status 2",
		});

		mode = "closed";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "closed" });

		mode = "timeout";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "timed_out" });

		mode = "aborted";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: false, error: "aborted" });
	});

	test("waitBlock handles multi-line JSON and does not misclassify !ok or error payloads as closed", async () => {
		let mode = "errorPayload";
		const proc = createMemoryRexProcessAdapter({
			exec: () => {
				if (mode === "errorPayload") {
					return {
						ok: false,
						error: "exec failed",
						exitCode: 1,
						stdout: JSON.stringify({ block_id: "block:b1", error: "exec failed" }),
					};
				}
				if (mode === "childExitedNoCode") {
					return {
						ok: false,
						error: "spawn error",
						exitCode: 1,
						stdout: JSON.stringify({
							type: "child_exited",
							payload: { block_id: "block:b1" },
						}),
					};
				}
				if (mode === "nonOkTimeoutBlockId") {
					return {
						ok: false,
						error: "exit status 1",
						exitCode: 1,
						stdout: JSON.stringify({ type: "timeout", block_id: "block:b1" }),
					};
				}
				if (mode === "okTimeoutPayload") {
					return {
						ok: true,
						stdout: JSON.stringify({ type: "timeout", block_id: "block:b1" }),
					};
				}
				if (mode === "nonOkBareBlockId") {
					return {
						ok: false,
						error: "exit status 1",
						exitCode: 1,
						stdout: JSON.stringify({ block_id: "block:b1" }),
					};
				}
				if (mode === "terminalClosedMidWait") {
					return {
						ok: false,
						error:
							"Command failed: rex wait -s session:s1 block:b1 --for 10s --json\nError: block …b1 closed\n",
						exitCode: 1,
						stdout: JSON.stringify({ block_id: "block:b1" }) + "\n",
					};
				}
				if (mode === "commandEchoTimeoutNotFound") {
					return {
						ok: false,
						error:
							"Command failed: rex wait -s session:s1 block:timeout-1 --for 10s --json\nError: block not found\n",
						exitCode: 3,
					};
				}
				if (mode === "connectionIoTimeout") {
					return {
						ok: false,
						error:
							"Command failed: rex wait -s session:s1 block:b1 --for 10s --json\nError: dial tcp 127.0.0.1:9000: i/o timeout\n",
						exitCode: 1,
					};
				}
				if (mode === "liveWaitTimeout") {
					return {
						ok: false,
						error:
							"Command failed: rex wait -s session:s1 block:b1 --for 1s --json\nError: wait timed out after 1s: context deadline exceeded\n",
						exitCode: 1,
					};
				}
				if (mode === "rexTimeout") {
					return { ok: false, error: "rex_timeout" };
				}
				if (mode === "prettyExit") {
					return {
						ok: true,
						stdout: JSON.stringify({ exit_code: 0 }, null, 2),
					};
				}
				if (mode === "prettyClosed") {
					return {
						ok: false,
						error: "exit status 1",
						exitCode: 1,
						stdout: JSON.stringify({ type: "block_closed", block_id: "block:b1" }, null, 2),
					};
				}
				return { ok: true, stdout: JSON.stringify({ block_id: "block:b1" }) };
			},
		});
		const rex = createRexClient({ processPort: proc });

		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: false, error: "exec failed" });
		mode = "childExitedNoCode";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: false, error: "spawn error" });
		mode = "nonOkTimeoutBlockId";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "timed_out" });
		mode = "okTimeoutPayload";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "timed_out" });
		mode = "nonOkBareBlockId";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: false, error: "exit status 1" });
		mode = "terminalClosedMidWait";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "closed" });
		mode = "commandEchoTimeoutNotFound";
		expect(await rex.waitBlock("session:s1", "block:timeout-1")).toMatchObject({ ok: false });
		mode = "connectionIoTimeout";
		expect(await rex.waitBlock("session:s1", "block:b1")).toMatchObject({ ok: false });
		mode = "liveWaitTimeout";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "timed_out" });
		mode = "rexTimeout";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "timed_out" });
		mode = "prettyExit";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({
			ok: true,
			outcome: "exited",
			exitCode: 0,
		});
		mode = "prettyClosed";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "closed" });
		mode = "bareClosed";
		expect(await rex.waitBlock("session:s1", "block:b1")).toEqual({ ok: true, outcome: "closed" });
	});

	test("focusBlock, renameBlock, renameSession, inspectSession, and queryServerStatus work and validate inputs", async () => {
		const proc = createMemoryRexProcessAdapter({
			exec: (_bin, args) => {
				if (args[0] === "session" && args[1] === "inspect") {
					return {
						ok: true,
						stdout: JSON.stringify({
							session_id: "session:s1",
							label: "omp-rex",
							active_window_id: "window:w1",
							windows: [{ window_id: "window:w1" }, { window_id: "window:w2" }],
						}),
					};
				}
				if (args[0] === "server" && args[1] === "status") {
					return {
						ok: true,
						stdout: JSON.stringify({
							rex_version: "0.1.0-preview.27",
							api_revision: 30,
							host_id: "host-1",
						}),
					};
				}
				return { ok: true, stdout: "" };
			},
		});
		const rex = createRexClient({ processPort: proc });

		expect(await rex.focusBlock("block:b1")).toEqual({ ok: true });
		expect(await rex.renameBlock("block:b1", "  --My Task  ")).toEqual({ ok: true });
		expect(proc.calls[1].args).toEqual(["block", "rename", "block:b1", "My Task"]);
		expect(await rex.renameSession("session:s1", "Work Session")).toEqual({ ok: true });
		expect(proc.calls[2].args).toEqual(["session", "rename", "session:s1", "Work Session"]);
		expect(await rex.renameBlock("block:b1", "---")).toEqual({ ok: false, error: "invalid_label" });

		expect(await rex.inspectSession("session:s1")).toEqual({
			ok: true,
			sessionId: "session:s1",
			label: "omp-rex",
			windowCount: 2,
			activeWindowId: "window:w1",
		});

		expect(await rex.queryServerStatus()).toEqual({
			ok: true,
			status: { rexVersion: "0.1.0-preview.27", apiRevision: 30, hostId: "host-1" },
		});
	});

	test("nodeRexProcessAdapter preserves stdout and exitCode on non-zero exit", async () => {
		const res = await nodeRexProcessAdapter.exec(
			process.execPath,
			["-e", "process.stdout.write(JSON.stringify({ exit_code: 3 }) + String.fromCharCode(10)); process.exit(3);"],
			2000,
		);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.exitCode).toBe(3);
			expect(res.stdout).toBe("{\"exit_code\":3}\n");
		}
	});

	test("parseProgramStatus parses enriched fields, fallbacks, progress bounds, and omits undefined fields", () => {
		expect(parseProgramStatus(null)).toBeNull();
		expect(parseProgramStatus([])).toBeNull();
		expect(parseProgramStatus({ app: "omp" })).toBeNull();
		expect(parseProgramStatus({ state: 42 })).toBeNull();

		expect(
			parseProgramStatus({
				state: "working",
				id: "task-1",
				effective_app: "omp",
				app: "node",
				kind: "agent",
				title: "Building",
				msg: "Running tests",
				message: "fallback msg",
				progress: 50,
				updated_at: "2026-12-02T15:00:00Z",
				updatedAt: "2026-12-02T14:00:00Z",
				owner: { pid: 1234, name: "omp" },
			}),
		).toEqual({
			state: "working",
			id: "task-1",
			app: "omp",
			kind: "agent",
			title: "Building",
			message: "Running tests",
			progress: 50,
			updatedAt: "2026-12-02T15:00:00Z",
			owner: { pid: 1234, name: "omp" },
		});

		// Fallback fields when preferred fields are empty/omitted
		expect(
			parseProgramStatus({
				state: "idle",
				effective_app: "",
				app: "claude",
				message: "Waiting for input",
				progress: 0,
				updated_at: "",
				updatedAt: "2026-12-02T15:01:00Z",
			}),
		).toEqual({
			state: "idle",
			app: "claude",
			message: "Waiting for input",
			progress: 0,
			updatedAt: "2026-12-02T15:01:00Z",
		});

		expect(parseProgramStatus({ state: "done", progress: 100 })).toEqual({
			state: "done",
			progress: 100,
		});

		// Invalid/out-of-range progress, empty strings, and malformed owner are omitted cleanly
		for (const badProgress of [-1, 101, Number.NaN, Number.POSITIVE_INFINITY, "50"]) {
			expect(
				parseProgramStatus({
					state: "working",
					id: "",
					effective_app: "",
					app: "",
					kind: "",
					title: "",
					progress: badProgress,
					updated_at: "",
					updatedAt: "",
					owner: { pid: "bad", name: "omp" },
				}),
			).toEqual({ state: "working" });
		}
		expect(parseProgramStatus({ state: "working", owner: { pid: 12 } })).toEqual({
			state: "working",
		});
		expect(parseProgramStatus({ state: "working", owner: { pid: Number.NaN, name: "omp" } })).toEqual({
			state: "working",
		});
	});

	test("parseSessionEventLine marks root status records and root removals from the documented `ids` field", () => {
		const wrap = (name: string, payload: Record<string, unknown>) =>
			JSON.stringify({
				type: "session_event",
				payload: {
					event: {
						type: "block_event",
						payload: {
							block_id: "block:b1",
							creator_name: "com.superlogical.terminal",
							name,
							payload,
						},
					},
				},
			});

		expect(
			parseSessionEventLine(
				wrap("program_status_changed", {
					id: "sub-1",
					record: { state: "working", id: "sub-1", effective_app: "omp", title: "Lint" },
				}),
			),
		).toEqual({
			kind: "program_status_changed",
			blockId: "block:b1",
			root: false,
			status: { state: "working", id: "sub-1", app: "omp", title: "Lint" },
		});

		expect(
			parseSessionEventLine(
				wrap("program_status_changed", {
					record: { state: "idle" },
				}),
			),
		).toEqual({
			kind: "program_status_changed",
			blockId: "block:b1",
			root: true,
			status: { state: "idle" },
		});

		// A record whose own id names a child is never root, even with an empty event id
		expect(
			parseSessionEventLine(wrap("program_status_changed", { id: "", record: { state: "done", id: "sub-2" } })),
		).toMatchObject({ kind: "program_status_changed", root: false });

		const removed = (payload: Record<string, unknown>) =>
			parseSessionEventLine(wrap("program_status_removed", payload));
		expect(removed({ ids: ["sub-1"], reason: "clear" })).toEqual({
			kind: "program_status_removed",
			blockId: "block:b1",
			root: false,
		});
		expect(removed({ ids: ["", "sub-1"], reason: "prompt" })).toEqual({
			kind: "program_status_removed",
			blockId: "block:b1",
			root: true,
		});
		expect(removed({ ids: [""], reason: "clear" })).toMatchObject({ root: true });
		// The undocumented singular `id` field is not a removal list
		expect(removed({ id: "" })).toMatchObject({ root: false });
	});

	test("listSessions parses valid session lists and rejects malformed payloads", async () => {
		let mode: "valid" | "missingArray" | "badJson" | "error" = "valid";
		const proc = createMemoryRexProcessAdapter({
			exec: () => {
				if (mode === "valid") {
					return {
						ok: true,
						stdout: JSON.stringify({
							sessions: [
								{ session_id: "session:s1", label: "main" },
								{ session_id: "session:s2" },
								{ label: "missing-id" },
							],
						}),
					};
				}
				if (mode === "missingArray") {
					return { ok: true, stdout: JSON.stringify({ sessions: "nope" }) };
				}
				if (mode === "badJson") {
					return { ok: true, stdout: "not-json" };
				}
				return { ok: false, error: "rex_timeout" };
			},
		});
		const rex = createRexClient({ processPort: proc });

		expect(await rex.listSessions()).toEqual({
			ok: true,
			sessions: [
				{ sessionId: "session:s1", label: "main" },
				{ sessionId: "session:s2", label: "" },
			],
		});
		expect(proc.calls[0].args).toEqual(["ls", "--json"]);

		mode = "missingArray";
		expect(await rex.listSessions()).toEqual({ ok: false, error: "invalid_rex_session_list" });

		mode = "badJson";
		expect(await rex.listSessions()).toEqual({ ok: false, error: "invalid_rex_session_list" });

		mode = "error";
		expect(await rex.listSessions()).toEqual({ ok: false, error: "rex_timeout" });
	});

	test("queryBlockProgramStatus parses root and child records, validates IDs, and rejects malformed responses", async () => {
		let mode: "rootAndChild" | "empty" | "childOnly" | "malformed" | "badJson" | "error" =
			"rootAndChild";
		const proc = createMemoryRexProcessAdapter({
			exec: () => {
				if (mode === "rootAndChild") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [
								{
									id: "worker-1",
									state: "working",
									effective_app: "omp",
									kind: "subagent",
									title: "Worker 1",
									progress: 40,
								},
								{
									id: "",
									state: "waiting",
									app: "omp",
									msg: "Waiting for worker",
									updated_at: "2026-12-02T15:05:00Z",
									owner: { pid: 99, name: "omp" },
								},
								{ invalid: true },
							],
						}),
					};
				}
				if (mode === "empty") {
					return { ok: true, stdout: JSON.stringify({ records: [] }) };
				}
				if (mode === "childOnly") {
					return {
						ok: true,
						stdout: JSON.stringify({
							records: [{ id: "worker-1", state: "working" }],
						}),
					};
				}
				if (mode === "malformed") {
					return { ok: true, stdout: JSON.stringify({ records: null }) };
				}
				if (mode === "badJson") {
					return { ok: true, stdout: "{oops" };
				}
				return { ok: false, error: "rex_not_found" };
			},
		});
		const rex = createRexClient({ processPort: proc });

		expect(await rex.queryBlockProgramStatus("-bad", "block:b1")).toEqual({
			ok: false,
			error: "invalid_rex_session",
		});
		expect(await rex.queryBlockProgramStatus("session:s1", "-bad")).toEqual({
			ok: false,
			error: "invalid_rex_block",
		});
		expect(proc.calls).toHaveLength(0);

		const res = await rex.queryBlockProgramStatus("session:s1", "block:b1");
		expect(res).toEqual({
			ok: true,
			records: [
				{
					state: "working",
					id: "worker-1",
					app: "omp",
					kind: "subagent",
					title: "Worker 1",
					progress: 40,
				},
				{
					state: "waiting",
					app: "omp",
					message: "Waiting for worker",
					updatedAt: "2026-12-02T15:05:00Z",
					owner: { pid: 99, name: "omp" },
				},
			],
			root: {
				state: "waiting",
				app: "omp",
				message: "Waiting for worker",
				updatedAt: "2026-12-02T15:05:00Z",
				owner: { pid: 99, name: "omp" },
			},
		});
		expect(proc.calls[0].args).toEqual([
			"api",
			"call",
			"com.superlogical.terminal.program_status",
			JSON.stringify({ session_id: "session:s1", block_id: "block:b1", args: {} }),
		]);

		mode = "empty";
		expect(await rex.queryBlockProgramStatus("session:s1", "block:b1")).toEqual({
			ok: true,
			records: [],
			root: null,
		});

		mode = "childOnly";
		expect(await rex.queryBlockProgramStatus("session:s1", "block:b1")).toEqual({
			ok: true,
			records: [{ state: "working", id: "worker-1" }],
			root: null,
		});

		mode = "malformed";
		expect(await rex.queryBlockProgramStatus("session:s1", "block:b1")).toEqual({
			ok: false,
			error: "invalid_program_status_response",
		});

		mode = "badJson";
		expect(await rex.queryBlockProgramStatus("session:s1", "block:b1")).toEqual({
			ok: false,
			error: "invalid_program_status_response",
		});

		mode = "error";
		expect(await rex.queryBlockProgramStatus("session:s1", "block:b1")).toEqual({
			ok: false,
			error: "rex_not_found",
		});
	});
});
