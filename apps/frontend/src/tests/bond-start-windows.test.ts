// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("$lib/components/custom/IngestStats.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/BitrateAdjuster.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/LiveSourceSwitch.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/LiveSummaryStrip.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/StreamControlButton.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/StreamTelemetryStrip.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));

import LiveCockpit from "../main/live/LiveCockpit.svelte";

// The backend leaves `active_links` out while a new sender's links have not
// registered yet, for at most SRTLA_REGISTRATION_GRACE_MS (5 s) from its launch.
const BACKEND_SETTLE_MS = 5_000;
const BANNER = "all-links-down-banner";

const links = [
	{
		conn_id: "1",
		iface: "eth0",
		rtt_ms: 0,
		nak_count: 0,
		weight_percent: 100,
		stale: false,
	},
];

// biome-ignore lint/suspicious/noExplicitAny: minimal props shim for a presentational cockpit render
function props(overrides: Record<string, any>): any {
	return {
		liveSummary: { source: "HDMI", parts: [] },
		bitrate: "6.0",
		bitrateDraft: 6000,
		bitrateLabel: "6.0 Mbps",
		bitrateMin: 500,
		bitrateMax: 12000,
		sliderMin: 500,
		sliderMax: 12000,
		step: 100,
		onStep: () => {},
		onSliderChange: () => {},
		onSliderCommit: () => {},
		telemetry: null,
		isStreaming: false,
		optimismState: "starting",
		onStop: () => {},
		...overrides,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

it("a bond that never registers alarms with the backend's first zero, without a second wait", async () => {
	const { rerender, queryByTestId } = render(LiveCockpit, props({}));
	await rerender({
		isStreaming: true,
		optimismState: "idle",
		telemetry: { links },
	});
	vi.advanceTimersByTime(BACKEND_SETTLE_MS);
	await tick();
	expect(queryByTestId(BANNER)).toBeNull();

	await rerender({ telemetry: { links, active_links: 0 } });

	expect(queryByTestId(BANNER)?.getAttribute("role")).toBe("alert");
});

it("a bond that registers while the count is withheld alarms at once when it drops", async () => {
	const { rerender, queryByTestId } = render(LiveCockpit, props({}));
	await rerender({
		isStreaming: true,
		optimismState: "idle",
		telemetry: { links },
	});
	vi.advanceTimersByTime(1_000);
	await rerender({ telemetry: { links, active_links: 1 } });
	expect(queryByTestId(BANNER)).toBeNull();

	await rerender({ telemetry: { links, active_links: 0 } });

	expect(queryByTestId(BANNER)?.getAttribute("role")).toBe("alert");
});
