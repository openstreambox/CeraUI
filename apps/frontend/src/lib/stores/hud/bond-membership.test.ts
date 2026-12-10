import type { ModemList, NetifEntry, NetifMessage } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";
import { buildBond, isBondExcluded, isBondMember } from "./link-status";

// Membership fields captured from the Rock's 2026-09-07 netif broadcast.
const twinEntry: NetifEntry = {
	tp: 0,
	enabled: true,
	ip: "192.168.8.100",
	error: "duplicate IPv4 addr",
};

it.each([
	["eth0", "Ethernet 1"],
	["usb0", "USB tether (usb0)"],
	["tun0", "tun0"],
])(
	"labels bonded %s without admitting the backend-excluded hotspot leg",
	(ifname, label) => {
		const netif: NetifMessage = {
			[ifname]: { ip: "192.0.2.1", enabled: true, tp: 0 },
			"clap-wlan0": {
				ip: "192.0.2.2",
				enabled: false,
				tp: 0,
				error: "WiFi hotspot",
			},
		};
		const bond = buildBond(undefined, undefined, netif, false, false, false);
		expect(bond.links.map(({ id, label }) => ({ id, label }))).toEqual([
			{ id: ifname, label },
		]);
		expect(bond.unbondedCount).toBe(1);
	},
);

describe("duplicate-IP bond eligibility from the device's wire projection", () => {
	it("admits a duplicate-IP link when the backend proves it bondable, before telemetry exists", () => {
		// Given the backend's enabled projection includes its mappability check.
		const entry = { ...twinEntry };
		// When the shared HUD membership rule reads that projection.
		const member = isBondMember(entry);
		// Then the source-address warning must not veto bond eligibility.
		expect(member).toBe(true);
		expect(isBondExcluded(entry)).toBe(false);
	});

	it("excludes a duplicate-IP link when the backend refuses it", () => {
		// All four causes project enabled:false, even with the same error text.
		const entry = { ...twinEntry, enabled: false };
		const member = isBondMember(entry);
		expect(member).toBe(false);
		expect(isBondExcluded(entry)).toBe(true);
	});

	it.each([
		"WiFi hotspot",
		"no SIM",
		"shared LAN",
		"unknown error",
		"duplicate IPv4 addr; no SIM",
	])("still excludes another error even when enabled is true: %s", (error) => {
		const entry = { ...twinEntry, error };
		const member = isBondMember(entry);
		expect(member).toBe(false);
		expect(isBondExcluded(entry)).toBe(true);
	});

	it("does not admit a duplicate-IP link without an address", () => {
		const entry = { ...twinEntry, ip: "" };
		const member = isBondMember(entry);
		expect(member).toBe(false);
	});
});

describe("buildBond keeps two same-address, same-model devices independent", () => {
	const modems: ModemList = {
		"1002": {
			ifname: "enx0c5b8f279a64",
			name: "Huawei E3372",
			network_type: { supported: [], active: null },
		},
		"1003": {
			ifname: "eth1",
			name: "Huawei E3372",
			network_type: { supported: [], active: null },
		},
	};
	const netif: NetifMessage = {
		enx0c5b8f279a64: twinEntry,
		eth1: { ...twinEntry, tp: 495, tx_bps: 792, rx_bps: 8924 },
	};

	it.each([undefined, modems])(
		"keeps both eligible interfaces with or without modem roster claims",
		(roster) => {
			const snapshot = buildBond(roster, undefined, netif, false, false, false);
			expect(snapshot.links.map(({ id }) => id)).toEqual([
				"enx0c5b8f279a64",
				"eth1",
			]);
			expect(snapshot.links.map(({ linkIndex }) => linkIndex)).toEqual([0, 1]);
			expect(snapshot.unbondedCount).toBe(0);
		},
	);

	it("counts only the refused twin, without dropping its eligible sibling", () => {
		const refused = { ...netif, eth1: { ...twinEntry, enabled: false } };
		const snapshot = buildBond(modems, undefined, refused, false, false, false);
		expect(snapshot.links.map(({ id }) => id)).toEqual(["enx0c5b8f279a64"]);
		expect(snapshot.unbondedCount).toBe(1);
	});

	it("retains idle eligibility without inventing stream throughput", () => {
		const snapshot = buildBond(
			modems,
			undefined,
			netif,
			false,
			false,
			false,
			new Set(),
			false,
		);
		expect(snapshot.links.map(({ throughputKbps }) => throughputKbps)).toEqual([
			0, 0,
		]);
		expect(snapshot.links[1]?.rateTxKbps).toBe(1);
	});
});

it("a translated IPv6-only modem renders as one modem with its own signal and rates", () => {
	const roster: ModemList = {
		"1": {
			ifname: "wwan0",
			name: "Mobile",
			network_type: { supported: [], active: null },
			status: { connection: "connected", signal: 73 },
		},
	};
	const netif: NetifMessage = {
		wwan0: {
			ip: "10.254.0.3",
			enabled: true,
			tp: 128000,
			tx_bps: 1000000,
			rx_bps: 2000000,
		},
	};
	const result = buildBond(roster, undefined, netif, false, false, false);
	expect(result.links).toHaveLength(1);
	expect(result.links[0]).toMatchObject({
		id: "wwan0",
		type: "modem",
		label: "Mobile",
		signal: 73,
		rateTxKbps: 1000,
		rateRxKbps: 2000,
	});
	expect(result.unbondedCount).toBe(0);
});

describe("a modem's data function nobody describes is still a modem link", () => {
	it("is never typed or named as Ethernet", () => {
		// Measured: ModemManager lost the FM350, its RNDIS interface
		// stayed, and the HUD read it as "Ethernet (1314)".
		const netif: NetifMessage = {
			enx000011121314: {
				ip: "192.0.2.7",
				enabled: true,
				tp: 0,
				usb_modem_net: {
					vendor: "Fibocom Wireless Inc.",
					model: "FM350-GL",
					vid_pid: "0e8d:7127",
					kind: "modem-net",
				},
			},
		};
		const bond = buildBond(undefined, undefined, netif, false, false, false);
		expect(
			bond.links.map(({ id, type, label }) => ({ id, type, label })),
		).toEqual([{ id: "enx000011121314", type: "modem", label: "FM350-GL" }]);
	});
});
