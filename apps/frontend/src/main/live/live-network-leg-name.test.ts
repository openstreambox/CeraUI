import type {
	ActiveEncode,
	ConfigMessage,
	StreamSource,
} from "@ceraui/rpc/schemas";
import { render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import { deriveActiveSummary } from "$lib/streaming/sourceSummary";
import LiveSourceSwitch from "./LiveSourceSwitch.svelte";
import LiveSummaryStrip from "./LiveSummaryStrip.svelte";

// The legs as the engine reports them for a feed read over the network: it
// calls the leg after the port, for RTMP and SRT alike.
const encode: ActiveEncode = {
	active_input: "srt_port_4000",
	codec: "h265",
	input_codec: "h264",
	resolution: "1920x1080",
	framerate: 30,
	switch_targets: [
		{ input_id: "srt_port_4000", kind: "network" },
		{ input_id: "a", kind: "synthetic" },
		{ input_id: "b", kind: "synthetic" },
	],
};

function network(id: "rtmp" | "srt"): StreamSource {
	return {
		id,
		pipelineId: id,
		labelKey: `settings.sources.${id}`,
		requiresGateway: id,
		url: null,
		modes: [],
		supportsAudio: true,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
		audioKind: "embedded",
		available: true,
		origin: "network",
	};
}
const rows = [network("rtmp"), network("srt")];

function renderStrip(source: string, active: ActiveEncode = encode) {
	const { container } = render(LiveSummaryStrip, {
		summary: deriveActiveSummary(
			{ source } as ConfigMessage,
			active,
			undefined,
			rows,
		),
	});
	return container.textContent ?? "";
}

function renderSwitch(source: string) {
	const { container } = render(LiveSourceSwitch, {
		sources: { hardware: "rk3588", sources: rows },
		activeEncode: encode,
		config: { source } as ConfigMessage,
	});
	return container.querySelector('[data-source-switch-row="srt_port_4000"]')
		?.textContent;
}

describe("a live network source goes by its own name", () => {
	it.each([
		["rtmp", "RTMP Ingest"],
		["srt", "SRT Ingest"],
		// Switched to from another saved source: which of the two is not known.
		["hdmi", "Network Ingest"],
	])(
		"with %s saved it reads %s in the summary and the switch list",
		(source, name) => {
			const summary = renderStrip(source);
			expect(summary).toContain(name);
			expect(summary).not.toContain("srt_port_4000");
			const row = renderSwitch(source);
			expect(row).toContain(name);
			expect(row).not.toContain("srt_port_4000");
		},
	);

	it.each([
		["rtmp", "RTMP Ingest"],
		["hdmi", "Network Ingest"],
	])(
		"with %s saved it reads %s from an older engine that lists no legs",
		(source, name) => {
			const { switch_targets: _, ...older } = encode;
			const summary = renderStrip(source, older);
			expect(summary).toContain(name);
			expect(summary).not.toContain("srt_port_4000");
			expect(screen.getByTestId("transcode-chip").textContent).toContain(
				"H.264",
			);
		},
	);

	it("shows what the incoming video is re-encoded to", () => {
		renderStrip("rtmp");
		expect(screen.getByTestId("transcode-chip").textContent).toContain("H.264");
	});
});
