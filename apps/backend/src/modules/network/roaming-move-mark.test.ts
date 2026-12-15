/**
 * THE ROAMING-MOVE MARK: its publication rule, the withdrawal receipt, every
 * way it is reversed, and the readmission that follows.
 *
 * The rule is driven through `applyRoamingMoveMarks` on plain list entries,
 * with the sender's delivery report fed as `get_stats` replies, a fake
 * CLOCK_MONOTONIC and a hand-driven ticker. The list path through the real
 * bond collectors is `tests/roaming-move-mark-bond.test.ts`; the session's
 * adoption check and reloads are `tests/roaming-move-mark-session.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";

import {
	applyRoamingMoveMarks,
	beginRoamingMoveSession,
	cancelRoamingMoveMark,
	clearRoamingMoveMarks,
	deliversFreshly,
	deliveryReportOf,
	endRoamingMoveSession,
	type ListEntry,
	MOVE_KEEP_ACK_MS,
	MOVE_KEEP_REPORT_MS,
	MOVE_MARK_EXPIRY_MS,
	MOVE_MARK_TICK_MS,
	MOVE_POLL_MS,
	MOVE_READMIT_RETRY_MS,
	MOVE_READMIT_SETTLE_MS,
	MOVE_READMIT_SLOW_MS,
	MOVE_WITHDRAWAL_MS,
	noteRoamingDeliveryReport,
	noteRoamingListAdopted,
	noteRoamingListLanded,
	onRoamingMoveMarkChange,
	releaseRoamingMoveMark,
	renewRoamingMoveMark,
	resetRoamingMoveMarkForTest,
	roamingDeliveryReport,
	roamingMoveCarriedBy,
	roamingMoveListsHold,
	roamingMoveMarkState,
	roamingMoveReloads,
	roamingReadmissionHold,
	roamingReadmissions,
	setRoamingMoveMark,
	setRoamingMoveMarkDepsForTest,
	tickRoamingMoveMarks,
} from "./roaming-move-mark.ts";

const SESSION = "0123456789abcdef0123456789abcdef";
const OTHER_SESSION = "fedcba9876543210fedcba9876543210";
const MOVER: ListEntry = { iface: "wlan0", ip: "192.168.178.31" };
const PARTNER: ListEntry = { iface: "wlan1", ip: "192.168.179.32" };
const MODEM: ListEntry = { iface: "wwan0", ip: "10.64.12.7" };
const MOVER_V6: ListEntry = { iface: "wlan0", ip: "2001:db8::31" };
const MODEM_V6: ListEntry = { iface: "wwan0", ip: "2001:db8::7" };

type LinkSpec = Readonly<{
	entry: ListEntry;
	incarnation?: number;
	gate?: "open" | "pulled" | "latched";
	/** `null`: no original ACKed yet in this incarnation. */
	ackAgeMs?: number | null;
}>;

let clock = 1_000_000;
let ticker: (() => void) | undefined;
let ready = new Map<string, boolean>();
/** The interfaces that have a carrier mark right now. */
let carrierLost = new Set<string>();
let notified = 0;
let removeListener: () => void = () => undefined;

/** A `get_stats` reply sampled `sampleAgeMs` before now on CLOCK_MONOTONIC. */
function stats(
	links: readonly LinkSpec[],
	{
		sampleAgeMs = 100,
		session = SESSION,
		clockName = "monotonic",
	}: { sampleAgeMs?: number; session?: string; clockName?: string } = {},
): SenderStats {
	return {
		mode: "enhanced",
		delivery_report: 1,
		sender_session_id: session,
		snapshot_mono_ms: clock - sampleAgeMs,
		snapshot_clock: clockName,
		links: links.map((link, conn_id) => ({
			conn_id,
			iface: link.entry.iface,
			ip: link.entry.ip,
			connected: true,
			timed_out: false,
			window: 8192,
			in_flight: 10,
			rtt_ms: 30,
			nak_count: 0,
			bitrate_bytes_per_sec: 100_000,
			base_score: 81,
			quality_multiplier: 1,
			incarnation: link.incarnation ?? 1,
			payload_gate: link.gate ?? "open",
			...(link.ackAgeMs === null
				? {}
				: { last_original_ack_age_ms: link.ackAgeMs ?? 100 }),
		})),
	} as SenderStats;
}

const fresh = (entry: ListEntry, extra: Partial<LinkSpec> = {}): LinkSpec => ({
	entry,
	...extra,
});

const live = () => true;

/** One live refresh of `entries`, written as `generation`. */
function publish(entries: readonly ListEntry[], generation = 1): string[] {
	const decision = applyRoamingMoveMarks(entries, live);
	decision.settle({ ok: true, generation });
	return decision.entries.map((entry) => `${entry.iface} ${entry.ip}`);
}

