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
]);

/**
 * The engine refused the operator's preview encoder mode before the start
 * (`PREVIEW_ENCODE_REPLAY_FAILED` in streamloop/start-stream.ts, which this
 * module may not import eagerly). It is reported as `engine_internal`, but no
 * retry changes the answer.
 */
const PREVIEW_MODE_REFUSED = "preview_encode_replay_failed";

/**
 * Whether a failed Start's cause is on the box. One rule for every stream the
 * box starts again itself: restoration, a connection restart, a profile push.
 * "No link left" is a `start_invalid` too, so a caller asks for links as well.
 */
export function isLocalStartFailure(failure: {
	readonly class?: StartFailureClass | undefined;
	readonly code?: number | string | undefined;
}): boolean {
	return (
		// The same code also stands for an engine it could not reach, which a
		// retry may well find back (`engine_unavailable`).
		(failure.code === PREVIEW_MODE_REFUSED &&
			failure.class === "engine_internal") ||
		(failure.class !== undefined && LOCAL_START_FAILURES.has(failure.class))
	);
}
