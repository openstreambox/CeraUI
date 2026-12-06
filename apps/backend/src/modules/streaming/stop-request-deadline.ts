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

type Request = { deadline: StopRequestDeadline | undefined };

const requests = new AsyncLocalStorage<Request>();

/**
 * Runs `run` for a Stop bound by `deadline`. The deadline belongs to that one
 * Stop: the first backend Stop that claims it spends it, and once the run has
 * settled nothing claims it. Timers and promise chains started inside the run
 * (status listeners, resource retirement) keep the async context, but a later
 * Stop they start is its own request with its own budget.
 */
export function withStopRequestDeadline<T>(
	deadline: StopRequestDeadline | undefined,
	run: () => T,
): T {
	// A Stop with no deadline of its own never runs under an outer one.
	if (deadline === undefined) return requests.exit(run);
	const request: Request = { deadline };
	const spend = () => {
		request.deadline = undefined;
	};
	let result: T;
	try {
		result = requests.run(request, run);
	} catch (error) {
		spend();
		throw error;
	}
	if (result instanceof Promise) void result.then(spend, spend);
	else spend();
	return result;
}

/**
 * The deadline of the Stop this runs for, if it carries one that no backend
 * Stop has claimed yet. Claiming it spends it.
 */
export function claimStopRequestDeadline(): StopRequestDeadline | undefined {
	const request = requests.getStore();
	const deadline = request?.deadline;
	if (request !== undefined) request.deadline = undefined;
	return deadline;
}
