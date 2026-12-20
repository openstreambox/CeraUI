/**
 * Toast copy for a typed start failure (Todo 29). The class, or for
 * `capture_source_unavailable` its cause, names WHAT failed; a suffix names the
 * retry state. The engine's raw diagnostic is deliberately never appended: it
 * reaches the backend logger and Settings → System Logs instead.
 *
 * `update_in_progress` is neither "kept failing after retries" nor "won't
 * recover by retrying": it clears by itself when the update finishes, so its
 * suffix tells the operator to start again then (C-m2). One that waits for a
 * restart (`updateRestartRequired`) never clears by itself, so it offers
 * Restart box instead. Nothing here retries automatically; `retriable` stays
 * the backend's verdict.
 */
import { m } from "@ceraui/i18n/svelte";
import type { StartFailure } from "@ceraui/rpc/schemas";

export type StartFailureCopyInput = Pick<
	StartFailure,
	"class" | "retriable" | "captureCause" | "phase" | "code"
> &
	Partial<Pick<StartFailure, "updateRestartRequired">>;

/** The retry-state suffix's key; two of the three send the operator to System Logs. */
/**
 * What the operator can do next, as one button on the toast. A refusal that
 * used to end in "Open Settings → System Logs" now ends in an action:
 *
 * - the engine classes and a start timeout: Try again, and Restart box when
 *   the same kind of failure comes back right after a retry;
 * - `start_invalid`: Open stream setup;
 * - `mutation_blocked`: Open Network, where the modem controls live;
 * - an explicit HDMI audio pick the engine cannot list: Use No audio;
 * - an update that waits for a restart: Restart box, whatever else blocks Start.
 *
 * Every other class keeps its existing copy and View logs.
 */
type StartFailureNextStep =
	| "tryAgain"
	| "restartBox"
	| "openSetup"
	| "openNetwork"
	| "useNoAudio"
	| "restartForUpdate";

/** The backend's `code` for an explicit HDMI audio pick it cannot list. */
export const HDMI_AUDIO_NOT_DETECTED = "hdmi_audio_not_detected";

/**
 * The backend's `code` for a Start it refused, without trying to launch,
 * because the device cannot confirm an earlier stream ended and the engine
 * that would know does not answer.
 */
export const ENGINE_UNREACHABLE = "engine_unreachable";

function startFailureNextStep(
	failure: StartFailureCopyInput,
	repeated: boolean,
	admitted: boolean,
): StartFailureNextStep | "blockedEngine" | undefined {
	switch (failure.class) {
		case "engine_unavailable":
		case "start_timeout":
			if (!admitted) return "blockedEngine";
			if (repeated) return "restartBox";
			return failure.phase === "connect" ||
				(failure.class === "engine_unavailable" && failure.phase === "hello")
				? "tryAgain"
				: "blockedEngine";
		case "engine_internal":
			if (!admitted || failure.code === -32002) return "blockedEngine";
			return repeated ? "restartBox" : "tryAgain";
		case "receiver_unreachable":
			return "tryAgain";
		case "start_invalid":
			return "openSetup";
		case "mutation_blocked":
			return "openNetwork";
		case "audio_source_unavailable":
			return failure.code === HDMI_AUDIO_NOT_DETECTED
				? "useNoAudio"
				: undefined;
		case "engine_restarting":
		case "attempt_capacity":
		case "protocol_incompatible":
		case "modem_transition_active":
		case "recovery_pending":
		case "capture_source_unavailable":
			return undefined;
		case "update_in_progress":
			return failure.updateRestartRequired ? "restartForUpdate" : undefined;
	}
}

function classReason(failure: StartFailureCopyInput): string {
	if (failure.class === "update_in_progress" && failure.updateRestartRequired)
		return m["live.startFailure.updateRestartRequired"]();
	if (
		failure.class === "capture_source_unavailable" &&
		failure.captureCause === undefined
	)
		return m["notifications.streamStartCaptureSourceUnavailableFailed"]();
	if (failure.class === "audio_source_unavailable")
		return failure.code === HDMI_AUDIO_NOT_DETECTED
			? m["live.startFailure.hdmiAudioNotDetected"]()
			: m["notifications.streamStartAudioSourceUnavailableFailed"]();
	const key =
		failure.class === "start_invalid" &&
		failure.code === "srt_encryption_unavailable"
			? "live.startFailure.srtEncryptionUnavailable"
			: failure.captureCause !== undefined
				? `live.startFailure.class.${failure.class}.${failure.captureCause}`
				: `live.startFailure.class.${failure.class}`;
	const cls = m[key];
	return typeof cls === "function" ? cls() : m["live.startFailed.generic"]();
}

export function startFailureMessage(
	failure: StartFailureCopyInput,
	repeated: boolean,
	admitted: boolean,
	blockedReason?: string,
) {
	if (failure.class === "attempt_capacity")
		return {
			step: undefined,
			message: m["notifications.streamStartAttemptCapacity"](),
		};
	// Nothing was launched or retried, so neither retry suffix is true, and the
	// Stop the unconfirmed-stream copy asks for needs the same engine. The device
	// settles it by itself once the engine answers.
	if (failure.code === ENGINE_UNREACHABLE)
		return {
			step: undefined,
			message: m["live.startFailure.engineNotAnswering"](),
		};
	const reason = classReason(failure);
	const next = startFailureNextStep(failure, repeated, admitted);
	if (next && next !== "blockedEngine") {
		return {
			step: next,
			message:
				next === "openNetwork" || next === "useNoAudio"
					? reason
					: `${reason} ${m[`live.startFailure.next.${next}`]()}`,
		};
	}
	const logKey = `live.startFailure.${
		failure.class === "update_in_progress"
			? "waitForUpdate"
			: failure.retriable
				? "retriedThenFailed"
				: "notRetriable"
	}` as const;
	const suffix = (next === "blockedEngine" && blockedReason) || m[logKey]();
	return {
		step: undefined,
		// Its own copy says what to try; "retrying cannot help" would contradict it.
		message:
			failure.class === "recovery_pending" ? reason : `${reason} ${suffix}`,
		logKey,
	};
}
