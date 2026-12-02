import { REX_TERMINAL_CREATOR } from "../src/rex.ts";

/**
 * Lets pending promise chains and event-loop callbacks run without wall-clock sleeps: each round
 * drains the microtask queue, then yields one macrotask turn.
 */
export async function flushAsync(rounds = 10): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** One `rex events --json` line wrapping a session event. */
export function sessionEventLine(event: unknown, sessionId = "session:s1"): string {
	return JSON.stringify({ type: "session_event", payload: { session_id: sessionId, event } });
}

/** A terminal `block_event` (child_exited, program_status_changed, ...) as an event-stream line. */
export function blockEventLine(blockId: string, name: string, payload: Record<string, unknown>): string {
	return sessionEventLine({
		type: "block_event",
		payload: { creator_name: REX_TERMINAL_CREATOR, block_id: blockId, name, payload },
	});
}

export function blockClosedLine(blockId: string): string {
	return sessionEventLine({ type: "block_closed", payload: { block_id: blockId } });
}