const names = (entries: readonly ListEntry[]) =>
	entries.map((entry) => `${entry.iface} ${entry.ip}`);

/** Let `ms` pass in ticks; `feed` stands for the sender's report each tick. */
function advance(ms: number, feed?: () => SenderStats): void {
	const until = clock + ms;
	while (clock + 250 <= until) {
		clock += 250;
		if (feed) noteRoamingDeliveryReport(feed());
		ticker?.();
	}
	clock = until;
}

/** The survivors delivering, the mover gone from the sender. */
const survivorsOnly = () =>
	stats([fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 0 });

/** Out, adopted and withdrawn. */
function withdrawn(generation = 5): void {
	markedOut(generation);
	noteRoamingListAdopted(generation);
	noteRoamingDeliveryReport(survivorsOnly());
	expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
		withdrawal: "withdrawn",
	});
}

/** Mark the mover with every other link delivering, and take it out. */
function markedOut(generation = 1): void {
	noteRoamingDeliveryReport(
		stats([fresh(MOVER, { incarnation: 3 }), fresh(PARTNER), fresh(MODEM)]),
	);
	expect(setRoamingMoveMark(MOVER.iface)).toEqual({ ok: true });
	expect(publish([MOVER, PARTNER, MODEM], generation)).toEqual(
		names([PARTNER, MODEM]),
	);
}

beforeEach(() => {
	resetRoamingMoveMarkForTest();
	clock = 1_000_000;
	ticker = undefined;
	ready = new Map();
	carrierLost = new Set();
	notified = 0;
	setRoamingMoveMarkDepsForTest({
		now: () => clock,
		setInterval: (callback) => {
			ticker = callback;
			return 1;
		},
		clearInterval: () => {
			ticker = undefined;
		},
		readmissionReady: (ifname) => ready.get(ifname) ?? true,
		carrierLost: (ifname) => carrierLost.has(ifname),
	});
	removeListener = onRoamingMoveMarkChange(() => {
		notified++;
	});
	beginRoamingMoveSession(7);
});

afterEach(() => {
	removeListener();
	resetRoamingMoveMarkForTest();
	setRoamingMoveMarkDepsForTest(null);
});

describe("the sender's delivery report", () => {
	test("is read only when the sender declares a clock this host shares", () => {
		expect(deliveryReportOf(stats([fresh(PARTNER)]))).toMatchObject({
			session: SESSION,
			sampledMs: clock - 100,
		});
		expect(
			deliveryReportOf(stats([fresh(PARTNER)], { clockName: "process" })),
		).toBeUndefined();
		const old = stats([fresh(PARTNER)]);
		delete (old as { delivery_report?: number }).delivery_report;
		expect(deliveryReportOf(old)).toBeUndefined();
	});

	test("no report this host can age: no mark", () => {
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({
			ok: false,
			reason: "no-sender-receipts",
		});
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER)], { clockName: "process" }),
		);
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({
			ok: false,
			reason: "no-sender-receipts",
		});
	});

	test("one mark at a time, and only inside a stream session", () => {
		noteRoamingDeliveryReport(stats([fresh(PARTNER)]));
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({ ok: true });
		expect(setRoamingMoveMark(PARTNER.iface)).toEqual({
			ok: false,
			reason: "busy",
		});
		endRoamingMoveSession(7);
		expect(setRoamingMoveMark(PARTNER.iface)).toEqual({
			ok: false,
			reason: "no-session",
		});
	});
});

