import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StatusEvent } from "@ceraui/cerastream";
import {
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
} from "../modules/streaming/armed-stream-marker.ts";
import {
	AUDIO_SOURCE_SILENCE_HOLD_MS,
	type AudioSourceSilenceDeps,
	noteAudioSourceStatus,
	setAudioSourceSilenceDepsForTest,
} from "../modules/streaming/audio-source-silence.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	isIndicatorStanding,
	reportActiveAudioSource,
	reportActiveVideoSource,
	setLifecycleIndicatorDepsForTest,
} from "../modules/streaming/lifecycle-indicators.ts";

const NOTICE = "audio-source-silent";
const HEARTBEAT_MS = 2_000;
const failed = {
	audio_launch: "single",
	audio_device: "hw:1",
	audio_silenced: true,
};
const healthy = { ...failed, audio_silenced: false };
const unknown = { audio_launch: "single", audio_device: "hw:1" };

function harness(overrides: Partial<AudioSourceSilenceDeps> = {}) {
	let now = 10_000;
	const shown: unknown[][] = [];
	const removed: string[] = [];
	setAudioSourceSilenceDepsForTest({
		notify: (...args) => {
			shown.push(args);
		},
		removeNotification: (name) => {
			removed.push(name);
		},
		silenceChosen: () => false,
		explainedElsewhere: () => false,
		now: () => now,
		...overrides,
	});
	const advance = (ms: number) => {
		now += ms;
	};
	return {
		shown,
		removed,
		advance,
		/** Engine heartbeats for longer than the hold. */
		hold: (
			frame: Parameters<typeof noteAudioSourceStatus>[0],
			capture?: Parameters<typeof noteAudioSourceStatus>[1],
		) => {
			for (let t = 0; t <= AUDIO_SOURCE_SILENCE_HOLD_MS + HEARTBEAT_MS; ) {
				noteAudioSourceStatus(frame, capture);
				advance(HEARTBEAT_MS);
				t += HEARTBEAT_MS;
			}
		},
	};
}

afterEach(() => {
	setAudioSourceSilenceDepsForTest(null);
	setLifecycleIndicatorDepsForTest(null);
	pinLaunchedAudio(undefined);
});

describe("a failed audio source", () => {
	test("raises one calm, dismissable, persistent notice that says the picture keeps streaming", () => {
		const h = harness();
		h.hold(failed);
		h.hold(failed);
		expect(h.shown).toEqual([
			[
				NOTICE,
				"warning",
				"No sound is coming from your audio source. Your picture keeps streaming, and the sound returns by itself when the source is back.",
				0,
				true,
				true,
				true,
				"notifications.audioSourceSilent",
			],
		]);
		expect(h.removed).toEqual([]);
	});

	test("clears by itself when the sound is back, and a later fault raises it again", () => {
		const h = harness();
		h.hold(failed);
		noteAudioSourceStatus(healthy);
		expect(h.removed).toEqual([NOTICE]);
		h.hold(healthy);
		expect(h.removed).toEqual([NOTICE]);
		h.hold(failed);
		expect(h.shown).toHaveLength(2);
	});

	test("clears when the stream ends", () => {
		const h = harness();
		h.hold(failed);
		noteAudioSourceStatus(undefined);
		noteAudioSourceStatus(undefined);
		expect(h.removed).toEqual([NOTICE]);
	});

	test("an unknown report neither clears the notice nor restarts the hold", () => {
		const h = harness();
		noteAudioSourceStatus(failed);
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		noteAudioSourceStatus(unknown);
		noteAudioSourceStatus({});
		expect(h.shown).toEqual([]);
		noteAudioSourceStatus(failed);
		expect(h.shown).toHaveLength(1);
		noteAudioSourceStatus(unknown);
		noteAudioSourceStatus({});
		expect(h.removed).toEqual([]);
	});
});

describe("no notice", () => {
	test("for a healthy source, however quiet the room is", () => {
		const h = harness();
		h.hold(healthy);
		expect(h.shown).toEqual([]);
	});

	test("for the short silence of a start or a source switch", () => {
		const h = harness();
		for (let i = 0; i < 4; i += 1) {
			noteAudioSourceStatus(failed);
			h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS - 1);
			noteAudioSourceStatus(failed);
			noteAudioSourceStatus(healthy);
		}
		expect(h.shown).toEqual([]);
	});

	test.each(["none", "silence", "mix"])("for a %s launch", (audio_launch) => {
		const h = harness();
		h.hold({ audio_launch });
		h.hold({ audio_launch, audio_silenced: true });
		expect(h.shown).toEqual([]);
	});

	test("while the picture itself is on standby", () => {
		const h = harness();
		h.hold(failed, "standby");
		expect(h.shown).toEqual([]);
		h.hold(failed, "degraded");
		expect(h.shown).toHaveLength(1);
		noteAudioSourceStatus(failed, "standby");
		expect(h.removed).toEqual([NOTICE]);
	});

	test("after the operator chose silence, until they choose a source again", () => {
		let chosen = false;
		const h = harness({ silenceChosen: () => chosen });
		h.hold(failed);
		chosen = true;
		noteAudioSourceStatus(failed);
		expect(h.removed).toEqual([NOTICE]);
		h.hold(failed);
		expect(h.shown).toHaveLength(1);
		chosen = false;
		noteAudioSourceStatus(failed);
		expect(h.shown).toHaveLength(1);
		h.hold(failed);
		expect(h.shown).toHaveLength(2);
	});

	test("while another notice explains it", () => {
		let explained = true;
		const h = harness({ explainedElsewhere: () => explained });
		h.hold(failed);
		expect(h.shown).toEqual([]);
		explained = false;
		h.hold(failed);
		explained = true;
		noteAudioSourceStatus(failed);
		expect(h.shown).toHaveLength(1);
		expect(h.removed).toEqual([NOTICE]);
	});
});

