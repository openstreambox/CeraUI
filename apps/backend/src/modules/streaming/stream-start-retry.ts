import type {
	StartFailure,
	StartFailureCaptureCause,
	StartFailureClass,
	StartFailurePhase,
} from "@ceraui/rpc/schemas";
import type { RelayRefusals } from "./recent-relay-session.ts";
import {
	DEFAULT_START_RETRY_POLICY,
	nextBackoffDelayMs,
	type RetryPolicy,
	StreamStartCancelled,
	StreamStartFailure,
	type SuppressionContext,
	shouldRetryStart,
	shouldSuppressTransientFailure,
} from "./start-failure-taxonomy.ts";
import type { LaunchRollback } from "./stream-launch-ownership.ts";

type RetryTimer = ReturnType<typeof globalThis.setTimeout> | number;

export type StartRetryDiagnostic = {
	readonly attemptId: string;
	readonly phase: StartFailurePhase;
	readonly class: StartFailureClass;
	readonly code?: number | string;
	readonly message?: string;
	readonly captureCause?: StartFailureCaptureCause;
	readonly updateRestartRequired?: true;
	readonly retry:
		| {
				readonly state: "scheduled";
				readonly attempt: number;
				readonly nextAttempt: number;
				readonly maxAttempts: number;
				readonly delayMs: number;
				readonly suppressed: boolean;
		  }
		| {
				readonly state: "exhausted" | "not_retriable";
				readonly attempt: number;
				readonly maxAttempts: number;
				readonly suppressed: false;
		  };
};

export type StartRetryRunResult =
	| { readonly result: "started" }
	| {
			readonly result: "cancelled";
			readonly liveness: "idle" | "unknown";
			readonly byEngine?: true;
	  }
	| {
			readonly result: "failed";
			readonly failure: StartFailure;
			readonly liveness: "idle" | "unknown";
			readonly observeRuntime?: true;
			/**
			 * The launch deadline ended this Start, and the engine had cancelled
			 * it before the deadline answered, even with the rollback still
			 * draining: the failure stays the deadline's, but nothing may start
			 * it again on its own.
			 */
			readonly engineCancelled?: true;
	  };

export type StartRetryRunDeps = {
	readonly attemptId: string;
	readonly launch: (attempt: number) => Promise<void>;
	readonly classifyUnknown: (error: unknown) => StartFailure;
	readonly cancelled: () => boolean;
	readonly onLaunchTimeout: (
		attempt: number,
		rollback?: LaunchRollback,
	) => Promise<void>;
	readonly launchRollback?: () => LaunchRollback | undefined;
	/**
	 * The engine cancelled this launch's Start, known as soon as its error is
	 * classified: before the launch settles, so also when its rollback outlasts
	 * the cleanup bound.
	 */
	readonly launchCancelledByEngine?: (attempt: number) => boolean;
	/** The box gave up on this launch's Start: only the engine's state settles it. */
	readonly launchAnswerLost?: (attempt: number) => boolean;
	readonly setCancelWait: (cancel: (() => void) | undefined) => void;
	readonly schedule: (callback: () => void, delayMs: number) => RetryTimer;
	readonly cancelTimer: (timer: RetryTimer) => void;
	readonly scheduleDeadline: (
		callback: () => void,
		delayMs: number,
	) => RetryTimer;
	readonly cancelDeadline: (timer: RetryTimer) => void;
	readonly cleanupDeadlineMs: number;
	/** Absolute cutoff for media attempts, with cleanup reserved by the caller. */
	readonly launchDeadlineAt?: number;
	/**
	 * Remaining grace of a bounded pre-engine gate the launch is legitimately
	 * sitting in, else 0. While positive the attempt deadline is deferred rather
	 * than fired, so the gate reports its own typed failure. MUST be bounded by
	 * that gate's hard timeout; an unbounded value disables the deadline.
	 */
	readonly pendingGateRemainingMs?: () => number;
	readonly retryPolicy?: RetryPolicy;
	/** Told every refusal; no retry is the one that has the receiver shut us out. */
	readonly relayRefusals?: RelayRefusals;
	readonly now?: () => number;
	readonly suppressionContext?: () => SuppressionContext;
	readonly reportRetry?: (diagnostic: StartRetryDiagnostic) => void;
	/**
	 * `engineCancelled`: the launch deadline won, but the engine had already
	 * cancelled the Start. The diagnostic stands; the failure notice does not,
	 * since nothing failed that an operator could act on.
	 */
	readonly reportTerminalFailure?: (
		diagnostic: StartRetryDiagnostic,
		options?: { readonly engineCancelled?: true },
	) => void;
	/**
	 * A launch could not reach the engine at all (`engine_unavailable`). Every
	 * start origin passes through here, and a cancelled attempt (an operator
	 * Stop closing a pending Start) returns before it, so this is exactly the
	 * evidence that the engine went away while no session held a connection.
	 */
	readonly onEngineUnavailable?: () => void;
};

