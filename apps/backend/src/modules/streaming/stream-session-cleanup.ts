import type { StreamSessionOrchestratorDeps } from "./stream-session-orchestrator.ts";

type Timer = ReturnType<typeof globalThis.setTimeout> | number;
type CleanupFlight = {
	readonly result: Promise<void>;
	/** Settles once the submitted cleanup itself has, whatever its outcome. */
	readonly settled: Promise<void>;
	/** The launch deadline's Stop, which the backend may withhold. */
	readonly mayWithhold: boolean;
	readonly release: () => void;
	readonly reject: (error: unknown) => void;
};

export type SessionCleanupOptions = {
	readonly confirmUnknown?: boolean;
	/**
	 * The launch deadline's own Stop. The backend may leave the device alone
	 * when the engine has already cancelled the Start, so this flight's success
	 * is no proof that the engine stopped anything.
	 */
	readonly mayWithhold?: boolean;
	/**
	 * A Stop someone asked for. It never joins a flight that may withhold the
	 * device Stop: it waits for that flight, then sends its own, so it succeeds
	 * only on the engine's answer.
	 */
	readonly explicit?: boolean;
};

/** A deadline ends the caller's wait, not the ownership of submitted cleanup. */
export function createSessionCleanup(
	deps: StreamSessionOrchestratorDeps,
	clock: {
		readonly schedule: (callback: () => void, delayMs: number) => Timer;
		readonly cancel: (timer: Timer) => void;
		readonly deadlineMs: number;
	},
) {
	let flight: CleanupFlight | undefined;
	const run = (
		generation: number,
		options: SessionCleanupOptions = {},
	): Promise<void> => {
		if (flight?.mayWithhold === true && options.explicit === true)
			return runAfter(flight, generation, options);
		if (flight !== undefined) return flight.result;
		const answer = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const current: CleanupFlight = {
			result: answer.promise,
			settled: done.promise,
			mayWithhold: options.mayWithhold === true,
			release: () => answer.resolve(),
			reject: answer.reject,
		};
		flight = current;
		const timer = clock.schedule(
			() => current.reject(new Error("stop_timeout")),
			clock.deadlineMs,
		);
		let raw: Promise<void>;
		try {
			raw = deps.stopRuntime(generation, options.confirmUnknown === true);
		} catch (error) {
			raw = Promise.reject(error);
		}
		const retire = () => {
			clock.cancel(timer);
			if (flight === current) flight = undefined;
			done.resolve();
		};
		void raw.then(
			() => {
				retire();
				current.release();
			},
			(error: unknown) => {
				retire();
				current.reject(error);
			},
		);
		return current.result;
	};
	/** The explicit Stop's own flight, after `prior`, within one deadline. */
	const runAfter = (
		prior: CleanupFlight,
		generation: number,
		options: SessionCleanupOptions,
	): Promise<void> => {
		const answer = Promise.withResolvers<void>();
		const timer = clock.schedule(
			() => answer.reject(new Error("stop_timeout")),
			clock.deadlineMs,
		);
		void prior.settled
			.then(() => run(generation, options))
			.then(answer.resolve, answer.reject)
			.finally(() => clock.cancel(timer));
		return answer.promise;
	};
	return {
		get pending() {
			return flight !== undefined;
		},
		run,
	};
}
