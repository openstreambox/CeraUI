/**
 * A modem that loses its connection during a stream loses its address, and with
 * it its line in the published list and its telemetry row. The stream must go
 * on counting it as down, and naming it, until it is back in the bond, the
 * streamer takes it out, or the stream ends. A Wi-Fi network or a cable that the
 * box moves away from is not missed.
 *
 * These tests drive the real path: the published list, the sender's reports
 * through the control subscription, and the heartbeat's own health verdict.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SenderCapabilityDocument } from "@ceraui/srtla-send";
import {
	type SenderStats,
	senderStatsToTelemetry,
	type TelemetryControlClient,
} from "@ceraui/srtla-send/control";

import { getConfigFilePath, setConfigFilePath } from "../modules/config.ts";
import {
	describePhysicalBondKeys,
	type PhysicalObservation,
	resetPhysicalIdentityRegistry,
	resolvePhysicalDevice,
} from "../modules/modems/physical-identity.ts";
import {
	resetClatTranslationStateForTest,
	setClatTranslationsForTest,
} from "../modules/network/clat-translation.ts";
import {
	resetBondOptOut,
	setBondOptOut,
} from "../modules/network/network-interfaces.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import {
	describeBondEntry,
	setBondIdentityResolverForTest,
} from "../modules/streaming/bond-entry.ts";
import {
	broadcastHealthIfChanged,
	clearStreamProcessExit,
	resetHealthBroadcastState,
} from "../modules/streaming/health.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import {
	buildLinkTelemetry,
	registerSrtlaBond,
	setCarryingClockForTest,
	setControlClientFactoryForTest,
	setIfaceResolverForTest,
	setMockLinkTelemetryProvider,
	setTelemetryClockForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { setIdleStateFilePathForTest } from "../modules/system/idle-state.ts";
import { constructedTwinDeps } from "./helpers/constructed-usb-twins.ts";

const WALL_EPOCH = 1_800_000_000_000;
let clock = 0;

type Unit = Omit<PhysicalObservation, "ifname">;
const usbPort = (port: string) => `pci-0000:00:14.0-usb-0:${port}:1.4`;
const MODEM_A: Unit = {
	vid: "2c7c",
	pid: "0801",
	serial: "unit-a",
	idPath: usbPort("1.1"),
	descriptorVendor: "Quectel",
	descriptorModel: "RM520N-GL",
};
const MODEM_B: Unit = { ...MODEM_A, serial: "unit-b", idPath: usbPort("1.2") };
const DONGLE: Unit = { vid: "12d1", pid: "14dc", idPath: usbPort("1.3") };
const PHONE: Unit = { vid: "18d1", pid: "4ee3", idPath: usbPort("1.4") };

/** What is plugged in, by interface name. The box's own ports are no USB units. */
const plugged = new Map<string, Unit>();
const ADDRESS: Record<string, string> = {
	wwan0: "10.64.0.2",
	wwan1: "10.64.0.3",
	wwan3: "10.64.0.4",
	wlan0: "192.0.2.30",
	eth0: "192.0.2.40",
	eth1: "192.0.2.50",
	usb0: "192.0.2.60",
	clat7: "192.0.0.1",
};

const linkIdOf = (unit: Unit): string =>
	describePhysicalBondKeys({ ...unit, ifname: "any" }).linkId;

/** Let the USB sweep read what is plugged in, as it does every few seconds. */
async function sweepUsb(): Promise<void> {
	const attrs = new Map<string, string | undefined>();
	const devices = [...plugged].map(([ifname, unit]) => {
		const { vid = "", pid = "", serial = "", idPath = "" } = unit;
		const port = idPath.split(":")[3] ?? "";
		const device = `/sys/devices/usb1/1-${port}`;
		const readlink = `${device}/1-${port}:1.4`;
		attrs.set(`${device}/manufacturer`, unit.descriptorVendor);
		attrs.set(`${device}/product`, unit.descriptorModel);
		if (vid !== MODEM_A.vid) {
			// A shared connection (RNDIS) and no modem port.
			attrs.set(`${readlink}/bInterfaceClass`, "e0");
			attrs.set(`${readlink}/bInterfaceSubClass`, "01");
			attrs.set(`${readlink}/bInterfaceProtocol`, "03");
		}
		return {
			ifname,
			readlink,
			idVendor: vid,
			idProduct: pid,
			serial,
			busnum: "1",
			devpath: port,
			udevadm: {
				ID_PATH: idPath,
				ID_VENDOR_ID: vid,
				ID_MODEL_ID: pid,
				ID_NET_DRIVER: "",
			},
		};
	});
	const deps = constructedTwinDeps(devices);
	await refreshUsbNetMarkers([...plugged.keys()], {
		...deps,
		readAttr: async (path) => attrs.get(path) ?? deps.readAttr(path),
		readLinkName: async () => undefined,
	});
}

