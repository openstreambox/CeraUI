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
	getNetworkInterfaces,
	handleNetifMonitorEvent,
	netIfBuildMsg,
	resetNetifSnapshotForTest,
	updateNetif,
} from "../modules/network/network-interfaces.ts";
import { resetUsbNetMarkers } from "../modules/network/router-cellular-scan.ts";
import { onNetifChange } from "../modules/network/state/netif-state.ts";
import { stopWifiUpdateLoopForTest } from "../modules/wifi/wifi-interfaces.ts";
import { firstSightScan } from "./helpers/bond-first-sight-fixture.ts";

// A full-length MAC-derived name, as the kernel gives a USB RNDIS netdev.
const LONG = "enx000011121314";
// An ifconfig stanza for that name. net-tools prints zero counters for it,
// whatever the kernel's say; other values test the fallback.
function longIfconfig(txBytes = 0, rxBytes = 0): string {
	return [
		`${LONG}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		"        inet 10.64.12.34  netmask 255.255.255.0  broadcast 10.64.12.255",
		"        ether 00:00:11:12:13:14  txqueuelen 1000  (Ethernet)",
		`        RX packets 1  bytes ${rxBytes} (0.0 B)`,
		"        RX errors 0  dropped 0  overruns 0  frame 0",
		`        TX packets 1  bytes ${txBytes} (0.0 B)`,
		"        TX errors 0  dropped 0 overruns 0  carrier 0  collisions 0",
	].join("\n");
}
const LONG_IFCONFIG = longIfconfig();

afterEach(() => {
	stopWifiUpdateLoopForTest();
	jest.restoreAllMocks();
	resetNetifSnapshotForTest();
	resetUsbNetMarkers();
});

function kernelCounters() {
	const counters = new Map<string, { rx: number; tx: number }>();
	let readable = true;
	let duringRead: (() => void) | undefined;
	spyOn(netdevCounterSource, "read").mockImplementation(async () => {
		const snapshot = readable ? new Map(counters) : undefined;
		const hook = duringRead;
		duringRead = undefined;
		hook?.();
		return snapshot;
	});
	return {
		/** Run once while the next counter read is in flight. */
		duringRead: (hook: () => void) => {
			duringRead = hook;
		},
		set: (name: string, tx: number, rx: number) =>
			counters.set(name, { tx, rx }),
		setReadable: (value: boolean) => {
			readable = value;
		},
	};
}

async function polledFixture(output = LONG_IFCONFIG) {
	const scan = firstSightScan(output, {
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
	const scan = await polledFixture(longIfconfig(5_000, 1_000));

	// Readable, but the netdev is absent from this snapshot (a removal race).
	await updateNetif();
	scan.clock.now += 1_000;
	scan.setOutput(longIfconfig(130_000, 26_000));
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tp).toBe(125_000);
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(1_000_000);
	expect(netIfBuildMsg()[LONG]?.rx_bps).toBe(200_000);

	// The kernel's counters return: a new baseline, then their own rate.
	kernel.set(LONG, 467_000_000, 21_000_000);
	scan.clock.now += 1_000;
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tp).toBe(0);
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0);
	kernel.set(LONG, 467_250_000, 21_000_000);
	scan.clock.now += 1_000;
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(2_000_000);
});

test("a monitor placeholder is no baseline for the first poll's delta", async () => {
	kernelCounters();
	const scan = await polledFixture(longIfconfig(467_000_000, 21_000_000));
	scan.setIndex(LONG, 7);

	// The netdev comes up before the first poll; the kernel snapshot misses it.
	handleNetifMonitorEvent({
		type: "device-state",
		device: LONG,
		state: "connected",
	});
	expect(getNetworkInterfaces()[LONG]?.txb).toBe(0);
	scan.clock.now += 1_000;
	await updateNetif();

	expect(netIfBuildMsg()[LONG]?.tp).toBe(0);
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(0);
});

test("counters read while a first-seen name is replaced are not kept", async () => {
	const kernel = kernelCounters();
	const scan = await polledFixture();
	// No address listing: the name is first seen in ifconfig's output.
	scan.setIpUnavailable();
	scan.setIndex(LONG, 7);

	// The first read still sees the old netdev's counters; the name then
	// belongs to a new netdev, which the retried sample reads.
	kernel.set(LONG, 1_000, 0);
	kernel.duringRead(() => {
		scan.setNode(LONG, 99);
		kernel.set(LONG, 80_000_000, 0);
	});
	await updateNetif();
	expect(getNetworkInterfaces()[LONG]?.txb).toBe(80_000_000);

	scan.clock.now += 1_000;
	kernel.set(LONG, 80_125_000, 0);
	await updateNetif();
	expect(netIfBuildMsg()[LONG]?.tx_bps).toBe(1_000_000);
});

test("received traffic alone publishes its start and its end", async () => {
	const kernel = kernelCounters();
	const scan = await polledFixture();
	const published: (number | undefined)[] = [];
	const stop = onNetifChange((diff) => {
		for (const entry of [...diff.added, ...diff.changed])
			if (entry.name === LONG) published.push(entry.data.rx_bps);
	});
	try {
		// TX never moves; RX carries one second of 200 kbit/s, then nothing.
		kernel.set(LONG, 5_000, 1_000);
		await updateNetif();
		for (const rx of [26_000, 26_000, 26_000]) {
			scan.clock.now += 1_000;
			kernel.set(LONG, 5_000, rx);
			await updateNetif();
		}
	} finally {
		stop();
	}
	expect(published).toEqual([0, 200_000, 0]);
});
