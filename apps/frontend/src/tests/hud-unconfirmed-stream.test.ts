// @vitest-environment jsdom
/**
 * While the Live view shows "Stream state not confirmed", the top bar and the
 * System Logs header must not say the opposite: never "Idle", never "Live",
 * and never a "Streaming stopped" the device has not confirmed. The decision
 * runs for real; only the device status, the HUD numbers and the peripherals
 * are stubbed.
 */
import { m } from "@ceraui/i18n/svelte";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HudState } from "$lib/types/hud";

import { liveStatus, setLiveStatus } from "./fixtures/live-status.svelte";

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => liveStatus(),
	getIsStreaming: () => liveStatus().is_streaming === true,
	getConnectionState: () => "connected",
}));

vi.mock("$lib/stores/hud.svelte", () => ({
	getHudState: (): HudState =>
		({
			isStreaming: liveStatus().is_streaming === true,
			isStreamingStale: false,
			bitrateKbps: null,
			measuredBitrateKbps: null,
			isBitrateStale: false,
			links: [],
			staleInterfaces: new Set<string>(),
			temperature: null,
			voltage: null,
			current: null,
			inputVoltage: null,
			isSensorsStale: false,
			isConnected: true,
			isFullyStale: liveStatus().offline === true,
			isUpdating: false,
			lastUpdatedAt: { streaming: Date.now(), sensors: null, modems: null },
		}) as HudState,
	getSocTelemetry: () => ({
		temp: null,
		voltage: null,
		current: null,
		isStale: false,
	}),
}));
vi.mock("$lib/stores/stream-health.svelte", () => ({
	getStreamHealthState: () => "idle",
	getStreamHealthRollup: () => null,
}));
vi.mock("$lib/stores/buffering.svelte", () => ({
	getBufferingState: () => null,
}));
vi.mock("$lib/stores/display-profile.svelte", () => ({
	getDisplayProfile: () => ({ theme: "lcd" }),
	getDisplayRefreshNonce: () => 0,
	prefersEinkTheme: () => false,
}));

