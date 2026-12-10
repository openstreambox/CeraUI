import { AsyncLocalStorage } from "node:async_hooks";
import { StreamStartFailure } from "./start-failure-taxonomy.ts";
import type { StreamLaunchContext } from "./stream-session-orchestrator.ts";

const launches = new AsyncLocalStorage<StreamLaunchContext>();

export function withStreamLaunchOwnership(
	context: StreamLaunchContext,
	launch: () => Promise<void>,
): Promise<void> {
	return launches.run(context, () => {
		try {
			return launch();
		} catch (error) {
			return Promise.reject(error);
		}
	});
}

export function currentStreamLaunchOwner(): () => boolean {
	const context = launches.getStore();
	return () => context === undefined || !context.cancelled();
}

export function operatorSettlesCurrentLaunch(): () => boolean {
	return launches.getStore()?.operatorSettlesLaunch ?? (() => false);
}

export type LaunchRollback =
	| { readonly kind: "transaction"; readonly run: () => Promise<void> }
	| {
			readonly kind: "legacy-dispatched";
			/**
			 * Told the Stop the launch deadline sends for this attempt, so the
			 * launch's own rollback does not send a second one once it succeeded.
			 * `own` is false when that Stop joined someone else's: the backend
			 * may then never withhold it.
			 */
			readonly timeoutStop?: (stop: Promise<void>, own: boolean) => void;
	  };

export function registerLaunchRollback(rollback: LaunchRollback): void {
	launches.getStore()?.registerRollback?.(rollback);
}

/**
 * The engine cancelled this launch's Start. Told where the Start RPC's error
 * is classified, so the launch deadline knows it even while the rollback is
 * still draining and the launch has not settled.
 */
export function noteStartCancelledByEngine(): void {
	launches.getStore()?.noteEngineCancelled?.();
}

export function assertStreamLaunchOwnership(): void {
	const context = launches.getStore();
	if (context?.cancelled())
		throw new StreamStartFailure({
			attemptId: context.attemptId,
			phase: "params",
			class: "start_invalid",
			code: "cancelled_launch",
			retriable: false,
		});
}
