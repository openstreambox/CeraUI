/**
 * A RADIO THAT LOSES ITS AP STOPS CARRYING ON THE CARRIER EDGE.
 *
 * NetworkManager keeps a Wi-Fi device `activated` while its supplicant looks
 * for the network again, so the only reader of the kernel's RUNNING flag used
 * to be the 5 s netif poll, and the sender kept feeding the deaf radio until
 * then. The carrier watch marks the link, and the bond publication leaves a
 * marked link out of the sender's list unless nothing else is left.
 *
 * The suite drives the REAL `processIfconfigOutput`, the REAL bond collectors
 * and the REAL `prepareSrtlaIpAddresses` behind the watcher (only the file
 * write is captured), because the guarantees live in the wiring: the list is
 * judged for the receiver it serves (a LAN receiver's subnet subset included),
 * the operator's toggle and every gate still decide membership, the netif rows
 * are never touched, and a modem is never marked.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";

import { logger } from "../helpers/logger.ts";
import type { ManagedProcess, WatcherHandle } from "../helpers/spawn-policy.ts";
import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { netdevPresence } from "../modules/network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	onNetworkInterfaceSourcesChange,
	processIfconfigOutput,
	resetBondOptOut,
	resetNetifSnapshotForTest,
	setBondOptOut,
	setNetifDupIpSuppression,
	setQueueUpdateGwHook,
} from "../modules/network/network-interfaces.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	resetWifiCarrierLostForTest,
	setWifiCarrierDown,
	setWifiCarrierLost,
	wifiCarrierLostMark,
	wifiCarrierReadmissions,
} from "../modules/network/wifi-carrier-lost.ts";
import {
	CARRIER_LOSS_HOLD_MS,
	READMIT_SETTLE_MS,
	WifiCarrierWatch,
} from "../modules/network/wifi-carrier-watch.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import {
	noteBondRowsWritten,
	resetBondRowAgesForTest,
	setBondRowClockForTest,
} from "../modules/streaming/bond-row-age.ts";
import {
	noteSenderLinkReport,
	resetSenderLinkReport,
	SENDER_LINK_REPORT_FRESH_MS,
	type SenderLinkReport,
	type SenderLinkState,
} from "../modules/streaming/sender-link-report.ts";
import {
	genSrtlaBondEntries,
	genSrtlaBondEntriesForLocalIpAddress,
	setBondIdentityResolverForTest,
} from "../modules/streaming/srtla.ts";
import {
	BACKUP_SHORTFALLS,
	prepareSrtlaIpAddresses,
	REPORT_AFTER_LISTING_MS,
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
const LAN_RECEIVER = "192.168.178.40";

function stanza(link: { name: string; ip: string; mac: string }): string {
	return [
		`${link.name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		`        inet ${link.ip}  netmask 255.255.255.0  broadcast ${link.ip.replace(/\.\d+$/, ".255")}`,
		`        ether ${link.mac}  txqueuelen 1000  (Ethernet)`,
		"        RX packets 200  bytes 20000 (20.0 KB)",
		"        TX packets 100  bytes 1000 (1.0 KB)",
	].join("\n");
}

const LINE_TAIL =
	"mtu 1500 qdisc noqueue state %S mode DORMANT group default \\    link/ether aa:bb:cc:00:00:01 brd ff:ff:ff:ff:ff:ff";

function linkLine(ifname: string, carrier: boolean): string {
	return carrier
		? `3: ${ifname}: <BROADCAST,MULTICAST,UP,LOWER_UP> ${LINE_TAIL.replace("%S", "UP")}`
		: `3: ${ifname}: <NO-CARRIER,BROADCAST,MULTICAST,UP> ${LINE_TAIL.replace("%S", "DORMANT")}`;
}

/**
 * A box whose kernel carrier the test sets, with fake timers. The netif rows
 * stay as the last poll left them (all RUNNING), which is the window this
 * change is about: the poll has not seen the carrier loss yet.
 */
function bench() {
	const carrier = new Map(ALL.map((link) => [link.name, true]));
	let clock = 0;
	const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
	const noChild = (): WatcherHandle => {
		const proc: ManagedProcess = {
			stdout: new ReadableStream<Uint8Array>(),
			stderr: null,
			exited: new Promise<number>(() => undefined),
			exitCode: null,
			signalCode: null,
			kill: () => undefined,
		};
		return { proc, abort: () => undefined };
	};
	const watch = new WifiCarrierWatch({
		spawn: noChild,
		isWifiStation: (ifname) => ifname.startsWith("wl"),
		isOperational: (ifname) => carrier.get(ifname) === true,
		setLost: setWifiCarrierLost,
		setDown: setWifiCarrierDown,
		now: () => clock,
		setTimeout: (fn, ms) => {
			timers.push({ at: clock + ms, fn, live: true });
			return timers.length - 1;
		},
		clearTimeout: (timer) => {
			const entry = timers[timer as number];
			if (entry) entry.live = false;
		},
	});
	const advance = (ms: number) => {
		const until = clock + ms;
		for (;;) {
			const due = timers
				.filter((t) => t.live && t.at <= until)
				.sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			due.live = false;
			clock = due.at;
			due.fn();
		}
		clock = until;
	};
	/** The kernel changes a link's carrier and the monitor prints the edge. */
	const setCarrier = (ifname: string, up: boolean) => {
		carrier.set(ifname, up);
		watch.handleLine(linkLine(ifname, up));
	};
	/** The links the sender reports registered (all, unless a test says). */
	const registered = new Set(ALL.map((link) => link.name));
	/** What a live refresh would hand the sender for `receiver`. */
	const published = async (
		receiver = RECEIVER,
		purpose: "launch" | "refresh" = "refresh",
	): Promise<string[]> => {
		let written: readonly BondEntry[] = [];
		await prepareSrtlaIpAddresses(
			receiver,
			{
				isLocal: (address) => address === LAN_RECEIVER,
				localList: genSrtlaBondEntriesForLocalIpAddress,
				bondedList: genSrtlaBondEntries,
				writerSettled: () => true,
				carrierUp: () => true,
				// A report received just now; no link in it has carried anything.
				senderLinks: () => ({
					receivedAt: clock + SURVIVOR_ROW_AGE_MS,
					links: ALL.map((link) => ({
						iface: link.name,
						linkId: mintLinkId(`ifname:${link.name}`),
						ip: link.ip,
						connected: registered.has(link.name),
						timedOut: false,
						stallGated: false,
					})),
				}),
				// Every row has been held for as long as a backup's must be.
				now: () => clock + SURVIVOR_ROW_AGE_MS,
				writeList: async (entries) => {
					written = entries;
					return { ok: true, changed: true } as unknown as BindMapPublication;
				},
			},
			purpose,
			{ carrierRule: true },
		);
		return written.map((entry) => entry.iface).sort();
	};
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
	watch.start();
	for (const link of ALL) watch.handleLine(linkLine(link.name, true));
	return { watch, advance, setCarrier, published, registered };
}

