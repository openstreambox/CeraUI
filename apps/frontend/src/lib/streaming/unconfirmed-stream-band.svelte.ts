/**
 * Whether the Live view shows the unconfirmed-state band and its Stop. The
 * band and the Start bar read the same answer, so the bar never says "Ready
 * to go live" while the band asks the operator to stop: in `reconciling` and
 * `stop_failed`, and through the `stopping` that follows the band's own Stop
 * until the device settles it.
 */

import type { LifecycleState } from "@ceraui/rpc/schemas";
import { getOperationPhase } from "$lib/rpc/async-operation.svelte";
import {
	getStreamingAttemptGeneration,
	getStreamingOptimismState,
	type StreamingOptimismState,
} from "$lib/rpc/streaming-optimism.svelte";
import { getStatus } from "$lib/rpc/subscriptions.svelte";
import {
	showUnconfirmedStreamStop,
	UNCONFIRMED_STOP_OPERATION,
} from "./unconfirmed-stream";
import {
	operatorStopUnresolved,
	startRecoveryUnknown,
} from "./unresolved-stream-actions.svelte";

export function unconfirmedStreamBandShown(facts: {
	readonly lifecycle: LifecycleState | undefined;
	readonly isStreaming: boolean;
	readonly optimismState: StreamingOptimismState;
}): boolean {
	return showUnconfirmedStreamStop({
		...facts,
		stopPending: getOperationPhase(UNCONFIRMED_STOP_OPERATION) === "pending",
		stopUnresolved: operatorStopUnresolved(),
		startRecoveryUnknown: startRecoveryUnknown(getStreamingAttemptGeneration()),
	});
}

/**
 * The same answer for a surface outside the Live view (the HUD, System Logs),
 * so none of them reads "Idle" for a stream the device cannot confirm ended.
 * A Stop that asks for a restart counts too: the Live view swaps the band for
 * its restart notice there, but that stream is no more confirmed.
 */
export function streamShownUnconfirmed(isStreaming: boolean): boolean {
	if (isStreaming) return false;
	const status = getStatus();
	return (
		status?.stop_restart_required === true ||
		unconfirmedStreamBandShown({
			lifecycle: status?.stream_lifecycle,
			isStreaming,
			optimismState: getStreamingOptimismState(),
		})
	);
}
