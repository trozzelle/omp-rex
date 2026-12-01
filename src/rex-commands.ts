import type { OmpRexConfig } from "./config.ts";
import { shortBlockId, type PaneEntry, type PaneRegistry } from "./pane-registry.ts";
import type { WatcherStatus } from "./pane-watcher.ts";
import type { RexBlockInfo, RexClient, RuleVariant } from "./rex.ts";

export interface RexCommandResult {
	readonly message: string;
	readonly level: "info" | "warning" | "error";
}

export interface RexCommandDeps {
	readonly rex: Pick<
		RexClient,
		| "queryTrustRule"
		| "queryResumeRecords"
		| "detectRuleDrift"
		| "renderRule"
		| "writeRuleFile"
		| "listBlocks"
		| "closeBlocks"
		| "queryBlockProcess"
		| "queryBlockPorts"
	>;
	readonly registry: PaneRegistry;
	readonly config: OmpRexConfig;
	readonly configWarning?: string;
	readonly rexBlock: string | null;
	readonly ownerPid: number;
	readonly watcherStatus: () => WatcherStatus;
	readonly resolveSessionId: () => Promise<string | null>;
	readonly onRegistryChanged: () => void;
	readonly nowMs?: () => number;
}

const SUBCOMMANDS = ["status", "panes", "watch", "unwatch", "clean", "rule"] as const;
const WATCH_FLAGS = ["--writable", "--readonly", "--wake", "--no-wake"] as const;
const RULE_ARGS = ["full", "minimal", "--write"] as const;

export function getRexArgumentCompletions(
	prefix: string,
	registry?: PaneRegistry,
): Array<{ value: string; label: string }> | null {
	const hasTrailingSpace = /\s$/.test(prefix);
	const tokens = prefix.trim().split(/\s+/).filter(Boolean);

	if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
		const partial = (tokens[0] ?? "").toLowerCase();
		const matches = SUBCOMMANDS.filter((s) => s.startsWith(partial)).map((s) => ({
			value: s,
			label: s,
		}));
		return matches.length > 0 ? matches : null;
	}

	const sub = tokens[0].toLowerCase();
	const current = hasTrailingSpace ? "" : (tokens[tokens.length - 1] ?? "").toLowerCase();

	if (sub === "watch") {
		if (tokens.length >= 2 && (hasTrailingSpace || current.startsWith("-"))) {
			const used = new Set(tokens.slice(2));
			const matches = WATCH_FLAGS.filter((f) => !used.has(f) && f.startsWith(current)).map((f) => ({
				value: f,
				label: f,
			}));
			return matches.length > 0 ? matches : null;
		}
		return null;
	}

	if (sub === "unwatch" && registry) {
		const watched = registry.list().filter((e) => e.role === "watched");
		const matches = watched
			.filter(
				(e) =>
					e.label.toLowerCase().startsWith(current) ||
					shortBlockId(e.blockId).toLowerCase().startsWith(current) ||
					e.blockId.toLowerCase().startsWith(current),
			)
			.map((e) => ({ value: shortBlockId(e.blockId), label: `${e.label} [${shortBlockId(e.blockId)}]` }));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "rule") {
		const used = new Set(tokens.slice(1));
		const matches = RULE_ARGS.filter((a) => !used.has(a) && a.startsWith(current)).map((a) => ({
			value: a,
			label: a,
		}));
		return matches.length > 0 ? matches : null;
	}

	return null;
}

function resolveLiveBlockTarget(
	target: string,
	blocks: readonly RexBlockInfo[],
): { ok: true; block: RexBlockInfo } | { ok: false; error: string } {
	const trimmed = target.trim();
	const exact = blocks.find((b) => b.blockId === trimmed);
	if (exact) return { ok: true, block: exact };

	const lower = trimmed.toLowerCase();
	const suffixMatches = blocks.filter((b) => b.blockId.toLowerCase().endsWith(lower));
	if (suffixMatches.length === 1) return { ok: true, block: suffixMatches[0] };
	if (suffixMatches.length > 1) {
		return {
			ok: false,
			error: `Target "${trimmed}" is ambiguous (${suffixMatches.map((b) => `${b.label} [${shortBlockId(b.blockId)}]`).join(", ")}).`,
		};
	}

	const labelMatches = blocks.filter((b) => b.label.toLowerCase() === lower);
	if (labelMatches.length === 1) return { ok: true, block: labelMatches[0] };
	if (labelMatches.length > 1) {
		return {
			ok: false,
			error: `Label "${trimmed}" is ambiguous (${labelMatches.map((b) => `${b.label} [${shortBlockId(b.blockId)}]`).join(", ")}). Use block ID or short ID.`,
		};
	}

	return {
		ok: false,
		error: `Block "${trimmed}" not found in current Rex session. Run /rex panes to see available blocks.`,
	};
}

