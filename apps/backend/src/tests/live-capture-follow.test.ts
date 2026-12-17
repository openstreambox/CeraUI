import { afterEach, beforeEach, expect, test } from "bun:test";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	type ArmedStreamConfig,
	type ArmedStreamMarker,
	type ArmedStreamMarkerDeps,
	followLiveAudio,
	type LaunchedCapture,
	launchedStreamToken,
	noteStreamStopped,
	pinLaunchedAudio,
	pinLaunchedCapture,
	pinnedLaunchedCapture,
	readArmedStreamMarker,
	restorationLaunchOverride,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import { captureArmedStreamConfig } from "../modules/streaming/stream-restoration.ts";

// A capture change the engine acknowledged while live belongs to the running
// stream. The marker follows it, and so must the two things recorded beside it
// at the Start: the capture pin a rearm reads, and the list of capture fields
// the launch left automatic.

const REQUEST = {
	delay: 0,
	acodec: "opus",
	asrc: "Auto",
	srtla_addr: "ingest.example.tv",
	srtla_port: 5000,
	srt_streamid: "abc",
	srt_latency: 2000,
	max_br: 6000,
} as const;

const CAPTURE: LaunchedCapture = {
	pipeline: "hdmi",
	source: "hdmi-onboard",
	source_stable_id: undefined,
	selected_video_input: "/dev/hdmirx",
	input_mode: undefined,
	resolution: "1080p",
	framerate: 30,
	video_codec: undefined,
	video_passthrough: undefined,
};

let markerDir: string;

function markerDeps(): ArmedStreamMarkerDeps {
	const markerPath = join(markerDir, "armed-stream.json");
	return {
		markerPath,
		readMarker: (path) => {
			try {
				return fs.readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		writeMarker: (path, contents) => fs.writeFileSync(path, contents),
		removeMarker: (path) => fs.rmSync(path, { force: true }),
		readBootId: () => "11111111-1111-4111-8111-111111111111",
	};
}

/** What a Start does at dispatch: pin the request and the capture it sends. */
function launch(capture: LaunchedCapture): void {
	pinLaunchedAudio({ ...REQUEST, ...capture } as Parameters<
		typeof pinLaunchedAudio
	>[0]);
	pinLaunchedCapture(capture);
}

/** What the commit and a rearm do: write the marker from the pins. */
function arm(): void {
	writeArmedStreamMarker(
		{
			armedAt: 1_000,
			bootId: "11111111-1111-4111-8111-111111111111",
			config: captureArmedStreamConfig(),
		},
		markerDeps(),
	);
}

function armed(): ArmedStreamConfig {
	const marker: ArmedStreamMarker | undefined = readArmedStreamMarker(
		markerDeps(),
	);
	if (marker === undefined) throw new Error("no marker on disk");
	return marker.config;
}

beforeEach(() => {
	markerDir = mkdtempSync(join(tmpdir(), "ceraui-live-capture-"));
});

afterEach(() => {
	pinLaunchedAudio(undefined);
	pinLaunchedCapture(undefined);
	rmSync(markerDir, { recursive: true, force: true });
});

test("a resolution set while live is restored although the Start left it automatic", () => {
	launch({ ...CAPTURE, resolution: undefined });
	arm();
	expect(armed().capture_unset).toContain("resolution");

	followLiveAudio({ resolution: "720p" }, markerDeps());

	expect(armed().resolution).toBe("720p");
	expect(armed().capture_unset).not.toContain("resolution");
	expect(restorationLaunchOverride(armed()).resolution).toBe("720p");
	// The fields nothing changed stay automatic.
	expect(armed().capture_unset).toContain("video_codec");
});

test("an input chosen while live is restored although the Start had none selected", () => {
	launch({ ...CAPTURE, selected_video_input: undefined });
	arm();

	followLiveAudio({ selected_video_input: "/dev/video2" }, markerDeps());

	expect(restorationLaunchOverride(armed()).selected_video_input).toBe(
		"/dev/video2",
	);
});

test("a rearm records a capture field changed while live, not the Start's", () => {
	launch(CAPTURE);
	arm();

	followLiveAudio({ resolution: "720p" }, markerDeps());

	expect(captureArmedStreamConfig().resolution).toBe("720p");
	expect(pinnedLaunchedCapture()?.resolution).toBe("720p");
});

test("a capture field cleared while live is recorded as automatic", () => {
	launch(CAPTURE);
	arm();
	expect(armed().capture_unset ?? []).not.toContain("selected_video_input");

	followLiveAudio({ selected_video_input: undefined }, markerDeps());

	expect(armed().selected_video_input).toBeUndefined();
	expect(armed().capture_unset).toContain("selected_video_input");
	const rearmed = captureArmedStreamConfig();
	expect(rearmed.selected_video_input).toBeUndefined();
	expect(rearmed.capture_unset).toContain("selected_video_input");
});

test("a change that is not capture leaves the capture pin and the automatic fields as they were", () => {
	launch({ ...CAPTURE, resolution: undefined });
	arm();
	const automatic = armed().capture_unset;
	const pinned = pinnedLaunchedCapture();

	followLiveAudio({ max_br: 2500 }, markerDeps());

	expect(armed().max_br).toBe(2500);
	expect(armed().capture_unset).toEqual(automatic);
	expect(pinnedLaunchedCapture()).toEqual(pinned);
});

test("a launch and an operator Stop move the launch token, a live change does not", () => {
	const before = launchedStreamToken();
	launch(CAPTURE);
	const launched = launchedStreamToken();
	expect(launched).not.toBe(before);
	arm();

	followLiveAudio({ max_br: 2500, resolution: "720p" }, markerDeps());
	expect(launchedStreamToken()).toBe(launched);

	noteStreamStopped("operator", markerDeps());
	expect(launchedStreamToken()).not.toBe(launched);
	expect(pinnedLaunchedCapture()).toBeUndefined();
	expect(readArmedStreamMarker(markerDeps())).toBeUndefined();
});

test("a marker keeps a layout, a balancer, a failover policy and the automatic capture fields together", () => {
	const config: ArmedStreamConfig = {
		...REQUEST,
		pipeline: "hdmi",
		composition: { secondary_input_id: "cam2", layout: "pip-bottom-right" },
		balancer: "fixed",
		failover_rate_policy: "adapt",
		capture_unset: ["resolution", "framerate"],
	};
	writeArmedStreamMarker(
		{
			armedAt: 1_000,
			bootId: "11111111-1111-4111-8111-111111111111",
			config,
		},
		markerDeps(),
	);

	expect(armed()).toMatchObject(config);
});
