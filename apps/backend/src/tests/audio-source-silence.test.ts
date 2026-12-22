import {
	afterEach,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	spyOn,
	test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// First, because the session modules import each other and load only this way round.
import "../modules/streaming/stream-session-orchestrator.ts";
import type { StatusEvent } from "@ceraui/cerastream";
import {
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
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
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import {
	evidenceHarness,
	flushEvidence,
} from "./helpers/stream-engine-evidence.ts";
import { idleProductionHarness } from "./helpers/stream-idle-production.ts";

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
			context?: Parameters<typeof noteAudioSourceStatus>[1],
		) => {
			for (let t = 0; t <= AUDIO_SOURCE_SILENCE_HOLD_MS + HEARTBEAT_MS; ) {
				noteAudioSourceStatus(frame, context);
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

describe("a new stream", () => {
	test("starts its own hold", () => {
		const h = harness();
		noteAudioSourceStatus({ ...failed, session_seq: 1 });
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		noteAudioSourceStatus({ ...failed, session_seq: 2 });
		expect(h.shown).toEqual([]);
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		noteAudioSourceStatus({ ...failed, session_seq: 2 });
		expect(h.shown).toHaveLength(1);
	});

	test("takes down the notice of the one before it", () => {
		const h = harness();
		h.hold({ ...failed, session_seq: 1 });
		noteAudioSourceStatus({ ...unknown, session_seq: 2 });
		expect(h.removed).toEqual([NOTICE]);
	});

	test.each([
		["after its number changed", false],
		["after the stream before it ended", true],
	])("does not inherit standby %s", (_when, ended) => {
		const h = harness();
		noteAudioSourceStatus(
			{ ...failed, session_seq: 1 },
			{ capture: "standby" },
		);
		if (ended) noteAudioSourceStatus(undefined);
		h.hold({ ...failed, session_seq: 2 });
		expect(h.shown).toHaveLength(1);
	});

	test("a frame without the number continues the same stream", () => {
		const h = harness();
		noteAudioSourceStatus(failed);
		h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS - 1);
		noteAudioSourceStatus({ ...failed, session_seq: 1 });
		h.advance(1);
		noteAudioSourceStatus(failed);
		expect(h.shown).toHaveLength(1);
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
		h.hold(failed, { capture: "standby" });
		expect(h.shown).toEqual([]);
		h.hold(failed, { capture: "degraded" });
		expect(h.shown).toHaveLength(1);
		noteAudioSourceStatus(failed, { capture: "standby" });
		expect(h.removed).toEqual([NOTICE]);
	});

	test("after the operator chose silence, until they choose a source again", () => {
		const h = harness();
		h.hold(failed);
		noteAudioSourceStatus(failed, { silenceChosen: true });
		expect(h.removed).toEqual([NOTICE]);
		h.hold(failed, { silenceChosen: true });
		expect(h.shown).toHaveLength(1);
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

	test("an unplugged audio device keeps its own notice alone", () => {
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
		const { capture: _omitted, ...withoutCapture } = encode;
		for (let i = 0; i < 2; i += 1) {
			await delivered(
				engine,
				status({ ...failed, active_encode: withoutCapture }),
			);
			h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
		}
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

describe("a silence the operator chose", () => {
	const ATTEMPT = "11111111-1111-4111-8111-111111111111";
	const OTHER = "22222222-2222-4222-8222-222222222222";
	const frame = (rest: Partial<StatusEvent> = {}): StatusEvent => ({
		type: "status",
		seq: 1,
		state: "streaming",
		streaming: true,
		attempt_id: ATTEMPT,
		...failed,
		...rest,
	});
	/** What a backend process before this one left on disk. */
	function marker(
		engineAttemptId: string | undefined,
		audio_silenced: boolean,
		bootId = "boot",
		asrc = "usb",
	) {
		const deps = defaultArmedStreamMarkerDeps;
		let contents: string | undefined = JSON.stringify({
			version: 1,
			armedAt: 1,
			bootId,
			...(engineAttemptId === undefined ? {} : { engineAttemptId }),
			config: { asrc, ...(audio_silenced ? { audio_silenced } : {}) },
		});
		const spies = [
			spyOn(deps, "readBootId").mockReturnValue("boot"),
			spyOn(deps, "readMarker").mockImplementation(() => contents),
			spyOn(deps, "writeMarker").mockImplementation((_path, next) => {
				contents = next;
			}),
		];
		onTestFinished(() => {
			for (const spy of spies) spy.mockRestore();
		});
		return { remove: () => (contents = undefined) };
	}
	/** A fresh backend process finds the stream the engine still runs. */
	async function adopted(
		first?: Partial<StatusEvent>,
		...sameRead: Partial<StatusEvent>[]
	) {
		const h = harness();
		const engine = evidenceHarness(false, { schemaVersion: "0.28.0" });
		onTestFinished(engine.dispose);
		const adopting = engine.backend.reconcileRuntimeState();
		await engine.probeSubscribed;
		const peer = engine.clients.at(-1);
		if (peer === undefined) throw new Error("no engine connection");
		for (const rest of [first, ...sameRead]) peer.emit(frame(rest));
		expect(await adopting).toBe("streaming");
		let held: Promise<void> | undefined;
		Object.assign(peer.client, {
			rawRequest: async (
				_method: string,
				params: { audio_input_id: string },
			) => {
				await held;
				return { active_audio_input: params.audio_input_id, mode: "manual" };
			},
		});
		const emit = async (event: StatusEvent) => {
			peer.emit(event);
			await flushEvidence();
			await Bun.sleep(0);
		};
		return {
			...h,
			audioOff: () => engine.backend.getAudioOffActive(),
			emit: async (rest?: Partial<StatusEvent>) => emit(frame(rest)),
			holdAnswer: () => {
				const answer = Promise.withResolvers<void>();
				held = answer.promise;
				return answer;
			},
			answerAtOnce: () => {
				held = undefined;
			},
			choose: (audio_input_id: string) =>
				engine.backend.switchAudio({ audio_input_id, mode: "manual" }),
			report: async (rest?: Partial<StatusEvent>) => {
				await emit(frame(rest));
				h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
				await emit(frame(rest));
			},
		};
	}

	test("is remembered for the same stream after a backend restart", async () => {
		marker(ATTEMPT, true);
		const h = await adopted();
		await h.report();
		expect(h.shown).toEqual([]);
	});

	test.each([
		["another stream", OTHER, "boot"],
		["an earlier boot", ATTEMPT, "boot-before"],
		["an unnamed stream", undefined, "boot"],
	])("does not hide a fault when the record is of %s", async (...args) => {
		const [, attemptId, bootId] = args;
		marker(attemptId, true, bootId);
		const h = await adopted();
		await h.report();
		expect(h.shown).toHaveLength(1);
	});

	test("counts without any launch record, until a source is chosen again", async () => {
		marker(undefined, false).remove();
		const h = await adopted();
		await h.choose("silence");
		await h.report();
		expect(h.shown).toEqual([]);
		await h.choose("hw:1");
		await h.report();
		expect(h.shown).toHaveLength(1);
	});

	test("ends with the stream it was chosen for", async () => {
		marker(undefined, false).remove();
		const h = await adopted();
		await h.choose("silence");
		await h.report({ attempt_id: OTHER });
		expect(h.shown).toHaveLength(1);
	});

	test.each([
		["numbered from the first frame", 1],
		["numbered only after the choice", undefined],
	])("ends with a stream that has only a number, %s", async (...args) => {
		const [, session_seq] = args;
		marker(undefined, false).remove();
		const h = await adopted({ attempt_id: undefined, session_seq });
		await h.choose("silence");
		await h.report({ attempt_id: undefined, session_seq: 1 });
		await h.report({ attempt_id: undefined });
		expect(h.shown).toEqual([]);
		await h.report({
			attempt_id: undefined,
			session_seq: 2,
			audio_silenced: false,
		});
		await h.report({ attempt_id: undefined, session_seq: 2 });
		expect(h.shown).toHaveLength(1);
	});

	test("does not carry over when the answer comes after the next stream began", async () => {
		marker(undefined, false).remove();
		const unnamed = { attempt_id: undefined };
		const h = await adopted({ ...unnamed, session_seq: 1 });
		const answer = h.holdAnswer();
		const choice = h.choose("silence");
		await h.report({ ...unnamed, session_seq: 2, audio_silenced: false });
		answer.resolve();
		await choice;
		await h.report({ ...unnamed, session_seq: 2 });
		expect(h.shown).toHaveLength(1);
	});

	test("an answer after the stream was replaced changes nothing, even unnumbered at the choice", async () => {
		marker(undefined, false).remove();
		pinLaunchedAudio({ asrc: "usb" });
		const unnamed = { attempt_id: undefined };
		const h = await adopted(unnamed);
		const answer = h.holdAnswer();
		const choice = h.choose("silence");
		await h.emit({ ...unnamed, session_seq: 1, ...healthy });
		await h.emit({ ...unnamed, session_seq: 2, ...healthy });
		answer.resolve();
		await choice;
		expect(pinnedLaunchedAudio()?.audio_silenced).toBeUndefined();
		await h.report({ ...unnamed, session_seq: 2 });
		expect(h.shown).toHaveLength(1);
	});

	test("an earlier answer does not undo a later choice", async () => {
		marker(undefined, false).remove();
		const h = await adopted();
		const answer = h.holdAnswer();
		const silence = h.choose("silence");
		h.answerAtOnce();
		await h.choose("hw:1");
		answer.resolve();
		await silence;
		await h.report();
		expect(h.shown).toHaveLength(1);
	});

	test.each([
		["unnumbered", undefined],
		["numbered the same again", 1],
	])("ends with its stream when the next one is %s", async (...args) => {
		const [, session_seq] = args;
		marker(undefined, false).remove();
		const unnamed = { attempt_id: undefined, session_seq };
		const h = await adopted(unnamed);
		await h.choose("silence");
		await h.report(unnamed);
		expect(h.shown).toEqual([]);
		await h.emit({ ...unnamed, state: "idle", streaming: false });
		await h.report(unnamed);
		expect(h.shown).toHaveLength(1);
	});

	test("holds while a frame of the same stream leaves out its id", async () => {
		marker(undefined, false).remove();
		const h = await adopted({ session_seq: 1 });
		await h.choose("silence");
		await h.report({ attempt_id: undefined, session_seq: 1 });
		expect(h.shown).toEqual([]);
	});

	test.each([
		["its number first", { session_seq: 2, attempt_id: undefined }],
		["its id first", { attempt_id: OTHER }],
	])("holds for a stream that shows %s", async (...args) => {
		const [, first] = args;
		marker(undefined, false).remove();
		const h = await adopted({ session_seq: 1 });
		await h.emit({ ...first, ...healthy });
		await h.choose("silence");
		await h.report({ session_seq: 2, attempt_id: OTHER });
		expect(h.shown).toEqual([]);
	});

	test("a notice stays when the stream it is about shows its id later", async () => {
		marker(undefined, false).remove();
		const h = await adopted({ session_seq: 1 });
		await h.report({ session_seq: 2, attempt_id: undefined });
		expect(h.shown).toHaveLength(1);
		await h.report({ session_seq: 2, attempt_id: OTHER });
		expect(h.shown).toHaveLength(1);
		expect(h.removed).toEqual([]);
	});

	test("a remembered start without sound stays known while a frame of its stream leaves out the id", async () => {
		marker(ATTEMPT, false, "boot", "No audio");
		const bare = { audio_launch: undefined, session_seq: 1 };
		const h = await adopted(bare);
		expect(h.audioOff()).toBe(true);
		await h.emit({ ...bare, attempt_id: undefined });
		expect(h.audioOff()).toBe(true);
		await h.emit({ ...bare, attempt_id: undefined, session_seq: 2 });
		expect(h.audioOff()).toBeUndefined();
	});

	test("a remembered silence holds while a frame of its stream leaves out the id", async () => {
		marker(ATTEMPT, true);
		const h = await adopted({ session_seq: 1 });
		await h.report({ attempt_id: undefined, session_seq: 1 });
		expect(h.shown).toEqual([]);
	});

	const NAMED = { session_seq: 1, audio_launch: undefined };
	const BARE = { ...NAMED, attempt_id: undefined };

	test.each([
		["only an earlier frame of the first read", [NAMED, BARE], BARE],
		["only a frame after the adoption", [BARE], NAMED],
	])("a launch record holds when %s names its stream", async (...args) => {
		const [, read, next] = args;
		marker(ATTEMPT, true, "boot", "No audio");
		const h = await adopted(...read);
		await h.report(next);
		expect(h.shown).toEqual([]);
		expect(h.audioOff()).toBe(true);
	});

	test("a launch record is not taken over by a second stream in the first read", async () => {
		marker(ATTEMPT, true, "boot", "No audio");
		const next = { ...BARE, session_seq: 2 };
		const h = await adopted(NAMED, next);
		await h.report(next);
		expect(h.shown).toHaveLength(1);
		expect(h.audioOff()).toBeUndefined();
	});

	test("an open capture transition of the stream before does not unname the next", async () => {
		marker(OTHER, true);
		const active_encode: StatusEvent["active_encode"] = {
			codec: "h265",
			resolution: "1920x1080",
			framerate: 30,
			capture: {
				state: "normal",
				live_inputs: ["hdmi"],
				degraded_inputs: [],
				failover_rate_policy: "retime",
				transition: { kind: "suspending", since_ms: 1 },
			},
		};
		const h = await adopted(
			{ session_seq: 1, active_encode },
			{ attempt_id: OTHER, session_seq: 2, active_encode: undefined },
			{ ...BARE, session_seq: 2, active_encode: undefined },
		);
		await h.report({ ...BARE, session_seq: 2 });
		expect(h.shown).toEqual([]);
	});

	test.each([
		["a new number", { session_seq: 2 }, false],
		["no number, after the end", {}, true],
	])(
		"a remembered silence is not taken over by a stream with %s and no id",
		async (...args) => {
			const [, next, ended] = args;
			marker(ATTEMPT, true);
			const h = await adopted({ session_seq: 1 });
			if (ended) await h.emit({ state: "idle", streaming: false });
			await h.report({ attempt_id: undefined, ...next });
			expect(h.shown).toHaveLength(1);
		},
	);

	test("a notice ends when an unnumbered stream with a new id follows", async () => {
		marker(undefined, false).remove();
		const h = await adopted();
		await h.report();
		expect(h.shown).toHaveLength(1);
		await h.emit({ attempt_id: OTHER, audio_silenced: undefined });
		expect(h.removed).toEqual([NOTICE]);
	});

	test("the launch speaks only for the stream it started", async () => {
		const h = harness();
		const engine = evidenceHarness();
		onTestFinished(engine.dispose);
		const report = async (rest: Partial<StatusEvent>) => {
			for (let i = 0; i < 2; i += 1) {
				engine.backend.handleEvent(frame({ attempt_id: undefined, ...rest }));
				await flushEvidence();
				await Bun.sleep(0);
				h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
			}
		};
		pinLaunchedAudio({ asrc: "usb", audio_silenced: true });
		await report({ session_seq: 1 });
		expect(h.shown).toEqual([]);
		await report({ session_seq: 2, ...healthy });
		await report({ session_seq: 2 });
		expect(h.shown).toHaveLength(1);
		pinLaunchedAudio({ asrc: "usb", audio_silenced: true });
		await report({ session_seq: 3 });
		expect(h.shown).toHaveLength(1);
		expect(h.removed).toEqual([NOTICE]);
	});

	test("is read from this process's own launch", async () => {
		const h = harness();
		const engine = evidenceHarness();
		onTestFinished(engine.dispose);
		const report = async () => {
			for (let i = 0; i < 2; i += 1) {
				engine.backend.handleEvent(frame());
				await flushEvidence();
				await Bun.sleep(0);
				h.advance(AUDIO_SOURCE_SILENCE_HOLD_MS);
			}
		};
		pinLaunchedAudio({ asrc: "usb", audio_silenced: true });
		await report();
		expect(h.shown).toEqual([]);
		pinLaunchedAudio({ asrc: "usb" });
		await report();
		expect(h.shown).toHaveLength(1);
	});
});

describe("Stop", () => {
	async function streaming(confirmed = true) {
		const directory = await mkdtemp(join(tmpdir(), "audio-silence-"));
		const statuses: boolean[] = [];
		const production = idleProductionHarness(directory, {
			setStreamingStatus: (value) => {
				statuses.push(value);
				streamSessionProductionDeps.setStreamingStatus(value);
			},
		});
		onTestFinished(async () => {
			await production.dispose();
			updateStatus(false);
			await rm(directory, { recursive: true, force: true });
		});
		expect(await production.start()).toMatchObject({ result: "started" });
		const h = harness();
		h.hold(failed);
		expect(h.shown).toHaveLength(1);
		if (!confirmed) production.engine.failStop();
		return { ...h, production, statuses };
	}

	test("takes the notice down at the press, before the engine answers", async () => {
		const h = await streaming(false);
		const stopping = h.production.session.stop("operator");
		await flushEvidence();
		await Bun.sleep(0);
		expect(h.removed).toEqual([NOTICE]);
		await h.production.expireProbe();
		void stopping;
	});

	test("ends with the stream, also when no engine frame says so", async () => {
		const h = await streaming();
		streamSessionProductionDeps.setStreamingStatus(false);
		expect(h.removed).toEqual([NOTICE]);
	});

	test("a confirmed Stop leaves no notice behind", async () => {
		const h = await streaming();
		await h.production.session.stop("operator");
		expect(h.statuses.at(-1)).toBe(false);
		expect(h.removed).toEqual([NOTICE]);
	});
});
