// @vitest-environment jsdom
/** WifiSection: which Wi-Fi rows carry the sign-in line. */
import { m } from "@ceraui/i18n/svelte";
import type {
	NetifMessage,
	UplinksMessage,
	WifiInterface,
} from "@ceraui/rpc/schemas";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { initAsyncOperations } from "$lib/rpc/async-operation.svelte";

import WifiSection from "./WifiSection.svelte";

const { portal } = vi.hoisted(() => ({ portal: vi.fn() }));
vi.mock("$lib/rpc/client", () => ({
	rpc: {
		network: { configure: vi.fn() },
		wifi: {
			hotspotStart: vi.fn(),
			hotspotStop: vi.fn(),
			getAdapterModes: vi.fn(async () => ({})),
			setAdapterMode: vi.fn(async () => ({ success: true, accepted: true })),
			portal,
		},
	},
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConnectionState: () => "connected",
}));

type Uplink = UplinksMessage[number];
const CAPTIVE: Uplink = {
	iface: "wlan0",
	kind: "wifi",
	state: "degraded",
	reason: "captive_portal",
	weight: 0,
	lastTransition: 1,
	staleAt: 2,
	probes: { successes: 0, failures: 1 },
	signals: {},
};
const MODEM: Uplink = {
	iface: "wwan0",
	kind: "cellular",
	state: "up",
	weight: 100,
	lastTransition: 1,
	staleAt: 2,
	probes: { successes: 1, failures: 0 },
	signals: {},
};
const VENUE = {
	ifname: "wlan0",
	conn: "venue-profile",
	hw: "hw0",
	incarnation: "venue-1",
	mode: "station",
	available: [
		{ active: true, ssid: "Hotel", signal: 72, security: "", freq: 5200 },
	],
	saved: {},
	supports_hotspot: true,
};

function rowOf(
	radio: Record<string, unknown>,
	uplinks: UplinksMessage | undefined,
) {
	const view = render(WifiSection, {
		props: {
			wifiRadios: [["2", { ...VENUE, ...radio } as unknown as WifiInterface]],
			netif: {
				wlan0: { tp: 0, enabled: true, ip: "10.1.0.23" },
			} as unknown as NetifMessage,
			isFullyStale: false,
			staleInterfaces: new Set<string>(),
			onConnect: vi.fn(),
			onOpenCountry: vi.fn(),
			uplinks,
		},
	});
	return view.queryByTestId("wifi-sign-in-2");
}

beforeEach(() => {
	portal.mockReset();
	portal.mockResolvedValue({ phase: "idle" });
	initAsyncOperations();
});

describe("a joined Wi-Fi that answers with a sign-in page", () => {
	it("says so in its own row", () => {
		const row = rowOf({}, [CAPTIVE, MODEM]);
		expect(row?.closest("[data-net-row-body]")).not.toBeNull();
		expect(row?.textContent).toContain(m["network.portal.needed"]());
	});

	it("still says so while the same radio hosts the box's own Wi-Fi", () => {
		const hotspot = { conn: "ap", available_channels: {} };
		expect(rowOf({ hotspot }, [CAPTIVE, MODEM])).not.toBeNull();
	});

	it.each<[string, UplinksMessage, boolean]>([
		["another link is up", [CAPTIVE, MODEM], false],
		["it is the only link", [CAPTIVE], true],
		["every other link is down", [CAPTIVE, { ...MODEM, state: "down" }], true],
		[
			"every other link waits for a sign-in too",
			[CAPTIVE, { ...CAPTIVE, iface: "wlan1" }],
			true,
		],
	])("calls the box offline only when it is: %s", (_, uplinks, offline) => {
		expect(
			rowOf({}, uplinks)?.textContent?.includes(
				m["network.portal.neededOffline"](),
			),
		).toBe(offline);
	});
});

describe("a joined Wi-Fi that wants no sign-in shows nothing", () => {
	it.each<[string, UplinksMessage | undefined]>([
		["it is online", [{ ...MODEM, iface: "wlan0", kind: "wifi" }]],
		["another Wi-Fi wants the sign-in", [{ ...CAPTIVE, iface: "wlan1" }]],
		["links not known yet", undefined],
	])("%s", async (_, uplinks) => {
		expect(rowOf({}, uplinks)).toBeNull();
		await Promise.resolve();
		// One question, in case a sign-in from here has just ended.
		expect(portal.mock.calls).toEqual([
			[expect.objectContaining({ action: "status" })],
		]);
	});
});

describe("every other row stays as it is, and asks the box nothing", () => {
	it.each<[string, Record<string, unknown>, UplinksMessage | undefined]>([
		["a radio that joined nothing", { conn: undefined }, [CAPTIVE]],
		["a radio that only hosts", { mode: "hotspot" }, [CAPTIVE]],
		["a radio the box cannot confirm", { incarnation: undefined }, [CAPTIVE]],
		["a degraded radio", { degraded_reason: "unavailable" }, [CAPTIVE]],
	])("%s", async (_, radio, uplinks) => {
		expect(rowOf(radio, uplinks)).toBeNull();
		await Promise.resolve();
		expect(portal).not.toHaveBeenCalled();
	});
});
