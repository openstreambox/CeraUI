/**
 * A ROAMING-MOVE MARK ON THE REAL LIST PATH.
 *
 * The real `processIfconfigOutput`, bond collectors and
 * `prepareSrtlaIpAddresses` decide what the sender would get (only the file
 * write is captured), as in the carrier-loss suite, because the rule's
 * guarantees live in the wiring: it judges the final list, after the
 * receiver's subnet selection and the carrier marks; a launch, a restoration
 * and the ingest forwarder's refresh ignore it; and a link is let go only on
 * the sender's own delivery evidence, never on transmit progress or on
 * registration alone.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";

import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { netdevPresence } from "../modules/network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	processIfconfigOutput,
	resetBondOptOut,
	resetNetifSnapshotForTest,
	setNetifDupIpSuppression,
	setQueueUpdateGwHook,
} from "../modules/network/network-interfaces.ts";
import {
	beginRoamingMoveSession,
	cancelRoamingMoveMark,
	noteRoamingDeliveryReport,
	resetRoamingMoveMarkForTest,
	roamingMoveMarkState,
	setRoamingMoveMark,
	setRoamingMoveMarkDepsForTest,
} from "../modules/network/roaming-move-mark.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	resetWifiCarrierLostForTest,
	setWifiCarrierLost,
} from "../modules/network/wifi-carrier-lost.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import {
	noteBondRowsWritten,
	resetBondRowAgesForTest,
	setBondRowClockForTest,
} from "../modules/streaming/bond-row-age.ts";
import type { SenderLinkReport } from "../modules/streaming/sender-link-report.ts";
import {
	genSrtlaBondEntries,
	genSrtlaBondEntriesForLocalIpAddress,
	setBondIdentityResolverForTest,
} from "../modules/streaming/srtla.ts";
import {
	prepareSrtlaIpAddresses,
	SURVIVOR_ROW_AGE_MS,
} from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { stopWifiUpdateLoopForTest } from "../modules/wifi/wifi-interfaces.ts";

const RADIO_A = {
	name: "wlan0",
	ip: "192.168.178.31",
	mac: "aa:bb:cc:00:00:01",
};
const RADIO_B = {
	name: "wlan1",
	ip: "192.168.179.32",
	mac: "aa:bb:cc:00:00:02",
};
const MODEM = { name: "wwan0", ip: "10.64.12.7", mac: "aa:bb:cc:00:00:03" };
const ALL = [RADIO_A, RADIO_B, MODEM];
const RECEIVER = "receiver.example";
/** On wlan0's subnet only. */
const LAN_RECEIVER = "192.168.178.40";
const SESSION = "0123456789abcdef0123456789abcdef";