const NO_SUPPRESSION: SuppressionContext = {
	softwareUpdateActive: false,
	engineRestartWindow: false,
	bootWindow: false,
	cancelledByStop: false,
};

// Slack added when deferring the attempt deadline behind a pre-engine gate, so
// the gate's own timeout always resolves first instead of tying with it.
const GATE_DEFERRAL_SLACK_MS = 500;

/**
 * What a Start's budget is measured with when the caller hands over no clock.
 * Not the wall clock: the device boots with an old time, and the first
 * synchronization sets it forward by days while the Start at boot is running.
 */
const elapsedClock = (): number => performance.now();

function remainingLaunchTime(deps: StartRetryRunDeps): number {
	return deps.launchDeadlineAt === undefined
		? Infinity
		: deps.launchDeadlineAt - (deps.now ?? elapsedClock)();
}

type LaunchOutcome =
	| { readonly result: "started" }
	| { readonly result: "failed"; readonly error: unknown }
	| {
			readonly result: "timed_out" | "cleanup_failed";
			readonly observeRuntime: boolean;
			readonly engineCancelled: boolean;
	  }
	| { readonly result: "cancelled" };

function runLaunchWithinDeadline(
	deps: StartRetryRunDeps,
	attempt: number,
	deadlineMs: number,
): Promise<LaunchOutcome> {
	return new Promise((resolve) => {
		let settled = false;
		let deadlineExpired = false;
		let timer: RetryTimer | undefined;
		let cleanupTimer: RetryTimer | undefined;
		let launchSettled: LaunchOutcome | undefined;
		const finish = (outcome: LaunchOutcome): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) deps.cancelDeadline(timer);
			if (cleanupTimer !== undefined) deps.cancelDeadline(cleanupTimer);
			deps.setCancelWait(undefined);
			resolve(outcome);
		};
		const launch = deps.launch(attempt).then<LaunchOutcome, LaunchOutcome>(
			() => ({ result: "started" }),
			(error: unknown) =>
				error instanceof StreamStartCancelled
					? { result: "cancelled" }
					: { result: "failed", error },
		);
		void launch.then((outcome) => {
			launchSettled = outcome;
			if (!deadlineExpired) finish(outcome);
		});
		const onDeadline = () => {
			if (settled) return;
			const gateRemainingMs = deps.pendingGateRemainingMs?.() ?? 0;
			const hardRemainingMs = remainingLaunchTime(deps);
			if (gateRemainingMs > 0 && hardRemainingMs > 0) {
				timer = deps.scheduleDeadline(
					onDeadline,
					Math.min(gateRemainingMs + GATE_DEFERRAL_SLACK_MS, hardRemainingMs),
				);
				return;
			}
			deadlineExpired = true;
			deps.setCancelWait(undefined);
			const rollback = deps.launchRollback?.();
			// The engine cancelled the launch while the deadline's cleanup ran: no
			// stream of this Start runs, but another session may, so the session
			// observes the engine instead of reading idle.
			const finishTimedOut = (result: "timed_out" | "cleanup_failed") => {
				const engineCancelled =
					launchSettled?.result === "cancelled" ||
					deps.launchCancelledByEngine?.(attempt) === true;
				finish({
					result,
					observeRuntime:
						engineCancelled ||
						rollback?.kind !== "legacy-dispatched" ||
						deps.launchAnswerLost?.(attempt) === true,
					engineCancelled,
				});
			};
			const cleanup = deps.onLaunchTimeout(attempt, rollback).then(
				async () => {
					await launch;
					return true;
				},
				() => false,
			);
			const cleanupDeadline = new Promise<false>((resolveDeadline) => {
				cleanupTimer = deps.scheduleDeadline(
					() => resolveDeadline(false),
					Math.max(
						0,
						deps.cleanupDeadlineMs + Math.min(0, remainingLaunchTime(deps)),
					),
				);
			});
			void Promise.race([cleanup, cleanupDeadline]).then(
				(cleaned) => finishTimedOut(cleaned ? "timed_out" : "cleanup_failed"),
				() => finishTimedOut("cleanup_failed"),
			);
		};
		timer = deps.scheduleDeadline(
			onDeadline,
			Math.max(0, Math.min(deadlineMs, remainingLaunchTime(deps))),
		);
		deps.setCancelWait(() => {
			if (settled) return;
			// A cancelled restoration can still have a hung dispatch. Keep its
			// deadline so the cleanup bound applies in that case as well.
			if (deps.launchDeadlineAt === undefined && timer !== undefined)
				deps.cancelDeadline(timer);
			deps.setCancelWait(undefined);
		});
	});
}

