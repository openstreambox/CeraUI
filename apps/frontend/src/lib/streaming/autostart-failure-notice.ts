/**
 * The `notifications.streamAutostartFailed` notice carries the class of the
 * failed start, and for a capture failure its cause, as MACHINE tokens. A
 * failure with a sentence of its own on the Live page reads as "Automatic
 * stream start failed." followed by that sentence. Any other reads as the copy
 * that points to the device log, which keeps the tokens. Two failures have
 * their sentence under another name: unsupported SRT encryption settings,
 * told by the failure's `code`, and too many pending starts. Pure.
 */
export const AUTOSTART_FAILED_NOTICE_KEY =
	"notifications.streamAutostartFailed";

export const AUTOSTART_FAILED_GENERIC_KEY =
	"notifications.streamAutostartFailedGeneric";

const REASON_PREFIX = "live.startFailure.class.";

// The catalog's own list: `autostart-failure-notice.test.ts` derives it.
export const AUTOSTART_FAILURE_REASON_KEYS: ReadonlySet<string> =
	/* @__PURE__ */ (() =>
		new Set(
			[
				"audio_source_unavailable",
				"capture_source_unavailable.composition-unsupported",
				"capture_source_unavailable.device_busy",
				"capture_source_unavailable.negotiation_failed",
				"capture_source_unavailable.no_signal",
				"capture_source_unavailable.secondary-unavailable",
				"engine_internal",
				"engine_restarting",
				"engine_unavailable",
				"modem_transition_active",
				"mutation_blocked",
				"protocol_incompatible",
				"receiver_unreachable",
				"recovery_pending",
				"start_invalid",
				"start_timeout",
				"update_in_progress",
			].map((token) => `${REASON_PREFIX}${token}`),
		))();

/** Sentences the Live page keeps outside `live.startFailure.class.`. */
export const AUTOSTART_SRT_ENCRYPTION_KEY =
	"live.startFailure.srtEncryptionUnavailable";
export const AUTOSTART_ATTEMPT_CAPACITY_KEY =
	"notifications.streamStartAttemptCapacity";

/** The key of the sentence that names this failure, when there is one. */
export function autostartFailureReasonKey(
	params: Record<string, unknown> | undefined,
): string | undefined {
	const failed = params?.class;
	if (typeof failed !== "string") return undefined;
	if (failed === "attempt_capacity") return AUTOSTART_ATTEMPT_CAPACITY_KEY;
	if (
		failed === "start_invalid" &&
		params?.code === "srt_encryption_unavailable"
	)
		return AUTOSTART_SRT_ENCRYPTION_KEY;
	const cause = params?.captureCause;
	const key =
		typeof cause === "string"
			? `${REASON_PREFIX}${failed}.${cause}`
			: `${REASON_PREFIX}${failed}`;
	return AUTOSTART_FAILURE_REASON_KEYS.has(key) ? key : undefined;
}