describe("the real answers behind the notice", () => {
	function live() {
		let now = 0;
		const shown: string[] = [];
		const removed: string[] = [];
		setAudioSourceSilenceDepsForTest({
			notify: (name) => {
				shown.push(name);
			},
			removeNotification: (name) => {
				removed.push(name);
			},
			now: () => now,
		});
		return {
			shown,
			removed,
			hold: () => {
				noteAudioSourceStatus(failed);
				now += AUDIO_SOURCE_SILENCE_HOLD_MS;
				noteAudioSourceStatus(failed);
			},
		};
	}

	beforeEach(() => {
		setLifecycleIndicatorDepsForTest({
			notify: () => {},
			removeNotification: () => {},
			emitEvent: () => {},
		});
	});

	test("the launch record tells a chosen silence from a fault", () => {
		pinLaunchedAudio({ asrc: "usb", audio_silenced: true });
		const h = live();
		h.hold();
		expect(h.shown).toEqual([]);
		pinLaunchedAudio({ asrc: "usb" });
		h.hold();
		expect(h.shown).toEqual([NOTICE]);
	});

	test("the armed marker answers after a backend restart", () => {
		const { readMarker } = defaultArmedStreamMarkerDeps;
		const marker = (audio_silenced: boolean) =>
			JSON.stringify({
				version: 1,
				armedAt: 1,
				bootId: "boot",
				config: { asrc: "usb", ...(audio_silenced ? { audio_silenced } : {}) },
			});
		let silenced = true;
		defaultArmedStreamMarkerDeps.readMarker = () => marker(silenced);
		try {
			const h = live();
			h.hold();
			expect(h.shown).toEqual([]);
			silenced = false;
			h.hold();
			expect(h.shown).toEqual([NOTICE]);
		} finally {
			defaultArmedStreamMarkerDeps.readMarker = readMarker;
		}
	});

	test("an unplugged audio device keeps its own notice alone", () => {
		pinLaunchedAudio({ asrc: "usb" });
		const h = live();
		reportActiveAudioSource({ isStreaming: true, isDeviceLost: true });
		expect(isIndicatorStanding("active-audio-lost")).toBe(true);
		h.hold();
		expect(h.shown).toEqual([]);
		reportActiveAudioSource({ isStreaming: true, isDeviceLost: false });
		expect(isIndicatorStanding("active-audio-lost")).toBe(false);
		h.hold();
		expect(h.shown).toEqual([NOTICE]);
	});

	test("a lost video source keeps its own notice alone", () => {
		pinLaunchedAudio({ asrc: "usb" });
		const h = live();
		reportActiveVideoSource({
			isStreaming: true,
			activeSourceId: "hdmi",
			presentSourceIds: ["usb"],
		});
		expect(isIndicatorStanding("active-source-lost")).toBe(true);
		h.hold();
		expect(h.shown).toEqual([]);
	});
});

describe("engine status frames", () => {
	const encode = {
		codec: "h265",
		resolution: "1920x1080",
		framerate: 30,
		capture: {
			state: "normal" as const,
			live_inputs: ["hdmi"],
			degraded_inputs: [],
			failover_rate_policy: "retime" as const,
		},
	};
	let seq = 0;
	const status = (rest: Partial<StatusEvent>): StatusEvent => ({
		type: "status",
		seq: ++seq,
		state: "streaming",
		streaming: true,
		...rest,
	});
	const backend = () =>
		new CerastreamBackend({
			bridge: {
				notify: () => {},
				notificationExists: () => false,
				removeNotification: () => {},
				broadcastStatus: () => {},
				broadcastBuffering: () => {},
			},
		});
	const delivered = async (
		engine: CerastreamBackend,
		event: StatusEvent,
		current?: () => boolean,
	) => {
		engine.handleEvent(event, current);
		await import("../modules/streaming/audio-source-silence.ts");
		await Bun.sleep(0);
	};

	test("raise, clear on recovery and clear on idle", async () => {
		const h = harness();
		const engine = backend();
		const fault = async () => {
			await delivered(engine, status(failed));
			h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
			await delivered(engine, status(failed));
		};
		await fault();
		expect(h.shown.map(([name]) => name)).toEqual([NOTICE]);
		await delivered(engine, status(healthy));
		expect(h.removed).toEqual([NOTICE]);
		await fault();
		await delivered(engine, status({ state: "idle", streaming: false }));
		expect(h.shown).toHaveLength(2);
		expect(h.removed).toEqual([NOTICE, NOTICE]);
	});

	test("a frame without a capture block keeps the last known standby", async () => {
		const h = harness();
		const engine = backend();
		await delivered(
			engine,
			status({
				...failed,
				active_encode: {
					...encode,
					capture: { ...encode.capture, state: "standby", live_inputs: [] },
				},
			}),
		);
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		await delivered(engine, status(failed));
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		await delivered(engine, status(failed));
		expect(h.shown).toEqual([]);
	});

	test("a frame of a replaced connection is ignored", async () => {
		const h = harness();
		const engine = backend();
		await delivered(engine, status(failed), () => false);
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		await delivered(engine, status(failed), () => false);
		expect(h.shown).toEqual([]);
	});
});
