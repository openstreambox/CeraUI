import { afterEach, expect, test } from "bun:test";
import type {
	GetCapabilitiesResult,
	RuntimeErrorEvent,
} from "@ceraui/cerastream";
import { SCHEMA_VERSION } from "@ceraui/cerastream";
import { captureSourceSchema } from "@ceraui/rpc/schemas";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import { setCaptureResilienceDepsForTest } from "../modules/streaming/capture-resilience.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";

const caps: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "1920x1080",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 500, max: 8000, unit: "kbps" },
	},
	sources: [],
};

async function advertise(features: string[]) {
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: { ...caps, features },
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
}

const captureError: RuntimeErrorEvent = {
	type: "error",
	seq: 1,
	source: "engine",
	code: "capture_video_error",
	reason: "unavailable",
};

afterEach(() => {
	clearCapabilitiesCache();
	setCaptureResilienceDepsForTest(null);
});

test("a capture-standby engine suppresses the conflicting generic video fault toast", async () => {
	await advertise(["capture-standby"]);
	const notified: unknown[][] = [];
	const errors: string[] = [];
	const backend = new CerastreamBackend({
		bridge: {
			notify: (...args) => {
				notified.push(args);
			},
			notificationExists: () => false,
			removeNotification: () => {},
			broadcastStatus: () => {},
			broadcastBuffering: () => {},
		},
	});
	backend.onError((error) => {
		errors.push(error);
	});
	backend.handleEvent(captureError);
	expect(notified).toEqual([]);
	expect(errors).toHaveLength(1);
});

test("legacy engine without the feature emits the byte-identical generic toast", async () => {
	await advertise([]);
	const notified: unknown[][] = [];
	const backend = new CerastreamBackend({
		bridge: {
			notify: (...args) => {
				notified.push(args);
			},
			notificationExists: () => false,
			removeNotification: () => {},
			broadcastStatus: () => {},
			broadcastBuffering: () => {},
		},
	});
	backend.handleEvent(captureError);
	expect(notified).toEqual([
		[
			"cerastream",
			"error",
			"Capture card error (video). No automatic restart is scheduled.",
			5,
			true,
			true,
		],
	]);
});

test("every capture error of the current session reaches the refresh with its cause", async () => {
	await advertise(["capture-standby"]);
	const causes: (string | undefined)[] = [];
	const backend = new CerastreamBackend({
		bridge: {
			notify: () => {},
			notificationExists: () => false,
			removeNotification: () => {},
			broadcastStatus: () => {},
			broadcastBuffering: () => {},
		},
		onCaptureError: (cause) => {
			causes.push(cause);
		},
	});
	backend.handleEvent(captureError);
	backend.handleEvent({
		...captureError,
		seq: 2,
		capture_cause: "source-changed",
	});
	backend.handleEvent(
		{ ...captureError, seq: 3, capture_cause: "no_signal" },
		() => false,
	);
	backend.handleEvent({ ...captureError, seq: 4, code: "capture_audio_error" });
	expect(causes).toEqual([undefined, "source-changed"]);
});

test("the notice of a lost camera names the one the engine reports on air", async () => {
	await advertise(["capture-standby"]);
	const shown = Promise.withResolvers<unknown>();
	setCaptureResilienceDepsForTest({
		sources: () =>
			["front", "rear", "side"].map((id) =>
				captureSourceSchema.parse({
					id,
					displayName: `Camera ${id}`,
					origin: "capture",
					kind: "hdmi",
					devicePath: id,
					pipelineId: "hdmi",
					modes: [],
					supportsAudio: false,
					supportsResolutionOverride: true,
					supportsFramerateOverride: true,
					audioKind: "none",
					available: true,
				}),
			),
		networkInput: () => false,
		notify: (...args) => shown.resolve(args[8]),
		removeNotification: () => {},
	});
	const backend = new CerastreamBackend({
		bridge: {
			notify: () => {},
			notificationExists: () => false,
			removeNotification: () => {},
			broadcastStatus: () => {},
			broadcastBuffering: () => {},
		},
	});
	backend.handleEvent({
		type: "status",
		seq: 1,
		state: "streaming",
		streaming: true,
		active_encode: {
			codec: "h264",
			resolution: "1920x1080",
			framerate: 30,
			active_input: "side",
			capture: {
				state: "degraded",
				live_inputs: ["front", "side"],
				degraded_inputs: [{ input_id: "rear" }],
				failover_rate_policy: "retime",
			},
		},
	});
	expect(await shown.promise).toEqual({
		name: "Camera rear",
		activeCamera: "Camera side",
	});
});
