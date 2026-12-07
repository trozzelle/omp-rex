import {
	MAX_AMBIENT_RADAR_INTERVAL_MS,
	MIN_AMBIENT_RADAR_INTERVAL_MS,
	clampInt,
	type AmbientRadarMode,
} from "./config.ts";
import { formatPaneRef, shortBlockId, type PaneRegistry } from "./pane-registry.ts";
import { formatStatusDetail, normalizeProgramState } from "./program-status.ts";
import { scanAgents, type AgentRadarEntry } from "./rex-agents.ts";
import type { AmbientRadarSummary } from "./rex-ui.ts";
import type { RexClient } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export type AmbientRadarTimerHandle = ReturnType<typeof setTimeout>;

export interface AmbientRadarDeps {
	readonly rex: Pick<
		RexClient,
		"listSessions" | "listBlocks" | "inspectSession" | "queryBlockProgramStatus"
	>;
	readonly registry: Pick<PaneRegistry, "get" | "has">;
	readonly currentBlockId: string | null;
	readonly scope: Exclude<AmbientRadarMode, "off">;
	readonly intervalMs: number;
	readonly notify: (message: string, level: "info" | "warning" | "error") => void;
	readonly onStateChanged: () => void;
	readonly setTimer?: (fn: () => void, ms: number) => AmbientRadarTimerHandle;
	readonly clearTimer?: (handle: AmbientRadarTimerHandle) => void;
}

export interface AmbientRadarController {
	start(): void;
	stop(): void;
	setSessionId(sessionId: string | null): void;
	resetSession(): void;
	snapshot(): AmbientRadarSummary;
	pollNow(): Promise<void>;
}

const MAX_APP_CHARS = 32;
const MAX_TOAST_DETAIL_CHARS = 80;

function blockedDedupKey(entry: AgentRadarEntry): string {
	const rootKey =
		entry.status.updatedAt !== undefined
			? `u:${entry.status.updatedAt}`
			: `s:${entry.status.state}|${entry.status.kind ?? ""}|${entry.status.title ?? ""}|${entry.status.message ?? ""}`;
	const blockedChildren = (entry.children ?? [])
		.filter((child) => normalizeProgramState(child.state) === "blocked")
		.map((child) => `${child.id ?? ""}:${child.updatedAt ?? child.title ?? child.message ?? child.state}`)
		.sort()
		.join(",");
	return blockedChildren ? `${rootKey}#${blockedChildren}` : rootKey;
}

function formatBlockedToast(entry: AgentRadarEntry): string {
	const app = entry.status.app ? sanitizeSingleLine(entry.status.app, MAX_APP_CHARS) : "";
	const who = app ? `Rex agent ${app}` : "Rex agent";
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	const detail = sanitizeSingleLine(formatStatusDetail(entry.status), MAX_TOAST_DETAIL_CHARS);
	const suffix = detail ? ` (${detail})` : "";
	return `${who} ${paneRef} is blocked${suffix} — run /rex focus ${shortBlockId(entry.blockId)}`;
}

function defaultSetTimer(fn: () => void, ms: number): AmbientRadarTimerHandle {
	const handle = setTimeout(fn, ms);
	if (typeof handle === "object" && handle !== null && "unref" in handle) {
		(handle as { unref?: () => void }).unref?.();
	}
	return handle;
}

