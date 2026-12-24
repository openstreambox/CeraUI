// @vitest-environment jsdom
/**
 * The bitrate limit on the Live screen while no stream runs.
 *
 * The control stays beside Stop while the device brings a lost stream back,
 * after that window ran out, while a first start waits for its video, and in the
 * first moments of a Start. A tap there counts like a tap while live: the number
 * stays, the next tap builds on it, and a limit that was not saved is said.
 */
import { m } from "@ceraui/i18n/svelte";
import type { BitrateOutput } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hudRestart } from "../tests/fixtures/reactive-hud-restart.svelte";

const state = vi.hoisted(() => ({
	optimism: "idle" as "idle" | "starting",
	setBitrate: vi.fn<(input: { max_br: number }) => Promise<BitrateOutput>>(),
	error: vi.fn(),
}));

vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setBitrate: state.setBitrate } },
}));
vi.mock("svelte-sonner", () => ({
	toast: {
		error: state.error,
		success: vi.fn(),
		info: vi.fn(),
		warning: vi.fn(),
		dismiss: vi.fn(),
	},
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { hudRestart: status } = await import(
		"../tests/fixtures/reactive-hud-restart.svelte"
	);
	return {
		getConfig: () => ({ relay_server: "fra", max_br: 6000, pipeline: "hdmi" }),
		getIsStreaming: () => status.streaming,
		getSensors: () => ({}),
		getLinkTelemetry: () => null,
		getAudioLevel: () => undefined,
		getDevices: () => [],
		getDeviceStopProgress: () => false,
		getActiveInput: () => undefined,
		getConnectionState: () => "connected",
		getIsConnected: () => true,
		getCapabilities: () => undefined,
		getConfigChange: () => undefined,
		getNetif: () => ({}),
		getRelays: () => undefined,
		getManagedIngestAccounts: () => [],
		getStatus: () => ({
			connection_restarting: status.restarting,
			stream_reconnect: status.reconnect,
		}),
		getPipelines: () => ({ pipelines: {} }),
		getSources: () => undefined,
	};
});

vi.mock("$lib/rpc/streaming-optimism.svelte", () => ({
	getStreamingOptimismState: () => state.optimism,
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

vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("../tests/fixtures/IdleCockpitStub.svelte")).default,
}));
vi.mock("$main/live/LiveCockpit.svelte", async () => ({
	default: (await import("../tests/fixtures/LiveCockpitStub.svelte")).default,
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

/** Every state that shows the control, the first one with a stream running. */
const STATES: [string, () => void][] = [
	[
		"a stream runs",
		() => {
			hudRestart.streaming = true;
		},
	],
	[
		"the device brings a lost stream back",
		() => {
			hudRestart.restarting = true;
			hudRestart.reconnect = {
				state: "reconnecting",
				remaining_ms: 84_000,
				token: "w1",
			};
		},
	],
	[
		"the device could not bring the stream back",
		() => {
			hudRestart.reconnect = {
				state: "expired",
				reason: "no_link",
				token: "w1",
			};
		},
	],
	[
		"a first start waits for its video",
		() => {
			hudRestart.restarting = true;
			hudRestart.reconnect = {
				state: "reconnecting",
				remaining_ms: 84_000,
				first_start: true,
				input: "rtmp",
				token: "w1",
			};
		},
	],
	[
		"a Start is on its way",
		() => {
			state.optimism = "starting";
		},
	],
];

function draftOf(container: HTMLElement): string | null | undefined {
	return container
		.querySelector('[data-testid="live-cockpit"]')
		?.getAttribute("data-bitrate-draft");
}

async function settled(): Promise<void> {
	await tick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	await tick();
}

beforeEach(() => {
	hudRestart.reset();
	state.optimism = "idle";
	state.setBitrate.mockReset();
	state.error.mockReset();
});

afterEach(() => {
	hudRestart.reset();
});

describe("LiveView, the bitrate limit in every state that shows it", () => {
	it.each(STATES)("two taps count while %s", async (_state, enter) => {
		enter();
		state.setBitrate.mockImplementation(async ({ max_br }) => ({
			success: true,
			applied: max_br,
		}));
		const { container, getByRole } = render(LiveView);
		const raise = getByRole("button", { name: "Raise bitrate" });

		await fireEvent.click(raise);
		await settled();
		const afterOneTap = draftOf(container);
		await fireEvent.click(raise);
		await settled();

		expect({
			afterOneTap,
			afterTwoTaps: draftOf(container),
			sent: state.setBitrate.mock.calls.map(([input]) => input.max_br),
		}).toEqual({
			afterOneTap: "6250",
			afterTwoTaps: "6500",
			sent: [6250, 6500],
		});
	});

	it.each(STATES)(
		"says that the limit was not saved while %s",
		async (_state, enter) => {
			enter();
			state.setBitrate.mockResolvedValue({ success: false });
			const { container, getByRole } = render(LiveView);

			await fireEvent.click(getByRole("button", { name: "Raise bitrate" }));
			await settled();

			expect(draftOf(container)).toBe("6000");
			expect(state.error).toHaveBeenCalledWith(m["notifications.saveFailed"]());
		},
	);
});
