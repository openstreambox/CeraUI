/**
 * A RADIO WITHOUT CARRIER AND A ROAMING MOVE, JUDGED ON ONE LIST.
 *
 * Two rules take a link out of the list the sender gets, and both run in the
 * stream session's live refresh (`prepareSrtlaIpAddresses`):
 * - the carrier rule lets a Wi-Fi radio without carrier go while another
 *   link of its address family is registered with the receiver;
 * - the roaming-move rule lets a radio marked for a planned move go while
 *   another link provably delivers.
 *
 * Each needs a link that stays. This suite pins what happens when both ask in
 * the same refresh, on a bond of three: radio A has lost its access point,
 * radio B is the link that backs A and is marked for a move, and link C is
 * the one the move would leave the stream on.
 * - When C is a backup by both rules, A and B both leave.
 * - When B is the only backup A has, B stays and its move is refused for this
 *   round: a move is this process's own choice and can wait, a radio without
 *   carrier carries nothing.
 * - A radio without carrier that has to stay, for want of a backup, is no
 *   survivor for the other radio's move, however fresh its last ACK is: from
 *   the moment it is marked, in the check before the rename too, and until
 *   the mark clears.
 * - With both marks in one refresh the list is the same whichever came
 *   first. A move that had already taken B out when A lost its carrier is the
 *   one order that differs: B is no backup while it is out, so A stays listed
 *   until C backs it.
 *
 * Everything that decides is real: `processIfconfigOutput`, the bond
 * collectors, the carrier marks, the move marks, the list builder and the
 * list writer with its check before the rename (files in memory). The sender
 * is a model that reads the written list on a reload and reports once per
 * call, to both readers of its report. One fake clock drives the row ages and
 * the marks. No timer runs in real time: the suite's timers are faked, the
 * Wi-Fi discovery a poll would start is cancelled where it is armed, and the
 * interface reread a refused rename asks for is run by hand.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";

import { logger } from "../helpers/logger.ts";
import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { InterfaceReplacedError } from "../modules/network/interface-effect.ts";
import { netdevPresence } from "../modules/network/netdev-lifetime.ts";
import * as netif from "../modules/network/network-interfaces.ts";
import {
	beginRoamingMoveSession,
	MOVE_FRESH_ACK_MS,
	noteRoamingDeliveryReport,
	resetRoamingMoveMarkForTest,
	roamingMoveMarkState,
	setRoamingMoveMark,
	setRoamingMoveMarkDepsForTest,
	tickRoamingMoveMarks,
} from "../modules/network/roaming-move-mark.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	resetWifiCarrierLostForTest,
	setWifiCarrierLost,
} from "../modules/network/wifi-carrier-lost.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import {
	type BindMapPublication,
	type BindMapWriterDeps,
	resetBindMapWriter,
} from "../modules/streaming/bind-map-writer.ts";
import {
	noteBondRowsWritten,
	resetBondRowAgesForTest,
	setBondRowClockForTest,
} from "../modules/streaming/bond-row-age.ts";
import {
	noteSenderLinkReport,
	resetSenderLinkReport,
} from "../modules/streaming/sender-link-report.ts";
import {
	genSrtlaBondEntries,
	genSrtlaBondEntriesForLocalIpAddress,
	publishSrtlaBond,
	resetPublishedBond,
	resetSrtlaReloadForTest,
	setBondIdentityResolverForTest,
} from "../modules/streaming/srtla.ts";
import {
	prepareSrtlaIpAddresses,
	SURVIVOR_ROW_AGE_MS,
} from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { stopWifiUpdateLoopForTest } from "../modules/wifi/wifi-interfaces.ts";

/** The radio that loses its access point. */
const A = { name: "wlan0", ip: "192.0.2.31", mac: "aa:bb:cc:00:00:01" };
/** The radio that backs A, and that a roaming move is planned for. */
const B = { name: "wlan1", ip: "198.51.100.32", mac: "aa:bb:cc:00:00:02" };
/** The link a move of B would leave the stream on. */
const C = { name: "wwan0", ip: "10.64.12.7", mac: "aa:bb:cc:00:00:03" };
const ALL = [A, B, C];
type Link = (typeof ALL)[number];

