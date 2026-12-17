import { retiringSweep, type StopRequest } from "./authority-stop.ts";
import {
	type StopRequestDeadline,
	stopRequestDeadline,
} from "./stop-request-deadline.ts";
import type { StreamSessionOrchestratorDeps } from "./stream-session-orchestrator.ts";

type Timer = ReturnType<typeof globalThis.setTimeout> | number;
export type CleanupDeadline = StopRequestDeadline & {
	readonly expire: () => void;
};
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
	 * only on the engine's answer. It does so within its own deadline: once that
	 * has answered, the Stop is not sent at all.
	 */
	readonly explicit?: boolean;
	/** The Stop's facts, fixed at its press, for the backend's authority settlement. */
	readonly request?: StopRequest;
	/** This flight's own deadline, when not the clock's (an authority backstop). */
	readonly deadlineMs?: number;
};

/** One Stop's budget from now on, which its cleanup may also end early. */
export function cleanupDeadline(
	ms: number,
	now: () => number,
): CleanupDeadline {
	const budget = stopRequestDeadline(ms, now);
	let ended = false;
	return {
		expired: () => ended || budget.expired(),
		remainingMs: budget.remainingMs,
		expire: () => {
			ended = true;
		},
	};
}

/** A deadline ends the caller's wait, not the ownership of submitted cleanup. */
export function createSessionCleanup(
	deps: StreamSessionOrchestratorDeps,
	clock: {
		readonly schedule: (callback: () => void, delayMs: number) => Timer;
		readonly cancel: (timer: Timer) => void;
		readonly deadlineMs: number;
		/** The device is no longer owned by a cleanup. */
		readonly onRetired?: () => void;
		readonly now?: () => number;
	},
) {
	const now = clock.now ?? (() => performance.now());
	let flight: CleanupFlight | undefined;
	// Facts whose submitted Stop succeeded, even after its caller's deadline.
	const released = new WeakSet<object>();
	// Facts whose Stop ended on a successor's Idle, which hands admission back
	// and never proves the Stop's own stream released.
	const handedBack = new WeakSet<object>();
	const run = (
		generation: number,
		options: SessionCleanupOptions = {},
		caller?: CleanupDeadline,
	): Promise<void> => {
		if (flight?.mayWithhold === true && options.explicit === true)
			return runAfter(flight, generation, options, caller);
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
		let engineRetiring = false;
		const timer = clock.schedule(
			() => {
				if (engineRetiring) return;
				// Submitted cleanup can outlive the answer. Fence any unsent Stop.
				caller?.expire();
				current.reject(new Error("stop_timeout"));
			},
			caller?.remainingMs() ?? options.deadlineMs ?? clock.deadlineMs,
		);
		let raw: Promise<void>;
		try {
			const request: StopRequest = {
				...options.request,
				noteRetiring: () => {
					engineRetiring = true;
					options.request?.noteRetiring?.();
				},
				noteAdmissionHandback: () => {
					const facts = options.request?.facts;
					if (facts !== undefined) handedBack.add(facts);
					options.request?.noteAdmissionHandback?.();
				},
			};
			raw =
				caller === undefined
					? deps.stopRuntime(
							generation,
							options.confirmUnknown === true,
							request,
						)
					: deps.stopRuntime(
							generation,
							options.confirmUnknown === true,
							request,
							caller,
						);
		} catch (error) {
			raw = Promise.reject(error);
		}
		const retire = () => {
			clock.cancel(timer);
			if (flight === current) flight = undefined;
			done.resolve();
			clock.onRetired?.();
		};
		const proves =
			!current.mayWithhold &&
			(options.request?.observeOnly !== true ||
				options.request.requireRelease === true);
		// A further Stop under the same facts has to prove the release itself.
		if (proves && options.request?.facts !== undefined)
			released.delete(options.request.facts);
		void raw.then(
			() => {
				const facts = options.request?.facts;
				if (proves && facts !== undefined && !handedBack.has(facts))
					released.add(facts);
				retire();
				current.release();
			},
			(error: unknown) => {
				// An answer that came before its sweep ended keeps the device until then.
				const retiring = retiringSweep(error);
				if (retiring === undefined) retire();
				else {
					clock.cancel(timer);
					void retiring.then(retire, retire);
				}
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
		inherited?: StopRequestDeadline,
	): Promise<void> => {
		const answer = Promise.withResolvers<void>();
		const startedAt = now();
		const budgetMs =
			inherited?.remainingMs() ?? options.deadlineMs ?? clock.deadlineMs;
		let expired = false;
		// A retiring engine holds the deadline, as in the flight this one sends.
		let engineRetiring = false;
		const caller: CleanupDeadline = {
			expired: () => expired || inherited?.expired() === true,
			remainingMs: () => Math.max(0, budgetMs - (now() - startedAt)),
			expire: () => {
				expired = true;
			},
		};
		const timer = clock.schedule(() => {
			if (engineRetiring) return;
			caller.expire();
			answer.reject(new Error("stop_timeout"));
		}, budgetMs);
		void prior.settled
			.then(() => {
				// The caller has its answer: a Stop sent now could only end
				// whatever runs by then.
				if (caller.expired()) throw new Error("stop_timeout");
				return run(
					generation,
					{
						...options,
						request: {
							...options.request,
							noteRetiring: () => {
								engineRetiring = true;
								options.request?.noteRetiring?.();
							},
						},
					},
					caller,
				);
			})
			.then(answer.resolve, answer.reject)
			.finally(() => clock.cancel(timer));
		return answer.promise;
	};
	return {
		get pending() {
			return flight !== undefined;
		},
		/** Settles once the running cleanup frees the device; undefined when none runs. */
		settled: (): Promise<void> | undefined => flight?.settled,
		/** The engine confirmed a Stop under these facts, perhaps after its deadline. */
		releasedUnder: (facts: object): boolean => released.has(facts),
		/** A successor's Idle handed admission back under these facts. */
		handedBackUnder: (facts: object): boolean => handedBack.has(facts),
		run,
	};
}
