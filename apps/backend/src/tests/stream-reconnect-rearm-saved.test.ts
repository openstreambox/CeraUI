import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as network from "../modules/network/network-interfaces.ts";
import {
	type ArmedStreamConfig,
	defaultArmedStreamMarkerDeps,
	type LaunchedCapture,
	noteStreamStopped,
	pinLaunchedAudio,
	pinLaunchedCapture,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import * as connection from "../modules/streaming/connection-restart.ts";
import * as recovery from "../modules/streaming/network-input-recovery.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import {
	armStreamRestoration,
	captureArmedStreamConfig,
} from "../modules/streaming/stream-restoration.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as links from "../modules/streaming/streamloop/srtla-ip-preparation.ts";

// "Keep trying" after a connection restart's window ran out rearms restoration.
// That window's retries start from the saved settings, so the marker it arms has
// to name the receiver the next retry dials. These drive the production window
// and the real marker module. The tests control the links and any engine start.

const ENDPOINT_A = { srtla_addr: "a.ingest.example", srtla_port: 5001 };
const ENDPOINT_B = { srtla_addr: "b.ingest.example", srtla_port: 5002 };
const ENDPOINT_C = { srtla_addr: "c.ingest.example", srtla_port: 5003 };

const SAVED = {
	...ENDPOINT_A,
	srt_streamid: "live/made-up",
	srt_latency: 2000,
	max_br: 6000,
	delay: 0,
	acodec: "opus",
	asrc: "USB microphone",
	pipeline: "hdmi",
	resolution: "1080p",
	framerate: 30,
	// Off: the window's end state stands at once, as after it ran out.
	auto_reconnect: false,
} as const;

/** Every setting a case here saves: put back as it was, or taken away again. */
const TOUCHED = [
	...Object.keys(SAVED),
	"composition",
	"auto_reconnect_max_s",
	"auto_reconnect_link_wait_s",
];

const CAPTURE: LaunchedCapture = {
	pipeline: "hdmi",
	source: undefined,
	source_stable_id: undefined,
	selected_video_input: undefined,
	input_mode: undefined,
	resolution: "1080p",
	framerate: 30,
	video_codec: undefined,
	video_passthrough: undefined,
};

type Saved = Record<string, unknown>;
type Launched = NonNullable<Parameters<typeof pinLaunchedAudio>[0]>;
let markerDir: string;
let previousConfigPath: string;
let previousConfig: Saved;
let previousDeps: typeof defaultArmedStreamMarkerDeps;
const spyOnLinkSources = () =>
	spyOn(links, "receiverLinkSources").mockReturnValue([]);
let linkSources: ReturnType<typeof spyOnLinkSources>;
let spies: Array<{ mockRestore: () => void }> = [];

/** The operator saves settings without applying them to a running stream. */
function save(change: Saved): void {
	Object.assign(getConfig() as unknown as Saved, change);
	saveConfig();
}

/** What a Start does at dispatch: pin the request and the capture it sends. */
function dispatch(
	sent: Partial<Launched> = {},
	capture: LaunchedCapture = CAPTURE,
): void {
	const saved = getConfig();
	pinLaunchedAudio({
		...saved,
		asrc: saved.asrc,
		audio_inputs: saved.audio_inputs,
		acodec: saved.acodec,
		delay: saved.delay,
		audio_backend: saved.audio_backend,
		audio_physical_ids: { "USB microphone": "usb-1234" },
		...sent,
	});
	pinLaunchedCapture(capture);
}

/** The restart's Start did not start the stream and the window ran out. */
async function windowRanOut(): Promise<string> {
	await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);
	const status = wiring.getStreamReconnectStatus();
	expect(status).toMatchObject({ state: "expired" });
	// Its end disarms restoration.
	expect(readArmedStreamMarker()).toBeUndefined();
	return status?.token ?? "";
}

function armed(): ArmedStreamConfig {
	const marker = readArmedStreamMarker();
	if (marker === undefined) throw new Error("no marker on disk");
	expect(marker.attempt).toBeUndefined();
	return marker.config;
}

