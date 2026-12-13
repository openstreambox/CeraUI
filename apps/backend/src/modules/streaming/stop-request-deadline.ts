import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What is left of a Stop caller's own deadline. A Stop that had to wait for
 * other cleanup runs with what remains of it, never a fresh budget: once the
 * caller has its answer, nothing it asked for may still reach the engine.
 */
export type StopRequestDeadline = {
	readonly expired: () => boolean;
	readonly remainingMs: () => number;
};

const requests = new AsyncLocalStorage<StopRequestDeadline>();

export function withStopRequestDeadline<T>(
	deadline: StopRequestDeadline | undefined,
	run: () => T,
): T {
	return deadline === undefined ? run() : requests.run(deadline, run);
}

/** The deadline of the Stop this runs for, if it carries one. */
export function currentStopRequestDeadline(): StopRequestDeadline | undefined {
	return requests.getStore();
}
