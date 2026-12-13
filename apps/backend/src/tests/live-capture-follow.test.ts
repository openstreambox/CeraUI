import { afterEach, beforeEach, expect, test } from "bun:test";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	ARMED_STREAM_MARKER_FILE,
	type ArmedStreamConfig,
	type ArmedStreamMarker,
	type ArmedStreamMarkerDeps,
	followLiveAudio,
	followLiveVideo,
	followReceiptedChange,
	type LaunchedCapture,
	launchedStreamToken,
	noteStreamStopped,
	pinLaunchedAudio,
	pinLaunchedCapture,
	pinnedLaunchedCapture,
	readArmedStreamMarker,
	readSystemBootId,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import { captureArmedStreamConfig } from "../modules/streaming/stream-restoration.ts";

// A capture change the engine acknowledged while live belongs to the running
// stream. The marker follows it, and so must the capture pin a rearm reads. A
// field the marker omits launches unset on restoration, so a field the launch
// left automatic stays automatic until a live change sets it.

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
	expect(armed()).not.toHaveProperty("resolution");

	followLiveAudio({ resolution: "720p" }, markerDeps());

	expect(armed().resolution).toBe("720p");
	// The fields nothing changed stay automatic.
	expect(armed()).not.toHaveProperty("video_codec");
});

test("an input chosen while live is restored although the Start had none selected", () => {
	launch({ ...CAPTURE, selected_video_input: undefined });
	arm();

	followLiveAudio({ selected_video_input: "/dev/video2" }, markerDeps());

	expect(armed().selected_video_input).toBe("/dev/video2");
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
	expect(armed().selected_video_input).toBe("/dev/hdmirx");

	followLiveAudio({ selected_video_input: undefined }, markerDeps());

	expect(armed()).not.toHaveProperty("selected_video_input");
	expect(captureArmedStreamConfig()).not.toHaveProperty("selected_video_input");
});

test("a change that is not capture leaves the capture pin and the automatic fields as they were", () => {
	launch({ ...CAPTURE, resolution: undefined });
	arm();
	const pinned = pinnedLaunchedCapture();

	followLiveAudio({ max_br: 2500 }, markerDeps());

	expect(armed().max_br).toBe(2500);
	expect(armed()).not.toHaveProperty("resolution");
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

test("a marker keeps a layout, a balancer and a failover policy together", () => {
	const config: ArmedStreamConfig = {
		...REQUEST,
		pipeline: "hdmi",
		composition: { secondary_input_id: "cam2", layout: "pip-bottom-right" },
		balancer: "fixed",
		failover_rate_policy: "adapt",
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

// A marker written by a build that listed the capture fields its launch left
// automatic in `capture_unset`. Made-up values.
const OLD_MARKER = {
	armedAt: 1_000,
	bootId: "11111111-1111-4111-8111-111111111111",
	config: {
		...REQUEST,
		pipeline: "hdmi",
		source: "hdmi-onboard",
		selected_video_input: "/dev/hdmirx",
		capture_unset: ["resolution", "framerate"],
	},
};

test("a marker with the former list of automatic capture fields still reads, without the list", () => {
	fs.writeFileSync(markerDeps().markerPath, JSON.stringify(OLD_MARKER));

	const { capture_unset, ...recorded } = OLD_MARKER.config;
	expect(capture_unset).toHaveLength(2);
	expect(armed()).toMatchObject(recorded);
	expect(armed()).not.toHaveProperty("capture_unset");
	expect(armed()).not.toHaveProperty("resolution");
	expect(armed()).not.toHaveProperty("framerate");
});

test("a live change to a marker with the former list writes the change and drops the list", () => {
	fs.writeFileSync(markerDeps().markerPath, JSON.stringify(OLD_MARKER));

	followLiveAudio({ resolution: "720p" }, markerDeps());

	const written = JSON.parse(
		fs.readFileSync(markerDeps().markerPath, "utf8"),
	) as { config: Record<string, unknown> };
	expect(written.config.resolution).toBe("720p");
	expect(written.config).not.toHaveProperty("capture_unset");
	expect(written.config).not.toHaveProperty("framerate");
});

// A receipted Apply follows the marker it was staged against, which the backend
// keeps in its working directory under the running boot id.
test("receipted 720p survives rearm from 1080p", () => {
	const bootId = readSystemBootId();
	if (bootId === undefined) throw new Error("no boot id on this host");
	const cwd = process.cwd();
	process.chdir(markerDir);
	try {
		const deps = { ...markerDeps(), markerPath: ARMED_STREAM_MARKER_FILE };
		launch(CAPTURE);
		writeArmedStreamMarker(
			{ armedAt: 1_000, bootId, config: captureArmedStreamConfig() },
			deps,
		);

		// What a receipted config change hands the live follow.
		followLiveVideo({ resolution: "720p" }, undefined, (change) =>
			followReceiptedChange(change, { armedAt: 1_000, bootId }),
		);

		expect(readArmedStreamMarker(deps)?.config.resolution).toBe("720p");
		expect(pinnedLaunchedCapture()?.resolution).toBe("720p");
		expect(captureArmedStreamConfig().resolution).toBe("720p");
	} finally {
		process.chdir(cwd);
	}
});