function stanza(link: { name: string; ip: string; mac: string }): string {
	return [
		`${link.name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		`        inet ${link.ip}  netmask 255.255.255.0  broadcast ${link.ip.replace(/\.\d+$/, ".255")}`,
		`        ether ${link.mac}  txqueuelen 1000  (Ethernet)`,
		"        RX packets 200  bytes 20000 (20.0 KB)",
		"        TX packets 100  bytes 1000 (1.0 KB)",
	].join("\n");
}

const clock = 5_000_000;
let generation = 0;

/** The sender's report: each named link with its gate and last ACK age. */
function report(
	links: Record<string, { gate?: "open" | "pulled" | "latched"; ack?: number }>,
): void {
	noteRoamingDeliveryReport({
		mode: "enhanced",
		delivery_report: 1,
		sender_session_id: SESSION,
		snapshot_mono_ms: clock - 100,
		snapshot_clock: "monotonic",
		links: Object.entries(links).map(([name, link], conn_id) => ({
			conn_id,
			iface: name,
			ip: ALL.find((l) => l.name === name)?.ip,
			connected: true,
			timed_out: false,
			window: 8192,
			in_flight: 10,
			rtt_ms: 30,
			nak_count: 0,
			bitrate_bytes_per_sec: 100_000,
			base_score: 81,
			quality_multiplier: 1,
			incarnation: 1,
			payload_gate: link.gate ?? "open",
			...(link.ack === undefined ? {} : { last_original_ack_age_ms: link.ack }),
		})),
	} as SenderStats);
}

/** The sender's link report as the carrier rule reads it: all registered. */
const registeredEverywhere = (): SenderLinkReport => ({
	receivedAt: SURVIVOR_ROW_AGE_MS,
	links: ALL.map((link) => ({
		iface: link.name,
		linkId: mintLinkId(`ifname:${link.name}`),
		ip: link.ip,
		connected: true,
		timedOut: false,
		stallGated: false,
	})),
});

/** What `purpose` would hand the sender for `receiver`, as interface names. */
async function published(
	receiver = RECEIVER,
	purpose: "launch" | "refresh" = "refresh",
	carrierRule = true,
): Promise<string[]> {
	let written: readonly BondEntry[] = [];
	await prepareSrtlaIpAddresses(
		receiver,
		{
			isLocal: (address) => address === LAN_RECEIVER,
			localList: genSrtlaBondEntriesForLocalIpAddress,
			bondedList: genSrtlaBondEntries,
			writerSettled: () => true,
			carrierUp: () => true,
			// Every link registered with the receiver: the carrier rule's evidence.
			senderLinks: registeredEverywhere,
			now: () => SURVIVOR_ROW_AGE_MS,
			writeList: async (entries) => {
				written = entries;
				return {
					ok: true,
					changed: true,
					generation: ++generation,
					sidecarPath: "/run/test/map.json",
				} as BindMapPublication;
			},
		},
		purpose,
		{ carrierRule },
	);
	return written.map((entry) => entry.iface).sort();
}

beforeEach(() => {
	resetBondRowAgesForTest();
	resetEventEmitterForTest({
		appendEvent: () => undefined,
		log: () => undefined,
	});
	setBondIdentityResolverForTest((ifname) => ({
		identityKey: `ifname:${ifname}`,
		anchor: "ifname",
		linkId: mintLinkId(`ifname:${ifname}`),
		ifname,
		displayName: ifname,
	}));
	spyOn(netdevPresence, "ifindex").mockReturnValue(3);
	resetNetifSnapshotForTest();
	const netif = getNetworkInterfaces();
	for (const name of Object.keys(netif)) delete netif[name];
	setNetifState({});
	for (const link of ALL) setNetifDupIpSuppression(link.name, false);
	resetBondOptOut();
	resetWifiCarrierLostForTest();
	setQueueUpdateGwHook(null);
	processIfconfigOutput(ALL.map(stanza).join("\n\n"));
	// The sender has held every fixture row since time 0.
	setBondRowClockForTest(() => 0);
	noteBondRowsWritten(
		ALL.map(
			(l) =>
				({
					iface: l.name,
					ip: l.ip,
					linkId: mintLinkId(`ifname:${l.name}`),
				}) as BondEntry,
		),
	);
	setBondRowClockForTest(null);
	resetRoamingMoveMarkForTest();
	setRoamingMoveMarkDepsForTest({
		now: () => clock,
		setInterval: () => 1,
		clearInterval: () => undefined,
	});
	beginRoamingMoveSession(11);
});

afterEach(() => {
	processIfconfigOutput("");
	stopWifiUpdateLoopForTest();
	resetNetifSnapshotForTest();
	setNetifState({});
	resetBondOptOut();
	resetWifiCarrierLostForTest();
	resetRoamingMoveMarkForTest();
	setRoamingMoveMarkDepsForTest(null);
	(netdevPresence.ifindex as unknown as { mockRestore(): void }).mockRestore();
	resetEventEmitterForTest();
	setBondIdentityResolverForTest(null);
});

describe("G19: a roaming-move mark on the published bond", () => {
	test("the radio leaves the list while another link delivers", async () => {
		report({ wlan0: { ack: 50 }, wlan1: { ack: 80 }, wwan0: { ack: 900 } });
		expect(setRoamingMoveMark("wlan0", { ifindex: 3 })).toEqual({ ok: true });
		expect(await published()).toEqual(["wlan1", "wwan0"]);
		// The netif row, its toggle and the other links are untouched.
		expect(getNetworkInterfaces()[RADIO_A.name]?.enabled).toBe(true);
	});

	test("a blackholed backup that still transmits lets nothing go", async () => {
		// Both others transmit and are registered (the carrier rule's evidence),
		// none is ACKed.
		report({ wlan0: { ack: 50 }, wlan1: { ack: 4_000 }, wwan0: {} });
		setRoamingMoveMark("wlan0", { ifindex: 3 });
		expect(await published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		expect(roamingMoveMarkState("wlan0")).toEqual({
			state: "ended",
			reason: "no-survivor",
		});
	});

	test("a survivor the receiver's subnet rule filters away does not count", async () => {
		// The modem delivers, but a LAN receiver on wlan0's subnet gets wlan0 only.
		report({ wlan0: { ack: 50 }, wwan0: { ack: 50 } });
		setRoamingMoveMark("wlan0", { ifindex: 3 });
		expect(await published(LAN_RECEIVER)).toEqual(["wlan0"]);
		expect(roamingMoveMarkState("wlan0")).toMatchObject({
			reason: "no-survivor",
		});
	});

	test("a survivor the carrier rule took out does not count", async () => {
		// wlan1 lost its AP; its last ACK is still fresh, the modem's is not.
		setWifiCarrierLost(RADIO_B.name, true, 3);
		report({ wlan0: { ack: 50 }, wlan1: { ack: 50 }, wwan0: { ack: 3_000 } });
		setRoamingMoveMark("wlan0", { ifindex: 3 });
		expect(await published()).toEqual(["wlan0", "wwan0"]);
	});

	test("a launch and a restoration publish without the mark", async () => {
		report({ wlan0: { ack: 50 }, wlan1: { ack: 50 }, wwan0: { ack: 50 } });
		setRoamingMoveMark("wlan0", { ifindex: 3 });
		expect(await published(RECEIVER, "launch")).toEqual([
			"wlan0",
			"wlan1",
			"wwan0",
		]);
		// So does a refresh whose sender is not reloaded right after (ingest).
		expect(await published(RECEIVER, "refresh", false)).toEqual([
			"wlan0",
			"wlan1",
			"wwan0",
		]);
		// The session's own refresh still applies it.
		expect(await published()).toEqual(["wlan1", "wwan0"]);
	});

	test("a mark on a replaced netdev is not applied", async () => {
		report({ wlan0: { ack: 50 }, wlan1: { ack: 50 } });
		setRoamingMoveMark("wlan0", { ifindex: 9 });
		expect(await published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		expect(roamingMoveMarkState("wlan0")).toMatchObject({
			reason: "netdev-gone",
		});
	});

	test("a list whose mark ends during the write is not renamed into place", async () => {
		report({ wlan0: { ack: 50 }, wlan1: { ack: 50 }, wwan0: { ack: 50 } });
		setRoamingMoveMark("wlan0", { ifindex: 3 });
		const atRename: boolean[] = [];
		await prepareSrtlaIpAddresses(
			RECEIVER,
			{
				isLocal: () => false,
				localList: genSrtlaBondEntriesForLocalIpAddress,
				bondedList: genSrtlaBondEntries,
				writerSettled: () => true,
				carrierUp: () => true,
				senderLinks: registeredEverywhere,
				now: () => SURVIVOR_ROW_AGE_MS,
				writeList: async (entries, current) => {
					expect(entries.map((entry) => entry.iface).sort()).toEqual([
						"wlan1",
						"wwan0",
					]);
					atRename.push(current());
					// The survivors stop delivering while the list is written.
					cancelRoamingMoveMark("wlan0");
					atRename.push(
						current(),
						current.rows(entries),
						// The mark ended; the rows still sit on the netdevs they were
						// read from, so a refusal here restarts no row's age.
						current.netdevs?.(entries) === true,
					);
					return {
						ok: false,
						reason: "interface_replaced",
						changed: false,
					} as unknown as BindMapPublication;
				},
			},
			"refresh",
			{ carrierRule: true },
		);
		expect(atRename).toEqual([true, false, false, true]);
	});

	test("a link that only left the bond fails the bond check, not the netdev check", async () => {
		let optedOut = false;
		const atRename: boolean[] = [];
		await prepareSrtlaIpAddresses(
			RECEIVER,
			{
				isLocal: () => false,
				localList: genSrtlaBondEntriesForLocalIpAddress,
				bondedList: () =>
					genSrtlaBondEntries().filter(
						(entry) => !(optedOut && entry.iface === "wwan0"),
					),
				writerSettled: () => true,
				carrierUp: () => true,
				senderLinks: registeredEverywhere,
				now: () => SURVIVOR_ROW_AGE_MS,
				writeList: async (entries, current) => {
					atRename.push(current());
					// The modem's bond toggle goes off while the list is written.
					optedOut = true;
					const modem = entries.filter((entry) => entry.iface === "wwan0");
					atRename.push(
						current(),
						current.rows(modem),
						// Its socket is the one the sender has held: a refusal here
						// restarts no row's age.
						current.netdevs?.(modem) === true,
						current.netdevs?.(entries) === true,
					);
					return { ok: true, changed: false } as unknown as BindMapPublication;
				},
			},
			"refresh",
			{ carrierRule: true },
		);
		expect(atRename).toEqual([true, false, false, true, true]);
	});
});
