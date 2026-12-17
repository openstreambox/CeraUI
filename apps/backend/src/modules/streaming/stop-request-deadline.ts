/**
 * What is left of a Stop caller's own deadline. A Stop that had to wait for
 * other cleanup runs with what remains of it, never a fresh budget: once the
 * caller has its answer, nothing it asked for may still reach the engine.
 *
 * It travels as an argument along that one Stop's path (`stopRuntime`, the
 * generation's stop, the backend's Stop), never through ambient context, so
 * no other Stop started meanwhile, from the same work or not, can spend it.
 */
export type StopRequestDeadline = {
	readonly expired: () => boolean;
	readonly remainingMs: () => number;
};

/** A caller's own deadline, starting now. */
export function stopRequestDeadline(
	ms: number,
	now: () => number = () => performance.now(),
): StopRequestDeadline {
	const end = now() + ms;
	return {
		expired: () => now() >= end,
		remainingMs: () => Math.max(0, end - now()),
	};
}
