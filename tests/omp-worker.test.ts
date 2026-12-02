import { describe, expect, test } from "bun:test";
import {
	WORKER_APPROVAL_MODES,
	WORKER_THINKING_LEVELS,
	buildOmpWorkerCommand,
	parseOmpWorkerOptions,
	pickWorkerEnv,
	type OmpWorkerOptions,
} from "../src/omp-worker.ts";

describe("worker command", () => {
	const parse = (raw: Record<string, unknown>): OmpWorkerOptions => {
		const parsed = parseOmpWorkerOptions(raw);
		if (!parsed.ok) throw new Error(parsed.error);
		return parsed.options;
	};

	test("builds interactive and print commands with optional flags and preserves original prompt", () => {
		expect(
			buildOmpWorkerCommand("/Applications/My Tools/omp", parse({ prompt: "  Line 1\nLine 2  " })),
		).toEqual(["/Applications/My Tools/omp", "--", "  Line 1\nLine 2  "]);

		expect(
			buildOmpWorkerCommand(
				"omp",
				parse({
					prompt: "Summarize diff",
					mode: "print",
					model: " anthropic/claude-sonnet-4-5 ",
					thinking: "high",
					approvalMode: "write",
					noSession: true,
					maxTime: "10m",
					maxCost: 1.5,
				}),
			),
		).toEqual([
			"omp",
			"-p",
			"--model=anthropic/claude-sonnet-4-5",
			"--thinking=high",
			"--approval-mode=write",
			"--no-session",
			"--max-time=10m",
			"--max-cost=1.5",
			"--",
			"Summarize diff",
		]);

		expect(
			buildOmpWorkerCommand("omp", parse({ prompt: "--fix-tests in src/", model: "claude-sonnet" })),
		).toEqual(["omp", "--model=claude-sonnet", "--", "--fix-tests in src/"]);

		expect(buildOmpWorkerCommand("omp", parse({ prompt: "Run checks", noSession: false }))).toEqual([
			"omp",
			"--",
			"Run checks",
		]);
	});

	test("accepts every declared thinking level and approval mode", () => {
		for (const thinking of WORKER_THINKING_LEVELS) {
			expect(parseOmpWorkerOptions({ prompt: "hi", thinking }).ok).toBe(true);
		}
		for (const approvalMode of WORKER_APPROVAL_MODES) {
			expect(parseOmpWorkerOptions({ prompt: "hi", approvalMode }).ok).toBe(true);
		}
	});

	test("rejects invalid model-supplied arguments", () => {
		const rejects = (raw: Record<string, unknown>) => expect(parseOmpWorkerOptions(raw).ok).toBe(false);

		rejects({});
		rejects({ prompt: 42 });
		rejects({ prompt: "" });
		rejects({ prompt: "   \n\t  " });
		rejects({ prompt: "hi\0there" });
		rejects({ prompt: "hi", mode: "daemon" });
		rejects({ prompt: "hi", model: "" });
		rejects({ prompt: "hi", model: "   " });
		rejects({ prompt: "hi", model: "a\nb" });
		rejects({ prompt: "hi", model: "a\rb" });
		rejects({ prompt: "hi", model: 7 });
		rejects({ prompt: "hi", thinking: "ultra" });
		rejects({ prompt: "hi", approvalMode: "none" });
		rejects({ prompt: "hi", noSession: "yes" });
		rejects({ prompt: "hi", maxTime: "" });
		rejects({ prompt: "hi", maxTime: "   " });
		rejects({ prompt: "hi", maxTime: "10 m" });
		rejects({ prompt: "hi", maxTime: "10m\n" });
		rejects({ prompt: "hi", maxCost: 0 });
		rejects({ prompt: "hi", maxCost: -1 });
		rejects({ prompt: "hi", maxCost: Number.NaN });
		rejects({ prompt: "hi", maxCost: Number.POSITIVE_INFINITY });
		rejects({ prompt: "hi", maxCost: "1" });
	});

	test("forwards only the non-empty omp profile variables, never credentials", () => {
		expect(
			pickWorkerEnv({
				OMP_PROFILE: "work",
				PI_PROFILE: "",
				PI_CODING_AGENT_DIR: "/tmp/agent",
				ANTHROPIC_API_KEY: "sk-secret",
				PATH: "/usr/bin",
			}),
		).toEqual({ OMP_PROFILE: "work", PI_CODING_AGENT_DIR: "/tmp/agent" });
	});
});