describe("G19: the publication rule on the final list", () => {
	test("a marked link goes out while another link delivers freshly", () => {
		markedOut();
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "marked",
			phase: "pending",
			withdrawal: "out",
		});
		expect(roamingMoveCarriedBy(1)).toBe(true);
	});

	test("a backup that transmits but has no confirmed original is no survivor", () => {
		noteRoamingDeliveryReport(
			stats([
				fresh(MOVER),
				// Blackholed: still sending, nothing ACKed for 3 s.
				fresh(PARTNER, { ackAgeMs: 3_000 }),
				fresh(MODEM, { ackAgeMs: null }),
			]),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER, MODEM])).toEqual(
			names([MOVER, PARTNER, MODEM]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "no-survivor",
		});
	});

	test("the ACK's age counts the sample's own age (CLOCK_MONOTONIC)", () => {
		// 0.6 s old in a sample taken 0.5 s ago: 1.1 s, too old.
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER, { ackAgeMs: 600 })], {
				sampleAgeMs: 500,
			}),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
		// 0.5 s plus 0.5 s: exactly the limit, a survivor.
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER, { ackAgeMs: 500 })], {
				sampleAgeMs: 500,
			}),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER])).toEqual(names([PARTNER]));
	});

	test("a sample from the future is no evidence", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER)], { sampleAgeMs: -200 }),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
	});

	test("a pulled or latched survivor does not count", () => {
		for (const gate of ["pulled", "latched"] as const) {
			noteRoamingDeliveryReport(
				stats([fresh(MOVER), fresh(PARTNER, { gate, ackAgeMs: 50 })]),
			);
			setRoamingMoveMark(MOVER.iface);
			expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
		}
	});

	test("every address family of the link needs its own survivor", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(MOVER_V6), fresh(PARTNER)]),
		);
		setRoamingMoveMark(MOVER.iface);
		// The IPv6 entry has no IPv6 survivor: the whole link stays.
		expect(publish([MOVER, MOVER_V6, PARTNER])).toEqual(
			names([MOVER, MOVER_V6, PARTNER]),
		);
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(MOVER_V6), fresh(PARTNER), fresh(MODEM_V6)]),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, MOVER_V6, PARTNER, MODEM_V6])).toEqual(
			names([PARTNER, MODEM_V6]),
		);
	});

	test("a survivor outside the list (another rule filtered it) does not count", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(MODEM)]));
		setRoamingMoveMark(MOVER.iface);
		// The report has the modem delivering, but this list does not hold it.
		expect(publish([MOVER])).toEqual(names([MOVER]));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "no-survivor",
		});
	});

	const onlyBackupOf = (entry: { iface: string }) => ({
		onlyBackup: (ifname: string) => ifname === entry.iface,
	});

	test("a radio with a carrier mark is no survivor, however fresh its ACK", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		carrierLost.add(PARTNER.iface);
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], live);
		expect(names(decision.entries)).toEqual(names([MOVER, PARTNER]));
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "no-survivor",
		});
	});

	test("with a carrier-marked radio in the list, the move rests on the other survivor alone", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		carrierLost.add(PARTNER.iface);
		const decision = applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live);
		expect(names(decision.entries)).toEqual(names([PARTNER, MODEM]));
		expect(decision.holds()).toBe(true);
		decision.settle({ ok: true, generation: 1 });
		// The modem stops delivering; the marked radio's ACK is as fresh as ever.
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM, { ackAgeMs: 4_000 })]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "survivor-lost",
		});
	});

	test("a radio that gets its carrier mark between the judgement and the rename is no survivor", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], live);
		expect(names(decision.entries)).toEqual(names([PARTNER]));
		carrierLost.add(PARTNER.iface);
		// The list that would leave the stream on that radio is not renamed.
		expect(decision.holds()).toBe(false);
		expect(roamingMoveListsHold()).toBe(false);
		tickRoamingMoveMarks();
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "survivor-lost",
		});
	});

	test("a radio that gets its carrier mark while the link is out stops counting at once", () => {
		markedOut();
		// The modem has stopped delivering: the move rests on the partner.
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM, { ackAgeMs: 4_000 })]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
		// No new list and no new report: the next check reads the mark.
		carrierLost.add(PARTNER.iface);
		expect(roamingMoveListsHold()).toBe(false);
		tickRoamingMoveMarks();
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "survivor-lost",
		});
	});

	test("a radio whose carrier mark clears while the link is out is a survivor again", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		carrierLost.add(PARTNER.iface);
		expect(publish([MOVER, PARTNER, MODEM])).toEqual(names([PARTNER, MODEM]));
		// The partner is back on its access point; the same rows are listed.
		carrierLost.delete(PARTNER.iface);
		expect(publish([MOVER, PARTNER, MODEM])).toEqual(names([PARTNER, MODEM]));
		// It delivers, the modem no longer does.
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM, { ackAgeMs: 4_000 })]),
		);
		tickRoamingMoveMarks();
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
			withdrawal: "out",
		});
	});

	test("a link another rule's removals rest on stays, whatever its survivors show", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		const asked: string[] = [];
		const decision = applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live, {
			onlyBackup: (ifname) => {
				asked.push(ifname);
				return ifname === MOVER.iface;
			},
		});
		expect(names(decision.entries)).toEqual(names([MOVER, PARTNER, MODEM]));
		expect(decision.holds()).toBe(true);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "only-backup",
		});
		// Only the marked interface is asked about, and it was never out.
		expect(asked).toEqual([MOVER.iface]);
		expect(roamingReadmissionHold()).toBe(false);
	});

	test("another interface being the only backup does not hold the marked one", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		const decision = applyRoamingMoveMarks(
			[MOVER, PARTNER, MODEM],
			live,
			onlyBackupOf(PARTNER),
		);
		expect(names(decision.entries)).toEqual(names([PARTNER, MODEM]));
	});

	test("a link without a survivor ends for that reason, only backup or not", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER, { ackAgeMs: 4_000 })]),
		);
		setRoamingMoveMark(MOVER.iface);
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], live, {
			onlyBackup: () => true,
		});
		expect(names(decision.entries)).toEqual(names([MOVER, PARTNER]));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "no-survivor",
		});
	});

	test("a link that is out and becomes the only backup goes back, and is tracked until it is", () => {
		markedOut();
		const decision = applyRoamingMoveMarks(
			[MOVER, PARTNER, MODEM],
			live,
			onlyBackupOf(MOVER),
		);
		expect(names(decision.entries)).toEqual(names([MOVER, PARTNER, MODEM]));
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "only-backup",
		});
		expect(roamingReadmissionHold()).toBe(true);
	});

	test("a translator row and an ambiguous link are no survivors", () => {
		const clat: ListEntry = {
			iface: "clat",
			ip: "192.0.0.1",
			parentIface: "wwan0",
		};
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(clat)]));
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, clat])).toEqual(names([MOVER, clat]));
		// Two links name the partner's address and no interface.
		const unnamed = {
			iface: undefined as unknown as string,
			ip: PARTNER.ip,
		};
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(unnamed), fresh(unnamed)]),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
	});

	test("the list is never emptied", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER)]));
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER])).toEqual(names([MOVER]));
	});

	test("a sender restarted since the mark is no survivor", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER)], { session: OTHER_SESSION }),
		);
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
	});

	test("a mark on a netdev that was replaced ends", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface, { ifindex: 4 });
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], () => false);
		expect(names(decision.entries)).toEqual(names([MOVER, PARTNER]));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "netdev-gone",
		});
	});
});