export function createAmbientRadar(deps: AmbientRadarDeps): AmbientRadarController {
	const intervalMs = clampInt(
		deps.intervalMs,
		MIN_AMBIENT_RADAR_INTERVAL_MS,
		MAX_AMBIENT_RADAR_INTERVAL_MS,
	);
	const setTimer = deps.setTimer ?? defaultSetTimer;
	const clearTimer = deps.clearTimer ?? ((handle: AmbientRadarTimerHandle) => clearTimeout(handle));

	let sessionId: string | null = null;
	let started = false;
	let stopped = false;
	let inFlight = false;
	let generation = 0;
	let timer: AmbientRadarTimerHandle | null = null;
	let activeAbort: AbortController | null = null;
	let currentSummary: AmbientRadarSummary = { otherBlocked: 0, otherErrored: 0 };
	const toastedBlocked = new Map<string, string>();

	function clearScheduledTimer(): void {
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}
	}

	function abortInFlight(): void {
		if (activeAbort !== null) {
			activeAbort.abort();
			activeAbort = null;
		}
	}

	function scheduleNext(): void {
		clearScheduledTimer();
		if (stopped || !started) return;
		const scheduledGen = generation;
		timer = setTimer(() => {
			timer = null;
			if (stopped || !started || scheduledGen !== generation) return;
			void pollNow().finally(() => {
				if (!stopped && started && scheduledGen === generation && timer === null) {
					scheduleNext();
				}
			});
		}, intervalMs);
	}

	function updateSummary(next: AmbientRadarSummary): void {
		if (
			next.otherBlocked === currentSummary.otherBlocked &&
			next.otherErrored === currentSummary.otherErrored
		) {
			return;
		}
		currentSummary = next;
		deps.onStateChanged();
	}

	function canScan(): boolean {
		return deps.scope === "server" || sessionId !== null;
	}

	async function pollNow(): Promise<void> {
		if (stopped || inFlight || !canScan()) return;
		inFlight = true;
		const myGen = generation;
		const controller = new AbortController();
		activeAbort = controller;
		try {
			const res = await scanAgents(
				{
					rex: deps.rex,
					registry: deps.registry,
					currentSessionId: sessionId,
					currentBlockId: deps.currentBlockId,
				},
				{
					scope: deps.scope,
					state: "all",
					includeSelf: false,
					redactForeignText: false,
					signal: controller.signal,
				},
			);
			if (stopped || myGen !== generation || controller.signal.aborted) return;
			if (!res.ok) return;

			const untracked = res.agents.filter(
				(agent) =>
					!agent.isSelf &&
					agent.trackedRole === null &&
					!deps.registry.has(agent.blockId, { host: undefined }),
			);

			let otherBlocked = 0;
			let otherErrored = 0;
			const currentBlockedIds = new Set<string>();
			const toasts: string[] = [];

			for (const agent of untracked) {
				if (agent.state === "blocked") {
					otherBlocked++;
					currentBlockedIds.add(agent.blockId);
					const dedupKey = blockedDedupKey(agent);
					if (toastedBlocked.get(agent.blockId) !== dedupKey) {
						toastedBlocked.set(agent.blockId, dedupKey);
						toasts.push(formatBlockedToast(agent));
					}
				} else if (agent.state === "error") {
					otherErrored++;
				}
			}

			for (const id of toastedBlocked.keys()) {
				if (!currentBlockedIds.has(id)) {
					toastedBlocked.delete(id);
				}
			}

			updateSummary({ otherBlocked, otherErrored });
			for (const message of toasts) {
				deps.notify(message, "warning");
			}
		} catch {
			// Best-effort ambient polling must never throw into callers or unhandled rejections.
		} finally {
			if (activeAbort === controller) {
				activeAbort = null;
			}
			inFlight = false;
		}
	}

	return {
		start(): void {
			if (stopped || started) return;
			started = true;
			if (canScan()) {
				const startGen = generation;
				void pollNow().finally(() => {
					if (!stopped && started && startGen === generation && timer === null) {
						scheduleNext();
					}
				});
			} else {
				scheduleNext();
			}
		},

		stop(): void {
			if (stopped) return;
			stopped = true;
			started = false;
			generation++;
			clearScheduledTimer();
			abortInFlight();
			toastedBlocked.clear();
			updateSummary({ otherBlocked: 0, otherErrored: 0 });
		},

		setSessionId(nextSessionId: string | null): void {
			const changed = sessionId !== nextSessionId;
			sessionId = nextSessionId;
			if (changed && started && !stopped && nextSessionId !== null && !inFlight) {
				const myGen = generation;
				void pollNow().finally(() => {
					if (!stopped && started && myGen === generation && timer === null) {
						scheduleNext();
					}
				});
			}
		},

		resetSession(): void {
			if (stopped) return;
			started = false;
			generation++;
			clearScheduledTimer();
			abortInFlight();
			toastedBlocked.clear();
			updateSummary({ otherBlocked: 0, otherErrored: 0 });
		},

		snapshot(): AmbientRadarSummary {
			return currentSummary;
		},

		pollNow,
	};
}
