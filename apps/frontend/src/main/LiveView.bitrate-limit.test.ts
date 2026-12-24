// @vitest-environment jsdom
/**
 * While live, the bitrate goes no higher than a save keeps. The cockpit is
 * replaced by its real bitrate control, so the buttons work with exactly what
 * LiveView passes to them.
 */
import type { BitrateOutput } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	maxBr: 12_000,
	range: undefined as { min: number; max: number } | undefined,
	setBitrate: vi.fn<(input: { max_br: number }) => Promise<BitrateOutput>>(),
}));

vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setBitrate: state.setBitrate } },
}));

vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => ({
		relay_server: "fra",
		max_br: state.maxBr,
		pipeline: "hdmi",
	}),
	getIsStreaming: () => true,
	getDeviceStopProgress: () => false,
	getSensors: () => ({}),
	getLinkTelemetry: () => null,
	getAudioLevel: () => undefined,
	getDevices: () => [],
	getActiveInput: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getCapabilities: () =>
		state.range
			? {
					encoder: {
						codecs: ["h265"],
						bitrate_range: { ...state.range, unit: "kbps" },
					},
				}
			: undefined,
	getConfigChange: () => undefined,
	getNetif: () => ({}),
	getRelays: () => undefined,
	getManagedIngestAccounts: () => [],
	getStatus: () => ({}),
	getPipelines: () => ({ pipelines: {} }),
	getSources: () => undefined,
}));

vi.mock("$lib/rpc/streaming-optimism.svelte", () => ({
	getStreamingOptimismState: () => "idle",
	getStreamingStopReason: () => undefined,
	getStreamingStartFailure: () => undefined,
	getStreamingAttemptGeneration: () => 1,
	getStopStuckBannerVisible: () => false,
	startStreamingOptimism: vi.fn(),
	stopStreamingOptimism: vi.fn(),
	reconcileStreamingOptimism: vi.fn(),
	revertStreamingOptimism: vi.fn(),
	revertStreamingOptimismFailure: vi.fn(),
	retryStopStreaming: vi.fn(),
}));

vi.mock("$main/live/LiveCockpit.svelte", async () => ({
	default: (await import("$main/live/BitrateAdjuster.svelte")).default,
}));
vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/LiveHeader.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/CapabilityTierBanner.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/ServerDialog.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/AudioDialog.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/EncoderDialog.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$lib/components/custom/ComingSoon.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));

import LiveView from "./LiveView.svelte";

function renderAt(maxBr: number, range?: { min: number; max: number }) {
	state.maxBr = maxBr;
	state.range = range;
	const { getByRole } = render(LiveView);
	return {
		raise: getByRole("button", { name: /^\+250/ }) as HTMLButtonElement,
		lower: getByRole("button", { name: /^-250/ }) as HTMLButtonElement,
	};
}

beforeAll(() => {
	// The slider between the buttons installs a ResizeObserver, absent in jsdom.
	if (!("ResizeObserver" in window)) {
		(window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		};
	}
});

beforeEach(() => {
	state.setBitrate.mockReset();
	state.setBitrate.mockResolvedValue({ success: true });
});

describe("LiveView, bitrate limit while live", () => {
	it.each([
		["the limit the device reports", 12_000, { min: 500, max: 12_000 }],
		["the limit of a smaller encoder", 8000, { min: 500, max: 8000 }],
		["the usual limit while nothing is reported yet", 12_000, undefined],
	])("goes no higher at %s", (_name, maxBr, range) => {
		const { raise, lower } = renderAt(maxBr, range);
		expect(raise.disabled).toBe(true);
		expect(lower.disabled).toBe(false);
	});

	it("goes up to the limit and stops there", async () => {
		const { raise } = renderAt(11_750, { min: 500, max: 12_000 });
		await fireEvent.click(raise);
		expect(state.setBitrate).toHaveBeenCalledExactlyOnceWith({
			max_br: 12_000,
		});
		expect(raise.disabled).toBe(true);
	});
});