describe("G19a: the withdrawal receipt", () => {
	test("the adopted list and a report without the link make the receipt", () => {
		markedOut(5);
		noteRoamingListAdopted(5);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 0 }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "withdrawn",
		});
	});

	test("the sender keeps the link after the reload: no withdrawal within 5 s", () => {
		markedOut(5);
		noteRoamingListAdopted(5);
		const keeps = () =>
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 0 });
		advance(MOVE_WITHDRAWAL_MS - 250, keeps);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "out",
		});
		notified = 0;
		advance(500, keeps);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "no-withdrawal",
		});
		// The link goes back into the list at once.
		expect(notified).toBe(1);
		expect(publish([MOVER, PARTNER, MODEM], 6)).toEqual(
			names([MOVER, PARTNER, MODEM]),
		);
	});

	test("a list whose write failed still ends the mark within 5 s", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		// The write throws: nothing settles, but the list may still land.
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "out",
		});
		const keeps = () =>
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 0 });
		advance(MOVE_WITHDRAWAL_MS + 250, keeps);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "no-withdrawal",
		});
		// The sender never dropped the link: a later sample with it confirms it.
		clock += 100;
		noteRoamingDeliveryReport(keeps());
		expect(roamingReadmissionHold()).toBe(false);
	});

	test("without adoption, a report without the link is no receipt", () => {
		markedOut(5);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 0 }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "out",
		});
		// An older list's adoption is not this list's.
		noteRoamingListAdopted(4);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 0 }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "out",
		});
	});

	test("a report sampled before the adoption is no receipt", () => {
		markedOut(5);
		clock += 300;
		noteRoamingListAdopted(5);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM)], { sampleAgeMs: 200 }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "out",
		});
	});
});