/** The rows the sender reports, and which of them send nothing. */
let senderRows: BondEntry[] = [];
const timedOut = new Set<string>();
const silent = new Set<string>();
const sentBytes = new Map<string, number>();
/** A sender that runs without a bind map names no device in its rows. */
let hasBindMap = true;
let push: Parameters<TelemetryControlClient["subscribeStats"]>[0] | undefined;

/** One `stats.update`, then one second passes. */
function report(): void {
	const stats: SenderStats = {
		mode: "classic",
		links: senderRows.map((entry, conn_id) => {
			const dead = timedOut.has(entry.iface);
			const rate = dead || silent.has(entry.iface) ? 0 : 100_000;
			const key = entry.linkId ?? entry.iface;
			const bytes = (sentBytes.get(key) ?? 0) + rate;
			sentBytes.set(key, bytes);
			return {
				conn_id,
				...(hasBindMap ? { iface: entry.iface, link_id: entry.linkId } : {}),
				ip: entry.ip,
				connected: !dead,
				timed_out: dead,
				window: 20_000,
				in_flight: 0,
				rtt_ms: 40,
				nak_count: 0,
				bitrate_bytes_per_sec: rate,
				bytes_sent_total: bytes,
				base_score: 8,
				quality_multiplier: 1,
			};
		}),
	};
	push?.(
		senderStatsToTelemetry(stats, WALL_EPOCH + clock),
		stats.links.filter((link) => link.connected).length,
		stats.links.filter((link) => link.timed_out).length,
		stats,
	);
	clock += 1_000;
}

function run(seconds: number): void {
	for (let i = 0; i < seconds; i++) report();
}

/** Publish a list. The sender still reports its old rows once, then the new. */
function publish(...ifnames: string[]): void {
	const entries = ifnames.map((name) =>
		describeBondEntry(name, ADDRESS[name] ?? ""),
	);
	registerSrtlaBond(entries);
	report();
	senderRows = entries;
}

async function launchSender(options: { sameStream?: boolean } = {}) {
	const subscribed = Promise.withResolvers<void>();
	const client: TelemetryControlClient = {
		getCapabilities: async (): Promise<SenderCapabilityDocument> => ({
			schema_version: 1,
			binary: "srtla_send",
			version: "4.1.0",
			capabilities: {
				bind_map: true,
				stats_file: true,
				dry_run: true,
				control_socket_jsonrpc: true,
				conn_timeout_ms: true,
				modes: ["classic"],
			},
			methods: ["subscribe", "unsubscribe"],
		}),
		subscribeStats: (onEvent) => {
			push = onEvent;
			subscribed.resolve();
			return () => {
				push = undefined;
			};
		},
		close: () => {},
	};
	setControlClientFactoryForTest(async () => client);
	sentBytes.clear();
	startLinkTelemetry(
		"/nonexistent/ceralive-test/stats.json",
		senderRows.map((row) => row.ip),
		{
			watch: () => ({ stop: () => {} }),
			controlSocket: "/nonexistent/ceralive-test/control.sock",
			...options,
		},
	);
	await subscribed.promise;
}

/** The sender starts again on the list it had, four seconds later. */
async function relaunch(options?: { sameStream: boolean }): Promise<void> {
	stopLinkTelemetry();
	clock += 4_000;
	registerSrtlaBond(senderRows);
	await launchSender(options);
}

/** A stream that has been sending on `ifnames` for ten seconds. */
async function runningStream(...ifnames: string[]): Promise<void> {
	senderRows = ifnames.map((name) =>
		describeBondEntry(name, ADDRESS[name] ?? ""),
	);
	registerSrtlaBond(senderRows);
	await launchSender();
	run(10);
	expect(verdict()).toBe("healthy");
}

const verdict = (): string => {
	const { state, reason } = broadcastHealthIfChanged();
	return reason?.detail ?? state;
};
const lost = () => buildLinkTelemetry()?.lost_links;

let configDir = "";
let realConfigPath = "";