beforeEach(() => {
	resetBondRowAgesForTest();
	resetSenderLinkReport();
	// The fixture's interface events go nowhere: no store, no log, no timers left.
	resetEventEmitterForTest({
		appendEvent: () => undefined,
		log: () => undefined,
	});
	// Fixture links resolve by name and register nothing in the identity registry.
	setBondIdentityResolverForTest((ifname) => ({
		identityKey: `ifname:${ifname}`,
		anchor: "ifname",
		linkId: mintLinkId(`ifname:${ifname}`),
		ifname,
		displayName: ifname,
	}));
	// Every fixture netdev answers with the ifindex its monitor lines carry.
	spyOn(netdevPresence, "ifindex").mockReturnValue(3);
	resetNetifSnapshotForTest();
	const netif = getNetworkInterfaces();
	for (const name of Object.keys(netif)) delete netif[name];
	setNetifState({});
	for (const link of ALL) setNetifDupIpSuppression(link.name, false);
	resetBondOptOut();
	resetWifiCarrierLostForTest();
	setQueueUpdateGwHook(null);
});

afterEach(() => {
	// Leave no fixture rows, Wi-Fi devices, snapshot or delayed discovery behind.
	processIfconfigOutput("");
	stopWifiUpdateLoopForTest();
	resetNetifSnapshotForTest();
	setNetifState({});
	resetBondOptOut();
	resetWifiCarrierLostForTest();
	(netdevPresence.ifindex as unknown as { mockRestore(): void }).mockRestore();
	resetEventEmitterForTest();
	setBondIdentityResolverForTest(null);
	resetSenderLinkReport();
	resetBondRowAgesForTest();
});

describe("Wi-Fi carrier loss and the published bond", () => {
	test("a radio whose carrier stays down stops carrying after the hold", async () => {
		const b = bench();
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		b.advance(1);
		expect(await b.published()).toEqual(["wlan1", "wwan0"]);
		// The netif row, its toggle state and the modem are untouched.
		expect(getNetworkInterfaces()[RADIO_A.name]?.enabled).toBe(true);
		expect(getNetworkInterfaces()[MODEM.name]?.enabled).toBe(true);
		b.watch.stop();
	});

	test("the radio carries again once its carrier is back and settled", async () => {
		const b = bench();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(await b.published()).toEqual(["wlan1", "wwan0"]);
		b.advance(1_500);
		b.setCarrier(RADIO_A.name, true);
		b.advance(READMIT_SETTLE_MS - 1);
		expect(await b.published()).toEqual(["wlan1", "wwan0"]);
		b.advance(1);
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		b.watch.stop();
	});

	test("a LAN receiver's subnet subset keeps its only link", async () => {
		// The receiver shares wlan0's subnet; the modem and wlan1 do not.
		const b = bench();
		expect(await b.published(LAN_RECEIVER)).toEqual(["wlan0"]);
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(wifiCarrierLostMark(RADIO_A.name)).toBeDefined();
		// The modem elsewhere is no survivor for this receiver: nothing is emptied.
		expect(await b.published(LAN_RECEIVER)).toEqual(["wlan0"]);
		b.watch.stop();
	});

	test("both radios losing one AP stay in a bond with nothing else", async () => {
		setBondOptOut(MODEM.name, true);
		const b = bench();
		expect(await b.published()).toEqual(["wlan0", "wlan1"]);
		b.setCarrier(RADIO_A.name, false);
		b.setCarrier(RADIO_B.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(await b.published()).toEqual(["wlan0", "wlan1"]);
		// wlan1 finds the other AP; wlan0 stays down and stops carrying then.
		b.setCarrier(RADIO_B.name, true);
		b.advance(READMIT_SETTLE_MS);
		expect(await b.published()).toEqual(["wlan1"]);
		b.watch.stop();
	});

	test("a radio toggled out is no survivor for a radio without carrier", async () => {
		setBondOptOut(MODEM.name, true);
		setBondOptOut(RADIO_B.name, true);
		const b = bench();
		expect(await b.published()).toEqual(["wlan0"]);
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		b.setCarrier(RADIO_B.name, false);
		b.advance(1_000);
		b.setCarrier(RADIO_B.name, true);
		b.advance(READMIT_SETTLE_MS);
		// wlan1 is back but out of the bond: wlan0 stays, the list never empties.
		expect(await b.published()).toEqual(["wlan0"]);
		b.watch.stop();
	});

	test("a roam-length gap leaves the bond as it was", async () => {
		const b = bench();
		b.setCarrier(RADIO_B.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS - 100);
		b.setCarrier(RADIO_B.name, true);
		b.advance(10_000);
		expect(wifiCarrierLostMark(RADIO_B.name)).toBeUndefined();
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		b.watch.stop();
	});

	test("a modem losing its carrier is never marked", async () => {
		const b = bench();
		b.setCarrier(MODEM.name, false);
		b.advance(10_000);
		expect(wifiCarrierLostMark(MODEM.name)).toBeUndefined();
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		b.watch.stop();
	});

	test("stopping the watch clears its marks", async () => {
		const b = bench();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(await b.published()).toEqual(["wlan1", "wwan0"]);
		b.watch.stop();
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
	});

	test("a mark change drives the live refresh", async () => {
		const b = bench();
		let refreshes = 0;
		const unsubscribe = onNetworkInterfaceSourcesChange(() => {
			refreshes++;
		});
		try {
			b.setCarrier(RADIO_A.name, false);
			b.advance(CARRIER_LOSS_HOLD_MS);
			expect(refreshes).toBe(1);
			b.setCarrier(RADIO_A.name, true);
			b.advance(READMIT_SETTLE_MS);
			expect(refreshes).toBe(2);
		} finally {
			unsubscribe();
			b.watch.stop();
		}
	});

	test("a launch ignores marks, so nothing is stranded outside a sender", async () => {
		const b = bench();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(await b.published(RECEIVER, "launch")).toEqual([
			"wlan0",
			"wlan1",
			"wwan0",
		]);
		b.watch.stop();
	});

	test("a staggered loss of both radios does not cycle the first one", async () => {
		setBondOptOut(MODEM.name, true);
		const b = bench();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS - 300);
		b.setCarrier(RADIO_B.name, false);
		b.advance(300);
		// wlan0 is marked while wlan1 is still inside its hold: no survivor.
		expect(await b.published()).toEqual(["wlan0", "wlan1"]);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(await b.published()).toEqual(["wlan0", "wlan1"]);
		b.watch.stop();
	});

	test("a mark on a netdev the name no longer holds is ignored", async () => {
		const b = bench();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(await b.published()).toEqual(["wlan1", "wwan0"]);
		// Another netdev took the name before its monitor line arrived.
		(
			netdevPresence.ifindex as unknown as { mockReturnValue(v: number): void }
		).mockReturnValue(12);
		expect(await b.published()).toEqual(["wlan0", "wlan1", "wwan0"]);
		b.watch.stop();
	});
});