describe("G20: the mark is reversed", () => {
	test("a survivor that stops delivering puts the link back at once", () => {
		markedOut();
		notified = 0;
		const reloads = roamingMoveReloads();
		noteRoamingDeliveryReport(
			stats([
				fresh(PARTNER, { gate: "latched" }),
				fresh(MODEM, { ackAgeMs: 2_000 }),
			]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "survivor-lost",
		});
		expect(notified).toBe(1);
		expect(roamingMoveReloads()).toBe(reloads + 1);
		expect(publish([MOVER, PARTNER, MODEM], 2)).toEqual(
			names([MOVER, PARTNER, MODEM]),
		);
	});

	test("no new report: the mark ends once the report is too old to keep it", () => {
		markedOut();
		// The report was 100 ms old when the link went out.
		advance(MOVE_KEEP_REPORT_MS - 250);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
		advance(250);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("a survivor whose ACK was too old in the report itself ends the mark", () => {
		markedOut();
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { ackAgeMs: MOVE_KEEP_ACK_MS })], {
				sampleAgeMs: 0,
			}),
		);
		// The modem is gone from the report; the partner is exactly at the limit.
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
		clock += 1;
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { ackAgeMs: MOVE_KEEP_ACK_MS + 1 })], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("a healthy survivor passes every check between two reports; the strict rule would not", () => {
		// The sender samples once a second and hands out that sample until the
		// next. The partner's last ACK was 300 ms old when it was sampled.
		const partner = { ...fresh(PARTNER), ackAgeMs: 300 };
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), partner], { sampleAgeMs: 0 }),
		);
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({ ok: true });
		expect(publish([MOVER, PARTNER])).toEqual(names([PARTNER]));
		const strict: boolean[] = [];
		for (let checks = 0; checks < 4; checks++) {
			clock += MOVE_MARK_TICK_MS;
			ticker?.();
			expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
				state: "marked",
			});
			const report = roamingDeliveryReport();
			const link = report?.links.find((l) => l.iface === PARTNER.iface);
			if (report === undefined || link === undefined) throw new Error("report");
			strict.push(deliversFreshly(link, report, clock));
		}
		expect(strict).toEqual([true, true, false, false]);
	});

	/**
	 * The sender samples every second and hands that sample out until the next;
	 * this process asks every `pollMs`, `phase` later. The partner's link ACKs
	 * every 100 ms until `diesAt`. Returns when the mark ended.
	 */
	function runSampled(
		diesAt: number,
		pollMs: number,
		phase: number,
		until: number,
	): number | undefined {
		resetRoamingMoveMarkForTest();
		beginRoamingMoveSession(7);
		const start = 1_000_000;
		clock = start;
		const reply = (): SenderStats => {
			const sampled = Math.floor((clock - start) / 1_000) * 1_000;
			const lastAck = Math.min(Math.floor(sampled / 100) * 100, diesAt);
			const links = [fresh(PARTNER, { ackAgeMs: sampled - lastAck })];
			return stats(links, { sampleAgeMs: clock - start - sampled });
		};
		noteRoamingDeliveryReport(reply());
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({ ok: true });
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], live);
		decision.settle({ ok: true, generation: 5 });
		expect(decision.entries).toHaveLength(1);
		noteRoamingListAdopted(5);
		while (clock - start < until) {
			clock += 10;
			if ((clock - start - phase) % pollMs === 0)
				noteRoamingDeliveryReport(reply());
			if ((clock - start) % MOVE_MARK_TICK_MS === 0) ticker?.();
			if (roamingMoveMarkState(MOVER.iface)?.state !== "marked")
				return clock - start;
		}
		return undefined;
	}

	test("a partner that dies right after a report is noticed within 2.5 s", () => {
		let worst = 0;
		for (let diesAt = 0; diesAt < 1_000; diesAt += 50)
			for (let phase = 0; phase < MOVE_POLL_MS; phase += 10) {
				const noticed = runSampled(diesAt, MOVE_POLL_MS, phase, 10_000);
				if (noticed === undefined) throw new Error("never noticed");
				worst = Math.max(worst, noticed - diesAt);
			}
		expect(worst).toBeLessThanOrEqual(2_500);
		// The number itself, so a change to any of the limits shows up here.
		expect(worst).toBe(2_240);
	});

	test("a healthy survivor keeps the mark, whatever the phase of the polls", () => {
		for (let phase = 0; phase < MOVE_POLL_MS; phase += 10)
			expect(
				runSampled(Number.MAX_SAFE_INTEGER, MOVE_POLL_MS, phase, 15_000),
			).toBeUndefined();
		// Asking once a second is too slow: the stored sample gets too old.
		expect(
			runSampled(Number.MAX_SAFE_INTEGER, 1_000, 900, 15_000),
		).toBeDefined();
	});

	test("with no new sample at all the partner's death is noticed at 1.5 s plus a check", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER, { ackAgeMs: 0 })], {
				sampleAgeMs: 0,
			}),
		);
		setRoamingMoveMark(MOVER.iface);
		publish([MOVER, PARTNER]);
		const died = clock;
		while (roamingMoveMarkState(MOVER.iface)?.state === "marked") {
			clock += MOVE_MARK_TICK_MS;
			ticker?.();
		}
		expect(clock - died).toBe(MOVE_KEEP_REPORT_MS + MOVE_MARK_TICK_MS);
	});

	test("taking a link out keeps the strict rule", () => {
		// Good enough to keep a mark (300 ms in an 800 ms old report), not to set
		// one out.
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER, { ackAgeMs: 300 })], {
				sampleAgeMs: 800,
			}),
		);
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({ ok: true });
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "no-survivor",
		});
	});

	test("a later list of a link that is already out uses the keeping rule", () => {
		markedOut();
		clock += 1_000;
		expect(publish([MOVER, PARTNER, MODEM], 2)).toEqual(
			names([PARTNER, MODEM]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
	});

	test("a later list is written and reloaded by the keeping rule too", () => {
		markedOut();
		clock += 1_000;
		const decision = applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live);
		expect(decision.entries).toHaveLength(2);
		expect(decision.holds()).toBe(true);
		clock += 500;
		expect(decision.holds()).toBe(false);
	});

	test("a survivor with nothing confirmed yet keeps nothing out", () => {
		markedOut();
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { ackAgeMs: null })], { sampleAgeMs: 0 }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("a pulled survivor ends the mark whatever the ages", () => {
		markedOut();
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "pulled" })], { sampleAgeMs: 0 }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("one survivor left is enough", () => {
		markedOut();
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "pulled" }), fresh(MODEM)]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
	});

	test("the sender restarting ends the mark", () => {
		markedOut();
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER), fresh(MODEM)], { session: OTHER_SESSION }),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("cancel, stop and flag-off end it at once", () => {
		for (const reason of ["cancelled", "stopped", "flag-off"] as const) {
			resetRoamingMoveMarkForTest();
			beginRoamingMoveSession(7);
			markedOut();
			notified = 0;
			if (reason === "cancelled") cancelRoamingMoveMark(MOVER.iface);
			else clearRoamingMoveMarks(reason);
			expect(roamingMoveMarkState(MOVER.iface)).toEqual({
				state: "ended",
				reason,
			});
			expect(notified).toBe(1);
		}
	});

	test("it expires 20 s after its last renewal", () => {
		withdrawn();
		advance(5_000, survivorsOnly);
		expect(renewRoamingMoveMark(MOVER.iface)).toBe(true);
		// Renewed at 5 s: still marked at 24.75 s.
		advance(MOVE_MARK_EXPIRY_MS - 250, survivorsOnly);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
		advance(500, survivorsOnly);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "expired",
		});
	});

	test("a released mark is not renewed", () => {
		markedOut();
		ready.set(MOVER.iface, false);
		releaseRoamingMoveMark(MOVER.iface);
		expect(renewRoamingMoveMark(MOVER.iface)).toBe(false);
	});

	test("the end of the stream session ends the mark and its hold", () => {
		markedOut();
		endRoamingMoveSession(7);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "session-ended",
		});
		expect(roamingReadmissionHold()).toBe(false);
	});

	test("a new stream session drops an earlier one's marks and holds", () => {
		markedOut();
		cancelRoamingMoveMark(MOVER.iface);
		expect(roamingReadmissionHold()).toBe(true);
		beginRoamingMoveSession(8);
		expect(roamingReadmissionHold()).toBe(false);
	});
});