function waitForRetry(
	deps: StartRetryRunDeps,
	delayMs: number,
): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (elapsed: boolean): void => {
			if (settled) return;
			settled = true;
			deps.setCancelWait(undefined);
			resolve(elapsed);
		};
		const timer = deps.schedule(() => finish(true), delayMs);
		deps.setCancelWait(() => {
			deps.cancelTimer(timer);
			finish(false);
		});
	});
}

function diagnostic(
	failure: StartFailure,
	retry: StartRetryDiagnostic["retry"],
): StartRetryDiagnostic {
	return {
		attemptId: failure.attemptId,
		phase: failure.phase,
		class: failure.class,
		...(failure.code !== undefined ? { code: failure.code } : {}),
		...(failure.message !== undefined ? { message: failure.message } : {}),
		...(failure.captureCause !== undefined
			? { captureCause: failure.captureCause }
			: {}),
		...(failure.updateRestartRequired ? { updateRestartRequired: true } : {}),
		retry,
	};
}

export async function runStartWithRetry(
	deps: StartRetryRunDeps,
): Promise<StartRetryRunResult> {
	let policy = deps.retryPolicy ?? DEFAULT_START_RETRY_POLICY;
	const now = deps.now ?? elapsedClock;
	const startedAt = now();
	let attempts = 0;

	while (true) {
		const hardRemainingMs = remainingLaunchTime(deps);
		if (hardRemainingMs <= 0) {
			return deps.cancelled()
				? { result: "cancelled", liveness: "idle" }
				: {
						result: "failed",
						liveness: "idle",
						failure: {
							attemptId: deps.attemptId,
							phase: "connect",
							class: "start_timeout",
							code: "start_attempt_deadline",
							retriable: false,
						},
					};
		}
		attempts += 1;
		const remainingBeforeLaunch = Math.max(
			0,
			policy.totalBudgetMs - Math.max(0, now() - startedAt),
		);
		const launch = await runLaunchWithinDeadline(
			deps,
			attempts,
			Math.min(
				policy.attemptTimeoutMs ??
					DEFAULT_START_RETRY_POLICY.attemptTimeoutMs ??
					policy.totalBudgetMs,
				remainingBeforeLaunch,
				hardRemainingMs,
			),
		);
		if (launch.result === "cancelled" || deps.cancelled()) {
			return {
				result: "cancelled",
				liveness:
					launch.result === "failed" &&
					launch.error instanceof StreamStartFailure
						? launch.error.liveness
						: "unknown",
				// A deadline that outran the engine's cancellation is still the
				// engine's: the device may run a successor, so no second Stop.
				...(launch.result === "cancelled" ||
				(launch.result !== "started" &&
					launch.result !== "failed" &&
					launch.engineCancelled)
					? { byEngine: true }
					: {}),
			};
		}
		if (launch.result === "started") return { result: "started" };
		{
			const deadline =
				launch.result === "timed_out" || launch.result === "cleanup_failed"
					? launch
					: undefined;
			const error =
				launch.result === "failed"
					? launch.error
					: new StreamStartFailure({
							attemptId: deps.attemptId,
							phase: "connect",
							class: "start_timeout",
							code:
								launch.result === "timed_out"
									? "start_attempt_deadline"
									: "start_cleanup_timeout",
							retriable:
								launch.result === "timed_out" && !launch.observeRuntime,
						});
			if (deps.cancelled()) return { result: "cancelled", liveness: "unknown" };
			const classified =
				error instanceof StreamStartFailure
					? error.failure
					: deps.classifyUnknown(error);
			if (classified.class === "engine_unavailable") {
				try {
					deps.onEngineUnavailable?.();
				} catch {
					// Reconnect bookkeeping must not change the start's outcome.
				}
			}
			const liveness =
				launch.result === "timed_out" && !launch.observeRuntime
					? "idle"
					: deadline !== undefined
						? "unknown"
						: error instanceof StreamStartFailure
							? error.liveness
							: "unknown";
			const suppression = deps.suppressionContext?.() ?? NO_SUPPRESSION;
			const failure: StartFailure =
				suppression.engineRestartWindow &&
				classified.class === "engine_unavailable"
					? { ...classified, class: "engine_restarting" }
					: classified;
			deps.relayRefusals?.note(failure.message);
			const elapsedMs = Math.max(0, now() - startedAt);
			const retryPolicy =
				failure.code === "relay_session_busy"
					? {
							...policy,
							maxAttempts: Math.min(4, policy.maxAttempts),
							totalBudgetMs: Math.min(45000, policy.totalBudgetMs),
							baseDelayMs: 2000,
							maxDelayMs: 8000,
						}
					: policy;
			policy = retryPolicy;
			const delayMs = Math.max(
				nextBackoffDelayMs(attempts - 1, retryPolicy),
				deps.relayRefusals?.pauseMs() ?? 0,
			);
			const remainingMs = Math.min(
				retryPolicy.totalBudgetMs - elapsedMs,
				remainingLaunchTime(deps),
			);

			// An attempt the engine refused and released cannot run twice, whatever
			// else the device may be doing.
			const repeatable =
				liveness === "idle" ||
				(error instanceof StreamStartFailure && error.attemptReleased);
			if (
				repeatable &&
				shouldRetryStart(failure, { attempts, elapsedMs }, retryPolicy) &&
				delayMs < remainingMs
			) {
				deps.reportRetry?.(
					diagnostic(failure, {
						state: "scheduled",
						attempt: attempts,
						nextAttempt: attempts + 1,
						maxAttempts: policy.maxAttempts,
						delayMs,
						suppressed: shouldSuppressTransientFailure(suppression),
					}),
				);
				if (!(await waitForRetry(deps, delayMs))) {
					return { result: "cancelled", liveness };
				}
				continue;
			}

			deps.reportTerminalFailure?.(
				diagnostic(failure, {
					state: failure.retriable ? "exhausted" : "not_retriable",
					attempt: attempts,
					maxAttempts: policy.maxAttempts,
					suppressed: false,
				}),
				deadline?.engineCancelled ? { engineCancelled: true } : undefined,
			);
			return {
				result: "failed",
				failure,
				liveness,
				...(deadline?.observeRuntime ||
				(error instanceof StreamStartFailure && error.observeRuntime)
					? { observeRuntime: true }
					: {}),
				...(deadline?.engineCancelled ? { engineCancelled: true } : {}),
			};
		}
	}
}
