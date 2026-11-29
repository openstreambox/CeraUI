// @vitest-environment jsdom
/**
 * "Use No audio" on an HDMI audio refusal: the pick applies at once, so a Start
 * pressed while its save is pending, refused or rejected carries "No audio"
 * itself, and the save clears the saved mix with the pick.
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { fromStore, writable } from "svelte/store";
import { afterEach, expect, it, vi } from "vitest";
import { rpcClient } from "../lib/rpc/client";

import { en } from "./helpers/catalog";

const state = vi.hoisted(() => ({
	optimismState: "idle" as "idle" | "starting" | "stopping",
	startOptimism: vi.fn(),
	revertOptimism: vi.fn(),
	stopReason: undefined as string | undefined,
	failure: undefined as
		| {
				class: string;
				phase: string;
				retriable: boolean;
				attemptId: string;
				message?: string;
				code?: string;
				captureCause?: string;
		  }
		| undefined,
	// The idle Live bar's readiness inputs: ready by default (a capture source,
	// a server and one usable link), so Try again passes the bar's gate.
	config: {
		relay_server: "fra",
		max_br: 6000,
		pipeline: "hdmi",
		source: "cam-1",
	} as Record<string, unknown>,
	netif: { eth0: { enabled: true, ip: "192.0.2.10" } } as Record<
		string,
		unknown
	>,
	status: { stream_lifecycle: "idle" } as Record<string, unknown>,
	// The optimism store's attempt generation (each Start dispatch takes a new one).
	generation: 1,
}));
const toastError = vi.hoisted(() => vi.fn());
const reboot = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());
const deliveredFailure = writable<typeof state.failure>(undefined);
const failureReceipt = fromStore(deliveredFailure);
const streaming = writable(false);
const streamReceipt = fromStore(streaming);

vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, dismiss: vi.fn() },
}));
vi.mock("$lib/stores/navigation-lazy", () => ({
	navigateToDestination: navigate,
}));

vi.mock("$lib/helpers/SystemHelper", async (load) => ({
	...(await load<typeof import("$lib/helpers/SystemHelper")>()),
	stopStreaming: vi.fn(),
	reboot,
}));

vi.mock("$lib/streaming/sources-view-model", () => ({
	pipelinesFromSources: () => ({ hdmi: {} }),
}));

vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStartConfigGeneration: () => 0,
	getConfig: () => state.config,
	getIsStreaming: () => streamReceipt.current,
	getSensors: () => ({}),
	getLinkTelemetry: () => null,
	getAudioLevel: () => undefined,
	getDevices: () => [],
	getActiveInput: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getCapabilities: () => ({ encoder: {} }),
	getConfigChange: () => undefined,
	getNetif: () => state.netif,
	getRelays: () => undefined,
	getManagedIngestAccounts: () => [],
	getStatus: () => state.status,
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
}));

vi.mock("$lib/rpc/streaming-optimism.svelte", () => ({
	getStreamingOptimismState: () => state.optimismState,
	getStreamingStopReason: () => state.stopReason,
	getStreamingStartFailure: () => failureReceipt.current ?? state.failure,
	getStreamingAttemptGeneration: () => state.generation,
	getStopStuckBannerVisible: () => false,
	startStreamingOptimism: state.startOptimism,
	stopStreamingOptimism: vi.fn(),
	reconcileStreamingOptimism: vi.fn(),
	revertStreamingOptimism: state.revertOptimism,
	revertStreamingOptimismFailure: deliveredFailureSet,
	retryStopStreaming: vi.fn(),
}));

function deliveredFailureSet(failure: typeof state.failure) {
	state.optimismState = "idle";
	deliveredFailure.set(failure);
}

vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("./fixtures/IdleCockpitStartStub.svelte")).default,
}));
vi.mock("$main/live/LiveCockpit.svelte", async () => ({
	default: (await import("./fixtures/LiveAudioLabelProbe.svelte")).default,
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
vi.mock("$main/dialogs/PowerDialog.svelte", async () => ({
	default: (await import("./fixtures/PowerDialogOpenProbe.svelte")).default,
}));
vi.mock("$main/dialogs/AudioDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/EncoderDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));

import {
	clearRequestedDialog,
	getRequestedDialog,
	getRequestedDialogContext,
} from "$lib/stores/dialog-request.svelte";

import LiveView from "../main/LiveView.svelte";

function mountRefusal(attemptId: string) {
	state.config.asrc = "HDMIIN";
	state.failure = {
		class: "audio_source_unavailable",
		phase: "params",
		code: "hdmi_audio_not_detected",
		retriable: false,
		attemptId,
	};
	state.startOptimism.mockImplementation(() => {
		state.optimismState = "starting";
	});
	return render(LiveView);
}

async function useNoAudio() {
	await tick();
	const action = toastError.mock.calls.at(-1)?.[1]?.componentProps?.primary;
	expect(action.label).toBe(en.live.startFailure.action.useNoAudio);
	expect(action.activate()).toBe(true);
}

afterEach(() => {
	cleanup();
	state.optimismState = "idle";
	state.failure = undefined;
	streaming.set(false);
	toastError.mockClear();
	vi.restoreAllMocks();
});

it("dispatches Start with No audio before the save answers", async () => {
	let acknowledgeSave: (result: { success: boolean }) => void = () => {};
	const save = new Promise<{ success: boolean }>((resolve) => {
		acknowledgeSave = resolve;
	});
	const rpcCall = vi
		.spyOn(rpcClient, "call")
		.mockImplementation(async (path, input) => {
			if (path.join(".") === "streaming.setConfig")
				return (await save) as never;
			if (path.join(".") === "streaming.start")
				return { success: true } as never;
			throw new Error("Unexpected RPC: " + path.join("."));
		});
	const view = mountRefusal("att_hdmi_pending");
	await useNoAudio();
	expect(rpcCall.mock.calls[0]?.slice(0, 2)).toEqual([
		["streaming", "setConfig"],
		{ asrc: "No audio", audio_inputs: null },
	]);
	await fireEvent.click(view.getByTestId("start-stream"));
	expect(rpcCall.mock.calls[1]?.slice(0, 2)).toEqual([
		["streaming", "start"],
		expect.objectContaining({ asrc: "No audio" }),
	]);
	acknowledgeSave({ success: true });
	await tick();
	streaming.set(true);
	await waitFor(() =>
		expect(view.getByTestId("live-audio-label").textContent).toBe("No audio"),
	);
});

it.each(["refusal", "rejection"])(
	"retains No audio after a save %s",
	async (failure) => {
		const rpcCall = vi
			.spyOn(rpcClient, "call")
			.mockImplementation(async (path) => {
				if (path.join(".") === "streaming.setConfig") {
					if (failure === "rejection") throw new Error("Save RPC rejected");
					return { success: false } as never;
				}
				if (path.join(".") === "streaming.start")
					return { success: true } as never;
				throw new Error("Unexpected RPC: " + path.join("."));
			});
		const view = mountRefusal(`att_hdmi_${failure}`);
		await useNoAudio();
		await waitFor(() =>
			expect(toastError).toHaveBeenCalledWith(en.notifications.saveFailed),
		);
		await fireEvent.click(view.getByTestId("start-stream"));
		expect(rpcCall.mock.calls[1]?.slice(0, 2)).toEqual([
			["streaming", "start"],
			expect.objectContaining({ asrc: "No audio" }),
		]);
	},
);