describe("readmission after the move", () => {
	function released(): void {
		withdrawn();
		releaseRoamingMoveMark(MOVER.iface);
	}

	test("the mark clears only once the radio's carrier has settled", () => {
		ready.set(MOVER.iface, false);
		released();
		advance(2_000, survivorsOnly);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			phase: "released",
		});
		ready.set(MOVER.iface, true);
		notified = 0;
		advance(250, survivorsOnly);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
		advance(MOVE_READMIT_SETTLE_MS, survivorsOnly);
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "released",
		});
		expect(notified).toBe(1);
		expect(publish([MOVER, PARTNER, MODEM], 6)).toEqual(
			names([MOVER, PARTNER, MODEM]),
		);
	});

	test("retried every 5 s until the link is back with a new incarnation", () => {
		released();
		advance(MOVE_READMIT_SETTLE_MS);
		expect(roamingReadmissionHold()).toBe(true);
		const reloads = roamingMoveReloads();
		notified = 0;
		// Back with its old incarnation: the sender never re-registered it.
		clock += 100;
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 3 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingReadmissionHold()).toBe(true);
		advance(MOVE_READMIT_RETRY_MS);
		expect(roamingMoveReloads()).toBe(reloads + 1);
		expect(notified).toBe(1);
		expect(roamingReadmissions()).toEqual([{ ifname: "wlan0", slow: false }]);
		advance(MOVE_READMIT_SLOW_MS - MOVE_READMIT_RETRY_MS);
		expect(roamingMoveReloads()).toBe(reloads + 2);
		expect(roamingReadmissions()).toEqual([{ ifname: "wlan0", slow: true }]);
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 4 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingReadmissionHold()).toBe(false);
		advance(MOVE_READMIT_RETRY_MS);
		expect(roamingMoveReloads()).toBe(reloads + 2);
	});

	test("an open readmission holds the next mark", () => {
		released();
		advance(MOVE_READMIT_SETTLE_MS);
		expect(setRoamingMoveMark(PARTNER.iface)).toEqual({
			ok: false,
			reason: "readmission-hold",
		});
	});

	test("a link the sender never dropped is confirmed by being there", () => {
		markedOut(5);
		cancelRoamingMoveMark(MOVER.iface);
		expect(roamingReadmissionHold()).toBe(true);
		clock += 100;
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 3 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingReadmissionHold()).toBe(false);
	});

	test("a mark that never took the link out leaves no hold", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		releaseRoamingMoveMark(MOVER.iface);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "released",
		});
		expect(roamingReadmissionHold()).toBe(false);
		tickRoamingMoveMarks();
		expect(ticker).toBeUndefined();
	});
});