beforeEach(() => {
	markerDir = mkdtempSync(join(tmpdir(), "ceraui-rearm-saved-"));
	previousConfigPath = getConfigFilePath();
	setConfigFilePath(join(markerDir, "config.json"));
	previousDeps = { ...defaultArmedStreamMarkerDeps };
	Object.assign(defaultArmedStreamMarkerDeps, {
		markerPath: join(markerDir, "stream.armed.json"),
		readBootId: () => "11111111-1111-4111-8111-111111111111",
	});
	const config = getConfig() as unknown as Saved;
	previousConfig = Object.fromEntries(
		TOUCHED.filter((key) => key in config).map((key) => [key, config[key]]),
	);
	save(SAVED);
	linkSources = spyOnLinkSources();
	spies = [
		// No link is up: Keep trying waits for one, so no retry goes out.
		linkSources,
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue(undefined),
	];
	wiring.resetStreamReconnectForTest();
});

afterEach(() => {
	// A Stop ends the window a case left open, with its timers.
	noteOperatorStopIntent();
	wiring.resetStreamReconnectForTest();
	pinLaunchedAudio(undefined);
	pinLaunchedCapture(undefined);
	setConfigFilePath(previousConfigPath);
	for (const spy of spies) spy.mockRestore();
	spies = [];
	const config = getConfig() as unknown as Saved;
	for (const key of TOUCHED)
		if (key in previousConfig) config[key] = previousConfig[key];
		else delete config[key];
	Object.assign(defaultArmedStreamMarkerDeps, previousDeps);
	rmSync(markerDir, { recursive: true, force: true });
});

test("Keep trying after a refused retry arms the receiver saved since, not the refused one", async () => {
	// The window's retry dials the saved receiver A, and A refuses it.
	dispatch();
	// The operator points the box at receiver B.
	save(ENDPOINT_B);
	const token = await windowRanOut();

	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");

	expect(armed()).toMatchObject(ENDPOINT_B);
});

test("the same without a refused retry: an endpoint saved while streaming, and a restart that never reached the engine", async () => {
	// The stream runs on A, and its commit records A.
	dispatch();
	armStreamRestoration();
	expect(armed()).toMatchObject(ENDPOINT_A);
	// B is saved for the next start. Every link is lost, and the restart's Start
	// fails before it sends anything, so the pin still holds the stream on A.
	save(ENDPOINT_B);
	expect(captureArmedStreamConfig()).toMatchObject(ENDPOINT_A);
	const token = await windowRanOut();

	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");

	expect(armed()).toMatchObject(ENDPOINT_B);
});

test("the rearmed marker takes the other stream settings saved since as well", async () => {
	dispatch();
	save({ ...ENDPOINT_B, srt_streamid: "live/other", srt_latency: 3000 });
	const token = await windowRanOut();

	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");

	expect(armed()).toMatchObject({
		...ENDPOINT_B,
		srt_streamid: "live/other",
		srt_latency: 3000,
	});
});

test("the rearmed marker keeps the audio, the capture and the layout of the latest launch", async () => {
	const layout = (x: number) => ({
		secondary_input_id: "cam2",
		layout: "custom" as const,
		rect: { x, y: 0.6, width: 0.3, height: 0.3 },
	});
	dispatch({ composition: layout(0.6) });
	save({
		...ENDPOINT_B,
		asrc: "Other microphone",
		resolution: "720p",
		composition: layout(0.1),
	});
	const token = await windowRanOut();

	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");

	expect(armed()).toMatchObject({
		...ENDPOINT_B,
		asrc: "USB microphone",
		audio_physical_ids: { "USB microphone": "usb-1234" },
		resolution: "1080p",
		composition: layout(0.6),
	});
});

test("a commit still records the request that was sent, not a save made since", () => {
	dispatch();
	save(ENDPOINT_B);

	armStreamRestoration();

	expect(armed()).toMatchObject(ENDPOINT_A);
});

test("an automatic connection window arms B as it opens and follows C before the next retry", async () => {
	save({ auto_reconnect: true });
	dispatch();
	armStreamRestoration();
	expect(armed()).toMatchObject(ENDPOINT_A);
	save(ENDPOINT_B);
	expect(armed()).toMatchObject(ENDPOINT_A);

	await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);

	expect(wiring.getStreamReconnectStatus()?.state).toBe("reconnecting");
	expect(armed()).toMatchObject(ENDPOINT_B);
	save(ENDPOINT_C);
	expect(armed()).toMatchObject(ENDPOINT_C);
});

