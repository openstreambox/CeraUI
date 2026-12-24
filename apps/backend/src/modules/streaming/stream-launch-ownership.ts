import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { isConnectionRestarting } from "./connection-restarting.ts";
import { StreamStartFailure } from "./start-failure-taxonomy.ts";
import type { StopRequestDeadline } from "./stop-request-deadline.ts";
import type { StreamProfile } from "./stream-profile.ts";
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

/** Whether a Stop waits for this launch and settles what it leaves. */
export function stopSettlesCurrentLaunch(): () => boolean {
	return launches.getStore()?.stopSettlesLaunch ?? (() => false);
}

/**
 * How a Start request on the wire ended. `opened`: the engine accepted it.
 * `refused`: the engine answered with an error, or nothing of the request was
 * written, so nothing opens any more. `lost`: the answer never came (the box
 * gave up, or the connection dropped after the write), and the engine may still
 * open the session.
 */
export type StartRequestEnd = "opened" | "refused" | "lost";

/** The engine a Start request was written to, as its hello named it. */
export type StartPeer = {
	readonly instance: string | undefined;
	/** The Start went to a lifecycle-authority peer, whose Stop names it. */
	readonly authority: boolean;
	/** The Start carried an attempt id, which the box's cancel-start names. */
	readonly scoped: boolean;
};

/**
 * A Start request is on the wire. Whatever this launch's rollback looks like, a
 * Stop that cannot name the attempt has to let this request end first.
 * `stopPreceded` tells whether a Stop was written before the request ended:
 * only then can the session have opened behind that Stop.
 */
export function noteStartSent(
	ended: Promise<StartRequestEnd>,
	stopPreceded: () => boolean,
	peer: StartPeer,
): void {
	launches.getStore()?.noteStartSent?.(ended, stopPreceded, peer);
}

export type LaunchRollback =
	| { readonly kind: "transaction"; readonly run: () => Promise<void> }
	| {
			readonly kind: "legacy-dispatched";
			/**
			 * Told the Stop the launch deadline sends for this attempt, so the
			 * launch's own rollback does not send a second one once it succeeded.
			 * `own` is false when that Stop joined someone else's: the backend
			 * may then never withhold it. After `deadline` the cleanup has been
			 * answered as failed, so the rollback may not send a Stop any more.
			 */
			readonly timeoutStop?: (
				stop: Promise<void>,
				own: boolean,
				deadline: StopRequestDeadline,
			) => void;
	  };

export function registerLaunchRollback(rollback: LaunchRollback): void {
	launches.getStore()?.registerRollback?.(rollback);
}

export type ConfirmedLaunchSource = {
	readonly sourceId: string;
	readonly stableId?: string | undefined;
};

export function noteConfirmedLaunchSource(
	config: Pick<
		RuntimeConfig,
		"source" | "selected_video_input" | "source_stable_id"
	>,
): void {
	const context = launches.getStore();
	const sourceId = config.selected_video_input ?? config.source;
	// A cancelled launch records nothing but must not throw: the engine already
	// answered, and the cancelling Stop settles that answer.
	if (context === undefined || context.cancelled() || sourceId === undefined)
		return;
	context.confirmSource?.({ sourceId, stableId: config.source_stable_id });
}

export function recordAcceptedStreamProfile(profile: StreamProfile): void {
	launches.getStore()?.acceptProfile?.(profile);
}

export function currentProfileRestart(): StreamLaunchContext["profileRestart"] {
	return launches.getStore()?.profileRestart;
}

/** A restart of the running stream, tapped or by the device, is no new stream. */
export function currentLaunchContinuesStream(): boolean {
	const origin = launches.getStore()?.origin;
	return (
		isConnectionRestarting() ||
		origin === "restoration" ||
		origin === "link-recovery" ||
		origin === "set-profile"
	);
}

/**
 * The engine cancelled this launch's Start. Told where the Start RPC's error
 * is classified, so the launch deadline knows it even while the rollback is
 * still draining and the launch has not settled.
 */
export function noteStartCancelledByEngine(): void {
	launches.getStore()?.noteEngineCancelled?.();
}

/**
 * Called before a launch can first write its Start to the engine. A failed
 * launch that never called it left no session of its own on the engine.
 */
export function noteStartMayBeWritten(): void {
	launches.getStore()?.noteStartMayBeWritten?.();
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
