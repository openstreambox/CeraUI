// @vitest-environment jsdom
/**
 * A sound pick made on this page and the pick the box has saved.
 *
 * A USB sound card can have another name after a restart, and the box then moves
 * its saved pick to that name. A page that stayed open keeps the pick it made
 * itself, so it has to give way: Start would send the old name back, which by then
 * belongs to another device or to none.
 */
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactiveConfig } from "../tests/fixtures/reactive-subscriptions.svelte";
import { deferred } from "../tests/fixtures/real-cockpit-harness";

const setConfig = vi.hoisted(() => vi.fn());
const startStreaming = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc", () => ({ rpc: { streaming: { setConfig } } }));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/helpers/SystemHelper", () => ({
	startStreaming: async (readmit: () => unknown, onSent?: () => void) => {
		const result = await startStreaming(readmit());
		onSent?.();
		return result;
	},
	stopStreaming: vi.fn(),
	reboot: vi.fn(),
}));
vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { reactiveConfig: config } = await import(
		"../tests/fixtures/reactive-subscriptions.svelte"
	);
	return {
		getStartConfigGeneration: () => 0,
		getConfig: () => config.value,
		getIsStreaming: () => false,
		getDeviceStopProgress: () => false,
		getSensors: () => ({}),
		getLinkTelemetry: () => null,
		getAudioLevel: () => undefined,
		getDevices: () => [],
		getActiveInput: () => undefined,
		getConnectionState: () => "connected",
		getIsConnected: () => true,
		getCapabilities: () => ({ encoder: {} }),
		getConfigChange: () => undefined,
		getNetif: () => ({ eth0: { enabled: true, ip: "192.0.2.10" } }),
		getRelays: () => undefined,
		getManagedIngestAccounts: () => [],
		getStatus: () => ({
			stream_lifecycle: "idle",
			asrcs: ["USB audio", "MINI", "No audio"],
		}),
		getPipelines: () => ({ pipelines: {} }),
		getSources: () => ({
			sources: [
				{
					id: "cam-1",
					displayName: "Camera",
					available: true,
					origin: "capture",
					pipelineId: "hdmi",
				},
			],
		}),
	};
});
vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("../tests/fixtures/IdleCockpitAudioPickStub.svelte"))
		.default,
}));
const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("$main/live/LiveCockpit.svelte", noop);
vi.mock("$main/live/LiveHeader.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$main/dialogs/ServerDialog.svelte", noop);
vi.mock("$main/dialogs/PowerDialog.svelte", noop);
vi.mock("$main/dialogs/AudioDialog.svelte", noop);
vi.mock("$main/dialogs/EncoderDialog.svelte", noop);

import { destroyStreamingOptimism } from "$lib/rpc/streaming-optimism.svelte";

import LiveView from "./LiveView.svelte";

/** A `config` message of the box with this sound pick saved. */
function boxSaved(asrc: string) {
	reactiveConfig.value = {
		relay_server: "fra",
		max_br: 6000,
		pipeline: "hdmi",
		source: "cam-1",
		asrc,
	};
	flushSync();
}

beforeEach(() => {
	boxSaved("No audio");
	setConfig.mockResolvedValue({ success: true });
	startStreaming.mockResolvedValue({ success: true });
});
afterEach(() => {
	destroyStreamingOptimism();
	setConfig.mockReset();
	startStreaming.mockReset();
	reactiveConfig.reset();
});

describe("LiveView: a sound pick and the pick the box has saved", () => {
	it("a pick the box moved to the card's new name is shown and sent by Start", async () => {
		const { getByTestId } = render(LiveView);
		await fireEvent.click(getByTestId("pick-usb-audio"));
		boxSaved("USB audio");
		expect(getByTestId("selected-audio").textContent).toBe("USB audio");

		boxSaved("MINI");
		expect(getByTestId("selected-audio").textContent).toBe("MINI");
		await fireEvent.click(getByTestId("start-stream"));
		await waitFor(() =>
			expect(startStreaming).toHaveBeenCalledWith(
				expect.objectContaining({ asrc: "MINI" }),
			),
		);
	});

	it("a pick that is still being saved stays", async () => {
		const saved = deferred<{ success: boolean }>();
		setConfig.mockReturnValue(saved.promise);
		const { getByTestId } = render(LiveView);
		await fireEvent.click(getByTestId("pick-usb-audio"));

		boxSaved("MINI");
		expect(getByTestId("selected-audio").textContent).toBe("USB audio");

		boxSaved("USB audio");
		saved.resolve({ success: true });
		await fireEvent.click(getByTestId("start-stream"));
		await waitFor(() =>
			expect(startStreaming).toHaveBeenCalledWith(
				expect.objectContaining({ asrc: "USB audio" }),
			),
		);
	});
});