const RECEIVER = "receiver.example";
const SESSION = "0123456789abcdef0123456789abcdef";
const IPS = "/run/test/one-list-ips";
const MAP = "/run/test/one-list-map";
const IFINDEX = 3;

function stanza(link: Link): string {
	return [
		`${link.name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		`        inet ${link.ip}  netmask 255.255.255.0  broadcast ${link.ip.replace(/\.\d+$/, ".255")}`,
		`        ether ${link.mac}  txqueuelen 1000  (Ethernet)`,
		"        RX packets 200  bytes 20000 (20.0 KB)",
		"        TX packets 100  bytes 1000 (1.0 KB)",
	].join("\n");
}

/** Milliseconds, on the one clock the row ages and the marks read. */
let now = 0;
/** A rename was refused: the writer asked for an interface reread (100 ms). */
let rereadOwed = false;

/**
 * The box: the interfaces the last poll saw, the list file, and a sender that
 * holds the links of the list it last reloaded.
 */
function box(present: readonly Link[]) {
	const files = new Map<string, string>();
	/** Runs after the list's temp file is written, before its rename is checked. */
	let beforeRename: (() => void) | undefined;
	const writer = {
		ipsFile: IPS,
		sidecarFile: MAP,
		writeFile: async (path: string, bytes: string, target?: string) => {
			files.set(path, bytes);
			if ((target ?? path) === IPS) {
				const pause = beforeRename;
				beforeRename = undefined;
				pause?.();
			}
		},
		renameFile: async (from: string, to: string) => {
			const bytes = files.get(from);
			if (bytes === undefined) throw new Error(`ENOENT ${from}`);
			files.delete(from);
			files.set(to, bytes);
		},
		removeFile: async (path: string) => {
			files.delete(path);
		},
	} satisfies BindMapWriterDeps;

	/** The kernel's carrier flag per link, as the list builder reads it. */
	const carrier = new Map(ALL.map((link) => [link.name, true]));

	/** The list on disk: what the sender reads on its next reload. */
	const listed = () => {
		const ips = (files.get(IPS) ?? "").split("\n");
		return ALL.filter((link) => ips.includes(link.ip)).map((link) => link.name);
	};

	// The sender: one socket per listed link, a new incarnation for each one
	// it opens.
	const held = new Map<string, number>();
	let incarnations = 0;
	const reload = () => {
		const names = listed();
		for (const name of [...held.keys()])
			if (!names.includes(name)) held.delete(name);
		for (const name of names)
			if (!held.has(name)) held.set(name, ++incarnations);
	};
	/**
	 * One sample of the sender, taken now and read by both rules: every link it
	 * holds is registered, and `acks` gives the age of the last original the
	 * receiver confirmed on a link (none: the link is idle).
	 */
	const reports = (acks: Readonly<Record<string, number>> = {}) => {
		const stats = {
			mode: "enhanced",
			delivery_report: 1,
			sender_session_id: SESSION,
			snapshot_mono_ms: now,
			snapshot_clock: "monotonic",
			links: [...held].map(([name, incarnation], conn_id) => ({
				conn_id,
				iface: name,
				link_id: mintLinkId(`ifname:${name}`),
				ip: ALL.find((link) => link.name === name)?.ip,
				connected: true,
				timed_out: false,
				stall_gated: false,
				window: 8192,
				in_flight: 10,
				rtt_ms: 30,
				nak_count: 0,
				bitrate_bytes_per_sec: 100_000,
				base_score: 81,
				quality_multiplier: 1,
				incarnation,
				payload_gate: "open",
				...(acks[name] === undefined
					? {}
					: { last_original_ack_age_ms: acks[name] }),
			})),
		} as SenderStats;
		// The `stats` push the carrier rule reads, and the reply to the roaming
		// observer's poll that the move rule reads.
		noteSenderLinkReport(stats);
		noteRoamingDeliveryReport(stats);
	};

	const publish = async (purpose: "launch" | "refresh") => {
		try {
			const publication = await prepareSrtlaIpAddresses(
				RECEIVER,
				{
					isLocal: () => false,
					localList: genSrtlaBondEntriesForLocalIpAddress,
					bondedList: genSrtlaBondEntries,
					carrierUp: (ifname) => carrier.get(ifname) === true,
					writeList: (entries, current) =>
						publishSrtlaBond(entries, writer, {
							current,
							isStreaming: async () => false,
							retryDelayMs: 0,
							registerBond: () => undefined,
						}),
				},
				purpose,
				{ carrierRule: true },
			);
			// The session reloads its sender right after a write that changed the list.
			if (publication.changed) reload();
		} catch (error) {
			// The check before the rename refused: the list on disk is the old one.
			if (!(error instanceof InterfaceReplacedError)) throw error;
			rereadOwed = true;
		}
		return listed();
	};

	const poll = (links: readonly Link[]) => {
		netif.processIfconfigOutput(links.map(stanza).join("\n\n"));
		// New radios ask for a Wi-Fi discovery a second later; there is none here.
		stopWifiUpdateLoopForTest();
	};
	poll(present);

	return {
		/** The 5 s interface poll saw these links. */
		poll,
		/** The stream starts: the launch publishes every bonded link. */
		start: async () => {
			beginRoamingMoveSession(11);
			return publish("launch");
		},
		/** The stream session's live refresh; returns the list on disk. */
		refresh: () => publish("refresh"),
		listed,
		reports,
		/** The carrier watch marks a radio whose carrier stayed down. */
		losesCarrier: (link: Link) => setWifiCarrierLost(link.name, true, IFINDEX),
		/** The radio is back on its access point: the carrier watch clears its mark. */
		regainsCarrier: (link: Link) =>
			setWifiCarrierLost(link.name, false, IFINDEX, true),
		/** The kernel's carrier flag of a link, before any poll or mark saw it. */
		setKernelCarrier: (link: Link, up: boolean) => carrier.set(link.name, up),
		/** The roaming coordinator proposes to move a radio. */
		proposesMove: (link: Link) =>
			setRoamingMoveMark(link.name, { ifindex: IFINDEX }),
		move: (link: Link) => roamingMoveMarkState(link.name),
		/** Run `pause` between the next list's judgement and its rename. */
		pauseBeforeRename: (pause: () => void) => {
			beforeRename = pause;
		},
	};
}

/**
 * A stream on all three links: listed from time 0, each delivering, read at
 * 10 s. Every link is a backup by both rules here.
 */
async function settledBox() {
	now = 0;
	const b = box(ALL);
	expect(await b.start()).toEqual(["wlan0", "wlan1", "wwan0"]);
	now = 10_000;
	b.reports({ wlan0: 50, wlan1: 60, wwan0: 70 });
	return b;
}

/**
 * The same stream, but C joined the bond 1 s ago: it delivers already (the
 * move rule's evidence) and its row is younger than a carrier backup's must
 * be, so only B backs A.
 */
async function boxWithYoungCandidate() {
	now = 0;
	const b = box([A, B]);
	expect(await b.start()).toEqual(["wlan0", "wlan1"]);
	now = 9_000;
	b.poll(ALL);
	expect(await b.refresh()).toEqual(["wlan0", "wlan1", "wwan0"]);
	now = 10_000;
	b.reports({ wlan0: 50, wlan1: 60, wwan0: 70 });
	return b;
}

beforeEach(() => {
	jest.useFakeTimers();
	now = 0;
	rereadOwed = false;
	// The kept-radio line of the carrier rule and the writer's notes are not
	// under test here.
	for (const level of ["info", "warn", "error", "debug"] as const)
		spyOn(logger, level).mockImplementation(() => logger);
	// A refused rename asks for an interface reread; the fixture's rows are the
	// last poll's and stay.
	spyOn(netif, "updateNetif").mockImplementation(() => undefined);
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
	spyOn(netdevPresence, "ifindex").mockReturnValue(IFINDEX);
	netif.resetNetifSnapshotForTest();
	const rows = netif.getNetworkInterfaces();
	for (const name of Object.keys(rows)) delete rows[name];
	setNetifState({});
	for (const link of ALL) netif.setNetifDupIpSuppression(link.name, false);
	netif.resetBondOptOut();
	netif.setQueueUpdateGwHook(null);
	resetWifiCarrierLostForTest();
	resetSenderLinkReport();
	resetBindMapWriter();
	resetPublishedBond();
	resetSrtlaReloadForTest();
	resetBondRowAgesForTest();
	setBondRowClockForTest(() => now);
	resetRoamingMoveMarkForTest();
	setRoamingMoveMarkDepsForTest({
		now: () => now,
		setInterval: () => 1,
		clearInterval: () => undefined,
	});
});

afterEach(() => {
	// Run the reread a refused rename asked for (100 ms) while it is still a
	// no-op, so that none is left pending for the next file.
	if (rereadOwed) jest.advanceTimersByTime(100);
	const rereads = (
		netif.updateNetif as unknown as { mock: { calls: unknown[] } }
	).mock.calls.length;
	jest.useRealTimers();
	netif.processIfconfigOutput("");
	stopWifiUpdateLoopForTest();
	netif.resetNetifSnapshotForTest();
	setNetifState({});
	netif.resetBondOptOut();
	resetWifiCarrierLostForTest();
	resetSenderLinkReport();
	resetRoamingMoveMarkForTest();
	setRoamingMoveMarkDepsForTest(null);
	resetBindMapWriter();
	resetPublishedBond();
	resetSrtlaReloadForTest();
	resetBondRowAgesForTest();
	resetEventEmitterForTest();
	setBondIdentityResolverForTest(null);
	for (const spy of [
		netdevPresence.ifindex,
		netif.updateNetif,
		logger.info,
		logger.warn,
		logger.error,
		logger.debug,
	])
		(spy as unknown as { mockRestore(): void }).mockRestore();
	// Asserted last, so that a failure here leaves nothing of the fixture behind.
	expect(rereads).toBe(rereadOwed ? 1 : 0);
});

describe("each rule alone, on the three-link bond", () => {
	test("a radio without carrier leaves while another link is registered", async () => {
		const b = await settledBox();
		b.losesCarrier(A);
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
	});

	test("a radio marked for a move leaves while another link delivers", async () => {
		const b = await settledBox();
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
	});
});

describe("both leave when the third link backs both", () => {
	test("carrier loss first, then the move", async () => {
		const b = await settledBox();
		b.losesCarrier(A);
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		now += 300;
		b.reports({ wlan1: 60, wwan0: 70 });
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
	});

	test("the move first, then the carrier loss", async () => {
		const b = await settledBox();
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		now += 300;
		b.reports({ wlan0: 50, wwan0: 70 });
		b.losesCarrier(A);
		expect(await b.refresh()).toEqual(["wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
	});

	test("both in one refresh", async () => {
		const b = await settledBox();
		b.losesCarrier(A);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wwan0"]);
	});
});

describe("the only backup of a radio without carrier stays, and its move waits", () => {
	test("carrier loss first: the move proposed afterwards is refused", async () => {
		const b = await boxWithYoungCandidate();
		b.losesCarrier(A);
		// A leaves on B: C's row is 1 s old.
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		now += 300;
		b.reports({ wlan1: 60, wwan0: 70 });
		expect(b.proposesMove(B)).toEqual({ ok: true });
		// C delivers, so the move rule alone would let B go.
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		expect(b.move(B)).toEqual({ state: "ended", reason: "only-backup" });
	});

	test("both in one refresh: the radio without carrier goes, its backup stays", async () => {
		const b = await boxWithYoungCandidate();
		b.losesCarrier(A);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		expect(b.move(B)).toEqual({ state: "ended", reason: "only-backup" });
	});

	test("the move goes ahead once the third link is a backup too", async () => {
		const b = await boxWithYoungCandidate();
		b.losesCarrier(A);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		// C has been listed for 2.5 s; the coordinator's next round asks again.
		now = 9_000 + SURVIVOR_ROW_AGE_MS;
		b.reports({ wlan1: 60, wwan0: 70 });
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
	});

	test("a third link whose cable was just pulled is no backup, whatever its last ACK says", async () => {
		const b = await settledBox();
		// The sender's last sample still shows an ACK on C; the kernel's carrier
		// flag is down and no poll has seen it.
		b.setKernelCarrier(C, false);
		b.losesCarrier(A);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		// Without B the list would hold one link, and that one has no carrier.
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		expect(b.move(B)).toEqual({ state: "ended", reason: "only-backup" });
	});
});

describe("a move that is already out when the other radio loses its carrier", () => {
	test("the radio without carrier stays until the third link backs it", async () => {
		const b = await boxWithYoungCandidate();
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		now += 300;
		b.reports({ wlan0: 50, wwan0: 70 });
		b.losesCarrier(A);
		// B is out and backs nothing; C's row is 1.3 s old.
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
		now = 9_000 + SURVIVOR_ROW_AGE_MS;
		b.reports({ wlan0: 2_800, wwan0: 70 });
		expect(await b.refresh()).toEqual(["wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
	});
});

describe("an acknowledgement that ages between the decision and the write", () => {
	test("the list that takes both out is not renamed, and the next one keeps the backup", async () => {
		const b = await settledBox();
		b.losesCarrier(A);
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		now += 300;
		b.reports({ wlan1: 60, wwan0: 70 });
		expect(b.proposesMove(B)).toEqual({ ok: true });
		// Judged with C's ACK 70 ms old; the write takes longer than the ACK may
		// age, and no newer sample arrives.
		b.pauseBeforeRename(() => {
			now += MOVE_FRESH_ACK_MS;
		});
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		// The next check ends the mark; the refresh it triggers finds B backing A.
		tickRoamingMoveMarks();
		expect(b.move(B)).toEqual({ state: "ended", reason: "survivor-lost" });
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
	});
});

describe("a radio without carrier that stays is nobody's survivor", () => {
	/**
	 * A carries the stream from time 0; the other links joined 1 s ago, so
	 * none of them backs A yet. A is marked the moment the supplicant reports
	 * the disconnect, 50 ms after its last ACK.
	 */
	const radioWithYoungPartners = async (partners: readonly Link[]) => {
		now = 0;
		const b = box([A]);
		expect(await b.start()).toEqual(["wlan0"]);
		now = 9_000;
		b.poll([A, ...partners]);
		expect(await b.refresh()).toEqual(
			["wlan0", ...partners.map((link) => link.name)].sort(),
		);
		now = 10_000;
		b.reports({ wlan0: 50, wlan1: 60, wwan0: 70 });
		b.losesCarrier(A);
		return b;
	};

	test("two radios: the other radio's move is refused on the marked radio's last ACK", async () => {
		const b = await radioWithYoungPartners([B]);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wlan1"]);
		expect(b.move(B)).toEqual({ state: "ended", reason: "no-survivor" });
	});

	test("three links: the move goes ahead on the third link's delivery alone", async () => {
		const b = await radioWithYoungPartners([B, C]);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
		// A sample later the third link has stopped delivering, and A's ACK,
		// were it still counted, would not be older than the sample allows.
		now += 1_000;
		b.reports({ wlan0: 50 });
		expect(b.move(B)).toEqual({ state: "ended", reason: "survivor-lost" });
	});
});

describe("a carrier mark that changes after the list was judged", () => {
	test("set between the judgement and the rename: the list that would rest on that radio is not renamed", async () => {
		now = 0;
		const b = box([A, B]);
		expect(await b.start()).toEqual(["wlan0", "wlan1"]);
		now = 10_000;
		b.reports({ wlan0: 50, wlan1: 60 });
		expect(b.proposesMove(B)).toEqual({ ok: true });
		// Judged with A delivering; A loses its access point during the write.
		b.pauseBeforeRename(() => {
			b.losesCarrier(A);
		});
		expect(await b.refresh()).toEqual(["wlan0", "wlan1"]);
		tickRoamingMoveMarks();
		expect(b.move(B)).toEqual({ state: "ended", reason: "survivor-lost" });
	});

	test("set while the link is out: the move ends at the next check, without a new list", async () => {
		const b = await settledBox();
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		now += 300;
		// The third link has stopped delivering: the move rests on A.
		b.reports({ wlan0: 50, wwan0: 3_000 });
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
		b.losesCarrier(A);
		tickRoamingMoveMarks();
		expect(b.move(B)).toEqual({ state: "ended", reason: "survivor-lost" });
	});

	test("cleared while the link is out: the radio is a survivor again", async () => {
		now = 0;
		const b = box([A]);
		expect(await b.start()).toEqual(["wlan0"]);
		now = 9_000;
		b.poll(ALL);
		expect(await b.refresh()).toEqual(["wlan0", "wlan1", "wwan0"]);
		now = 10_000;
		b.reports({ wlan0: 50, wlan1: 60, wwan0: 70 });
		// A stays for want of a backup; B leaves on the third link alone.
		b.losesCarrier(A);
		expect(b.proposesMove(B)).toEqual({ ok: true });
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		now += 300;
		b.reports({ wlan0: 50, wwan0: 70 });
		b.regainsCarrier(A);
		expect(await b.refresh()).toEqual(["wlan0", "wwan0"]);
		// A second later A delivers and the third link does not.
		now += 1_000;
		b.reports({ wlan0: 50 });
		expect(b.move(B)).toMatchObject({ state: "marked", withdrawal: "out" });
	});
});

/*
  NOT A PROMISE: WHAT THE LIST DOES AFTER A REFUSED WRITE, AS IT IS TODAY.

  A list whose rename was refused leaves the row ages in doubt, and the next
  list that reaches disk starts every age over (`bond-row-age.ts`). Until the
  rows are 2.5 s old again nothing counts as a carrier backup, so a refresh in
  that window lists a radio without carrier again. This case records that
  behaviour so that a change to it is seen; it does not say it is wanted.
*/
describe("after a refused write, as it is today", () => {
	test("a radio without carrier is listed again until the rows are 2.5 s old", async () => {
		const b = await settledBox();
		b.losesCarrier(A);
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		now += 300;
		b.reports({ wlan1: 60, wwan0: 70 });
		expect(b.proposesMove(B)).toEqual({ ok: true });
		b.pauseBeforeRename(() => {
			now += MOVE_FRESH_ACK_MS;
		});
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		tickRoamingMoveMarks();
		// The list that repairs the refused one restarts every row's age.
		const repaired = now;
		expect(await b.refresh()).toEqual(["wlan1", "wwan0"]);
		const lists: string[][] = [];
		while (now - repaired < SURVIVOR_ROW_AGE_MS) {
			now += 500;
			b.reports({ wlan1: 60, wwan0: 70 });
			lists.push(await b.refresh());
		}
		expect(lists).toEqual([
			["wlan0", "wlan1", "wwan0"],
			["wlan0", "wlan1", "wwan0"],
			["wlan0", "wlan1", "wwan0"],
			["wlan0", "wlan1", "wwan0"],
			["wlan1", "wwan0"],
		]);
	});
});

describe("which interface the carrier rule's removals rest on", () => {
	const row = (iface: string, ip: string) =>
		({ iface, ip, linkId: mintLinkId(`ifname:${iface}`) }) as BondEntry;
	const RADIO = row("wlan0", "192.0.2.1");
	const RADIO_V6 = row("wlan0", "2001:db8::1");
	const SPARE = row("wlan1", "192.0.2.2");
	const THIRD = row("wwan0", "192.0.2.3");
	const THIRD_V6 = row("wwan0", "2001:db8::3");

	/**
	 * The interfaces the list builder tells the move rule to keep, for a bond
	 * of `rows` the sender has held since time 0, read at 10 s.
	 */
	const restsOn = async (
		rows: BondEntry[],
		options: {
			readonly lost?: readonly string[];
			/** Links the sender does not report registered. */
			readonly unregistered?: readonly BondEntry[];
		} = {},
	) => {
		const lost = options.lost ?? [RADIO.iface];
		now = 0;
		noteBondRowsWritten(rows);
		now = 10_000;
		let kept: string[] = [];
		let written: readonly BondEntry[] = [];
		await prepareSrtlaIpAddresses(
			RECEIVER,
			{
				isLocal: () => false,
				localList: () => [],
				bondedList: () => rows,
				carrierLost: (ifname) => lost.includes(ifname),
				carrierDown: (ifname) => lost.includes(ifname),
				carrierUp: () => true,
				writerSettled: () => true,
				senderLinks: () => ({
					receivedAt: now,
					links: rows.map((entry) => ({
						iface: entry.iface,
						linkId: entry.linkId,
						ip: entry.ip,
						connected: !(options.unregistered ?? []).includes(entry),
						timedOut: false,
						stallGated: false,
					})),
				}),
				roamingMoveRule: (entries, carrier) => {
					const ifaces = [...new Set(rows.map((entry) => entry.iface))];
					kept = ifaces.filter(carrier.onlyBackup);
					return { entries, holds: () => true, settle: () => undefined };
				},
				writeList: async (entries) => {
					written = entries;
					return {
						ok: true,
						changed: true,
						generation: 1,
						sidecarPath: MAP,
					} satisfies BindMapPublication;
				},
			},
			"refresh",
			{ carrierRule: true },
		);
		return { kept, written: written.map((entry) => entry.ip) };
	};

	test("no radio is without carrier: on none", async () => {
		expect(await restsOn([RADIO, SPARE, THIRD], { lost: [] })).toEqual({
			kept: [],
			written: [RADIO.ip, SPARE.ip, THIRD.ip],
		});
	});

	test("one registered link backs the radio: on that link", async () => {
		expect(
			await restsOn([RADIO, SPARE, THIRD], { unregistered: [THIRD] }),
		).toEqual({ kept: [SPARE.iface], written: [SPARE.ip, THIRD.ip] });
	});

	test("two registered links back the radio: on neither alone", async () => {
		expect(await restsOn([RADIO, SPARE, THIRD])).toEqual({
			kept: [],
			written: [SPARE.ip, THIRD.ip],
		});
	});

	test("the radio stays for want of a backup: its staying rests on no link", async () => {
		expect(
			await restsOn([RADIO, SPARE, THIRD], { unregistered: [SPARE, THIRD] }),
		).toEqual({ kept: [], written: [RADIO.ip, SPARE.ip, THIRD.ip] });
	});

	test("a registered link of the other address family is no second backup", async () => {
		expect(await restsOn([RADIO, SPARE, THIRD_V6])).toEqual({
			kept: [SPARE.iface],
			written: [SPARE.ip, THIRD_V6.ip],
		});
	});

	test("a dual-stack radio can rest on one link per address family", async () => {
		expect(await restsOn([RADIO, RADIO_V6, SPARE, THIRD_V6])).toEqual({
			kept: [SPARE.iface, THIRD_V6.iface],
			written: [SPARE.ip, THIRD_V6.ip],
		});
	});

	test("only the address family that leaves counts", async () => {
		// The radio's IPv6 row has no backup and stays; its IPv4 row leaves on
		// the spare, with the third link as a second IPv4 backup.
		expect(await restsOn([RADIO, RADIO_V6, SPARE, THIRD])).toEqual({
			kept: [],
			written: [RADIO_V6.ip, SPARE.ip, THIRD.ip],
		});
		expect(
			await restsOn([RADIO, RADIO_V6, SPARE, THIRD], {
				unregistered: [THIRD],
			}),
		).toEqual({
			kept: [SPARE.iface],
			written: [RADIO_V6.ip, SPARE.ip, THIRD.ip],
		});
	});
});
