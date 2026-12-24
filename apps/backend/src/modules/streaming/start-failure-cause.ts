import type { StartFailureClass } from "@ceraui/rpc/schemas";

/**
 * Start failures whose cause is on the box, not between it and the receiver: a
 * capture or audio input gone, a refused or incompatible request, an update, a
 * modem switching mode or still replaying its recovery. They do not retry on
 * their own: neither a returning link nor a returning receiver can fix them.
 */
const LOCAL_START_FAILURES: ReadonlySet<StartFailureClass> = new Set([
	"audio_source_unavailable",
	"capture_source_unavailable",
	"start_invalid",
	"protocol_incompatible",
	"update_in_progress",
	"mutation_blocked",
	"modem_transition_active",
	"recovery_pending",
	"attempt_capacity",
]);

/**
 * The engine refused the operator's preview encoder mode before the start
 * (`PREVIEW_ENCODE_REPLAY_FAILED` in streamloop/start-stream.ts, which this
 * module may not import eagerly). It is reported as `engine_internal`, but no
 * retry changes the answer.
 */
const PREVIEW_MODE_REFUSED = "preview_encode_replay_failed";

/**
 * The link preparation found no link (streamloop/srtla-ip-preparation.ts). It
 * is reported as `start_invalid`, but a returning link fixes it, also when that
 * link is back before anyone asks.
 */
const NO_LINK = "no_available_network_connections";

/**
 * Whether a failed Start's cause is on the box. One rule for every stream the
 * box starts itself: at boot, restoration, a connection restart, a profile push.
 */
export function isLocalStartFailure(failure: {
	readonly class?: StartFailureClass | undefined;
	readonly code?: number | string | undefined;
	readonly message?: string | undefined;
}): boolean {
	if (failure.message === NO_LINK) return false;
	return (
		// The same code also stands for an engine it could not reach, which a
		// retry may well find back (`engine_unavailable`).
		(failure.code === PREVIEW_MODE_REFUSED &&
			failure.class === "engine_internal") ||
		(failure.class !== undefined && LOCAL_START_FAILURES.has(failure.class))
	);
}