beforeEach(async () => {
	clock = 0;
	plugged.clear();
	plugged.set("wwan0", MODEM_A);
	plugged.set("wwan1", MODEM_B);
	timedOut.clear();
	silent.clear();
	hasBindMap = true;
	configDir = mkdtempSync(join(tmpdir(), "lost-links-"));
	realConfigPath = getConfigFilePath();
	setConfigFilePath(join(configDir, "config.json"));
	stopLinkTelemetry();
	setMockLinkTelemetryProvider(null);
	setIfaceResolverForTest(() => undefined);
	setTelemetryClockForTest(() => WALL_EPOCH + clock);
	setCarryingClockForTest(() => clock);
	setLifecycleIndicatorDepsForTest({
		notify: () => {},
		removeNotification: () => {},
	});
	setBondIdentityResolverForTest((ifname) =>
		resolvePhysicalDevice({ ...plugged.get(ifname), ifname }),
	);
	resetHealthBroadcastState();
	clearStreamProcessExit();
	updateStatus(true);
	await sweepUsb();
});

afterEach(() => {
	stopLinkTelemetry();
	updateStatus(false);
	// Ending the stream stamped a real-clock end time; do not leave it behind.
	setIdleStateFilePathForTest(null);
	setControlClientFactoryForTest(null);
	setLifecycleIndicatorDepsForTest(null);
	setIfaceResolverForTest(null);
	setTelemetryClockForTest(null);
	setCarryingClockForTest(null);
	setBondIdentityResolverForTest(null);
	resetClatTranslationStateForTest();
	resetUsbNetMarkers();
	resetPhysicalIdentityRegistry();
	resetBondOptOut();
	setConfigFilePath(realConfigPath);
	rmSync(configDir, { recursive: true, force: true });
	resetHealthBroadcastState();
});

test("a modem that drops out of a running stream counts as down and keeps its name", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");

	publish("wwan1", "wlan0");
	run(8);

	expect(verdict()).toBe("1 of 3 links down");
	expect(lost()).toEqual([
		{ link_id: linkIdOf(MODEM_A), iface: "wwan0", name: "Quectel RM520N-GL" },
	]);
	// The rows of the sender stay what the sender reports.
	expect(buildLinkTelemetry()?.links.map((row) => row.iface)).toEqual([
		"wwan1",
		"wlan0",
	]);
});

test("a modem that is away for a few seconds is not reported", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");

	publish("wwan1", "wlan0");
	run(3);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();

	publish("wwan0", "wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a link that was down before it left the list stays down without a gap", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");

	// The sender still sends probes on a link it has not given up yet.
	timedOut.add("wwan0");
	run(1);
	expect(verdict()).toBe("1 of 3 links down");
	publish("wwan1", "wlan0");
	expect(verdict()).toBe("1 of 3 links down");
	run(1);
	expect(verdict()).toBe("1 of 3 links down");
});

test("an unplugged modem says so, and one on another interface name is found again", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");
	// The device goes first, its row a report later.
	plugged.delete("wwan0");
	await sweepUsb();
	publish("wwan1", "wlan0");
	run(8);
	expect(lost()).toEqual([
		{
			link_id: linkIdOf(MODEM_A),
			iface: "wwan0",
			gone: true,
			name: "Quectel RM520N-GL",
		},
	]);

	// Plugged in again: the modem list resolves it before it has an address.
	plugged.set("wwan3", MODEM_A);
	await sweepUsb();
	resolvePhysicalDevice({ ...MODEM_A, ifname: "wwan3" });
	run(1);
	expect(verdict()).toBe("1 of 3 links down");
	expect(lost()).toEqual([
		{ link_id: linkIdOf(MODEM_A), iface: "wwan3", name: "Quectel RM520N-GL" },
	]);

	publish("wwan3", "wwan1", "wlan0");
	run(1);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a modem that comes back behind its translator is the same link", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");
	publish("wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("1 of 3 links down");

	setClatTranslationsForTest(
		new Map([
			["clat7", { parent: "wwan0", tun: "clat7", ipv4: ADDRESS.clat7 ?? "" }],
		]),
	);
	publish("clat7", "wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();

	// And it is lost as the modem, not as its translator.
	publish("wwan1", "wlan0");
	run(8);
	expect(lost()).toMatchObject([
		{ link_id: linkIdOf(MODEM_A), iface: "wwan0" },
	]);
});