describe("addresses, families and clocks at the edges", () => {
	/** A report link that names no interface, only its address. */
	const unnamed = (ip: string): ListEntry => ({
		iface: undefined as unknown as string,
		ip,
	});

	test("G19: a report with a link that names no interface offers no mark", () => {
		// Its address could be shared, and its ACK could be the mover's.
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(unnamed(MODEM.ip))]),
		);
		expect(setRoamingMoveMark(MOVER.iface)).toEqual({
			ok: false,
			reason: "no-sender-receipts",
		});
	});

	test("G19: a link vouches only for its own interface and address", () => {
		// A link named wlan2 that carries the partner's address is not wlan1's.
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh({ iface: "wlan2", ip: PARTNER.ip })]),
		);
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
	});

	test("G19: a later write does not lend its survivors to an earlier one", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		const first = applyRoamingMoveMarks([MOVER, PARTNER], live);
		const second = applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live);
		// The partner stops delivering; only the modem, in the second list, does.
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "latched" }), fresh(MODEM)], {
				sampleAgeMs: 0,
			}),
		);
		// The tick ended the mark: the first list may be what the sender holds.
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
		expect(first.holds()).toBe(false);
		expect(second.holds()).toBe(false);
	});

	test("readmission: the link back under a new address confirms", () => {
		withdrawn();
		cancelRoamingMoveMark(MOVER.iface);
		clock += 100;
		noteRoamingDeliveryReport(
			stats(
				[
					fresh(
						{ iface: MOVER.iface, ip: "192.168.180.31" },
						{ incarnation: 4 },
					),
					fresh(PARTNER),
				],
				{ sampleAgeMs: 0 },
			),
		);
		expect(roamingReadmissionHold()).toBe(false);
	});

	test("G19/G20: a later list without the mover keeps its families", () => {
		// The report has no link of the mover yet: its family comes from the list.
		noteRoamingDeliveryReport(stats([fresh(PARTNER), fresh(MODEM)]));
		setRoamingMoveMark(MOVER.iface);
		expect(publish([MOVER, PARTNER, MODEM])).toEqual(names([PARTNER, MODEM]));
		// The carrier rule took the mover out of this list as well.
		expect(publish([PARTNER, MODEM], 2)).toEqual(names([PARTNER, MODEM]));
		noteRoamingDeliveryReport(
			stats([
				fresh(PARTNER, { gate: "latched" }),
				fresh(MODEM, { ackAgeMs: 4_000 }),
			]),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("readmission: an incarnation seen before the link went out is not new", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 3 }), fresh(PARTNER)]),
		);
		setRoamingMoveMark(MOVER.iface);
		// The radio re-registered before the first list left it out.
		clock += 100;
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 4 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
			}),
		);
		expect(publish([MOVER, PARTNER], 5)).toEqual(names([PARTNER]));
		noteRoamingListAdopted(5);
		clock += 100;
		noteRoamingDeliveryReport(stats([fresh(PARTNER)], { sampleAgeMs: 0 }));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			withdrawal: "withdrawn",
		});
		cancelRoamingMoveMark(MOVER.iface);
		clock += 100;
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 4 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingReadmissionHold()).toBe(true);
	});
	test("G19: a mark with no known address family is never published", () => {
		// The report has no link of the mover, and the list has no entry of it.
		noteRoamingDeliveryReport(stats([fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		expect(publish([PARTNER])).toEqual(names([PARTNER]));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "no-survivor",
		});
	});

	test("G19a: a receipt that arrives after 5 s does not count", () => {
		markedOut(5);
		noteRoamingListAdopted(5);
		// No tick ran meanwhile; the first report after the bound has the link gone.
		clock += MOVE_WITHDRAWAL_MS + 100;
		noteRoamingDeliveryReport(survivorsOnly());
		expect(roamingMoveMarkState(MOVER.iface)).toEqual({
			state: "ended",
			reason: "no-withdrawal",
		});
	});

	test("readmission: a sample from the future confirms nothing", () => {
		withdrawn();
		cancelRoamingMoveMark(MOVER.iface);
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 9 }), fresh(PARTNER)], {
				sampleAgeMs: -500,
			}),
		);
		expect(roamingReadmissionHold()).toBe(true);
	});

	test("readmission: a new sender process shows the link back", () => {
		withdrawn();
		cancelRoamingMoveMark(MOVER.iface);
		clock += 100;
		// Its counters start over, so the old incarnation number may recur.
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 3 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
				session: OTHER_SESSION,
			}),
		);
		expect(roamingReadmissionHold()).toBe(false);
	});

	test("G19: the writer's check fails once the mark ended", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], live);
		expect(decision.holds()).toBe(true);
		cancelRoamingMoveMark(MOVER.iface);
		expect(decision.holds()).toBe(false);
		// Without a mark the check never refuses.
		expect(applyRoamingMoveMarks([MOVER, PARTNER], live).holds()).toBe(true);
	});

	test("G19: a refused first list ends the mark at the next check, even when the keeping rule would pass", () => {
		noteRoamingDeliveryReport(stats([fresh(MOVER), fresh(PARTNER)]));
		setRoamingMoveMark(MOVER.iface);
		const decision = applyRoamingMoveMarks([MOVER, PARTNER], live);
		clock += 1_000;
		expect(decision.holds()).toBe(false);
		expect(roamingMoveListsHold()).toBe(false);
		// A new good report does not bring the refused list back.
		noteRoamingDeliveryReport(stats([fresh(PARTNER)], { sampleAgeMs: 0 }));
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
		expect(publish([MOVER, PARTNER])).toEqual(names([MOVER, PARTNER]));
	});

	test("G20: once the sender adopted a newer list, the older one no longer limits survivors", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		applyRoamingMoveMarks([MOVER, PARTNER], live).settle({
			ok: true,
			generation: 1,
		});
		// A modem joined while the radio was out.
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: true,
			generation: 2,
		});
		noteRoamingListAdopted(2);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "latched" }), fresh(MODEM)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
	});

	test("G20: before that adoption, the older list still limits them", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		applyRoamingMoveMarks([MOVER, PARTNER], live).settle({
			ok: true,
			generation: 1,
		});
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: true,
			generation: 2,
		});
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "latched" }), fresh(MODEM)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			reason: "survivor-lost",
		});
	});

	test("G19: no retry signal between a mark's end and the list that puts the link back", () => {
		markedOut(5);
		expect(roamingMoveListsHold()).toBe(true);
		cancelRoamingMoveMark(MOVER.iface);
		// The list without the link may still be what the sender would read.
		expect(roamingMoveListsHold()).toBe(false);
		// A refresh judged then, but whose write failed, changes nothing.
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: false,
		});
		expect(roamingMoveListsHold()).toBe(false);
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: true,
			generation: 6,
		});
		expect(roamingMoveListsHold()).toBe(true);
	});

	test("G19: a list that itself ends the mark already puts the link back", () => {
		markedOut(5);
		// The survivors are gone when the next list is judged.
		clock += 2_000;
		const next = applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live);
		expect(names(next.entries)).toEqual(names([MOVER, PARTNER, MODEM]));
		expect(roamingMoveListsHold()).toBe(false);
		next.settle({ ok: true, generation: 6 });
		expect(roamingMoveListsHold()).toBe(true);
	});

	test("G20: a failed older list is retired by a newer list's adoption too", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		applyRoamingMoveMarks([MOVER, PARTNER], live).settle({ ok: false });
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: true,
			generation: 2,
		});
		noteRoamingListAdopted(2);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "latched" }), fresh(MODEM)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
	});

	test("G19: only a landed list that holds the link releases the retry guard", () => {
		markedOut(5);
		cancelRoamingMoveMark(MOVER.iface);
		// The refresh that puts the link back fails.
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: false,
		});
		// A sample with the link still bound is no proof: the list without it
		// may be on disk, waiting for its sidecar.
		clock += 100;
		noteRoamingDeliveryReport(
			stats([fresh(MOVER, { incarnation: 3 }), fresh(PARTNER)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveListsHold()).toBe(false);
		// A list without the link landing (an older write) changes nothing.
		noteRoamingListLanded([PARTNER, MODEM], 6);
		expect(roamingMoveListsHold()).toBe(false);
		// The writer's own repair lands the list with the link.
		noteRoamingListLanded([MOVER, PARTNER, MODEM], 7);
		expect(roamingMoveListsHold()).toBe(true);
	});

	test("G20: a list the writer repaired on its own retires older ones on adoption", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		applyRoamingMoveMarks([MOVER, PARTNER], live).settle({ ok: false });
		// The caller sees this one fail too; the writer republishes it later.
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({ ok: false });
		noteRoamingListLanded([PARTNER, MODEM], 7);
		expect(roamingMoveCarriedBy(7)).toBe(true);
		noteRoamingListAdopted(7);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "latched" }), fresh(MODEM)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
	});

	test("G20: a list republished under a second generation still retires older ones", () => {
		noteRoamingDeliveryReport(
			stats([fresh(MOVER), fresh(PARTNER), fresh(MODEM)]),
		);
		setRoamingMoveMark(MOVER.iface);
		applyRoamingMoveMarks([MOVER, PARTNER], live).settle({ ok: false });
		applyRoamingMoveMarks([MOVER, PARTNER, MODEM], live).settle({
			ok: true,
			generation: 6,
		});
		// An older rename settles late; the writer republishes the newest list.
		noteRoamingListLanded([PARTNER, MODEM], 8);
		noteRoamingListAdopted(8);
		noteRoamingDeliveryReport(
			stats([fresh(PARTNER, { gate: "latched" }), fresh(MODEM)], {
				sampleAgeMs: 0,
			}),
		);
		expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
			state: "marked",
		});
	});
});