const noop = vi.hoisted(() => async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$lib/components/custom/BondConstellation.svelte", noop);
vi.mock("$lib/components/custom/BufferingIndicator.svelte", noop);
vi.mock("$lib/components/custom/LinkIndicator.svelte", noop);

import { destroyStreamingOptimism } from "$lib/rpc/streaming-optimism.svelte";
import HudBar from "$main/HudBar.svelte";
import StreamStatePill from "$main/system-logs/StreamStatePill.svelte";

const TITLE = "Stream state not confirmed";

function badge(): HTMLElement {
	const node = document.querySelector<HTMLElement>('[id$="-lifecycle"]');
	if (!node) throw new Error("lead badge not rendered");
	return node;
}
const badgeText = () => badge().textContent?.replace(/\s+/g, " ").trim();

beforeEach(() => {
	destroyStreamingOptimism();
	setLiveStatus({ stream_lifecycle: "idle", is_streaming: false });
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("the HUD while the stream state is not confirmed", () => {
	it.each(["reconciling", "stop_failed"])(
		"says so in %s, on the strip and in Details, and never Idle",
		async (stream_lifecycle) => {
			setLiveStatus({ stream_lifecycle, is_streaming: false });
			render(HudBar);

			expect(badgeText()).toBe("Unconfirmed");
			expect(badge().querySelector("svg")).not.toBeNull();

			const trigger = document.querySelector<HTMLElement>("[data-hud-region]");
			if (!trigger) throw new Error("HUD trigger not rendered");
			await fireEvent.click(trigger);
			await waitFor(() => screen.getByRole("dialog"));
			expect(screen.getByTestId("hud-sheet-subtitle").dataset.state).toBe(
				"unconfirmed",
			);
			expect(
				screen.getByTestId("stream-health-state").textContent?.trim(),
			).toBe(TITLE);
		},
	);

	it("says so when the Stop asks for a restart, where the band gives way to the restart notice", () => {
		setLiveStatus({
			stream_lifecycle: "stop_failed",
			is_streaming: false,
			stop_restart_required: true,
		});
		render(HudBar);

		expect(badgeText()).toBe("Unconfirmed");
	});

	it("returns to Idle once the device confirms the stream ended", () => {
		setLiveStatus({ stream_lifecycle: "stop_failed", is_streaming: false });
		render(HudBar);
		setLiveStatus({ stream_lifecycle: "idle", is_streaming: false });
		flushSync();

		expect(badgeText()).toBe("Idle");
	});

	it.each([
		["a live stream", { is_streaming: true }, "Live"],
		["a lost connection", { offline: true }, "Not connected"],
		["a connection restart", { connection_restarting: true }, undefined],
	])("leaves %s to its own badge", (_name, facts, word) => {
		setLiveStatus({
			stream_lifecycle: "reconciling",
			is_streaming: false,
			...facts,
		});
		render(HudBar);

		expect(badgeText()).toBe(word ?? m["hud.restartingConnection"]());
	});

	it("keeps client traffic beside it", () => {
		setLiveStatus({
			stream_lifecycle: "reconciling",
			is_streaming: false,
			carrying: { state: "streaming" },
		});
		render(HudBar);

		expect(badgeText()).toBe("Unconfirmed Active");
		expect(screen.getByTestId("hud-traffic-addon")).toBeTruthy();
	});

	it("announces the unconfirmed state, not Streaming stopped, when a live stream is lost", () => {
		vi.useFakeTimers();
		setLiveStatus({ stream_lifecycle: "streaming", is_streaming: true });
		const { container } = render(HudBar);
		flushSync();
		setLiveStatus({ stream_lifecycle: "reconciling", is_streaming: false });
		flushSync();
		vi.advanceTimersByTime(2000);
		flushSync();

		const spoken = [...container.querySelectorAll("[aria-live]")].map((node) =>
			node.textContent?.trim(),
		);
		expect(spoken).toContain(TITLE);
		expect(spoken.join(" ")).not.toContain("Streaming stopped");
		expect(spoken.join(" ")).not.toContain("Idle");
	});

	// The announcement waits for a burst to end, so it is worded by what the
	// device says when it is spoken.
	it.each([
		["idle", "Streaming stopped", TITLE],
		["reconciling", TITLE, "Streaming stopped"],
	])(
		"speaks the state that stands when it is %s by then",
		(settled, says, not) => {
			vi.useFakeTimers();
			setLiveStatus({ stream_lifecycle: "streaming", is_streaming: true });
			const { container } = render(HudBar);
			flushSync();
			const first = settled === "idle" ? "reconciling" : "idle";
			setLiveStatus({ stream_lifecycle: first, is_streaming: false });
			flushSync();
			vi.advanceTimersByTime(300);
			setLiveStatus({ stream_lifecycle: settled, is_streaming: false });
			flushSync();
			vi.advanceTimersByTime(2000);
			flushSync();

			const spoken = [...container.querySelectorAll("[aria-live]")]
				.map((node) => node.textContent?.trim())
				.join(" | ");
			expect(spoken).toContain(says);
			expect(spoken).not.toContain(not);
		},
	);

	it("speaks nothing about the stream when the connection went before it was confirmed", () => {
		vi.useFakeTimers();
		setLiveStatus({ stream_lifecycle: "streaming", is_streaming: true });
		const { container } = render(HudBar);
		flushSync();
		setLiveStatus({ stream_lifecycle: "reconciling", is_streaming: false });
		flushSync();
		vi.advanceTimersByTime(300);
		setLiveStatus({
			stream_lifecycle: "reconciling",
			is_streaming: false,
			offline: true,
		});
		flushSync();
		vi.advanceTimersByTime(2000);
		flushSync();

		const spoken = [...container.querySelectorAll("[aria-live]")]
			.map((node) => node.textContent?.trim())
			.join(" | ");
		expect(spoken).not.toContain(TITLE);
		expect(spoken).not.toContain("Streaming stopped");
	});
});

describe("the System Logs header while the stream state is not confirmed", () => {
	it.each(["reconciling", "stop_failed"])("says so in %s", (lifecycle) => {
		setLiveStatus({ stream_lifecycle: lifecycle, is_streaming: false });
		render(StreamStatePill);
		const pill = () => screen.getByTestId("system-logs-stream-pill");

		expect(pill().dataset.state).toBe("unconfirmed");
		expect(pill().textContent?.trim()).toBe("Unconfirmed");

		setLiveStatus({ stream_lifecycle: "idle", is_streaming: false });
		flushSync();
		expect(pill().dataset.state).toBe("idle");
	});
});
