/*
  Per-link throughput on the real poll path comes from the kernel's byte
  counters, not from ifconfig's text.

  net-tools ifconfig prints `TX packets 0  bytes 0` for a netdev whose name
  uses all 15 characters IFNAMSIZ allows, even while it carries traffic. Names
  derived from a USB MAC address (`enx…`, `wlx…`) are exactly that long, so a
  USB modem's RNDIS/ECM data interface or a USB Wi-Fi stick read 0 Mbit/s
  while the bonded stream was using it.
*/

import { afterEach, expect, jest, spyOn, test } from "bun:test";

import { netdevCounterSource } from "../modules/network/netdev-counters.ts";
import {
	netIfBuildMsg,
	resetNetifSnapshotForTest,
	updateNetif,
} from "../modules/network/network-interfaces.ts";
import { resetUsbNetMarkers } from "../modules/network/router-cellular-scan.ts";
import { stopWifiUpdateLoopForTest } from "../modules/wifi/wifi-interfaces.ts";
import { firstSightScan } from "./helpers/bond-first-sight-fixture.ts";

// A full-length MAC-derived name, as the kernel gives a USB RNDIS netdev.
const LONG = "enx000011121314";
// What net-tools prints for that name, whatever the kernel's counters say.
const LONG_IFCONFIG = [
	`${LONG}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
	"        inet 10.64.12.34  netmask 255.255.255.0  broadcast 10.64.12.255",
	"        ether 00:00:11:12:13:14  txqueuelen 1000  (Ethernet)",
	"        RX packets 0  bytes 0 (0.0 B)",
	"        RX errors 0  dropped 0  overruns 0  frame 0",
	"        TX packets 0  bytes 0 (0.0 B)",
	"        TX errors 0  dropped 0 overruns 0  carrier 0  collisions 0",
].join("\n");

afterEach(() => {
	stopWifiUpdateLoopForTest();
	jest.restoreAllMocks();
	resetNetifSnapshotForTest();
	resetUsbNetMarkers();
});

function kernelCounters() {
	const counters = new Map<string, { rx: number; tx: number }>();
	let readable = true;
	spyOn(netdevCounterSource, "read").mockImplementation(async () =>
		readable ? new Map(counters) : undefined,
	);
	return {
		set: (name: string, tx: number, rx: number) =>
			counters.set(name, { tx, rx }),
		setReadable: (value: boolean) => {
			readable = value;
		},
	};
}

async function polledFixture() {
	const scan = firstSightScan(LONG_IFCONFIG, {
		blocked: [],
		buses: { [LONG]: "usb" },
		indexed: true,
	});
	await scan.settle();
	return scan;
}

test("a full-length USB netdev reports its kernel counters, not ifconfig's zeros", async () => {
	const kernel = kernelCounters();
	const scan = await polledFixture();

	kernel.set(LONG, 467_000_000, 21_000_000);
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0); // first sample: baseline

	// 387_500 bytes up and 25_000 down in one second.
	scan.clock.now += 1_000;
	kernel.set(LONG, 467_387_500, 21_025_000);
	await updateNetif();

	const entry = netIfBuildMsg()[LONG];
	expect(entry?.ip).toBe("10.64.12.34");
	expect(entry?.tp).toBe(387_500);
	expect(entry?.tx_bps).toBe(3_100_000);
	expect(entry?.rx_bps).toBe(200_000);
});

test("a counter source change starts a new baseline instead of a spike", async () => {
	const kernel = kernelCounters();
	const scan = await polledFixture();

	kernel.set(LONG, 467_000_000, 21_000_000);
	await updateNetif();

	// /proc/net/dev unreadable for one poll: only ifconfig's zeros are left.
	scan.clock.now += 1_000;
	kernel.setReadable(false);
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0);
	expect(netIfBuildMsg()[LONG]?.tp).toBe(0);

	// Back on the kernel counters: 0 -> 467 MB is a source change, not traffic.
	scan.clock.now += 1_000;
	kernel.setReadable(true);
	kernel.set(LONG, 467_125_000, 21_000_000);
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0);
	expect(netIfBuildMsg()[LONG]?.tp).toBe(0);

	scan.clock.now += 1_000;
	kernel.set(LONG, 467_250_000, 21_000_000);
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(1_000_000);
	expect(netIfBuildMsg()[LONG]?.tp).toBe(125_000);
});

test("a name missing from the kernel counters falls back to ifconfig's text", async () => {
	const kernel = kernelCounters();
	const scan = await polledFixture();

	// Readable, but the netdev is absent from this snapshot (a removal race).
	await updateNetif();
	scan.clock.now += 1_000;
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0);

	kernel.set(LONG, 467_000_000, 21_000_000);
	scan.clock.now += 1_000;
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0);
});