describe("Wi-Fi carrier loss: survivors that come and go", () => {
	test("a survivor back inside its own hold lets the marked radio go", async () => {
		setBondOptOut(MODEM.name, true);
		const b = bench();
		let refreshes = 0;
		const unsubscribe = onNetworkInterfaceSourcesChange(() => {
			refreshes++;
		});
		try {
			b.setCarrier(RADIO_A.name, false);
			b.advance(CARRIER_LOSS_HOLD_MS - 300);
			// wlan1 starts a short roam just before wlan0 is marked.
			b.setCarrier(RADIO_B.name, false);
			b.advance(300);
			expect(await b.published()).toEqual(["wlan0", "wlan1"]);
			const before = refreshes;
			b.setCarrier(RADIO_B.name, true);
			// Its return republishes, and the marked radio is left out.
			expect(refreshes).toBe(before + 1);
			expect(await b.published()).toEqual(["wlan1"]);
		} finally {
			unsubscribe();
			b.watch.stop();
		}
	});

	test("both radios on an AP that leaves: the second one's early mark brings the first back", async () => {
		setBondOptOut(MODEM.name, true);
		const b = bench();
		// wlan0 is deauthenticated first and marked at once.
		b.setCarrier(RADIO_A.name, false);
		b.watch.noteSupplicantState(RADIO_A.name, "disconnected");
		b.watch.noteSupplicantDisconnectReason(RADIO_A.name, 3);
		expect(await b.published()).toEqual(["wlan1"]);
		// wlan1's own deauthentication lands a little later.
		b.setCarrier(RADIO_B.name, false);
		b.watch.noteSupplicantState(RADIO_B.name, "disconnected");
		b.watch.noteSupplicantDisconnectReason(RADIO_B.name, 3);
		expect(await b.published()).toEqual(["wlan0", "wlan1"]);
		b.watch.stop();
	});

	test("a mark that clears counts a readmission, so the live sender reloads", async () => {
		const b = bench();
		const before = wifiCarrierReadmissions();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		expect(wifiCarrierReadmissions()).toBe(before);
		b.setCarrier(RADIO_A.name, true);
		b.advance(READMIT_SETTLE_MS);
		expect(wifiCarrierReadmissions()).toBe(before + 1);
		// A carrier back within the hold clears no mark and counts nothing.
		b.setCarrier(RADIO_B.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS - 1);
		b.setCarrier(RADIO_B.name, true);
		b.advance(READMIT_SETTLE_MS);
		expect(wifiCarrierReadmissions()).toBe(before + 1);
		// A marked radio unplugged, or the watch stopping, is no readmission.
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		b.watch.handleLine(
			`Deleted 3: ${RADIO_A.name}: <BROADCAST,MULTICAST> mtu 1500 qdisc noqueue state DOWN mode DEFAULT group default`,
		);
		b.setCarrier(RADIO_B.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS);
		b.watch.stop();
		expect(wifiCarrierReadmissions()).toBe(before + 1);
	});

	test("another netdev under a down radio's name counts as a survivor", async () => {
		setBondOptOut(MODEM.name, true);
		const b = bench();
		b.setCarrier(RADIO_A.name, false);
		b.advance(CARRIER_LOSS_HOLD_MS - 300);
		b.setCarrier(RADIO_B.name, false);
		b.advance(300);
		expect(await b.published()).toEqual(["wlan0", "wlan1"]);
		// wlan1's name now belongs to another netdev, whose down line has not come.
		(
			netdevPresence.ifindex as unknown as {
				mockImplementation(fn: (name: string) => number): void;
			}
		).mockImplementation((name) => (name === RADIO_B.name ? 12 : 3));
		expect(await b.published()).toEqual(["wlan1"]);
		b.watch.stop();
	});
});

