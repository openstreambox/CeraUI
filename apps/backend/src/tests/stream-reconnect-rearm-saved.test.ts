import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getConfig } from "../modules/config.ts";
import {
	type ArmedStreamConfig,
	defaultArmedStreamMarkerDeps,
	type LaunchedCapture,
	pinLaunchedAudio,
	pinLaunchedCapture,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import * as recovery from "../modules/streaming/network-input-recovery.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import {
	armStreamRestoration,
	captureArmedStreamConfig,
} from "../modules/streaming/stream-restoration.ts";
import * as links from "../modules/streaming/streamloop/srtla-ip-preparation.ts";

// "Keep trying" after a connection restart's window ran out rearms restoration.
// That window's retries start from the saved settings, so the marker it arms has
// to name the receiver the next retry dials. These drive the production window
// and the real marker module; only the links (none are up, so no retry goes out)
// and the marker's place on disk are stood in for.

const ENDPOINT_A = { srtla_addr: "a.ingest.example", srtla_port: 5001 };
const ENDPOINT_B = { srtla_addr: "b.ingest.example", srtla_port: 5002 };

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
const TOUCHED = [...Object.keys(SAVED), "composition"];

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
let previousConfig: Saved;
let previousDeps: typeof defaultArmedStreamMarkerDeps;
let spies: Array<{ mockRestore: () => void }> = [];

/** The operator saves settings without applying them to a running stream. */
function save(change: Saved): void {
	Object.assign(getConfig() as unknown as Saved, change);
}

/** What a Start does at dispatch: pin the request and the capture it sends. */
function dispatch(sent: Partial<Launched> = {}): void {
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
	pinLaunchedCapture(CAPTURE);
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
	spies = [
		// No link is up: Keep trying waits for one, so no retry goes out.
		spyOn(links, "receiverLinkSources").mockReturnValue([]),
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
