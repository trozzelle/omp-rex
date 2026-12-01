import {
	shortBlockId,
	type PaneForegroundInfo,
	type PanePortInfo,
	type PaneProgramStatusInfo,
	type PaneRegistry,
} from "./pane-registry.ts";
import type { RexClient, RexEventStreamHandle } from "./rex.ts";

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
}

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;
const WAKE_TAIL_LINES = 40;

function tailLines(text: string, maxLines: number): string {
	const cleaned = text.replace(/\r?\n$/, "");
	if (cleaned.length === 0) return "";
	const lines = cleaned.split(/\r?\n/);
	return lines.length <= maxLines ? cleaned : lines.slice(-maxLines).join("\n");
}

function parseForeground(raw: unknown): PaneForegroundInfo | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.pid !== "number" || typeof rec.name !== "string") return null;
	return {
		pid: rec.pid,
		name: rec.name,
		...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
	};
}

function parsePorts(raw: unknown): PanePortInfo[] {
	if (!Array.isArray(raw)) return [];
	const out: PanePortInfo[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		if (
			typeof rec.address === "string" &&
			typeof rec.port === "number" &&
			typeof rec.protocol === "string"
		) {
			out.push({
				address: rec.address,
				port: rec.port,
				protocol: rec.protocol,
				...(typeof rec.pid === "number" ? { pid: rec.pid } : {}),
			});
		}
	}
	return out;
}

function parseProgramStatus(raw: unknown): PaneProgramStatusInfo | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.state !== "string") return null;
	return {
		state: rec.state,
		app:
			typeof rec.effective_app === "string"
				? rec.effective_app
				: typeof rec.app === "string"
					? rec.app
					: undefined,
		message: typeof rec.message === "string" ? rec.message : undefined,
	};
}

export function createPaneWatcher(deps: PaneWatcherDeps): PaneWatcher {
	const nowMs = deps.nowMs ?? (() => Date.now());
	const setTimer = deps.setTimer ?? ((fn, delay) => setTimeout(fn, delay));
	const clearTimer =
		deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

	let sessionId: string | null = null;
	let stream: RexEventStreamHandle | null = null;
	let currentStatus: WatcherStatus = "idle";
	let stopped = false;
	let backoffMs = INITIAL_BACKOFF_MS;
	let reconnectTimer: unknown = null;
	const lastWakeAt = new Map<string, number>();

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

	async function triggerWake(blockId: string, label: string, reason: string): Promise<void> {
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
				tail = tailLines(captured.text, WAKE_TAIL_LINES);
			}
		} catch {
			// Still wake with the event reason even if capture fails.
		}

		const header = `Rex watched pane "${label}" [${shortBlockId(blockId)}] ${reason}.`;
		const content = tail.length > 0 ? `${header}\n\nRecent output (last ${WAKE_TAIL_LINES} lines):\n\`\`\`\n${tail}\n\`\`\`` : header;
		deps.wake({ blockId, label, reason, content });
	}

	function handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const outer = parsed as Record<string, unknown>;
		if (outer.type !== "session_event") return;
		const outerPayload = outer.payload;
		if (!outerPayload || typeof outerPayload !== "object" || Array.isArray(outerPayload)) return;
		const sessionPayload = outerPayload as Record<string, unknown>;
		const inner = sessionPayload.event;
		if (!inner || typeof inner !== "object" || Array.isArray(inner)) return;
		const innerRec = inner as Record<string, unknown>;

		// Receiving a valid session event indicates healthy stream; reset backoff.
		backoffMs = INITIAL_BACKOFF_MS;

		if (innerRec.type === "block_closed") {
			const payload = innerRec.payload as Record<string, unknown> | undefined;
			const blockId = typeof payload?.block_id === "string" ? payload.block_id : null;
			if (!blockId) return;
			const removed = deps.registry.remove(blockId);
			if (removed) {
				deps.persist();
				deps.notify(`Rex pane "${removed.label}" [${shortBlockId(blockId)}] closed.`, "info");
				sync();
			}
			return;
		}

		if (innerRec.type !== "block_event") return;
		const blockEvent = innerRec.payload;
		if (!blockEvent || typeof blockEvent !== "object" || Array.isArray(blockEvent)) return;
		const ev = blockEvent as Record<string, unknown>;
		if (ev.creator_name !== "com.superlogical.terminal") return;
		const blockId = typeof ev.block_id === "string" ? ev.block_id : null;
		const name = typeof ev.name === "string" ? ev.name : null;
		if (!blockId || !name) return;

		const entry = deps.registry.get(blockId);
		if (!entry) return;

		const payload =
			ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
				? (ev.payload as Record<string, unknown>)
				: {};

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
					void triggerWake(blockId, entry.label, `exited with code ${exitCode}${detail}`);
				}
				break;
			}
			case "process_changed": {
				const foreground = parseForeground(payload.foreground);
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
					if (status.state === "failed" && entry.wakeOnFail) {
						const reason = status.message
							? `reported failed status (${status.message})`
							: "reported failed status";
						void triggerWake(blockId, entry.label, reason);
					}
				}
				break;
			}
			case "ports_changed": {
				deps.registry.recordPorts(blockId, parsePorts(payload.ports));
				break;
			}
			default:
				break;
		}
	}

	async function reconcileAfterReconnect(): Promise<void> {
		if (!sessionId || stopped) return;
		const listed = await deps.rex.listBlocks(sessionId);
		if (!listed.ok || stopped) return;
		const liveIds = new Set(listed.blocks.map((b) => b.blockId));
		let changed = false;
		for (const entry of deps.registry.list()) {
			if (!liveIds.has(entry.blockId)) {
				deps.registry.remove(entry.blockId);
				changed = true;
			}
		}
		if (changed) {
			deps.persist();
			sync();
		}
	}

	function openStream(reconcile: boolean): void {
		if (!sessionId || stopped || deps.registry.liveCount() === 0) return;
		closeStreamOnly();
		const active = deps.rex.subscribeSessionEvents(sessionId);
		stream = active;
		currentStatus = "running";

		active.onLine(handleLine);
		active.onClose(() => {
			if (stream !== active) return;
			stream = null;
			if (stopped || !sessionId || deps.registry.liveCount() === 0) {
				currentStatus = "idle";
				return;
			}
			currentStatus = "reconnecting";
			const delay = backoffMs;
			backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
			clearReconnectTimer();
			reconnectTimer = setTimer(() => {
				reconnectTimer = null;
				if (stopped || !sessionId || deps.registry.liveCount() === 0) {
					currentStatus = "idle";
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
		if (!sessionId || deps.registry.liveCount() === 0) {
			closeStreamOnly();
			currentStatus = "idle";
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
			currentStatus = "idle";
		},
		status() {
			return currentStatus;
		},
		setSessionId(nextSessionId: string | null) {
			if (nextSessionId === sessionId) return;
			sessionId = nextSessionId;
			if (stream !== null || reconnectTimer !== null) {
				closeStreamOnly();
				currentStatus = "idle";
				if (!stopped) sync();
			}
		},
	};
}