test("Keep trying follows a save while the renewed window is open", async () => {
	dispatch();
	save(ENDPOINT_B);
	const token = await windowRanOut();
	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");
	expect(armed()).toMatchObject(ENDPOINT_B);

	save(ENDPOINT_C);

	expect(armed()).toMatchObject(ENDPOINT_C);
});

test("an unchanged or failed save leaves the open window's marker alone", async () => {
	save({ ...ENDPOINT_B, auto_reconnect: true });
	await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);
	const original = readArmedStreamMarker();
	expect(original?.config).toMatchObject(ENDPOINT_B);

	saveConfig();
	expect(readArmedStreamMarker()).toEqual(original);

	setConfigFilePath(join(markerDir, "missing-directory", "config.json"));
	expect(() => save(ENDPOINT_C)).toThrow();
	expect(readArmedStreamMarker()).toEqual(original);
});

test("a restoration window keeps its snapshot through saves and Keep trying", async () => {
	save({ auto_reconnect: true });
	dispatch();
	const snapshot = captureArmedStreamConfig();
	armStreamRestoration({ captureConfig: () => snapshot });
	const original = readArmedStreamMarker();
	const rearm = () => armStreamRestoration({ captureConfig: () => snapshot });
	expect(
		await wiring.reconnectAfterRestorationFailure(
			{
				start: async () => ({ result: "failed" }),
				receiver: () => ENDPOINT_A.srtla_addr,
				rearm,
			},
			() => true,
			{ cause: "no_link" },
		),
	).toBe(true);

	save(ENDPOINT_B);
	const token = wiring.getStreamReconnectStatus()?.token ?? "";
	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");
	save(ENDPOINT_C);

	expect(original?.config).toMatchObject(ENDPOINT_A);
	expect(readArmedStreamMarker()).toEqual(original);
});

test("operator Stop clears the marker and a later save cannot arm it again", async () => {
	save({ ...ENDPOINT_B, auto_reconnect: true });
	await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);
	expect(armed()).toMatchObject(ENDPOINT_B);

	noteOperatorStopIntent();
	noteStreamStopped("operator");
	save(ENDPOINT_C);

	expect(wiring.getStreamReconnectStatus()).toBeNull();
	expect(readArmedStreamMarker()).toBeUndefined();
});

test.each(["unchanged", "saved before playing", "saved after playing"])(
	"the recovery tick before the retry's commit respects the dispatched receiver when settings are %s",
	async (when) => {
		const capture = { ...CAPTURE, pipeline: "rtmp" };
		save({ pipeline: capture.pipeline });
		dispatch({}, capture);
		save(ENDPOINT_B);
		const done = Promise.withResolvers<{ result: string }>();
		const start = spyOn(connection, "restartStart").mockImplementation(() => {
			dispatch({}, capture);
			return done.promise;
		});
		const playing = spyOn(streaming, "getIsStreaming").mockReturnValue(false);
		spies.push(start, playing);
		const token = await windowRanOut();
		linkSources.mockReturnValue(["192.0.2.2"]);
		// The production reconnect instance only tries with links up.
		try {
			expect(await wiring.keepReconnecting(token)).toBe("reconnecting");
			expect(start).toHaveBeenCalledTimes(1);
			expect(armed()).toMatchObject(ENDPOINT_B);
			if (when === "saved before playing") save(ENDPOINT_C);
			playing.mockReturnValue(true);
			if (when === "saved after playing") save(ENDPOINT_C);
			expect(armed()).toMatchObject(
				when === "saved before playing" ? ENDPOINT_C : ENDPOINT_B,
			);
			// Keep trying works with automatic reconnect disabled. Enable the
			// recovery tick, which only acts when automatic reconnect is on.
			save({ auto_reconnect: true });
			let now = 100_000;
			const stops: number[] = [];
			const watch = recovery.createNetworkInputRecovery({
				now: () => now,
				wall: Date.now,
				runningInput: () => "rtmp",
				onAirLeg: () => "network",
				isStreaming: streaming.getIsStreaming,
				generation: () => 1,
				framesAdvancing: () => false,
				automatic: () => getConfig().auto_reconnect === true,
				savedIsRunning: recovery.savedSettingsMatchActiveStream,
				windowInput: wiring.getStreamReconnectInput,
				watch: {
					poll: async () => {},
					publisher: () => ({ present: false }),
					forget: () => {},
				},
				restart: () => "not_current",
				stop: (generation) => {
					stops.push(generation);
					return "restarting";
				},
				inputReturned: wiring.noteInputReturnedForReconnect,
				windowChanged: () => {},
				log: () => {},
			});
			await watch.tick();
			now += recovery.GONE_CONFIRM_MS;
			await watch.tick();
			expect(stops).toEqual(when === "unchanged" ? [1] : []);
		} finally {
			done.resolve({ result: "started" });
			await done.promise;
		}
	},
);

