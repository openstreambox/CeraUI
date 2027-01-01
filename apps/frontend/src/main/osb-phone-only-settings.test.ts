// @vitest-environment jsdom
/**
 * A phone-only box has no encoder. Its Settings page, live stats and Device
 * Health leave the encoder out instead of reporting a missing engine as a
 * fault. A box with an encoder keeps all of it.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import SettingsView from "./SettingsView.svelte";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("./dialogs/CloudRemoteDialog.svelte", noop);
vi.mock("./dialogs/NetworkIngestDialog.svelte", noop);
vi.mock("./dialogs/LogsDialog.svelte", noop);
vi.mock("./dialogs/PasswordDialog.svelte", noop);
vi.mock("./dialogs/PowerDialog.svelte", noop);
vi.mock("./dialogs/SshDialog.svelte", noop);
vi.mock("./dialogs/RemoteAccessDialog.svelte", noop);
vi.mock("./dialogs/UpdatesDialog.svelte", noop);
vi.mock("./dialogs/VersionsDialog.svelte", noop);
vi.mock("./settings/AddonsSection.svelte", noop);
vi.mock("./settings/OnDeviceDisplaySection.svelte", noop);
vi.mock("./settings/RemoteControlStatus.svelte", noop);
vi.mock("$lib/components/custom/LocaleSelector.svelte", noop);
vi.mock("$lib/components/custom/LowDiskBanner.svelte", noop);
vi.mock("$lib/components/custom/mode-toggle.svelte", noop);

const box = vi.hoisted(() => ({ phoneOnly: true }));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => ({
		phone_box: box.phoneOnly,
		stream_lifecycle: "idle",
		...(box.phoneOnly
			? { box_health: [], carrying: { state: "idle", startup: false } }
			: {}),
	}),
	// What a box whose engine never answers reports, with or without an encoder.
	getCapabilities: () => ({ engineUnavailable: true, engineStarting: true }),
	getRevisions: () => undefined,
	getSources: () => ({ hardware: "rk3588", sources: [] }),
	getDeviceStats: () => ({
		disk: null,
		cpuLoad1: 1,
		socTemp: 41.5,
		ifaceRxTx: null,
		raucSlot: "unavailable",
	}),
	getCpuInfo: () => ({ cores: 8 }),
	getFanSnapshot: () => undefined,
	getUplinks: () => undefined,
	getIsConnected: () => true,
	getConfig: () => undefined,
	getKiosk: () => undefined,
	getTailscale: () => undefined,
	getSsh: () => undefined,
}));

const reading = (value: number) => ({
	state: "live",
	value,
	lastDeliveryAt: 1_800_000_000_000,
	ageMs: 0,
});
vi.mock("$lib/stores/device-health-history.svelte", () => ({
	acquireHealthClock: () => () => {},
	getEncoderLoad: () => ({
		source: null,
		cores: [],
		updatedAt: null,
		simulated: false,
	}),
	getHealthClockTick: () => 1_800_000_000_000,
	getLoadSamples: () => [],
	getLoadStatus: () => reading(1.25),
	getMemorySamples: () => [],
	getMemoryStatus: () => reading(40),
	getTemperatureSamples: () => [],
	getTemperatureStatus: () => reading(41.5),
}));

vi.mock("$lib/stores/hud.svelte", () => ({
	getSocTelemetry: () => ({
		temp: 41.5,
		voltage: null,
		current: null,
		inputVoltage: null,
		isStale: false,
	}),
}));
vi.mock("$lib/stores/stream-health.svelte", () => ({
	getStreamHealthRollup: () => undefined,
}));

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

afterEach(() => {
	cleanup();
	document.body.innerHTML = "";
});

const ENCODER = /encod|engine/i;
const row = () => screen.getByTestId("settings-entry-deviceHealth");

/** Opens Device Health and waits for its spoken summary of both readings. */
async function openDeviceHealth(): Promise<HTMLElement> {
	await fireEvent.click(row());
	const spoken = await screen.findByTestId(
		"device-health-announce",
		{},
		{ timeout: 5000 },
	);
	await vi.waitFor(() => expect(spoken.textContent).toContain("41.5"), {
		timeout: 5000,
	});
	return screen.getByTestId("device-health");
}

describe("Settings without an encoder", () => {
	it("says nothing about an encoder or an engine, in Device Health neither", async () => {
		box.phoneOnly = true;
		render(SettingsView);
		expect(row().textContent).toContain("SoC temperature · Load average");
		expect(screen.queryByTestId("device-stat-encoder")).toBeNull();

		const panel = await openDeviceHealth();
		expect(panel.textContent).toContain("41.5");
		expect(panel.textContent).toContain("1.25");
		expect(document.body.textContent).not.toMatch(ENCODER);
	});

	it("keeps both on a box that has one", async () => {
		box.phoneOnly = false;
		render(SettingsView);
		expect(row().textContent).toMatch(ENCODER);
		expect(screen.getByTestId("device-stat-encoder")).toBeTruthy();

		await openDeviceHealth();
		expect(
			screen.getByTestId("health-fact-encoder-value").textContent,
		).toContain("Streaming engine is unreachable");
		expect(screen.getByTestId("device-health-encoder")).toBeTruthy();
	});
});
