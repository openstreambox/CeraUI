// @vitest-environment jsdom
/**
 * The phone that shows this dialog is often joined to the very hotspot it
 * edits, and a stopped hotspot stays off across a reboot. So the dialog may not
 * end the hotspot, or change what that phone needs to come back, on one tap or
 * with a password a device may be unable to enter.
 */
import type { WifiInterface } from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	destroyAsyncOperations,
	initAsyncOperations,
} from "$lib/rpc/async-operation.svelte";
import { rpc } from "$lib/rpc/client";
import { resetWifiAdapterModes } from "$lib/rpc/wifi-adapter-modes.svelte";
import HotspotDialog from "./HotspotDialog.svelte";

vi.mock("$lib/rpc/client", () => ({
	rpc: {
		wifi: {
			hotspotStart: vi.fn(async () => ({ success: true, accepted: true })),
			hotspotStop: vi.fn(async () => ({ success: true })),
			hotspotPrepare: vi.fn(async () => ({ success: true })),
			hotspotConfigure: vi.fn(async () => ({ success: true })),
			getAdapterModes: vi.fn(async () => ({})),
			setAdapterMode: vi.fn(async () => ({ success: true, accepted: true })),
		},
	},
	rpcClient: {
		onConnectionChange: () => () => {},
		getConnectionState: () => "connected",
	},
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("qrcode", () => ({
	default: { toDataURL: vi.fn(async () => "data:image/png;base64,") },
}));

function liveAp(password = "Xk7mQ2pR9tLw"): WifiInterface {
	return {
		ifname: "wlan0",
		conn: "hotspot-uuid",
		hw: "Example 802.11ax NIC",
		saved: {},
		supports_hotspot: true,
		supports_ap_sta_concurrency: false,
		mode: "hotspot",
		incarnation: "radio-1",
		radio_identity: {
			id: "02:00:00:00:00:01",
			permanent_mac: "02:00:00:00:00:01",
		},
		hotspot: {
			name: "CERALIVE_0001",
			password,
			channel: "auto",
			available_channels: {
				auto: { name: "Automatic" },
				"1": { name: "Channel 1 (2.4 GHz)" },
			},
			clients: { count: 1, stations: [] },
		},
	} as unknown as WifiInterface;
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const stop = () => vi.mocked(rpc.wifi.hotspotStop);
const question = () => screen.queryByTestId("hotspot-stop-confirm");

async function open(iface = liveAp()) {
	const view = render(HotspotDialog, { open: true, deviceId: "0", iface });
	await tick();
	return view;
}

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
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
beforeEach(() => initAsyncOperations());
afterEach(() => {
	destroyAsyncOperations();
	resetWifiAdapterModes();
	vi.clearAllMocks();
});

describe("Turn Off on a live hotspot", () => {
	it("asks before it cuts every joined device, and Cancel sends nothing", async () => {
		await open();
		await fireEvent.click(button("Turn Off"));
		await tick();

		expect(stop()).not.toHaveBeenCalled();
		expect(question()?.textContent).toContain(
			"any devices joined to it lose their connection",
		);
		await fireEvent.click(button("Cancel"));
		await tick();
		expect(question()).toBeNull();
		expect(button("Turn Off")).toBeTruthy();
		expect(stop()).not.toHaveBeenCalled();
	});

	it("stops once the question is answered", async () => {
		await open();
		await fireEvent.click(button("Turn Off"));
		await fireEvent.click(button("Stop Hotspot"));

		await waitFor(() => expect(stop()).toHaveBeenCalledTimes(1));
		expect(stop()).toHaveBeenCalledWith({
			device: "0",
			incarnation: "radio-1",
		});
		expect(question()).toBeNull();
	});

	it("drops an open question with the access point it was about", async () => {
		const view = await open();
		await fireEvent.click(button("Turn Off"));
		const off = { ...liveAp(), conn: "", mode: "station" } as WifiInterface;
		delete off.hotspot;
		await view.rerender({ open: true, deviceId: "0", iface: off });
		expect(question()).toBeNull();
		await view.rerender({ open: true, deviceId: "0", iface: liveAp() });
		await tick();

		expect(question()).toBeNull();
		expect(button("Turn Off")).toBeTruthy();
	});
});

describe("a new password on a live hotspot", () => {
	const field = () =>
		document.querySelector("#hotspot-password") as HTMLInputElement;

	it("refuses characters outside the Wi-Fi standard, like the start gate", async () => {
		await open();
		await fireEvent.input(field(), { target: { value: "übermorgen-live" } });
		await tick();

		expect(button(/^Save$/).hasAttribute("disabled")).toBe(true);
		expect(screen.getByText(/no accents or emoji/)).toBeTruthy();
		await fireEvent.input(field(), { target: { value: "uebermorgen-live" } });
		await tick();
		expect(button(/^Save$/).hasAttribute("disabled")).toBe(false);
	});

	it("still saves another change next to an old password with such characters", async () => {
		await open(liveAp("übermorgen-live"));

		expect(field().value).toBe("übermorgen-live");
		expect(button(/^Save$/).hasAttribute("disabled")).toBe(false);
	});
});
