/** Rex CLI work (probes, captures, closes) that runs concurrently is capped at this many subprocesses. */
export const REX_PROBE_CONCURRENCY = 6;

/**
 * Maps `items` through `fn` with at most `limit` calls in flight, preserving order. Items not yet
 * started when `shouldStop` returns true are skipped and stay undefined in the result.
 */
export async function mapBounded<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
	shouldStop: () => boolean = () => false,
): Promise<Array<R | undefined>> {
	const results = new Array<R | undefined>(items.length);
	if (items.length === 0) return results;
	const workerCount = Math.max(1, Math.min(limit, items.length));
	let nextIndex = 0;

	async function worker(): Promise<void> {
		while (true) {
			if (shouldStop()) return;
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	}

	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return results;
}
