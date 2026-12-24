/*
 * A webcam with a long mode list can be used at every mode it has.
 *
 * The engine ends a camera's flat mode list at 64 entries, uncompressed modes
 * first. A widespread 4K webcam has 85 of those, and only small ones run at
 * 30 fps, so its flat list knows no MJPEG mode; only the per-format list carries
 * them. Judged by the flat list alone, 1080p30 was refused at every save although
 * the page offers it, and a saved 1080p30 was rewritten to 480p30.
 */

import { describe, expect, test } from "bun:test";
import type { GetCapabilitiesResult } from "@ceraui/cerastream";
import type { CaptureCap } from "@ceraui/rpc/schemas";

import {
	clampPersistedDeviceMode,
	verifySaveDeviceMode,
} from "../modules/streaming/device-mode-guard.ts";
import {
	type EngineCaptureDevice,
	fromEngineDevice,
} from "../modules/streaming/devices.ts";
import { buildSources } from "../modules/streaming/sources.ts";

/** `MAX_CAPS_PER_DEVICE` in the engine. */
const FLAT_LIST_LIMIT = 64;
const RATES = ["30/1", "24/1", "20/1", "15/1", "10/1", "15/2", "5/1"];
const NODE = "/dev/video0";
const REFUSED = { supported: false, reason: "mode_not_enumerated" } as const;

function list(
	media_type: string,
	sizes: [number, number][],
	rates: string[] = RATES,
): CaptureCap[] {
	return sizes.flatMap(([width, height]) =>
		rates.map((framerate) => ({ width, height, framerate, media_type })),
	);
}

const SMALL: [number, number][] = [
	[848, 480],
	[800, 448],
	[640, 360],
	[480, 270],
	[424, 240],
	[352, 288],
	[320, 240],
	[320, 180],
	[176, 144],
	[160, 120],
];
const LARGE: [number, number][] = [
	[1920, 1080],
	[1280, 720],
];

/** Uncompressed: more pairs than the limit, and only the small sizes at 30 fps. */
const RAW = [
	...list("video/x-raw", [[1920, 1080]], ["5/1"]),
	...list("video/x-raw", [[1280, 720]], ["10/1"]),
	...list("video/x-raw", SMALL),
];
const JPEG = {
	media_type: "image/jpeg",
	pipeline_kind: "mjpeg" as const,
	caps: list("image/jpeg", [...LARGE, [848, 480]]),
};

const CAPABILITIES: GetCapabilitiesResult["sources"] = [
	"libuvch264",
	"usb_mjpeg",
].map((id) => ({
	id,
	supports_audio: true,
	supports_resolution_override: true,
	supports_framerate_override: true,
	default_resolution: "1080p",
	default_framerate: 30,
}));

/** The source list for one webcam, its flat list cut the way the engine does. */
function webcam(
	kind: "mjpeg" | "uvc_h264",
	raw: CaptureCap[],
	modes: NonNullable<EngineCaptureDevice["modes"]>,
) {
	const caps = [...raw, ...modes.flatMap((mode) => mode.caps)];
	return buildSources({
		sources: CAPABILITIES,
		devices: [
			fromEngineDevice({
				input_id: NODE,
				device_path: NODE,
				display_name: "Webcam",
				media_class: "video",
				kind,
				stable_id: "usb:1111:0001:WEBCAM",
				caps: caps.slice(0, FLAT_LIST_LIMIT),
				modes,
			}),
		],
		networkIngest: { rtmp: null, srt: null },
	});
}

describe("a webcam whose flat list ends before its MJPEG modes", () => {
	const sources = webcam("mjpeg", RAW, [JPEG]);

	test("1080p30 can be saved", () => {
		expect(
			verifySaveDeviceMode(
				{ sourceId: NODE, resolution: "1080p", framerate: 30 },
				{ sources },
			),
		).toEqual({ supported: true });
	});

	test("a saved 1080p30 is not rewritten", () => {
		expect(
			clampPersistedDeviceMode(
				{ sourceId: NODE, resolution: "1080p", framerate: 30 },
				{ sources },
			),
		).toBeUndefined();
	});

	test("1080p60, which it does not have, is still refused", () => {
		expect(
			verifySaveDeviceMode(
				{ sourceId: NODE, resolution: "1080p", framerate: 60 },
				{ sources },
			),
		).toEqual(REFUSED);
	});

	test("a saved 1080p60 becomes 1080p30 when no uncompressed mode can be judged", () => {
		const slow = list(
			"video/x-raw",
			[...LARGE, [1600, 896], ...SMALL],
			["20/1", "15/1", "10/1", "15/2", "5/1"],
		);
		expect(slow.length).toBeGreaterThan(FLAT_LIST_LIMIT);
		expect(
			clampPersistedDeviceMode(
				{ sourceId: NODE, resolution: "1080p", framerate: 60 },
				{ sources: webcam("mjpeg", slow, [JPEG]) },
			),
		).toEqual({ resolution: "1080p", framerate: 30 });
	});

	test("a mode of one format does not count for the other", () => {
		const both = webcam("uvc_h264", RAW, [
			{
				media_type: "video/x-h264",
				pipeline_kind: "uvc_h264",
				caps: list("video/x-h264", LARGE),
			},
			{ ...JPEG, caps: list("image/jpeg", LARGE, ["60/1", ...RATES]) },
		]);
		const save = (inputMode: "mjpeg" | "uvc_h264") =>
			verifySaveDeviceMode(
				{ sourceId: NODE, resolution: "1080p", framerate: 60, inputMode },
				{ sources: both },
			);
		expect(save("uvc_h264")).toEqual(REFUSED);
		expect(save("mjpeg")).toEqual({ supported: true });
	});
});