describe("the carrier rule at publication", () => {
	const entry = (iface: string, parentIface?: string, ip = "192.0.2.1") =>
		({
			iface,
			ip,
			...(parentIface ? { parentIface } : {}),
		}) as unknown as BondEntry;
	/** A sender link as an idle spare reports: registered, nothing carried. */
	const linkOf = (
		row: BondEntry,
		over: Partial<SenderLinkState> = {},
	): SenderLinkState => ({
		iface: row.iface,
		linkId: row.linkId,
		ip: row.ip,
		connected: true,
		timedOut: false,
		stallGated: false,
		...over,
	});
	const AT = SURVIVOR_ROW_AGE_MS;
	const reportOf = (
		links: readonly SenderLinkState[],
		receivedAt = AT,
	): SenderLinkReport => ({ receivedAt, links });
	type Options = {
		readonly down?: readonly string[];
		/** `null`: the sender has sent none. Default: every entry registered. */
		readonly report?: SenderLinkReport | null;
		readonly now?: number;
		/** What the sender has held since time 0 (default: every entry). */
		readonly held?: readonly BondEntry[];
		/** Links whose kernel carrier flag reads down. */
		readonly unplugged?: readonly string[];
	};
	const publish = async (
		entries: BondEntry[],
		lost: readonly string[] | ((ifname: string) => boolean),
		options: Options = {},
	) => {
		const down = options.down ?? (typeof lost === "function" ? [] : lost);
		let written: readonly BondEntry[] = [];
		resetBondRowAgesForTest();
		setBondRowClockForTest(() => 0);
		noteBondRowsWritten([...(options.held ?? entries)]);
		setBondRowClockForTest(null);
		const report =
			options.report === undefined
				? reportOf(entries.map((row) => linkOf(row)))
				: (options.report ?? undefined);
		await prepareSrtlaIpAddresses(
			RECEIVER,
			{
				isLocal: () => false,
				localList: () => [],
				bondedList: () => entries,
				now: () => options.now ?? AT,
				writeList: async (list) => {
					written = list;
					return { ok: true, changed: true } as unknown as BindMapPublication;
				},
				carrierLost:
					typeof lost === "function" ? lost : (ifname) => lost.includes(ifname),
				carrierDown: (ifname) => down.includes(ifname),
				carrierUp: (ifname) => !(options.unplugged ?? []).includes(ifname),
				writerSettled: () => true,
				senderLinks: () => report,
			},
			"refresh",
			{ carrierRule: true },
		);
		return written.map((e) => e.iface);
	};
	const RADIO = entry("wlan0");
	const SPARE = entry("wlan1", undefined, "192.0.2.2");
	/** The logger's calls as (message, fields), which its own type hides. */
	const lines = (info: { readonly mock: { readonly calls: unknown } }) =>
		info.mock.calls as unknown as [
			string,
			(
				| {
						ifname?: string;
						missing?: string;
						ifnames: string[];
						links: { ifname: string; family: number; missing?: string }[];
				  }
				| undefined
			),
		][];

	test("a CLAT translator row alone is no survivor", async () => {
		expect(
			await publish([entry("wlan0"), entry("clat0", "wwan0")], ["wlan0"]),
		).toEqual(["wlan0", "clat0"]);
		expect(
			await publish(
				[entry("wlan0"), entry("clat0", "wwan0"), entry("eth0")],
				["wlan0"],
			),
		).toEqual(["clat0", "eth0"]);
	});

	test("a link whose carrier is down is no survivor before its mark", async () => {
		expect(
			await publish([entry("wlan0"), entry("wlan1")], ["wlan0"], {
				down: ["wlan0", "wlan1"],
			}),
		).toEqual(["wlan0", "wlan1"]);
		expect(
			await publish([entry("wlan0"), entry("wlan1")], ["wlan0"], {
				down: ["wlan0"],
			}),
		).toEqual(["wlan1"]);
	});

	test("a survivor must reach the receiver's address family", async () => {
		// IPv6 Wi-Fi with an IPv4-only Ethernet beside it: Ethernet is no backup.
		expect(
			await publish(
				[entry("wlan0", undefined, "2001:db8::31"), entry("eth0")],
				["wlan0"],
			),
		).toEqual(["wlan0", "eth0"]);
		// Another registered IPv6 link lets the marked radio go.
		expect(
			await publish(
				[
					entry("wlan0", undefined, "2001:db8::31"),
					entry("wlan1", undefined, "2001:db8::32"),
					entry("eth0"),
				],
				["wlan0"],
			),
		).toEqual(["wlan1", "eth0"]);
	});

	test("a spare whose cable was pulled since the last interface poll is no survivor", async () => {
		// Ethernet is still listed and the sender still reads it registered:
		// only the kernel's carrier flag says the cable is out.
		const eth = entry("eth0", undefined, "192.0.2.3");
		expect(
			await publish([RADIO, eth], ["wlan0"], { unplugged: ["eth0"] }),
		).toEqual(["wlan0", "eth0"]);
		expect(await publish([RADIO, eth], ["wlan0"])).toEqual(["eth0"]);
	});

	test("links are asked for their carrier only when a radio is marked, and a marked radio is not asked", async () => {
		const asked: string[] = [];
		const run = async (lost: readonly string[]) => {
			asked.length = 0;
			resetBondRowAgesForTest();
			setBondRowClockForTest(() => 0);
			noteBondRowsWritten([RADIO, SPARE]);
			setBondRowClockForTest(null);
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [RADIO, SPARE],
					now: () => AT,
					writeList: async () =>
						({ ok: true, changed: true }) as unknown as BindMapPublication,
					carrierLost: (ifname) => lost.includes(ifname),
					carrierDown: () => false,
					carrierUp: (ifname) => {
						asked.push(ifname);
						return true;
					},
					writerSettled: () => true,
					senderLinks: () => reportOf([linkOf(RADIO), linkOf(SPARE)]),
				},
				"refresh",
				{ carrierRule: true },
			);
			return [...asked];
		};
		expect(await run([])).toEqual([]);
		expect(await run(["wlan0"])).toEqual(["wlan1"]);
	});

	test("a registered spare that carries no media lets the marked radio go", async () => {
		// The report says nothing about traffic: registration is the evidence.
		expect(await publish([RADIO, SPARE], ["wlan0"])).toEqual(["wlan1"]);
	});

	test.each([
		["still registering", { connected: false }],
		["timed out", { timedOut: true }],
		["held out by the stall latch", { stallGated: true }],
		["without a reported stall flag", { stallGated: undefined }],
		["whose payload gate is latched", { payloadGate: "latched" }],
		["whose payload gate is pulled", { payloadGate: "pulled" }],
	] as const)("a spare %s is no survivor", async (_what, state) => {
		expect(
			await publish([RADIO, SPARE], ["wlan0"], {
				report: reportOf([linkOf(RADIO), linkOf(SPARE, state)]),
			}),
		).toEqual(["wlan0", "wlan1"]);
	});

	test("a spare whose payload gate is open counts, and so does one from a sender without that gate", async () => {
		for (const payloadGate of ["open", undefined] as const)
			expect(
				await publish([RADIO, SPARE], ["wlan0"], {
					report: reportOf([linkOf(RADIO), linkOf(SPARE, { payloadGate })]),
				}),
			).toEqual(["wlan1"]);
	});

	test("without a sender report nothing is known and the radio stays", async () => {
		expect(await publish([RADIO, SPARE], ["wlan0"], { report: null })).toEqual([
			"wlan0",
			"wlan1",
		]);
	});

	test("a report older than its freshness bound keeps the radio, however good it looked", async () => {
		const registered = [linkOf(RADIO), linkOf(SPARE)];
		const now = 60_000;
		expect(
			await publish([RADIO, SPARE], ["wlan0"], {
				now,
				report: reportOf(registered, now - SENDER_LINK_REPORT_FRESH_MS),
			}),
		).toEqual(["wlan1"]);
		expect(
			await publish([RADIO, SPARE], ["wlan0"], {
				now,
				report: reportOf(registered, now - SENDER_LINK_REPORT_FRESH_MS - 1),
			}),
		).toEqual(["wlan0", "wlan1"]);
	});

	test("a spare the report does not list is no survivor", async () => {
		expect(
			await publish([RADIO, SPARE], ["wlan0"], {
				report: reportOf([linkOf(RADIO)]),
			}),
		).toEqual(["wlan0", "wlan1"]);
	});

	test("the stated limit: a spare whose path died reads registered until the sender times it out", async () => {
		// The sender heard the spare within its connection timeout, so the
		// report cannot tell it from a live one: the radio goes.
		expect(
			await publish([RADIO, SPARE], ["wlan0"], {
				report: reportOf([linkOf(RADIO), linkOf(SPARE, { timedOut: false })]),
			}),
		).toEqual(["wlan1"]);
		// Once the sender has timed it out, it stops counting.
		expect(
			await publish([RADIO, SPARE], ["wlan0"], {
				report: reportOf([linkOf(RADIO), linkOf(SPARE, { timedOut: true })]),
			}),
		).toEqual(["wlan0", "wlan1"]);
	});

	test("evidence is per address: a dual-stack spare vouches only for the family the sender has registered", async () => {
		const radio6 = entry("wlan0", undefined, "2001:db8::31");
		const spare4 = entry("wlan1", undefined, "192.0.2.2");
		const spare6 = entry("wlan1", undefined, "2001:db8::32");
		// wlan1's IPv4 link is registered, its IPv6 link is not.
		expect(
			await publish([radio6, spare4, spare6], ["wlan0"], {
				report: reportOf([
					linkOf(radio6),
					linkOf(spare4),
					linkOf(spare6, { connected: false }),
				]),
			}),
		).toEqual(["wlan0", "wlan1", "wlan1"]);
		expect(
			await publish([radio6, spare4, spare6], ["wlan0"], {
				report: reportOf([
					linkOf(radio6),
					linkOf(spare4, { connected: false }),
					linkOf(spare6),
				]),
			}),
		).toEqual(["wlan1", "wlan1"]);
	});

	test("evidence is per address: a marked dual-stack radio leaves only the family that has a survivor", async () => {
		const radio4 = entry("wlan0");
		const radio6 = entry("wlan0", undefined, "2001:db8::31");
		const spare4 = entry("eth0", undefined, "192.0.2.2");
		expect((await publish([radio4, radio6, spare4], ["wlan0"])).join(" ")).toBe(
			"wlan0 eth0",
		);
	});

	test("a survivor under a new address counts once the sender has that address registered", async () => {
		resetBondRowAgesForTest();
		const eth = entry("eth0", undefined, "192.0.2.2");
		const ethMoved = entry("eth0", undefined, "192.0.2.77");
		const moved = [RADIO, ethMoved];
		let written: readonly BondEntry[] = [RADIO, eth];
		// The writer stamps what it wrote when the write settles.
		const settle = (at: number) => {
			setBondRowClockForTest(() => at);
			noteBondRowsWritten(written);
			setBondRowClockForTest(null);
		};
		const refresh = async (at: number, report: SenderLinkReport) => {
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => moved,
					writeList: async (rows) => {
						written = rows;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					writerSettled: () => true,
					carrierUp: () => true,
					senderLinks: () => report,
					now: () => at,
				},
				"refresh",
				{ carrierRule: true },
			);
			return written.map((e) => e.iface);
		};
		settle(0);
		// eth0 gets a new lease at 20 s; the sender still reports its old socket.
		const old = (at: number) => reportOf([linkOf(RADIO), linkOf(eth)], at);
		expect(await refresh(20_000, old(20_000))).toEqual(["wlan0", "eth0"]);
		// The write is slow and settles 8 s later.
		settle(28_000);
		// Held long enough, but the last report is still about the old address.
		expect(
			await refresh(28_000 + SURVIVOR_ROW_AGE_MS, old(28_000 + AT)),
		).toEqual(["wlan0", "eth0"]);
		// The new address registered, but its row is not held long enough yet.
		const fresh = (at: number) =>
			reportOf([linkOf(RADIO), linkOf(ethMoved)], at);
		expect(await refresh(28_100, fresh(28_100))).toEqual(["wlan0", "eth0"]);
		expect(
			await refresh(28_000 + SURVIVOR_ROW_AGE_MS, fresh(28_000 + AT)),
		).toEqual(["eth0"]);
	});

	test("a spare that just rejoined counts once its row has been listed for 2.5 s", async () => {
		expect(SURVIVOR_ROW_AGE_MS).toBe(2_500);
		const rejoined = async (age: number) => {
			let written: readonly BondEntry[] = [];
			resetBondRowAgesForTest();
			// wlan0 has been listed all along; wlan1 came back at 10 s.
			setBondRowClockForTest(() => 0);
			noteBondRowsWritten([RADIO]);
			setBondRowClockForTest(() => 10_000);
			noteBondRowsWritten([RADIO, SPARE]);
			setBondRowClockForTest(null);
			const now = 10_000 + age;
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [RADIO, SPARE],
					writeList: async (rows) => {
						written = rows;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					writerSettled: () => true,
					carrierUp: () => true,
					// Its new socket is registered in a report received just now.
					senderLinks: () => reportOf([linkOf(RADIO), linkOf(SPARE)], now),
					now: () => now,
				},
				"refresh",
				{ carrierRule: true },
			);
			return written.map((e) => e.iface);
		};
		expect(await rejoined(SURVIVOR_ROW_AGE_MS - 1)).toEqual(["wlan0", "wlan1"]);
		expect(await rejoined(SURVIVOR_ROW_AGE_MS)).toEqual(["wlan1"]);
	});

	test("a report from before the sender applied the listing does not vouch for the row", async () => {
		expect(REPORT_AFTER_LISTING_MS).toBe(1_000);
		// wlan1 left the list and came back under the same address at 10 s. Its
		// row is old enough at 12.5 s; what differs is when the last report came.
		const relisted = async (receivedAfterListing: number) => {
			let written: readonly BondEntry[] = [];
			resetBondRowAgesForTest();
			setBondRowClockForTest(() => 0);
			noteBondRowsWritten([RADIO]);
			setBondRowClockForTest(() => 10_000);
			noteBondRowsWritten([RADIO, SPARE]);
			setBondRowClockForTest(null);
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [RADIO, SPARE],
					writeList: async (rows) => {
						written = rows;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					carrierUp: () => true,
					writerSettled: () => true,
					// Still fresh, and it shows the address registered: on the socket
					// the link had before it left, if it was sampled before the reload.
					senderLinks: () =>
						reportOf(
							[linkOf(RADIO), linkOf(SPARE)],
							10_000 + receivedAfterListing,
						),
					now: () => 10_000 + SURVIVOR_ROW_AGE_MS,
				},
				"refresh",
				{ carrierRule: true },
			);
			return written.map((e) => e.iface);
		};
		// The push the sender sampled before the reload, delivered 10 ms after it.
		expect(await relisted(10)).toEqual(["wlan0", "wlan1"]);
		expect(await relisted(REPORT_AFTER_LISTING_MS - 1)).toEqual([
			"wlan0",
			"wlan1",
		]);
		expect(await relisted(REPORT_AFTER_LISTING_MS)).toEqual(["wlan1"]);
	});

	test("another device under a spare's interface and address is a new row, and the old device's report says nothing about it", async () => {
		const device = (linkId: string) =>
			({ ...SPARE, linkId }) as unknown as BondEntry;
		const [before, after] = [device("link-a"), device("link-b")];
		// `after` took over wlan1 and its address at 10 s, never leaving the list.
		const replaced = async (now: number, report: SenderLinkReport) => {
			let written: readonly BondEntry[] = [];
			resetBondRowAgesForTest();
			setBondRowClockForTest(() => 0);
			noteBondRowsWritten([RADIO, before]);
			setBondRowClockForTest(() => 10_000);
			noteBondRowsWritten([RADIO, after]);
			setBondRowClockForTest(null);
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [RADIO, after],
					writeList: async (rows) => {
						written = rows;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					carrierUp: () => true,
					writerSettled: () => true,
					senderLinks: () => report,
					now: () => now,
				},
				"refresh",
				{ carrierRule: true },
			);
			return written.map((e) => e.iface);
		};
		const from = (row: BondEntry, receivedAt: number) =>
			reportOf([linkOf(RADIO), linkOf(row)], receivedAt);
		// Its row age starts when it took over, not when the name was first listed.
		const young = 10_000 + SURVIVOR_ROW_AGE_MS - 1;
		expect(await replaced(young, from(after, young))).toEqual([
			"wlan0",
			"wlan1",
		]);
		expect(await replaced(young + 1, from(after, young + 1))).toEqual([
			"wlan1",
		]);
		// A report that still names the device before it, however fresh and
		// however long after the listing, does not vouch for it.
		expect(await replaced(60_000, from(before, 60_000))).toEqual([
			"wlan0",
			"wlan1",
		]);
		expect(await replaced(60_000, from(after, 60_000))).toEqual(["wlan1"]);
	});

	test("a spare whose row the sender is not known to hold is no survivor", async () => {
		expect(await publish([RADIO, SPARE], ["wlan0"], { held: [RADIO] })).toEqual(
			["wlan0", "wlan1"],
		);
	});

	test("the rule never takes the last link out", async () => {
		// The only link, registered and marked: it stays.
		expect(await publish([RADIO], ["wlan0"])).toEqual(["wlan0"]);
		// Two marked radios, both still registered: neither is the other's backup.
		expect(
			await publish([RADIO, SPARE], ["wlan0", "wlan1"], { down: [] }),
		).toEqual(["wlan0", "wlan1"]);
		// Whatever is marked, a non-empty list never comes out empty.
		const links = [RADIO, SPARE, entry("eth0", undefined, "192.0.2.3")];
		for (let mask = 0; mask < 1 << links.length; mask++) {
			const lost = links
				.filter((_link, i) => (mask >> i) & 1)
				.map((link) => link.iface);
			const out = await publish(links, lost);
			expect(out.length).toBeGreaterThan(0);
			// What stays out is marked, and a survivor that is not marked remains.
			for (const link of links)
				if (!lost.includes(link.iface)) expect(out).toContain(link.iface);
		}
	});

	test("one log line names what each other link was missing when a radio is kept", async () => {
		const info = spyOn(logger, "info").mockImplementation(() => logger);
		try {
			const eth6 = entry("eth0", undefined, "2001:db8::3");
			const clat = entry("clat0", "wwan0", "192.0.2.4");
			const usb = entry("usb0", undefined, "192.0.2.5");
			const fresh = entry("eth1", undefined, "192.0.2.6");
			const held = [RADIO, SPARE, eth6, clat, usb];
			expect(
				await publish([RADIO, SPARE, eth6, clat, usb, fresh], ["wlan0"], {
					down: ["wlan0", "usb0"],
					held,
					report: reportOf([
						linkOf(RADIO),
						linkOf(SPARE, { stallGated: true }),
						linkOf(eth6),
						linkOf(clat),
						linkOf(usb),
						linkOf(fresh),
					]),
				}),
			).toEqual(["wlan0", "wlan1", "eth0", "clat0", "usb0", "eth1"]);
			const kept = lines(info).filter(
				([message]) =>
					message === "Wi-Fi links without carrier kept: no backup link",
			);
			expect(kept).toHaveLength(1);
			expect(kept[0]?.[1]).toEqual({
				ifname: "wlan0",
				// The other link that got furthest through the checks.
				missing: "stall-gated",
				ifnames: ["wlan0"],
				// The IPv6 Ethernet is another family: it is not a candidate at all.
				links: [
					{ ifname: "wlan0", family: 4, missing: "carrier-lost" },
					{ ifname: "wlan1", family: 4, missing: "stall-gated" },
					{ ifname: "clat0", family: 4, missing: "translator-row" },
					{ ifname: "usb0", family: 4, missing: "carrier-down" },
					{ ifname: "eth1", family: 4, missing: "row-age" },
				],
			});
			// The line's own fields are about the first kept link and its family:
			// a kept IPv6 radio's spare does not explain the IPv4 radio.
			info.mockClear();
			const radio6 = entry("wlan2", undefined, "2001:db8::1");
			const spare6 = entry("wlan3", undefined, "2001:db8::2");
			await publish([RADIO, radio6, spare6], ["wlan0", "wlan2"], {
				report: reportOf([
					linkOf(RADIO),
					linkOf(radio6),
					linkOf(spare6, { stallGated: true }),
				]),
			});
			expect(lines(info).at(-1)?.[1]).toMatchObject({
				ifname: "wlan0",
				missing: "no-other-link",
				ifnames: ["wlan0", "wlan2"],
			});
			// A radio that is the only link of its family has no other link to name.
			info.mockClear();
			expect(await publish([RADIO, eth6], ["wlan0"])).toEqual([
				"wlan0",
				"eth0",
			]);
			expect(lines(info).at(-1)?.[1]).toEqual({
				ifname: "wlan0",
				missing: "no-other-link",
				ifnames: ["wlan0"],
				links: [{ ifname: "wlan0", family: 4, missing: "carrier-lost" }],
			});
			info.mockClear();
			// The sender's side of it, one answer each.
			const missing = async (report: SenderLinkReport | null, now = AT) => {
				info.mockClear();
				await publish([RADIO, SPARE], ["wlan0"], { report, now });
				return lines(info)
					.at(-1)?.[1]
					?.links.find((link) => link.ifname === "wlan1")?.missing;
			};
			expect(await missing(null)).toBe("no-sender-report");
			expect(await missing(reportOf([linkOf(SPARE)], 0), AT + 1)).toBe(
				"stale-sender-report",
			);
			expect(await missing(reportOf([linkOf(RADIO)]))).toBe(
				"not-in-sender-report",
			);
			expect(
				await missing(reportOf([linkOf(SPARE, { connected: false })])),
			).toBe("not-registered");
			expect(await missing(reportOf([linkOf(SPARE, { timedOut: true })]))).toBe(
				"timed-out",
			);
			expect(
				await missing(reportOf([linkOf(SPARE, { stallGated: undefined })])),
			).toBe("stall-state-unknown");
			// A radio that leaves writes no such line.
			info.mockClear();
			expect(await publish([RADIO, SPARE], ["wlan0"])).toEqual(["wlan1"]);
			expect(
				lines(info).filter(([message]) => message.includes("kept")),
			).toEqual([]);
		} finally {
			info.mockRestore();
		}
	});

	test("one log line names the backup and its row age when the rule lets a radio go", async () => {
		const info = spyOn(logger, "info").mockImplementation(() => logger);
		const LEAVING =
			"Wi-Fi links without carrier to be left out: backup link registered";
		const leaving = () =>
			(info.mock.calls as unknown as [string, unknown][])
				.filter(([message]) => message === LEAVING)
				.map(([, fields]) => fields);
		// The marked radios lost their AP. Every other row has been listed since
		// 0 except wlan1, which came back at 10 s.
		const pulled = async (
			collected: BondEntry[],
			now = 12_900,
			reportAt = 12_700,
			marked: readonly string[] = ["wlan0"],
		) => {
			let written: readonly BondEntry[] = [];
			info.mockClear();
			resetBondRowAgesForTest();
			setBondRowClockForTest(() => 0);
			noteBondRowsWritten(collected.filter((row) => row !== SPARE));
			setBondRowClockForTest(() => 10_000);
			noteBondRowsWritten(collected);
			setBondRowClockForTest(null);
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => collected,
					writeList: async (rows) => {
						written = rows;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => marked.includes(ifname),
					carrierDown: (ifname) => marked.includes(ifname),
					carrierUp: () => true,
					writerSettled: () => true,
					senderLinks: () =>
						reportOf(
							collected.map((row) => linkOf(row)),
							reportAt,
						),
					now: () => now,
				},
				"refresh",
				{ carrierRule: true },
			);
			return written.map((e) => e.iface);
		};
		try {
			// A backup listed for 2.9 s, in a report from 2.7 s after its listing.
			expect(await pulled([RADIO, SPARE])).toEqual(["wlan1"]);
			expect(leaving()).toEqual([
				{
					ifname: "wlan0",
					backup: "wlan1",
					row_age_ms: 2_900,
					report_age_ms: 200,
					ifnames: ["wlan0"],
					backups: [{ ifname: "wlan1", family: 4, row_age_ms: 2_900 }],
				},
			]);
			// Of several backups the one listed longest is named. The IPv6
			// Ethernet is another family: it backs nothing up here.
			const eth = entry("eth0", undefined, "192.0.2.3");
			const eth6 = entry("eth1", undefined, "2001:db8::3");
			expect(await pulled([RADIO, SPARE, eth, eth6])).toEqual([
				"wlan1",
				"eth0",
				"eth1",
			]);
			expect(leaving()).toEqual([
				{
					ifname: "wlan0",
					backup: "eth0",
					row_age_ms: 12_900,
					report_age_ms: 200,
					ifnames: ["wlan0"],
					backups: [
						{ ifname: "wlan1", family: 4, row_age_ms: 2_900 },
						{ ifname: "eth0", family: 4, row_age_ms: 12_900 },
					],
				},
			]);
			// Two radios of different families go in one decision: the line's own
			// fields are about the first and its family, the lists hold both.
			const radio6 = entry("wlan2", undefined, "2001:db8::2");
			expect(
				await pulled([RADIO, radio6, SPARE, eth6], 12_900, 12_700, [
					"wlan0",
					"wlan2",
				]),
			).toEqual(["wlan1", "eth1"]);
			expect(leaving()).toEqual([
				{
					ifname: "wlan0",
					backup: "wlan1",
					row_age_ms: 2_900,
					report_age_ms: 200,
					ifnames: ["wlan0", "wlan2"],
					backups: [
						{ ifname: "wlan1", family: 4, row_age_ms: 2_900 },
						{ ifname: "eth1", family: 6, row_age_ms: 12_900 },
					],
				},
			]);
			// With no backup for IPv6 only the IPv4 radio goes, and each line
			// names its own radio.
			expect(
				await pulled([RADIO, radio6, SPARE], 12_900, 12_700, [
					"wlan0",
					"wlan2",
				]),
			).toEqual(["wlan2", "wlan1"]);
			expect(leaving()).toMatchObject([
				{ ifname: "wlan0", backup: "wlan1", ifnames: ["wlan0"] },
			]);
			expect(
				lines(info).filter(([message]) => message.includes("kept")),
			).toMatchObject([[expect.any(String), { ifname: "wlan2" }]]);
			// A link that does not count yet (listed for 2.4 s) is not named.
			expect(await pulled([RADIO, SPARE, eth], 12_400, 12_300)).toEqual([
				"wlan1",
				"eth0",
			]);
			expect(leaving()).toEqual([
				{
					ifname: "wlan0",
					backup: "eth0",
					row_age_ms: 12_400,
					report_age_ms: 100,
					ifnames: ["wlan0"],
					backups: [{ ifname: "eth0", family: 4, row_age_ms: 12_400 }],
				},
			]);
			// A kept radio writes the other line only.
			expect(await pulled([RADIO, SPARE], 12_400, 12_300)).toEqual([
				"wlan0",
				"wlan1",
			]);
			expect(leaving()).toEqual([]);
		} finally {
			info.mockRestore();
		}
	});

	test("a marked radio the interface poll already dropped is not judged, and neither line is logged", async () => {
		const info = spyOn(logger, "info").mockImplementation(() => logger);
		try {
			// wlan0 is marked but no longer in the collected list. wlan1 came back
			// 300 ms ago, far too young to be a backup, and is all that is written.
			let written: readonly BondEntry[] = [];
			resetBondRowAgesForTest();
			setBondRowClockForTest(() => 10_000);
			noteBondRowsWritten([RADIO, SPARE]);
			setBondRowClockForTest(null);
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [SPARE],
					writeList: async (rows) => {
						written = rows;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					carrierUp: () => true,
					writerSettled: () => true,
					senderLinks: () => undefined,
					now: () => 10_300,
				},
				"refresh",
				{ carrierRule: true },
			);
			expect(written.map((e) => e.iface)).toEqual(["wlan1"]);
			expect(
				lines(info).filter(([message]) =>
					message.startsWith("Wi-Fi links without carrier"),
				),
			).toEqual([]);
		} finally {
			info.mockRestore();
		}
	});

	test("the line names the first condition a link fails, in one fixed order", async () => {
		// One other link that starts out failing every condition. Each step
		// repairs the condition just named and leaves the rest broken.
		const broken = {
			settled: false,
			translator: true,
			lost: true,
			down: true,
			unplugged: true,
			now: AT - 1,
			report: null as SenderLinkReport | null,
		};
		const seen: (string | undefined)[] = [];
		const named = async (repaired: Partial<typeof broken>) => {
			seen.push(await judge(repaired));
			return seen.at(-1);
		};
		const judge = async (repaired: Partial<typeof broken>) => {
			Object.assign(broken, repaired);
			const other = entry(
				"usb0",
				broken.translator ? "wwan0" : undefined,
				"192.0.2.5",
			);
			let written: readonly BondEntry[] = [];
			resetBondRowAgesForTest();
			setBondRowClockForTest(() => 0);
			noteBondRowsWritten([RADIO, other]);
			setBondRowClockForTest(null);
			const info = spyOn(logger, "info").mockImplementation(() => logger);
			try {
				await prepareSrtlaIpAddresses(
					RECEIVER,
					{
						isLocal: () => false,
						localList: () => [],
						bondedList: () => [RADIO, other],
						now: () => broken.now,
						writeList: async (list) => {
							written = list;
							return {
								ok: true,
								changed: true,
							} as unknown as BindMapPublication;
						},
						carrierLost: (ifname) => ifname === "wlan0" || broken.lost,
						carrierDown: (ifname) => ifname === "wlan0" || broken.down,
						carrierUp: () => !broken.unplugged,
						writerSettled: () => broken.settled,
						senderLinks: () => broken.report ?? undefined,
					},
					"refresh",
					{ carrierRule: true },
				);
				return written.some((row) => row.iface === "wlan0")
					? lines(info)
							.at(-1)?.[1]
							?.links.find((link) => link.ifname === "usb0")?.missing
					: "radio left";
			} finally {
				info.mockRestore();
			}
		};
		const usb = (over: Partial<SenderLinkState>) =>
			linkOf(entry("usb0", undefined, "192.0.2.5"), {
				connected: false,
				timedOut: true,
				stallGated: undefined,
				payloadGate: "latched",
				...over,
			});
		const early = REPORT_AFTER_LISTING_MS - 1;
		expect(await named({})).toBe("list-write-pending");
		expect(await named({ settled: true })).toBe("translator-row");
		expect(await named({ translator: false })).toBe("carrier-lost");
		expect(await named({ lost: false })).toBe("carrier-down");
		expect(await named({ down: false })).toBe("carrier-down");
		expect(await named({ unplugged: false })).toBe("row-age");
		expect(await named({ now: AT + early })).toBe("no-sender-report");
		expect(await named({ report: reportOf([usb({})], early - 1) })).toBe(
			"stale-sender-report",
		);
		expect(await named({ report: reportOf([], early) })).toBe(
			"not-in-sender-report",
		);
		expect(await named({ report: reportOf([usb({})], early) })).toBe(
			"not-registered",
		);
		expect(
			await named({ report: reportOf([usb({ connected: true })], early) }),
		).toBe("timed-out");
		const heard = { connected: true, timedOut: false };
		expect(await named({ report: reportOf([usb(heard)], early) })).toBe(
			"stall-state-unknown",
		);
		expect(
			await named({
				report: reportOf([usb({ ...heard, stallGated: true })], early),
			}),
		).toBe("stall-gated");
		const flowing = { ...heard, stallGated: false };
		expect(await named({ report: reportOf([usb(flowing)], early) })).toBe(
			"payload-gated",
		);
		const open = { ...flowing, payloadGate: "open" as const };
		expect(await named({ report: reportOf([usb(open)], early) })).toBe(
			"report-before-reload",
		);
		expect(await named({ report: reportOf([usb(open)], early + 1) })).toBe(
			"radio left",
		);
		// Every answer there is, each named once it was the first one left.
		expect([...new Set(seen)]).toEqual([...BACKUP_SHORTFALLS, "radio left"]);
	});

	test("the live rule reads the kernel's carrier flag of the other links", async () => {
		const readFile = fs.readFileSync;
		let cable = "1\n";
		const sysfs = spyOn(fs, "readFileSync").mockImplementation(((
			path: fs.PathOrFileDescriptor,
			...rest: unknown[]
		) =>
			path === "/sys/class/net/eth0/carrier"
				? cable
				: (readFile as (...args: unknown[]) => unknown)(
						path,
						...rest,
					)) as typeof fs.readFileSync);
		try {
			const eth = entry("eth0", undefined, "192.0.2.3");
			const run = async () => {
				let written: readonly BondEntry[] = [];
				resetBondRowAgesForTest();
				setBondRowClockForTest(() => 0);
				noteBondRowsWritten([RADIO, eth]);
				setBondRowClockForTest(null);
				await prepareSrtlaIpAddresses(
					RECEIVER,
					{
						isLocal: () => false,
						localList: () => [],
						bondedList: () => [RADIO, eth],
						now: () => AT,
						writeList: async (list) => {
							written = list;
							return {
								ok: true,
								changed: true,
							} as unknown as BindMapPublication;
						},
						carrierLost: (ifname) => ifname === "wlan0",
						carrierDown: (ifname) => ifname === "wlan0",
						writerSettled: () => true,
						senderLinks: () => reportOf([linkOf(RADIO), linkOf(eth)]),
					},
					"refresh",
					{ carrierRule: true },
				);
				return written.map((e) => e.iface);
			};
			expect(await run()).toEqual(["eth0"]);
			cable = "0\n";
			expect(await run()).toEqual(["wlan0", "eth0"]);
		} finally {
			sysfs.mockRestore();
		}
	});

	test("the live rule reads the report the sender last pushed", async () => {
		const run = async () => {
			let written: readonly BondEntry[] = [];
			await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [RADIO, SPARE],
					writeList: async (list) => {
						written = list;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					writerSettled: () => true,
					carrierUp: () => true,
				},
				"refresh",
				{ carrierRule: true },
			);
			return written.map((e) => e.iface);
		};
		const push = () =>
			noteSenderLinkReport({
				links: [RADIO, SPARE].map((row) => ({
					iface: row.iface,
					ip: row.ip,
					connected: true,
					timed_out: false,
					stall_gated: false,
				})),
			} as never);
		setBondRowClockForTest(() => 0);
		noteBondRowsWritten([RADIO, SPARE]);
		setBondRowClockForTest(() => SURVIVOR_ROW_AGE_MS);
		// Nothing pushed yet: unknown.
		expect(await run()).toEqual(["wlan0", "wlan1"]);
		push();
		expect(await run()).toEqual(["wlan1"]);
		// The same push, read after the bound.
		setBondRowClockForTest(
			() => SURVIVOR_ROW_AGE_MS + SENDER_LINK_REPORT_FRESH_MS + 1,
		);
		expect(await run()).toEqual(["wlan0", "wlan1"]);
		push();
		expect(await run()).toEqual(["wlan1"]);
		// The source is lost: the last report does not outlive it.
		noteSenderLinkReport(null);
		expect(await run()).toEqual(["wlan0", "wlan1"]);
	});

	test("only the stream session's refresh applies the carrier rule", async () => {
		let written: readonly BondEntry[] = [];
		const run = (options?: { carrierRule?: boolean }, settled = true) =>
			prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: () => [],
					bondedList: () => [entry("wlan0"), entry("eth0")],
					writeList: async (list) => {
						written = list;
						return { ok: true, changed: true } as unknown as BindMapPublication;
					},
					carrierLost: (ifname) => ifname === "wlan0",
					carrierDown: (ifname) => ifname === "wlan0",
					senderLinks: () => reportOf([linkOf(entry("eth0"))]),
					writerSettled: () => settled,
					carrierUp: () => true,
					now: () => SURVIVOR_ROW_AGE_MS,
				},
				"refresh",
				options,
			).then(() => written.map((e) => e.iface));
		resetBondRowAgesForTest();
		setBondRowClockForTest(() => 0);
		noteBondRowsWritten([entry("wlan0"), entry("eth0")]);
		setBondRowClockForTest(null);
		// The ingest forwarder's refresh (no carrier rule) publishes as before.
		expect(await run()).toEqual(["wlan0", "eth0"]);
		expect(await run({ carrierRule: true })).toEqual(["eth0"]);
		// A writer still retrying or busy: nothing counts as a backup.
		expect(await run({ carrierRule: true }, false)).toEqual(["wlan0", "eth0"]);
	});

	test("each entry's state is read once per publication", async () => {
		const reads = new Map<string, number>();
		// A flipping reader would empty the list if it were asked twice.
		const flipping = (ifname: string) => {
			const n = (reads.get(ifname) ?? 0) + 1;
			reads.set(ifname, n);
			return ifname === "wlan0" || (ifname === "wlan1" && n > 1);
		};
		expect(await publish([entry("wlan0"), entry("wlan1")], flipping)).toEqual([
			"wlan1",
		]);
		expect([...reads.values()]).toEqual([1, 1]);
	});
});
