// @vitest-environment jsdom
/**
 * LiveView's encoder save with values the dialog filled in (an axis the device
 * stores nothing for). The fills are never locked as pending edits, so another
 * session's value for that axis shows as soon as it arrives. And when the
 * device keeps a fill out, the operator is told the shown value was not stored.
 */
import type { StreamingSetConfigOutput } from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import { en } from "./helpers/catalog";

const toast = vi.hoisted(() => ({
	success: vi.fn(),
	warning: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	dismiss: vi.fn(),
}));
const setConfig = vi.hoisted(() =>
	vi.fn<
		(input: Record<string, unknown>) => Promise<StreamingSetConfigOutput>
	>(),
);

vi.mock("svelte-sonner", () => ({ toast }));
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig } },
	rpcClient: {},
}));
vi.mock("$lib/helpers/SystemHelper", () => ({
	startStreaming: vi.fn(),
	stopStreaming: vi.fn(),
}));
vi.mock("$lib/streaming/sources-view-model", () => ({
	pipelinesFromSources: () => ({
		hdmi: {
			name: "HDMI",
			description: "fixture",
			supportsAudio: true,
			supportsResolutionOverride: true,
			supportsFramerateOverride: true,
		},
	}),
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => ({
		relay_server: "fra",
		max_br: 6000,
		pipeline: "hdmi",
		source: "/dev/video0",
	}),
	getIsStreaming: () => false,
	getSensors: () => ({}),
	getLinkTelemetry: () => null,
	getAudioLevel: () => undefined,
	getDevices: () => [],
	getActiveInput: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getCapabilities: () => undefined,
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
vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("./fixtures/IdleCockpitEncoderStub.svelte")).default,
}));
vi.mock("$main/live/LiveCockpit.svelte", async () => ({
	default: (await import("./fixtures/LiveCockpitStub.svelte")).default,
}));
vi.mock("$main/live/LiveHeader.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/CapabilityTierBanner.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/ServerDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/AudioDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/EncoderDialog.svelte", async () => ({
	default: (await import("./fixtures/EncoderDialogFillStub.svelte")).default,
}));

import {
	destroyDirtyRegistry,
	isPending,
} from "../lib/rpc/dirty-registry.svelte";
import LiveView from "../main/LiveView.svelte";

afterEach(() => {
	cleanup();
	setConfig.mockReset();
	for (const fn of Object.values(toast)) fn.mockReset();
	destroyDirtyRegistry();
});

async function save() {
	const view = render(LiveView);
	await fireEvent.click(view.getByTestId("open-encoder"));
	await fireEvent.click(await view.findByTestId("encoder-save"));
	await expect.poll(() => setConfig.mock.calls.length).toBe(1);
}

describe("LiveView: an encoder save with filled-in axes", () => {
	it("locks the operator's edit while in flight, never a filled-in axis", async () => {
		let settle: (value: StreamingSetConfigOutput) => void = () => {};
		setConfig.mockReturnValue(
			new Promise((resolve) => {
				settle = resolve;
			}),
		);
		await save();

		expect(setConfig.mock.calls[0]?.[0]).toEqual({
			max_br: 5000,
			unset_only: {
				resolution: "1080p",
				framerate: 30,
				seen: { source: "/dev/video0", resolution: null, framerate: null },
			},
		});
		expect(isPending("max_br")).toBe(true);
		expect(isPending("resolution")).toBe(false);
		expect(isPending("framerate")).toBe(false);
		expect(isPending("unset_only")).toBe(false);

		settle({
			success: true,
			applied: { max_br: 5000, resolution: "1080p", framerate: 30 },
		});
	});

	it("reports Saved when the device stored the filled-in values", async () => {
		setConfig.mockResolvedValue({
			success: true,
			applied: { max_br: 5000, resolution: "1080p", framerate: 30 },
		});
		await save();

		await expect
			.poll(() => toast.success.mock.calls[0])
			.toEqual([en.notifications.saved]);
		expect(toast.warning).not.toHaveBeenCalled();
	});

	it("says the shown values were not stored when the device kept them out", async () => {
		setConfig.mockResolvedValue({ success: true, applied: { max_br: 5000 } });
		await save();

		await expect
			.poll(() => toast.warning.mock.calls[0])
			.toEqual([en.live.encoder.fillSkipped.both]);
		expect(toast.success).not.toHaveBeenCalled();
	});

	it("adds nothing to a change the device reverted, which stored nothing by design", async () => {
		setConfig.mockResolvedValue({
			success: true,
			applied: { max_br: 5000 },
			configChange: {
				result: "reverted",
				attemptId: "a1",
				reason: "change_rejected",
			},
		});
		await save();

		await expect.poll(() => toast.warning.mock.calls.length).toBe(1);
		expect(toast.warning.mock.calls[0]?.[0]).toBe(
			`${en.live.encoder.applyPhase.reverted} ${en.live.encoder.applyPhase.reasonRejected}`,
		);
	});

	it("names only the axis the device kept out", async () => {
		setConfig.mockResolvedValue({
			success: true,
			applied: { max_br: 5000, resolution: "1080p" },
		});
		await save();

		await expect
			.poll(() => toast.warning.mock.calls[0])
			.toEqual([en.live.encoder.fillSkipped.framerate]);
	});
});