function formatPaneRow(entry: PaneEntry): string {
	const mode = entry.writable ? "rw" : "ro";
	const wake = entry.wakeOnFail ? ", wake" : "";
	const state =
		entry.state === "exited" && entry.lastExit
			? `exited(${entry.lastExit.exitCode})`
			: entry.foreground
				? `running: ${entry.foreground.name}`
				: entry.state;
	const ports =
		entry.ports.length > 0
			? `, ports: ${entry.ports.map((p) => `${p.address}:${p.port}`).join(", ")}`
			: "";
	return `  - ${entry.label} [${shortBlockId(entry.blockId)}] (${entry.role}, ${mode}${wake}, ${state}${ports})`;
}

export async function runRexCommand(
	rawArgs: string,
	deps: RexCommandDeps,
): Promise<RexCommandResult> {
	const nowMs = deps.nowMs ?? (() => Date.now());
	const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
	const sub = (tokens[0] ?? "status").toLowerCase();

	if (sub === "rule") {
		const writeFlag = tokens.includes("--write");
		const variant: RuleVariant = tokens.includes("minimal") ? "minimal" : "full";
		if (writeFlag) {
			try {
				const written = deps.rex.writeRuleFile(variant);
				return {
					level: "info",
					message: [
						`Wrote Rex ${variant} rule for omp >= 19.3.0 to ${written.path} (mode 0600).`,
						`Add \`require("omp-resume")\` to ${written.initLuaPath}, then run:`,
						"  rex config check && rex config reload",
					].join("\n"),
				};
			} catch (err) {
				return {
					level: "error",
					message: `Failed to write Rex rule: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}
		const rendered = deps.rex.renderRule(variant);
		return {
			level: "info",
			message: [
				rendered.lua.trimEnd(),
				"",
				`After adding to ${rendered.initLuaHint}, run: rex config check && rex config reload`,
			].join("\n"),
		};
	}

	if (sub === "panes") {
		if (!deps.rexBlock) {
			return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
		}
		const sessionId = await deps.resolveSessionId();
		const tracked = deps.registry.list();
		const lines: string[] = [];

		if (tracked.length === 0) {
			lines.push("Tracked panes: none");
		} else {
			lines.push(`Tracked panes (${tracked.length}):`);
			for (const entry of tracked) {
				lines.push(formatPaneRow(entry));
			}
		}

		if (sessionId) {
			const listed = await deps.rex.listBlocks(sessionId);
			if (listed.ok) {
				const siblings = listed.blocks.filter(
					(b) =>
						b.blockId !== deps.rexBlock &&
						!deps.registry.has(b.blockId) &&
						b.creatorName === "com.superlogical.terminal",
				);
				if (siblings.length > 0) {
					lines.push(`Untracked sibling terminal blocks (${siblings.length}):`);
					for (const b of siblings) {
						lines.push(`  - ${b.label || "(unlabeled)"} [${shortBlockId(b.blockId)}] (${b.blockId})`);
					}
					lines.push("Run `/rex watch <id> [--writable] [--wake]` to attach one.");
				}
			}
		}
		return { level: "info", message: lines.join("\n") };
	}

	if (sub === "watch") {
		if (!deps.rexBlock) {
			return { level: "warning", message: "Not running inside a Rex pane (REX_BLOCK unset)." };
		}
		const target = tokens[1];
		if (!target || target.startsWith("-")) {
			return {
				level: "warning",
				message: "Usage: /rex watch <target> [--writable|--readonly] [--wake|--no-wake]",
			};
		}
		const sessionId = await deps.resolveSessionId();
		if (!sessionId) {
			return { level: "error", message: "Could not resolve current Rex session ID." };
		}

		const flags = new Set(tokens.slice(2));
		let writable: boolean | undefined;
		if (flags.has("--writable")) writable = true;
		else if (flags.has("--readonly")) writable = false;

		let wakeOnFail: boolean | undefined;
		if (flags.has("--wake")) wakeOnFail = true;
		else if (flags.has("--no-wake")) wakeOnFail = false;

		const listed = await deps.rex.listBlocks(sessionId);
		if (!listed.ok) {
			return { level: "error", message: `Failed to list Rex blocks: ${listed.error}` };
		}
		const resolved = resolveLiveBlockTarget(target, listed.blocks);
		if (!resolved.ok) {
			return { level: "warning", message: resolved.error };
		}
		const block = resolved.block;
		if (block.blockId === deps.rexBlock) {
			return { level: "warning", message: "Refusing to watch the current OMP pane itself." };
		}
		if (block.creatorName !== "com.superlogical.terminal") {
			return {
				level: "warning",
				message: `Block ${shortBlockId(block.blockId)} is not a terminal block (${block.creatorName}).`,
			};
		}

		const existing = deps.registry.get(block.blockId);
		const entry = deps.registry.upsertWatched({
			blockId: block.blockId,
			label: block.label || shortBlockId(block.blockId),
			...(writable !== undefined ? { writable } : {}),
			...(wakeOnFail !== undefined ? { wakeOnFail } : {}),
			createdAt: nowMs(),
		});

		const [procRes, portsRes] = await Promise.all([
			deps.rex.queryBlockProcess(block.blockId),
			deps.rex.queryBlockPorts(block.blockId),
		]);
		if (procRes.ok) deps.registry.recordForeground(block.blockId, procRes.foreground, nowMs());
		if (portsRes.ok) deps.registry.recordPorts(block.blockId, portsRes.ports);

		deps.onRegistryChanged();

		const note =
			existing?.role === "owned"
				? `Updated owned pane "${entry.label}" [${shortBlockId(entry.blockId)}] (wake=${entry.wakeOnFail}).`
				: `Watching "${entry.label}" [${shortBlockId(entry.blockId)}] (${entry.writable ? "rw" : "ro"}, wake=${entry.wakeOnFail}).`;
		return { level: "info", message: note };
	}

	if (sub === "unwatch") {
		const target = tokens[1];
		if (!target) {
			return { level: "warning", message: "Usage: /rex unwatch <target>" };
		}
		const resolved = deps.registry.resolveTarget(target);
		if (!resolved.ok) {
			return { level: "warning", message: resolved.error };
		}
		if (resolved.entry.role === "owned") {
			return {
				level: "warning",
				message: `"${resolved.entry.label}" is an owned companion pane. Use /rex clean or rex_pane close instead.`,
			};
		}
		deps.registry.remove(resolved.entry.blockId);
		deps.onRegistryChanged();
		return {
			level: "info",
			message: `Stopped watching "${resolved.entry.label}" [${shortBlockId(resolved.entry.blockId)}] (pane left open).`,
		};
	}

	if (sub === "clean") {
		const owned = deps.registry.list().filter((e) => e.role === "owned");
		if (owned.length === 0) {
			return { level: "info", message: "No owned companion panes to close." };
		}
		const closed = await deps.rex.closeBlocks(owned.map((e) => e.blockId));
		if (!closed.ok) {
			return { level: "error", message: `Failed to close owned panes: ${closed.error}` };
		}
		deps.registry.clearOwned();
		deps.onRegistryChanged();
		return {
			level: "info",
			message: `Closed ${owned.length} owned companion ${owned.length === 1 ? "pane" : "panes"} (watched panes untouched).`,
		};
	}

	if (sub !== "status") {
		return {
			level: "warning",
			message: `Unknown /rex subcommand "${sub}". Usage: /rex [status | panes | watch <target> [--writable|--readonly] [--wake|--no-wake] | unwatch <target> | clean | rule [full|minimal] [--write]]`,
		};
	}

	const sessionId = deps.rexBlock ? await deps.resolveSessionId() : null;
	const allPanes = deps.registry.list();
	const ownedCount = allPanes.filter((e) => e.role === "owned").length;
	const watchedCount = allPanes.filter((e) => e.role === "watched").length;
	const wStatus = deps.watcherStatus();
	const watcherLabel =
		wStatus === "idle" && allPanes.length === 0 ? "idle (no tracked panes)" : wStatus;

	const lines: string[] = [
		"omp-rex status",
		`  REX_BLOCK: ${deps.rexBlock ?? "(unset)"}${sessionId ? ` (session: ${sessionId})` : ""}`,
		`  Watcher: ${watcherLabel}`,
		`  Tracked panes: ${ownedCount} owned, ${watchedCount} watched`,
		`  Config: sessionContext=${deps.config.sessionContext}, closeOwnedOnExit=${deps.config.closeOwnedOnExit}, defaultPlacement=${deps.config.defaultPlacement}, captureMaxLines=${deps.config.captureMaxLines}, wakeCooldownMs=${deps.config.wakeCooldownMs}`,
	];

	if (deps.configWarning) {
		lines.push(`  Config warning: ${deps.configWarning}`);
	}

	const [trustRule, serverRecords] = await Promise.all([
		deps.rex.queryTrustRule(),
		deps.rexBlock ? deps.rex.queryResumeRecords(deps.rexBlock, deps.ownerPid) : Promise.resolve(null),
	]);

	if (!trustRule.ok) {
		lines.push(`  Rex rule: unavailable (${trustRule.error})`);
	} else if (trustRule.rule) {
		const rule = trustRule.rule;
		lines.push(
			`  Rex rule: ${rule.hasFlagsTable ? `full (${Object.keys(rule.flags).length} flags)` : "minimal (no flags)"}`,
		);
		const drift = deps.rex.detectRuleDrift(rule);
		if (drift.length > 0) {
			lines.push(`  Rule drift: ${drift.slice(0, 5).join("; ")}`);
		}
	} else {
		lines.push("  Rex rule: none detected (run `/rex rule --write`)");
	}

	if (serverRecords) {
		if (serverRecords.ok) {
			if (serverRecords.records.length === 0) {
				lines.push("  Rex server record: none for this PID");
			} else {
				const r =
					serverRecords.records.find((rec) => rec.chosen) ?? serverRecords.records[0];
				const sourceSuffix = r.source === "detected" ? ", source=detected" : "";
				lines.push(
					r.trusted
						? `  Rex server record: trusted (rule=${r.rule ?? "unknown"}${sourceSuffix})`
						: `  Rex server record: UNTRUSTED (${r.untrustedReason ?? "unknown"}${sourceSuffix})`,
				);
			}
		} else {
			lines.push(`  Rex server check: unavailable (${serverRecords.error})`);
		}
	}

	return { level: "info", message: lines.join("\n") };
}