describe("the wait for a link holds for the stream that ran", () => {
	const WAIT = {
		auto_reconnect: true,
		auto_reconnect_max_s: 30,
		auto_reconnect_link_wait_s: 1800,
	} as const;
	/** The stream ran on A; every link was lost and none came back in time. */
	async function waitForLink(savedWhileStreaming?: Saved) {
		save(WAIT);
		dispatch();
		armStreamRestoration();
		if (savedWhileStreaming !== undefined) save(savedWhileStreaming);
		await wiring.streamReconnect();
		jest.useFakeTimers();
		await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);
		jest.advanceTimersByTime(30_000);
		for (let i = 0; i < 50; i++) await Promise.resolve();
		// The probes of a window without a link may still be on their way.
		jest.advanceTimersByTime(1);
		return wiring.getStreamReconnectStatus();
	}
	let start: ReturnType<typeof spyOn>;
	beforeEach(() => {
		start = spyOn(connection, "restartStart").mockResolvedValue({
			result: "failed",
		} as never);
	});
	afterEach(() => {
		start.mockRestore();
		jest.useRealTimers();
	});

	test("unchanged settings, or another bitrate, keep the promise", async () => {
		expect(await waitForLink()).toMatchObject({
			reason: "no_link",
			resumes: true,
		});
		save({ max_br: 4000 });
		expect(wiring.getStreamReconnectStatus()).toHaveProperty("resumes", true);
	});

	for (const [what, saved] of [
		["receiver", ENDPOINT_B],
		["stream ID", { srt_streamid: "live/other" }],
	] as const) {
		test(`another ${what} saved during the wait ends the promise`, async () => {
			expect(await waitForLink()).toHaveProperty("resumes", true);
			save(saved);
			expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("resumes");
			expect(readArmedStreamMarker()).toBeUndefined();
		});

		test(`another ${what} saved while the stream ran is not resumed`, async () => {
			const status = await waitForLink(saved);
			expect(status).toMatchObject({ state: "expired", reason: "no_link" });
			expect(status).not.toHaveProperty("resumes");
		});
	}

	test.each(["between attempts", "after the window ended"])(
		"a receiver saved while the reopened window waits for the camera is not started or armed: saved %s",
		async (when) => {
			spies.push(
				spyOn(recovery, "networkInputOfPipeline").mockReturnValue("rtmp"),
			);
			const away = spyOn(recovery, "networkInputPublisherAway").mockReturnValue(
				undefined,
			);
			spies.push(away);
			const flush = async () => {
				for (let i = 0; i < 50; i++) await Promise.resolve();
			};
			let linkUp = () => {};
			spies.push(
				spyOn(network, "onNetworkInterfaceSourcesChange").mockImplementation(((
					listener: () => void,
				) => {
					linkUp = listener;
					return () => {};
				}) as never),
			);
			expect(await waitForLink()).toHaveProperty("resumes", true);
			linkSources.mockReturnValue(["192.0.2.2"]);
			linkUp();
			await flush();
			expect(wiring.getStreamReconnectStatus()?.state).toBe("reconnecting");
			expect(armed()).toMatchObject(ENDPOINT_A);
			// The retry failed, and now nothing publishes to the input.
			away.mockReturnValue("empty");
			if (when === "after the window ended") {
				jest.advanceTimersByTime(30_001);
				await flush();
				expect(wiring.getStreamReconnectStatus()).toMatchObject({
					reason: "no_input",
					resumes: true,
				});
			}
			start.mockClear();

			save(ENDPOINT_B);

			expect(wiring.getStreamReconnectStatus()).toMatchObject({
				state: "expired",
				reason: "no_input",
			});
			expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("resumes");
			expect(wiring.getStreamReconnectInput()).toBeUndefined();
			away.mockReturnValue(undefined);
			expect(wiring.noteInputReturnedForReconnect()).toBe("ignored");
			await flush();
			expect(start).not.toHaveBeenCalled();
			expect(readArmedStreamMarker()).toBeUndefined();
		},
	);
});