test("a modem that carried only behind its translator is missed as the modem", async () => {
	setClatTranslationsForTest(
		new Map([
			["clat7", { parent: "wwan0", tun: "clat7", ipv4: ADDRESS.clat7 ?? "" }],
		]),
	);
	await runningStream("clat7", "wwan1", "wlan0");

	publish("wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("1 of 3 links down");
	expect(lost()).toMatchObject([
		{ link_id: linkIdOf(MODEM_A), iface: "wwan0" },
	]);
});

test("a modem the streamer switched off is not missed, also after it is unplugged", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");

	setBondOptOut("wwan0", true);
	publish("wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();

	plugged.delete("wwan0");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("switching a lost modem off ends the report", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");
	publish("wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("1 of 3 links down");

	setBondOptOut("wwan0", true);
	run(1);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a link that never carried in this stream is not remembered", async () => {
	silent.add("wwan0");
	await runningStream("wwan0", "wwan1", "wlan0");

	publish("wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a modem whose id changes while it stays in place is one link", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");

	// A second unit with the same USB serial: this one is known by its port now.
	const { serial: _shared, ...byPort } = MODEM_A;
	plugged.set("wwan0", byPort);
	publish("wwan0", "wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a modem known by its port is the same link on another port", async () => {
	const { serial: _none, ...byPort } = MODEM_A;
	const unit = { ...byPort, modemUnitTag: "unit-tag-a" };
	plugged.set("wwan0", unit);
	await runningStream("wwan0", "wwan1", "wlan0");

	// The last sweep before it is pulled reads the port, not the modem in it.
	await sweepUsb();
	plugged.delete("wwan0");
	publish("wwan1", "wlan0");
	run(8);
	expect(verdict()).toBe("1 of 3 links down");

	plugged.set("wwan3", { ...unit, idPath: usbPort("1.3") });
	await sweepUsb();
	publish("wwan3", "wwan1", "wlan0");
	run(1);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a restarted sender still knows what the stream lost, a new stream does not", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");
	publish("wwan1", "wlan0");
	run(8);

	await relaunch({ sameStream: true });
	run(3);
	expect(verdict()).toBe("1 of 3 links down");
	expect(lost()).toHaveLength(1);

	await relaunch();
	run(3);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
});

test("a sender that names no row says nothing about a lost modem", async () => {
	await runningStream("wwan0", "wwan1", "wlan0");

	// Started again without a bind map: all three send, no row says which it is.
	hasBindMap = false;
	await relaunch({ sameStream: true });
	run(10);
	expect(lost()).toBeUndefined();
	expect(broadcastHealthIfChanged().bond).toEqual({
		linkCount: 3,
		activeLinks: 3,
	});

	// The next one has its map again. By then one modem has left the list.
	hasBindMap = true;
	senderRows = senderRows.filter((row) => row.iface !== "wwan0");
	await relaunch({ sameStream: true });
	run(4);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
	run(1);
	expect(verdict()).toBe("1 of 3 links down");
	expect(lost()).toMatchObject([
		{ link_id: linkIdOf(MODEM_A), iface: "wwan0" },
	]);
});

test("a stream that loses its only modem still names it", async () => {
	await runningStream("wwan0");

	publish();
	run(8);
	expect(lost()).toMatchObject([
		{ link_id: linkIdOf(MODEM_A), iface: "wwan0" },
	]);
	expect(broadcastHealthIfChanged().bond).toEqual({
		linkCount: 1,
		activeLinks: 0,
		lostLinks: 1,
	});
});

test.each([
	["a Wi-Fi network", "wlan0"],
	["a cable", "eth0"],
])("%s the box moves away from is not missed", async (_what, iface) => {
	await runningStream("wwan0", "wwan1", iface);

	publish("wwan0", "wwan1");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();
	expect(broadcastHealthIfChanged().bond).toEqual({
		linkCount: 2,
		activeLinks: 2,
	});
});

test("a cellular dongle is missed like a modem, a tethered phone is not", async () => {
	plugged.set("eth1", DONGLE);
	plugged.set("usb0", PHONE);
	await sweepUsb();
	await runningStream("wwan0", "eth1", "usb0");

	publish("wwan0", "eth1");
	run(8);
	expect(verdict()).toBe("healthy");
	expect(lost()).toBeUndefined();

	publish("wwan0");
	run(8);
	expect(verdict()).toBe("1 of 2 links down");
	expect(lost()).toMatchObject([{ link_id: linkIdOf(DONGLE), iface: "eth1" }]);
});
