import type { CaptureStreamSource, DeviceMode } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import { deliversAutomaticMode } from "./ValidationAdapter";

function capture(
	kind: CaptureStreamSource["kind"],
	modes: DeviceMode[],
	extra: Partial<CaptureStreamSource> = {},
): CaptureStreamSource {
	return {
		id: "dev",
		origin: "capture",
		pipelineId: "pipe",
		kind,
		displayName: "Device",
		devicePath: "/dev/video9",
		modes,
		supportsAudio: false,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "none",
		available: true,
		...extra,
	};
}

const H264_2398: DeviceMode = {
	width: 1920,
	height: 1080,
	framerates: [23.976],
	media_type: "video/x-h264",
};
const MJPEG_1080P30: DeviceMode = {
	width: 1920,
	height: 1080,
	framerates: [30],
	media_type: "image/jpeg",
};

describe("deliversAutomaticMode — what Save may write without the operator", () => {
	it("keeps the ceiling for an HDMI receiver reporting one signal", () => {
		const receiver = capture("hdmi", [
			{ width: 1920, height: 1080, framerates: [59.94] },
		]);
		expect(
			deliversAutomaticMode(receiver, undefined, {
				resolution: "1080p",
				framerate: 30,
			}),
		).toBe(true);
		expect(
			deliversAutomaticMode(receiver, undefined, {
				resolution: "2160p",
				framerate: 30,
			}),
		).toBe(false);
	});

	it("needs an advertised mode for a camera reporting one mode", () => {
		const camera = capture("uvc_h265", [
			{
				width: 1920,
				height: 1080,
				framerates: [60],
				media_type: "video/x-h265",
			},
		]);
		expect(
			deliversAutomaticMode(camera, undefined, {
				resolution: "1080p",
				framerate: 30,
			}),
		).toBe(false);
		expect(
			deliversAutomaticMode(camera, undefined, {
				resolution: "1080p",
				framerate: undefined,
			}),
		).toBe(true);
	});

	it("reads the selected format's ladder even when the full list is a ceiling", () => {
		// The 23.976 H.264 mode has no ladder rung, so the full list reads as a
		// 1080p30 ceiling and MJPEG offers 1080p30; H.264, selected, does not.
		const camera = capture("uvc_h264", [H264_2398, MJPEG_1080P30], {
			inputModes: [
				{
					inputMode: "uvc_h264",
					mediaType: "video/x-h264",
					pipelineId: "libuvch264",
					modes: [H264_2398],
				},
				{
					inputMode: "mjpeg",
					mediaType: "image/jpeg",
					pipelineId: "usb_mjpeg",
					modes: [MJPEG_1080P30],
				},
			],
			selectedInputMode: "uvc_h264",
		});
		expect(
			deliversAutomaticMode(camera, undefined, {
				resolution: "1080p",
				framerate: 30,
			}),
		).toBe(false);
		expect(
			deliversAutomaticMode(camera, "mjpeg", {
				resolution: "1080p",
				framerate: 30,
			}),
		).toBe(true);
	});

	it("vouches for nothing when the source reports no ladder", () => {
		expect(
			deliversAutomaticMode(capture("hdmi", []), undefined, {
				resolution: "1080p",
				framerate: 30,
			}),
		).toBe(false);
		expect(
			deliversAutomaticMode(undefined, undefined, {
				resolution: "1080p",
				framerate: undefined,
			}),
		).toBe(false);
	});
});
