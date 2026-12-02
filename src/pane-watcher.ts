import { shortBlockId, type PaneRegistry, type PaneRole } from "./pane-registry.ts";
import {
	REX_TERMINAL_CREATOR,
	asRecord,
	parseForegroundProcess,
	parseListeningPorts,
	parseProgramStatus,
	type RexClient,
	type RexEventStreamHandle,
} from "./rex.ts";

export type WatcherStatus = "idle" | "running" | "reconnecting";
export type WatcherNotifyLevel = "info" | "warning" | "error";

export interface PaneWakePayload {
	readonly blockId: string;
	readonly label: string;
	readonly reason: string;
	readonly content: string;
}

export interface PaneWatcherDeps {
	readonly rex: Pick<RexClient, "subscribeSessionEvents" | "captureBlock" | "listBlocks">;
	readonly registry: PaneRegistry;
	readonly wakeCooldownMs: number;
	readonly notify: (message: string, level: WatcherNotifyLevel) => void;
	readonly wake: (payload: PaneWakePayload) => void;
	readonly persist: () => void;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, delayMs: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

export interface PaneWatcher {
	sync(): void;
	stop(): void;
	status(): WatcherStatus;
	setSessionId(sessionId: string | null): void;
	clearCooldowns(): void;
}

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;
const WAKE_TAIL_LINES = 40;
const MAX_WAKE_TAIL_CHARS = 8192;

export function tailBoundedOutput(
	text: string,
	maxLines: number,
	maxChars: number,
): {
	readonly text: string;
	readonly totalLines: number;
	readonly shownLines: number;
	readonly truncated: boolean;
	readonly charTruncated: boolean;
} {
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
	if (normalized.length === 0) {
		return { text: "", totalLines: 0, shownLines: 0, truncated: false, charTruncated: false };
	}
	const allLines = normalized.split("\n");
	let sliced = allLines.length <= maxLines ? allLines : allLines.slice(-maxLines);
	let truncated = allLines.length > maxLines;
	let charTruncated = false;
	let joined = sliced.join("\n");
	if (joined.length > maxChars) {
		joined = joined.slice(joined.length - maxChars);
		sliced = joined.split("\n");
		truncated = true;
		charTruncated = true;
	}
	return {
		text: joined,
		totalLines: allLines.length,
		shownLines: sliced.length,
		truncated,
		charTruncated,
	};
}

function safeMarkdownFence(content: string): string {
	let maxRun = 2;
	const matches = content.match(/`+/g);
	if (matches) {
		for (const run of matches) {
			if (run.length > maxRun) maxRun = run.length;
		}
	}
	return "`".repeat(maxRun + 1);
}
export function createPaneWatcher(deps: PaneWatcherDeps): PaneWatcher {
	const nowMs = deps.nowMs ?? Date.now;
	const setTimer =
		deps.setTimer ??
		((fn, delay) => {
			const handle = setTimeout(fn, delay);
			handle.unref?.();
			return handle;
		});
	const clearTimer =
		deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

	let sessionId: string | null = null;
	let stream: RexEventStreamHandle | null = null;
	let currentStatus: WatcherStatus = "idle";
	let stopped = false;
	let backoffMs = INITIAL_BACKOFF_MS;
	let reconnectTimer: unknown = null;
	const lastWakeAt = new Map<string, number>();

	function shouldRun(): boolean {
		return !stopped && Boolean(sessionId) && deps.registry.liveCount() > 0;
	}

	function clearReconnectTimer(): void {
		if (reconnectTimer !== null) {
			clearTimer(reconnectTimer);
			reconnectTimer = null;
		}
	}

	function closeStreamOnly(): void {
		clearReconnectTimer();
		const active = stream;
		stream = null;
		if (active) {
			active.kill();
		}
	}

	async function triggerWake(
		blockId: string,
		label: string,
		role: PaneRole,
		reason: string,
		requireStillTracked: boolean,
	): Promise<void> {
		const expectedSessionId = sessionId;
		const now = nowMs();
		const prev = lastWakeAt.get(blockId);
		if (prev !== undefined && now - prev < deps.wakeCooldownMs) {
			return;
		}
		lastWakeAt.set(blockId, now);

		let tail = "";
		try {
			const captured = await deps.rex.captureBlock(blockId);
			if (captured.ok) {
				tail = tailBoundedOutput(captured.text, WAKE_TAIL_LINES, MAX_WAKE_TAIL_CHARS).text;
			}
		} catch {
			// Still wake with the event reason even if capture fails.
		}

		if (stopped || sessionId !== expectedSessionId) return;
		if (requireStillTracked && !deps.registry.has(blockId)) return;

		const kindLabel = role === "owned" ? "Rex companion pane" : "Rex watched pane";
		const header = `${kindLabel} "${label}" [${shortBlockId(blockId)}] ${reason}.`;
		let content = header;
		if (tail.length > 0) {
			const fence = safeMarkdownFence(tail);
			content = `${header}\n\nRecent output (last ${WAKE_TAIL_LINES} lines):\n${fence}\n${tail}\n${fence}`;
		}
		deps.wake({ blockId, label, reason, content });
	}

	function handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		const outer = asRecord(parsed);
		if (!outer || outer.type !== "session_event") return;
		const sessionPayload = asRecord(outer.payload);
		const innerRec = asRecord(sessionPayload?.event);
		if (!innerRec) return;

		// Receiving a valid session event indicates healthy stream; reset backoff.
		backoffMs = INITIAL_BACKOFF_MS;

		if (innerRec.type === "block_closed") {
			const payload = asRecord(innerRec.payload);
			const blockId = typeof payload?.block_id === "string" ? payload.block_id : null;
			if (!blockId) return;
			const removed = deps.registry.recordClosed(blockId, nowMs());
			lastWakeAt.delete(blockId);
			if (removed) {
				deps.persist();
				deps.notify(`Rex pane "${removed.label}" [${shortBlockId(blockId)}] closed.`, "info");
				sync();
			}
			return;
		}

		if (innerRec.type !== "block_event") return;
		const ev = asRecord(innerRec.payload);
		if (!ev || ev.creator_name !== REX_TERMINAL_CREATOR) return;
		const blockId = typeof ev.block_id === "string" ? ev.block_id : null;
		const name = typeof ev.name === "string" ? ev.name : null;
		if (!blockId || !name) return;

		const entry = deps.registry.get(blockId);
		if (!entry) return;

		const payload = asRecord(ev.payload) ?? {};

		switch (name) {
			case "child_exited": {
				const exitCode = typeof payload.exit_code === "number" ? payload.exit_code : -1;
				const error = typeof payload.error === "string" ? payload.error : undefined;
				deps.registry.recordExit(blockId, { exitCode, error, at: nowMs() });
				const detail = error ? ` (${error})` : "";
				deps.notify(
					`Rex pane "${entry.label}" [${shortBlockId(blockId)}] exited with code ${exitCode}${detail}.`,
					exitCode === 0 ? "info" : "warning",
				);
				if (exitCode !== 0 && entry.wakeOnFail) {
					void triggerWake(blockId, entry.label, entry.role, `exited with code ${exitCode}${detail}`, false);
				}
				break;
			}
			case "process_changed": {
				const foreground = parseForegroundProcess(payload.foreground);
				deps.registry.recordForeground(blockId, foreground, nowMs());
				break;
			}
			case "program_status_changed": {
				const status = parseProgramStatus(payload.record);
				const event = deps.registry.recordProgramStatus(blockId, status, nowMs());
				if (event && status) {
					deps.notify(
						`Rex pane "${entry.label}" [${shortBlockId(blockId)}] status: ${status.state}${status.message ? ` (${status.message})` : ""}.`,
						"warning",
					);
					if (status.state === "error" && entry.wakeOnFail) {
						const reason = status.message
							? `reported error status (${status.message})`
							: "reported error status";
						void triggerWake(blockId, entry.label, entry.role, reason, true);
					}
				}
				break;
			}
			case "program_status_removed": {
				deps.registry.recordProgramStatus(blockId, null, nowMs());
				break;
			}
			case "ports_changed": {
				deps.registry.recordPorts(blockId, parseListeningPorts(payload.ports));
				break;
			}
			default:
				break;
		}
	}

	async function reconcileAfterReconnect(): Promise<void> {
		const expectedSessionId = sessionId;
		if (!expectedSessionId || stopped) return;
		const candidateIds = new Set(deps.registry.list().map((e) => e.blockId));
		if (candidateIds.size === 0) return;
		try {
			const listed = await deps.rex.listBlocks(expectedSessionId);
			if (!listed.ok || stopped || sessionId !== expectedSessionId) return;
			const liveIds = new Set(listed.blocks.map((b) => b.blockId));
			let changed = false;
			for (const blockId of candidateIds) {
				if (!liveIds.has(blockId) && deps.registry.has(blockId)) {
					deps.registry.recordClosed(blockId, nowMs());
					lastWakeAt.delete(blockId);
					changed = true;
				}
			}
			if (changed) {
				deps.persist();
				sync();
			}
		} catch {
			// Best-effort reconciliation after reconnect.
		}
	}

	function openStream(reconcile: boolean): void {
		if (!shouldRun() || !sessionId) return;
		closeStreamOnly();
		const active = deps.rex.subscribeSessionEvents(sessionId);
		stream = active;
		currentStatus = "running";

		active.onLine((line) => {
			if (stopped || stream !== active) return;
			handleLine(line);
		});
		active.onClose(() => {
			if (stream !== active) return;
			stream = null;
			if (!shouldRun()) {
				currentStatus = "idle";
				backoffMs = INITIAL_BACKOFF_MS;
				return;
			}
			currentStatus = "reconnecting";
			const delay = backoffMs;
			backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
			clearReconnectTimer();
			reconnectTimer = setTimer(() => {
				reconnectTimer = null;
				if (!shouldRun()) {
					currentStatus = "idle";
					backoffMs = INITIAL_BACKOFF_MS;
					return;
				}
				openStream(true);
			}, delay);
		});

		if (reconcile) {
			void reconcileAfterReconnect();
		}
	}

	function sync(): void {
		if (stopped) return;
		if (!shouldRun()) {
			closeStreamOnly();
			currentStatus = "idle";
			backoffMs = INITIAL_BACKOFF_MS;
			return;
		}
		if (stream === null && reconnectTimer === null) {
			openStream(false);
		}
	}

	return {
		sync,
		stop() {
			stopped = true;
			closeStreamOnly();
			lastWakeAt.clear();
			backoffMs = INITIAL_BACKOFF_MS;
			currentStatus = "idle";
		},
		status() {
			return currentStatus;
		},
		setSessionId(nextSessionId: string | null) {
			if (nextSessionId === sessionId) return;
			sessionId = nextSessionId;
			lastWakeAt.clear();
			backoffMs = INITIAL_BACKOFF_MS;
			if (stream !== null || reconnectTimer !== null) {
				closeStreamOnly();
				currentStatus = "idle";
				if (!stopped) sync();
			}
		},
		clearCooldowns() {
			lastWakeAt.clear();
		},
	};
}
