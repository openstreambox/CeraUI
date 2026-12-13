// @vitest-environment jsdom
/**
 * NetworkView — a modem the modem service lost is listed once, under Cellular.
 *
 * Measured: ModemManager marked an FM350 invalid after a network
 * type write hung its AT port. Its USB device and RNDIS interface
 * (`enx000011121314`, IPv6 link-local only) stayed. The Network view listed
 * that interface under Ethernet as "Ethernet (1314)", with a bond toggle that
 * could not succeed and a shared-LAN port role. It is a cellular data function:
 * the backend now lists it as its own Cellular row, and Ethernet never does.
 */
import type { Modem, NetifMessage } from "@ceraui/rpc/schemas";
import { render, within } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";

import NetworkView from "./NetworkView.svelte";

const FM350_NET = {
	vendor: "Fibocom Wireless Inc.",
	model: "FM350-GL",
	vid_pid: "0e8d:7127",
	kind: "modem-net",
} as const;

const state: { modems: Record<string, Modem> } = { modems: {} };

const LOST_ROW: Modem = {
	ifname: "enx000011121314",
	name: "Fibocom Wireless Inc. FM350-GL",
	stable_key: "usb:fixture-4-1.2",
	availability_reason: "modem_not_responding",
	network_type: { supported: [], active: null },
} as Modem;

const NETIF: NetifMessage = {
	eth0: { tp: 0, enabled: true, ip: "192.168.1.100", ethRole: "uplink" },
	enx000011121314: {
		tp: 0,
		enabled: false,
		ipv6: "fe80::9f4b:a5e9:d102:35e1",
		usb_modem_net: FM350_NET,
	},
};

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
	getNetif: () => NETIF,
	getSharingDiag: () => undefined,
	getStatus: () => undefined,
	getUplinkShaper: () => undefined,
	getUplinkSteering: () => undefined,
	getUplinks: () => undefined,
	getWifi: () => ({}),
}));

describe("a modem that stopped responding is never an Ethernet port", () => {
	it("is listed once, under Cellular, with one disabled bond switch", () => {
		state.modems = { "1000": LOST_ROW };
		const { container } = render(NetworkView);

		const toggles = container.querySelectorAll(
			'[data-testid="bond-toggle-enx000011121314"]',
		);
		expect(toggles).toHaveLength(1);
		const row = container.querySelector<HTMLElement>(
			'[data-testid="modem-row"][data-ifname="enx000011121314"]',
		);
		expect(row).not.toBeNull();
		expect(row?.dataset.modemState).toBe("not-responding");
		const toggle = within(row as HTMLElement).getByRole<HTMLButtonElement>(
			"switch",
		);
		expect(toggle.disabled).toBe(true);
		expect(container.textContent).not.toContain("Ethernet (1314)");
		// The board's own Ethernet port is untouched.
		expect(
			container.querySelectorAll('[data-testid="bond-toggle-eth0"]'),
		).toHaveLength(1);
	});

	it("is not offered as Ethernet even before its Cellular row arrives", () => {
		state.modems = {};
		const { container } = render(NetworkView);

		expect(
			container.querySelector('[data-testid="bond-toggle-enx000011121314"]'),
		).toBeNull();
		expect(container.textContent).not.toContain("Ethernet (1314)");
		expect(container.textContent).not.toContain("enx000011121314");
	});
});
