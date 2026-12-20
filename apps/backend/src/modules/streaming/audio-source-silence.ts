// One standing notice while a present audio source delivers no sound and the
// engine sends silence in its place. Contract and the notices it yields to:
// docs/LIFECYCLE-INDICATORS.md, `audio-source-fails-streaming`.

import type { CaptureStatus, SessionAudio } from "@ceraui/cerastream";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	pinnedLaunchedAudio,
	readArmedStreamMarker,
} from "./armed-stream-marker.ts";
import { standingBluetoothAudioBand } from "./bluetooth-audio-resilience.ts";
import { isIndicatorStanding } from "./lifecycle-indicators.ts";

/**
 * How long the engine must keep reporting silence. A start or a source switch
 * passes through silence for a moment, and the unplugged-device and Bluetooth
 * notices need the same time to name a more specific cause first.
 */
export const AUDIO_SOURCE_SILENCE_HOLD_MS = 5_000;

const NOTICE = "audio-source-silent";

export interface AudioSourceSilenceDeps {
	readonly notify: typeof notificationBroadcast;
	readonly removeNotification: (name: string) => void;
	/** The operator switched the running stream to silence. */
	readonly silenceChosen: () => boolean;
	/** Another standing notice already explains the missing sound or picture. */
	readonly explainedElsewhere: () => boolean;
	readonly now: () => number;
}

function defaultDeps(): AudioSourceSilenceDeps {
	return {
		notify: notificationBroadcast,
		removeNotification: notificationRemove,
		// The marker answers for a stream that outlived a backend restart.
		silenceChosen: () =>
			(pinnedLaunchedAudio() ?? readArmedStreamMarker()?.config)
				?.audio_silenced === true,
		explainedElsewhere: () =>
			isIndicatorStanding("active-audio-lost") ||
			isIndicatorStanding("active-source-lost") ||
			standingBluetoothAudioBand() !== "none",
		now: () => performance.now(),
	};
}

let deps = defaultDeps();
let silentSince: number | undefined;
let standing = false;

function clear(): void {
	silentSince = undefined;
	if (!standing) return;
	standing = false;
	deps.removeNotification(NOTICE);
}

export function setAudioSourceSilenceDepsForTest(
	next: Partial<AudioSourceSilenceDeps> | null,
): void {
	clear();
	deps = { ...defaultDeps(), ...next };
}

/**
 * Read one engine status frame. `audio` is undefined once no stream runs.
 * An absent `audio_silenced` on a single-source stream means the engine does not
 * know right now, so it neither raises nor clears.
 */
export function noteAudioSourceStatus(
	audio: SessionAudio | undefined,
	captureState?: CaptureStatus["state"],
): void {
	if (
		audio === undefined ||
		audio.audio_silenced === false ||
		(audio.audio_launch !== undefined && audio.audio_launch !== "single") ||
		captureState === "standby" ||
		deps.explainedElsewhere()
	) {
		clear();
		return;
	}
	if (audio.audio_silenced === undefined) return;
	if (deps.silenceChosen()) {
		clear();
		return;
	}
	silentSince ??= deps.now();
	if (standing || deps.now() - silentSince < AUDIO_SOURCE_SILENCE_HOLD_MS)
		return;
	standing = true;
	deps.notify(
		NOTICE,
		"warning",
		"No sound is coming from your audio source. Your picture keeps streaming, and the sound returns by itself when the source is back.",
		0,
		true,
		true,
		true,
		"notifications.audioSourceSilent",
	);
}
