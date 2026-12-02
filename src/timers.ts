/** Default timer used by waits and reconnect backoff: never keeps the process alive. */
export function setUnrefTimer(fn: () => void, delayMs: number): unknown {
	const handle = setTimeout(fn, delayMs);
	handle.unref?.();
	return handle;
}

export function clearUnrefTimer(handle: unknown): void {
	clearTimeout(handle as ReturnType<typeof setTimeout>);
}
