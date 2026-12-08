// @vitest-environment jsdom
/**
 * NetworkView: an empty Wi-Fi or modem list early in a start says "looking",
 * not "none found".
 *
 * The device reports `wifi_looking` and `modems_looking` while it is still
 * starting and has not listed a radio or a modem row yet. Only then does the
 * section replace its empty statement. A list with rows shows its rows, and a
 * status without the fields (an older backend, or a viewer that is not sent
 * them) shows what it always showed.
 */
import type { Modem, StatusMessage, WifiInterface } from "@ceraui/rpc/schemas";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

import NetworkView from "./NetworkView.svelte";

const state: {
	status: Partial<StatusMessage> | undefined;
	modems: Record<string, Modem>;
	wifi: Record<string, WifiInterface>;
} = { status: undefined, modems: {}, wifi: {} };

const RADIO = {
	ifname: "wlan0",
	conn: null,
	hw: "Wi-Fi adapter",
	saved: {},
	available: [],
} as unknown as WifiInterface;

const MODEM = {
	ifname: "wwan0",
	name: "Modem 1",
	network_type: { supported: ["4G"], active: "4G" },
	status: {
		connection: "connected",
		signal: 65,
		roaming: false,
		network: "Carrier",
		network_type: "4G",
	},
} as unknown as Modem;

vi.mock("$lib/rpc/client", () => ({
	rpc: { network: { configure: vi.fn() } },
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("$lib/rpc/wifi-adapter-modes.svelte", () => ({
	getWifiAdapterModeEntry: () => undefined,
	refreshWifiAdapterModes: () => Promise.resolve(),
}));
vi.mock("$lib/stores/hud.svelte", () => ({
	getHudState: () => ({
		links: [],
		isFullyStale: false,
		staleInterfaces: new Set<string>(),
		unbondedLinkCount: 0,
	}),
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getBluetooth: () => undefined,
	getCapabilities: () => undefined,
	getConfig: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getIsStreaming: () => false,
	getLinkTelemetry: () => undefined,
	getModems: () => state.modems,
	getNetif: () => ({ eth0: { tp: 0, enabled: true, ip: "192.0.2.10" } }),
	getSharingDiag: () => undefined,
	getStatus: () => state.status,
	getUplinkShaper: () => undefined,
	getUplinkSteering: () => undefined,
	getUplinks: () => undefined,
	getWifi: () => state.wifi,
}));

const NO_WIFI = "No Wi-Fi interfaces found";
const NO_MODEMS = "No SIM cards detected";

function view() {
	const { container, queryByTestId } = render(NetworkView);
	return {
		text: () => container.textContent ?? "",
		wifiLooking: () => queryByTestId("wifi-looking"),
		wifiNone: () => queryByTestId("wifi-no-adapter"),
		modemsLooking: () => queryByTestId("cellular-looking"),
		starting: () => queryByTestId("cellular-initializing"),
		modemRows: () => container.querySelectorAll('[data-testid="modem-row"]'),
	};
}

beforeEach(() => {
	state.status = undefined;
	state.modems = {};
	state.wifi = {};
});

describe("empty lists while the device reports it is still looking", () => {
	it("say looking in both sections, and not that none was found", () => {
		state.status = { wifi_looking: true, modems_looking: true };
		const page = view();

		const wifi = page.wifiLooking();
		expect(wifi?.getAttribute("role")).toBe("status");
		expect(wifi?.textContent).toContain("Looking for Wi-Fi adapters");
		expect(page.wifiNone()).toBeNull();

		const modems = page.modemsLooking();
		expect(modems?.getAttribute("role")).toBe("status");
		expect(modems?.textContent).toContain("Looking for modems");

		expect(page.text()).not.toContain(NO_WIFI);
		expect(page.text()).not.toContain(NO_MODEMS);
	});

	it("each section follows its own flag", () => {
		state.status = { wifi_looking: false, modems_looking: true };
		const page = view();

		expect(page.wifiLooking()).toBeNull();
		expect(page.wifiNone()?.textContent).toContain(NO_WIFI);
		expect(page.modemsLooking()).not.toBeNull();
		expect(page.text()).not.toContain(NO_MODEMS);
	});

	it("the starting band speaks alone while the cellular stack starts", () => {
		state.status = { cellular_initializing: true, modems_looking: true };
		const page = view();

		expect(page.starting()).not.toBeNull();
		expect(page.modemsLooking()).toBeNull();
		expect(page.text()).not.toContain(NO_MODEMS);
	});
});

describe("empty lists once the device has stopped looking", () => {
	it("say that none was found, as before", () => {
		state.status = { wifi_looking: false, modems_looking: false };
		const page = view();

		expect(page.wifiLooking()).toBeNull();
		expect(page.modemsLooking()).toBeNull();
		expect(page.wifiNone()?.textContent).toContain(NO_WIFI);
		expect(page.text()).toContain(NO_MODEMS);
	});

	it.each([
		["no status yet", undefined],
		["a status without the two fields", {}],
	])("say the same with %s", (_name, status) => {
		state.status = status;
		const page = view();

		expect(page.wifiLooking()).toBeNull();
		expect(page.modemsLooking()).toBeNull();
		expect(page.wifiNone()).not.toBeNull();
		expect(page.text()).toContain(NO_MODEMS);
	});
});

describe("a list with rows", () => {
	it("shows its rows whatever the flags say", () => {
		state.status = { wifi_looking: true, modems_looking: true };
		state.wifi = { "0": RADIO };
		state.modems = { "7": MODEM };
		const page = view();

		expect(page.wifiLooking()).toBeNull();
		expect(page.wifiNone()).toBeNull();
		expect(page.modemsLooking()).toBeNull();
		expect(page.modemRows()).toHaveLength(1);
		expect(page.text()).toContain("wlan0");
	});
});
