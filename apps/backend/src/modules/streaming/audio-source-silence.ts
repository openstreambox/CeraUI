// One standing notice while a present audio source delivers no sound and the
// engine sends silence in its place. Contract and the notices it yields to:
// docs/LIFECYCLE-INDICATORS.md, `audio-source-fails-streaming`.

import type { CaptureStatus, SessionAudio } from "@ceraui/cerastream";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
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
	/** Another standing notice already explains the missing sound or picture. */
	readonly explainedElsewhere: () => boolean;
	readonly now: () => number;
}

function defaultDeps(): AudioSourceSilenceDeps {
	return {
		notify: notificationBroadcast,
		removeNotification: notificationRemove,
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
/** The stream the state belongs to, and the last capture state it reported. */
let sessionSeq: number | undefined;
let stream: number | undefined;
let captureState: CaptureStatus["state"] | undefined;

function clear(): void {
	silentSince = undefined;
	if (!standing) return;
	standing = false;
	deps.removeNotification(NOTICE);
}

function reset(): void {
	clear();
	sessionSeq = undefined;
	stream = undefined;
	captureState = undefined;
}

export function setAudioSourceSilenceDepsForTest(
	next: Partial<AudioSourceSilenceDeps> | null,
): void {
	reset();
	deps = { ...defaultDeps(), ...next };
}

/**
 * Read one engine status frame. `audio` is undefined once no stream runs.
 * An absent `audio_silenced` on a single-source stream means the engine does not
 * know right now, so it neither raises nor clears. An absent capture state keeps
 * the last one this stream reported.
 */
export function noteAudioSourceStatus(
	audio: SessionAudio | undefined,
	{
		capture,
		silenceChosen = false,
		stream: next,
	}: {
		readonly capture?: CaptureStatus["state"] | undefined;
		/** The operator switched this stream to silence. */
		readonly silenceChosen?: boolean;
		/** Which stream the caller reads; a change starts over, numbered or not. */
		readonly stream?: number;
	} = {},
): void {
	if (audio === undefined) {
		reset();
		return;
	}
	if (next !== undefined && next !== stream) {
		if (stream !== undefined) reset();
		stream = next;
	}
	if (audio.session_seq !== undefined && audio.session_seq !== sessionSeq) {
		// The first number seen names the stream already being read.
		if (sessionSeq !== undefined) reset();
		sessionSeq = audio.session_seq;
	}
	captureState = capture ?? captureState;
	if (
		audio.audio_silenced === false ||
		(audio.audio_launch !== undefined && audio.audio_launch !== "single") ||
		captureState === "standby" ||
		silenceChosen ||
		deps.explainedElsewhere()
	) {
		clear();
		return;
	}
	if (audio.audio_silenced === undefined) return;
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
