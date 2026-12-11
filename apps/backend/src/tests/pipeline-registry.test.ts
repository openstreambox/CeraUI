import { afterAll, beforeEach, describe, expect, it } from "bun:test";

import {
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import { BITRATE_MAX, BITRATE_MIN } from "@ceraui/rpc/schemas";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import type {
	PipelineHardwareType,
	VideoSource,
} from "../modules/streaming/pipeline-sources.ts";
import {
	getEffectiveHardware,
	getPipelineList,
	initPipelines,
	searchPipelines,
	setMockHardware,
	sourceStartResolution,
} from "../modules/streaming/pipelines.ts";

// Source lists differ per hardware. The registry is now derived from the
// capability contract; the default (table-derived) contract mirrors the
// pipeline-sources.ts parity tables MINUS decklink, which is dropped on every
// board (no cerastream support):
//   jetson : camlink, libuvch264, v4l_mjpeg, rtmp, srt, test
//   n100   : libuvch264, v4l_mjpeg, rtmp, test
// "camlink" and "srt" are jetson-only — the jetson↔n100 discriminators.

function mockCapabilitiesForBoard(
	board: PipelineHardwareType,
): GetCapabilitiesResult {
	const boardSources: Record<PipelineHardwareType, VideoSource[]> = {
		jetson: ["camlink", "libuvch264", "v4l_mjpeg", "rtmp", "srt", "test"],
		rk3588: ["hdmi", "libuvch264", "usb_mjpeg", "rtmp", "srt", "test"],
		n100: ["libuvch264", "v4l_mjpeg", "rtmp", "test"],
		generic: ["camlink", "v4l_mjpeg", "test"],
	};

	const sources = boardSources[board].map((id) => ({
		id,
		supports_audio: true,
		supports_resolution_override: id !== "rtmp" && id !== "srt",
		supports_framerate_override: true,
		default_resolution: "1080p" as const,
		default_framerate: 30,
	}));

	return {
		platform: {
			supports_h265: true,
			hardware_accelerated: board !== "generic",
			max_resolution: "1080p",
		},
		encoder: {
			codecs: ["h264", "h265"],
			bitrate_range: { min: BITRATE_MIN, max: BITRATE_MAX, unit: "kbps" },
		},
		sources,
	};
}

function provide(
	board: PipelineHardwareType,
	// Keyed by the ids the engine uses for its sources, which are plain strings.
	defaults: Readonly<Record<string, string>> = {},
) {
	const caps = mockCapabilitiesForBoard(board);
	return {
		fetchEngineCapabilities: async () => ({
			caps: {
				...caps,
				sources: caps.sources.map((source) => ({
					...source,
					default_resolution: defaults[source.id] ?? source.default_resolution,
				})),
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	};
}

describe("pipeline registry recompute on hardware switch", () => {
	beforeEach(async () => {
		// Establish a deterministic jetson baseline regardless of setup.hw.
		setMockHardware("jetson");
		await initPipelines(provide("jetson"));
	});

	afterAll(async () => {
		// Restore the hardware baseline and discard the mock engine's snapshot.
		setMockHardware("rk3588");
		await initPipelines(provide("rk3588"));
		clearCapabilitiesCache();
	});

	it("reflects the new hardware's sources after a hardware switch", async () => {
		// Sanity: jetson baseline is loaded; decklink is dropped on every board.
		expect(searchPipelines("camlink")).not.toBeNull();
		expect(searchPipelines("decklink")).toBeNull();

		const ok = setMockHardware("n100");
		expect(ok).toBe(true);
		await initPipelines(provide("n100"));
		expect(getEffectiveHardware()).toBe("n100");

		// Registry must now reflect n100, not the stale jetson list.
		expect(searchPipelines("libuvch264")).not.toBeNull();
		expect(searchPipelines("camlink")).toBeNull();
		expect(searchPipelines("srt")).toBeNull();
		// Decklink stays dropped on n100 (no engine support).
		expect(searchPipelines("decklink")).toBeNull();
	});

	it("updates getPipelineList() to the new hardware after switch", async () => {
		setMockHardware("n100");
		await initPipelines(provide("n100"));

		const list = getPipelineList();
		expect(Object.keys(list)).toContain("libuvch264");
		expect(Object.keys(list)).not.toContain("camlink");
		expect(Object.keys(list)).not.toContain("decklink");
	});

	it("tags returned pipelines with the switched hardware", async () => {
		setMockHardware("n100");
		await initPipelines(provide("n100"));

		const libuvch264 = searchPipelines("libuvch264");
		expect(libuvch264).not.toBeNull();
		expect(libuvch264?.hardware).toBe("n100");
	});

	it("keeps a network source's default size in the form a start takes", async () => {
		await initPipelines(
			provide("jetson", {
				rtmp: "1920x1080",
				srt: "720p",
				camlink: "1280x720",
			}),
		);

		// Advertised as pixels: not a preset the dialog can show, still the size.
		expect(searchPipelines("rtmp")?.defaultResolution).toBeUndefined();
		expect(searchPipelines("rtmp")?.defaultEngineResolution).toBe("1920x1080");
		expect(searchPipelines("srt")?.defaultEngineResolution).toBe("1280x720");
		expect(searchPipelines("camlink")).not.toHaveProperty(
			"defaultEngineResolution",
		);
		expect(getPipelineList().rtmp).not.toHaveProperty(
			"defaultEngineResolution",
		);

		// The registry is what a start reads the size from.
		expect(sourceStartResolution("rtmp", undefined)).toBe("1920x1080");
		expect(sourceStartResolution("srt", "1920x1080")).toBe("1280x720");
		expect(sourceStartResolution("camlink", "1920x1080")).toBe("1920x1080");
	});

	it("names no size for a network source whose default is no size at all", async () => {
		await initPipelines(provide("jetson", { rtmp: "auto" }));
		expect(searchPipelines("rtmp")).not.toHaveProperty(
			"defaultEngineResolution",
		);
		expect(sourceStartResolution("rtmp", "1280x720")).toBeUndefined();
	});
});
