/*
 * What an HDMI camera sends right now never rewrites the operator's encode
 * target, and neither does another camera on the saved camera's node.
 *
 * An HDMI receiver reports the one mode on the cable, so its list changes when
 * the camera goes to its menu, to playback, or records at another rate for a
 * while. The capture leg scales and rate-converts that signal to the encode
 * target, so a saved 1080p60 starts and runs over a 1080p30 signal. Writing the
 * camera's momentary mode over the saved one lost the choice for good: the
 * camera went back to 60 and the box kept sending 30.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";

import { type GetCapabilitiesResult, SCHEMA_VERSION } from "@ceraui/cerastream";
import type {
	CaptureCap,
	CaptureDevice,
	DeviceKind,
} from "@ceraui/rpc/schemas";

import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import { getConfig } from "../modules/config.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { clampPersistedDeviceMode } from "../modules/streaming/device-mode-guard.ts";
import { resetPersistedDeviceModeClamp } from "../modules/streaming/persisted-mode-clamp.ts";
import {
	initPipelines,
	setMockHardware,
} from "../modules/streaming/pipelines.ts";
import {
	applyObservedDevicesAndBroadcast,
	getSourcesMessage,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { OSMO_STABLE, osmo } from "./helpers/dual-mode-camera.ts";

type SourceCap = GetCapabilitiesResult["sources"][number];

const HDMI_NODE = "/dev/video0";
const HDMI_PORT = "port:fdee0000.hdmirx-controller";

function source(id: string): SourceCap {
	return {
		id,
		supports_audio: true,
		supports_resolution_override: true,
		supports_framerate_override: true,
		default_resolution: "1080p",
		default_framerate: 30,
	};
}

const CAPS: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "2160p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 50000, unit: "kbps" },
	},
	sources: [source("hdmi"), source("usb_mjpeg"), source("test")],
};

function provide() {
	return {
		fetchEngineCapabilities: async () => ({
			caps: CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	};
}

function capture(
	input_id: string,
	kind: DeviceKind,
	stable_id: string,
	caps: CaptureCap[],
): CaptureDevice {
	return {
		input_id,
		device_path: input_id,
		display_name: stable_id,
		media_class: "video",
		kind,
		stable_id,
		caps,
	};
}

/** The HDMI input with the one signal on its cable; none when it is asleep. */
function hdmi(signal?: {
	width: number;
	height: number;
	framerate: string;
}): CaptureDevice {
	return capture(HDMI_NODE, "hdmi", HDMI_PORT, signal ? [signal] : []);
}

function hd(framerate: string) {
	return { width: 1920, height: 1080, framerate };
}

const CHOSEN = "usb:1111:0001";

/** The operator's own USB camera, up to 1080p60. */
function chosenOn(node: string): CaptureDevice {
	return capture(node, "mjpeg", CHOSEN, [
		{ ...hd("60/1"), media_type: "image/jpeg" },
		{ ...hd("30/1"), media_type: "image/jpeg" },
	]);
}

/** Another USB camera, up to 720p30. */
function otherOn(node: string): CaptureDevice {
	return capture(node, "mjpeg", "usb:2222:0002", [
		{ width: 1280, height: 720, framerate: "30/1", media_type: "image/jpeg" },
		{ width: 640, height: 480, framerate: "30/1", media_type: "image/jpeg" },
	]);
}

function saved() {
	const { source: input, resolution, framerate } = getConfig();
	return { input, resolution, framerate };
}

describe("a momentary camera signal never rewrites the saved encode target", () => {
	const savedMockMode = process.env.MOCK_MODE;
	let prior: ReturnType<typeof getConfig>;

	beforeAll(async () => {
		process.env.MOCK_MODE = "true";
		initMockService("caps-full");
		setMockHardware("rk3588");
		await initPipelines(provide());
	});
	beforeEach(() => {
		prior = structuredClone(getConfig());
		resetEngineDeviceCache();
		resetPersistedDeviceModeClamp();
		const config = getConfig();
		config.source = HDMI_NODE;
		config.source_stable_id = HDMI_PORT;
		config.selected_video_input = HDMI_NODE;
		config.resolution = "1080p";
		config.framerate = 60;
	});
	afterEach(() => {
		const config = getConfig();
		for (const key of Object.keys(config) as (keyof typeof config)[])
			if (!(key in prior)) delete config[key];
		Object.assign(config, prior);
		resetEngineDeviceCache();
		resetPersistedDeviceModeClamp();
	});
	afterAll(async () => {
		stopMockService();
		setMockHardware("rk3588");
		await initPipelines();
		clearCapabilitiesCache();
		if (savedMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMockMode;
	});

	for (const [what, signal] of [
		["1080p30", hd("30/1")],
		["1080p50", hd("50/1")],
		["2160p30", { width: 3840, height: 2160, framerate: "30/1" }],
		["720p60", { width: 1280, height: 720, framerate: "60/1" }],
	] as const) {
		test(`HDMI: saved 1080p60 survives a camera that sends ${what} for a while`, () => {
			applyObservedDevicesAndBroadcast([hdmi(hd("60/1"))]);
			applyObservedDevicesAndBroadcast([hdmi(signal)]);
			applyObservedDevicesAndBroadcast([hdmi()]);
			applyObservedDevicesAndBroadcast([hdmi(hd("60/1"))]);

			expect(saved()).toEqual({
				input: HDMI_NODE,
				resolution: "1080p",
				framerate: 60,
			});
		});
	}

	test("USB: another camera on the saved camera's node leaves the saved target alone", () => {
		const node = "/dev/video2";
		const config = getConfig();
		config.source = node;
		config.source_stable_id = CHOSEN;
		config.selected_video_input = node;

		applyObservedDevicesAndBroadcast([chosenOn(node)]);
		applyObservedDevicesAndBroadcast([]);
		applyObservedDevicesAndBroadcast([otherOn(node)]);
		applyObservedDevicesAndBroadcast([chosenOn(node)]);

		expect(saved()).toEqual({
			input: node,
			resolution: "1080p",
			framerate: 60,
		});
	});

	// The saved node may still point at the old place for a moment: the move to
	// the new one waits while a save is newer than the engine's last answer.
	test("USB: a camera that changed nodes is judged by its own modes", () => {
		applyObservedDevicesAndBroadcast([
			otherOn("/dev/video2"),
			chosenOn("/dev/video4"),
		]);
		const { sources } = getSourcesMessage();
		const target = {
			sourceId: "/dev/video2",
			resolution: "1080p",
			framerate: 60,
		} as const;

		expect(
			clampPersistedDeviceMode(target, { sources, sourceStableId: CHOSEN }),
		).toBeUndefined();
		expect(clampPersistedDeviceMode(target, { sources })).toEqual({
			resolution: "720p",
			framerate: 30,
		});
	});

	test("USB: a mode only the chosen format offers stays saved", () => {
		const camera = osmo();
		const config = getConfig();
		config.source = camera.input_id;
		config.source_stable_id = OSMO_STABLE;
		config.selected_video_input = camera.input_id;
		config.input_mode = "mjpeg";

		applyObservedDevicesAndBroadcast([camera]);

		expect(saved()).toEqual({
			input: camera.input_id,
			resolution: "1080p",
			framerate: 60,
		});
	});
});
