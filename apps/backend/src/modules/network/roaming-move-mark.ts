/*
  A WI-FI LINK TAKEN OUT OF THE BOND FOR A PLANNED ROAMING MOVE.

  The roaming coordinator moves a radio to another access point of the same
  network. When the sender's own receipts cannot show that the other links
  carry the stream with that radio still in the bond, it takes the radio's link
  out first: it sets a `roaming-move` mark here, and the stream session's live
  refresh (`streamloop/srtla-ip-preparation.ts`) leaves the marked link out of
  the list it hands the sender. Nothing else reads the mark: bond membership,
  the netif rows, the operator's toggles and the carrier marks
  (`wifi-carrier-lost.ts`) are untouched.

  The publication rule is stricter than the carrier marks': a marked link is
  left out only while the final list (after the receiver's subnet selection
  and the carrier marks) still holds another entry of each of its address
  families whose sender link has its payload gate open and an original that an
  SRTLA ACK confirmed at most 1 s ago, by the sample's true age (this host's
  CLOCK_MONOTONIC minus the report's `snapshot_mono_ms`). Transmit progress is
  no evidence here: a backup that transmits into a dead path still transmits.
  Without such a survivor the list keeps the link and the mark ends
  (`no-survivor`, or `survivor-lost` once the link has been out).

  The carrier rule runs on the same list first, and the two share one
  decision. A radio that has a carrier mark is no survivor, whether the list
  keeps it or not: its last ACK is from before it lost its access point. That
  is read from the mark itself in every check, the one before the rename
  included, so a mark set after the list was judged counts at once and a
  cleared one stops counting at once. And the list keeps a link that is the
  only backup of a radio the carrier rule took out of it
  ({@link CarrierVerdict}); that mark ends `only-backup`, because a move can
  wait.

  A published mark is checked again on every sender report and every tick,
  with a rule that fits the sender's one sample a second: the survivor's ACK
  was at most 1 s old in the sample, and the sample is at most 1.5 s old. A
  survivor that loses that evidence ends the mark at once and the link goes
  back. The mark also ends on cancel, stop, flag-off, the end of the stream
  session, and 20 s after its last renewal (renewed only while its operation
  runs). Every end notifies the bond publication, whose session refresh runs
  serialized and reloads the sender.

  The withdrawal receipt: the session's adoption check reports a list without
  the link adopted, and a report of the same sender session, sampled after
  that, shows no link from the radio, within 5 s of the first such list.
  Otherwise the mark ends `no-withdrawal`.

  After the move's terminal result the operation releases the mark. It is
  cleared once the carrier has settled and every address of the link's bond row
  is bindable (the carrier watch's readmission conditions). A link that was out
  is then readmitted: the sender report must show it again, with a new
  incarnation. Until it does, a live refresh and sender reload is triggered
  every 5 s, until the link is confirmed or the stream session ends; from 10 s
  on it is reported slow. While a readmission is open, planned moves wait
  (`roamingReadmissionHold`).

  A mark lives in this process only. A launch or a restoration publishes
  without marks, and a new stream session drops every mark and readmission of
  an earlier one.

  No imports of the bond or the network modules: the coordinator writes this,
  the publication and the session read it, and network-interfaces listens.
*/

import { isIP } from "node:net";
import type { SenderLinkStats, SenderStats } from "@ceraui/srtla-send/control";
import { monotonicMs } from "../../helpers/monotonic-clock.ts";
import {
	wifiCarrierDownState,
	wifiCarrierLostMark,
} from "./wifi-carrier-lost.ts";

/** A survivor's last confirmed original may be at most this old. */
export const MOVE_FRESH_ACK_MS = 1_000;
/**
 * A link that is already out stays out while its survivor's last ACK was at
 * most this old when the sender sampled it.
 */
export const MOVE_KEEP_ACK_MS = 1_000;
/** The oldest report that may keep a link out. */
export const MOVE_KEEP_REPORT_MS = 1_500;
/**
 * How often the sender is asked for its report while a mark is set. It samples
 * once a second, so asking once a second too could leave a healthy sample two
 * seconds old.
 */
export const MOVE_POLL_MS = 250;
/** From the first list without the link to the withdrawal receipt. */
export const MOVE_WITHDRAWAL_MS = 5_000;
/** A mark ends this long after its last renewal. */
export const MOVE_MARK_EXPIRY_MS = 20_000;
/** The carrier must hold this long before a released mark clears. */
export const MOVE_READMIT_SETTLE_MS = 250;
/** How often an unconfirmed readmission republishes and reloads. */
export const MOVE_READMIT_RETRY_MS = 5_000;
/** From here on an unconfirmed readmission is reported slow. */
export const MOVE_READMIT_SLOW_MS = 10_000;
/** How often marks and readmissions are checked while any exists. */
export const MOVE_MARK_TICK_MS = 250;

/** One sender link as the delivery report states it. */
export type DeliveryLink = Readonly<{
	iface: SenderLinkStats["iface"];
	ip: SenderLinkStats["ip"];
	incarnation: SenderLinkStats["incarnation"];
	gate: SenderLinkStats["payload_gate"];
	lastOriginalAckAgeMs: SenderLinkStats["last_original_ack_age_ms"];
}>;

/** A sender report this host can age: `snapshot_clock` is `monotonic`. */
export type DeliveryReport = Readonly<{
	session: string;
	/** CLOCK_MONOTONIC ms when the sender sampled it. */
	sampledMs: number;
	links: readonly DeliveryLink[];
}>;

/**
 * The delivery report of a `get_stats` reply, or `undefined` when the sender
 * does not declare one this host can trust: contract version, session id,
 * and a sample time on the host's CLOCK_MONOTONIC.
 */
export function deliveryReportOf(
	stats: SenderStats | null | undefined,
): DeliveryReport | undefined {
	if (!stats) return undefined;
	if (stats.delivery_report === undefined || stats.delivery_report < 1)
		return undefined;
	if (stats.sender_session_id === undefined) return undefined;
	if (stats.snapshot_mono_ms === undefined) return undefined;
	if (stats.snapshot_clock !== "monotonic") return undefined;
	return {
		session: stats.sender_session_id,
		sampledMs: stats.snapshot_mono_ms,
		links: stats.links.map((link) => ({
			iface: link.iface,
			ip: link.ip,
			incarnation: link.incarnation,
			gate: link.payload_gate,
			lastOriginalAckAgeMs: link.last_original_ack_age_ms,
		})),
	};
}

/** The sample's true age at `now`; a sample from the future has none. */
function ageOf(report: DeliveryReport, now: number): number | undefined {
	const age = now - report.sampledMs;
	return Number.isFinite(age) && age >= 0 ? age : undefined;
}

/** Gate open and an original confirmed at most 1 s ago, transport included. */
export function deliversFreshly(
	link: DeliveryLink,
	report: DeliveryReport,
	now: number,
): boolean {
	const age = ageOf(report, now);
	return (
		age !== undefined &&
		link.gate === "open" &&
		link.lastOriginalAckAgeMs !== undefined &&
		link.lastOriginalAckAgeMs + age <= MOVE_FRESH_ACK_MS
	);
}

/**
 * Enough to keep a link out that is already out. The sender samples its report
 * once a second, so a healthy link's ACK age plus the report's age passes 1 s
 * at the end of each second. Both are bounded on their own instead, which
 * notices a dead survivor within 2.5 s.
 */
export function keepsDelivering(
	link: DeliveryLink,
	report: DeliveryReport,
	now: number,
): boolean {
	const age = ageOf(report, now);
	return (
		age !== undefined &&
		age <= MOVE_KEEP_REPORT_MS &&
		link.gate === "open" &&
		link.lastOriginalAckAgeMs !== undefined &&
		link.lastOriginalAckAgeMs <= MOVE_KEEP_ACK_MS
	);
}

type DeliveryRule = typeof deliversFreshly;

/** A list entry: the source address and the interface it leaves from. */
export type ListEntry = Readonly<{
	ip: string;
	iface: string;
	parentIface?: string | undefined;
}>;

/**
 * The one report link for `entry`: it names the entry's interface and
 * carries its address. A link that names no interface never vouches: its
 * address could be shared, and its ACK could be the mover's.
 */
function linkFor(
	entry: ListEntry,
	report: DeliveryReport,
): DeliveryLink | undefined {
	const matches = report.links.filter(
		(link) => link.iface === entry.iface && link.ip === entry.ip,
	);
	return matches.length === 1 ? matches[0] : undefined;
}

/** `entry` is a survivor: not a translator row, and delivering by `rule`. */
function survives(
	entry: ListEntry,
	report: DeliveryReport | undefined,
	now: number | undefined,
	rule: DeliveryRule,
): boolean {
	if (report === undefined || now === undefined) return false;
	if (entry.parentIface !== undefined) return false;
	const link = linkFor(entry, report);
	return link !== undefined && rule(link, report, now);
}

const belongsTo = (entry: ListEntry, ifname: string) =>
	entry.iface === ifname || entry.parentIface === ifname;

/** Each of `families` (never none) has a survivor among `others`. */
function survivorsCover(
	families: ReadonlySet<number>,
	others: readonly ListEntry[],
	report: DeliveryReport | undefined,
	now: number | undefined,
	rule: DeliveryRule,
): boolean {
	if (families.size === 0) return false;
	for (const family of families) {
		if (
			!others.some(
				(entry) =>
					isIP(entry.ip) === family && survives(entry, report, now, rule),
			)
		)
			return false;
	}
	return true;
}

/**
 * Every report link that may leave from `ifname` or one of `ips`: for the
 * absence check and the baseline, where counting too many is the safe side.
 */
function linksOf(
	report: DeliveryReport,
	ifname: string,
	ips: ReadonlySet<string>,
): DeliveryLink[] {
	return report.links.filter((link) =>
		link.iface !== undefined
			? link.iface === ifname
			: link.ip !== undefined && ips.has(link.ip),
	);
}

/** Why a mark ended. */
export type MoveMarkEnd =
	| "no-survivor"
	| "survivor-lost"
	| "only-backup"
	| "no-withdrawal"
	| "expired"
	| "released"
	| "cancelled"
	| "stopped"
	| "flag-off"
	| "netdev-gone"
	| "session-ended";

export type MoveMarkRefusal =
	| "no-session"
	| "busy"
	| "readmission-hold"
	| "no-sender-receipts";

export type MoveMarkState =
	| Readonly<{
			state: "marked";
			phase: "pending" | "released";
			/** `out`: a list without the link was written; `withdrawn`: receipt in. */
			withdrawal: "not-out" | "out" | "withdrawn";
	  }>
	| Readonly<{ state: "ended"; reason: MoveMarkEnd }>;

type Mark = {
	readonly ifname: string;
	readonly ifindex: number | undefined;
	readonly generation: number;
	/** The sender session the mark was set under. */
	readonly session: string;
	/** The radio's incarnations before it went out. */
	readonly incarnations: Set<number>;
	phase: "pending" | "released";
	renewedAt: number;
	/** The link's source addresses, from the report and every list judged. */
	ips: Set<string>;
	/** Every address family the link was seen with; never shrinks. */
	families: Set<number>;
	/** A list without the link was handed to the writer. */
	out: boolean;
	/** The writer's check refused the list that was to take the link out. */
	refused: boolean;
	/** When a list without the link first went to the writer. */
	firstOutAt: number | undefined;
	/** The writer generations of lists that left the link out. */
	outGenerations: Set<number>;
	/**
	 * Every list that left the link out and that the sender may still read:
	 * every writer generation it was written under (the caller's write and
	 * any republication of the same rows); none while unsettled or failed
	 * (it may still have landed).
	 */
	lists: {
		/** Judging order, across every list the live refresh judged. */
		seq: number;
		gens: Set<number>;
		rows: readonly ListEntry[];
	}[];
	/** The rows all of `lists` kept: whichever the sender reads, it holds these. */
	survivors: readonly ListEntry[];
	adoptedAt: number | undefined;
	withdrawnAt: number | undefined;
	readySince: number | undefined;
};

type Readmission = {
	readonly ifname: string;
	readonly generation: number;
	readonly ips: ReadonlySet<string>;
	readonly incarnations: ReadonlySet<number>;
	/** The sender session the link went out under. */
	readonly session: string;
	/** The sender had confirmably dropped the link. */
	readonly withdrawn: boolean;
	readonly clearedAt: number;
	lastTriggerAt: number;
};

export type RoamingReadmission = Readonly<{
	ifname: string;
	/** Unconfirmed for 10 s or more. */
	slow: boolean;
}>;

export type RoamingMoveMarkDeps = {
	/** CLOCK_MONOTONIC in ms; `undefined` when unreadable. */
	readonly now: () => number | undefined;
	readonly setInterval: (callback: () => void, ms: number) => unknown;
	readonly clearInterval: (timer: unknown) => void;
	/** The carrier watch's readmission conditions hold for `ifname` right now. */
	readonly readmissionReady: (ifname: string) => boolean;
	/** `ifname` has a carrier mark right now: its link is nobody's survivor. */
	readonly carrierLost: (ifname: string) => boolean;
};

function readMonotonic(): number | undefined {
	try {
		return monotonicMs();
	} catch {
		return undefined;
	}
}

/** Carrier up and unmarked; the addresses check is wired by `main.ts`. */
let addressesHeld: (ifname: string) => boolean = () => true;

const defaultDeps: RoamingMoveMarkDeps = {
	now: readMonotonic,
	setInterval: (callback, ms) => {
		const timer = setInterval(callback, ms);
		(timer as { unref?: () => void }).unref?.();
		return timer;
	},
	clearInterval: (timer) =>
		clearInterval(timer as ReturnType<typeof setInterval>),
	readmissionReady: (ifname) =>
		wifiCarrierDownState(ifname) === undefined &&
		wifiCarrierLostMark(ifname) === undefined &&
		addressesHeld(ifname),
	carrierLost: (ifname) => wifiCarrierLostMark(ifname) !== undefined,
};

let deps: RoamingMoveMarkDeps = defaultDeps;
/** Counts the ends of marks whose link was out. */
let outEnds = 0;
/** Counts the lists the live refresh judged with a mark set. */
let judgedLists = 0;
/**
 * The `outEnds` value a list must have been judged after to undo the last
 * such end, until that list is written. Meanwhile an older list without the
 * link may still be what the sender would read on a signal.
 */
let reversalAfter: number | undefined;
/** The links the pending reversal must put back. */
const reversalMovers = new Set<string>();
const marks = new Map<string, Mark>();
const ended = new Map<string, MoveMarkEnd>();
const readmissions = new Map<string, Readmission>();
const listeners = new Set<() => void>();
let report: DeliveryReport | undefined;
let session: number | undefined;
let reloads = 0;
let ticker: unknown;

/** `main.ts`: a marked radio is readmitted only with its addresses bindable. */
export function configureRoamingMoveMark(options: {
	readonly addressesHeld: (ifname: string) => boolean;
}): void {
	addressesHeld = options.addressesHeld;
}

function notify(): void {
	for (const listener of listeners) listener();
}

/** Called after a mark was cleared or a readmission is retried. */
export function onRoamingMoveMarkChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * Marks cleared and readmissions retried so far. The stream session's
 * refresh reloads the sender when this moved, even for an unchanged list.
 */
export function roamingMoveReloads(): number {
	return reloads;
}

function syncTicker(): void {
	const busy = marks.size > 0 || readmissions.size > 0;
	if (busy && ticker === undefined)
		ticker = deps.setInterval(tickRoamingMoveMarks, MOVE_MARK_TICK_MS);
	else if (!busy && ticker !== undefined) {
		deps.clearInterval(ticker);
		ticker = undefined;
	}
}

/** End `mark`; a link that was out is tracked until it is readmitted. */
function end(mark: Mark, reason: MoveMarkEnd, publish = true): void {
	if (marks.get(mark.ifname) !== mark) return;
	marks.delete(mark.ifname);
	ended.set(mark.ifname, reason);
	const now = deps.now() ?? Number.NEGATIVE_INFINITY;
	if (mark.out && reason !== "session-ended") {
		readmissions.set(mark.ifname, {
			ifname: mark.ifname,
			generation: mark.generation,
			ips: new Set(mark.ips),
			incarnations: mark.incarnations,
			session: mark.session,
			withdrawn: mark.withdrawnAt !== undefined,
			clearedAt: now,
			lastTriggerAt: now,
		});
	}
	if (mark.out) {
		reversalAfter = ++outEnds;
		reversalMovers.add(mark.ifname);
	}
	syncTicker();
	if (publish && mark.out) {
		reloads++;
		notify();
	}
}

/** Lists judged at `judged` (an `outEnds` value) were written: `ok` or not. */
function noteWritten(judged: number, ok: boolean): void {
	if (ok && reversalAfter !== undefined && judged >= reversalAfter)
		releaseReversal();
}

function releaseReversal(): void {
	reversalAfter = undefined;
	reversalMovers.clear();
}

const rowKey = (entry: ListEntry) => `${entry.iface} ${entry.ip}`;

/** The rows that identify a list: translator rows may be dropped at write time. */
function rowsOf(rows: readonly ListEntry[]): Set<string> {
	return new Set(
		rows.filter((entry) => entry.parentIface === undefined).map(rowKey),
	);
}

/**
 * An IP list reached disk (`srtla.ts`), from the live refresh or from the
 * writer's own repair. A list that holds every link a pending reversal must
 * put back releases the retry guard. A written list with the rows of a list
 * that left a link out gives that list its generation, so the sender's
 * adoption of it retires older lists.
 */
export function noteRoamingListLanded(
	entries: readonly ListEntry[],
	generation: number | undefined,
): void {
	if (
		reversalAfter !== undefined &&
		reversalMovers.size > 0 &&
		[...reversalMovers].every((ifname) =>
			entries.some((entry) => belongsTo(entry, ifname)),
		)
	)
		releaseReversal();
	if (generation === undefined) return;
	const landed = rowsOf(entries);
	const same = (rows: readonly ListEntry[]) => {
		const own = rowsOf(rows);
		return own.size === landed.size && [...own].every((key) => landed.has(key));
	};
	for (const mark of marks.values()) {
		// The newest list with these rows: a republication writes the newest.
		const match = mark.lists.filter((list) => same(list.rows)).at(-1);
		if (match === undefined) continue;
		match.gens.add(generation);
		mark.outGenerations.add(generation);
	}
}

/** The rows every list in `lists` kept. */
function intersect(
	lists: readonly { readonly rows: readonly ListEntry[] }[],
): ListEntry[] {
	const key = (entry: ListEntry) => `${entry.iface} ${entry.ip}`;
	const [first, ...rest] = lists;
	if (first === undefined) return [];
	const sets = rest.map((list) => new Set(list.rows.map(key)));
	return first.rows.filter((entry) => sets.every((set) => set.has(key(entry))));
}

/**
 * Take `ifname`'s link out of the bond for a planned move. Needs a stream
 * session that follows the networks, a sender report this host can age, no
 * other mark and no open readmission.
 */
export function setRoamingMoveMark(
	ifname: string,
	options: { readonly ifindex?: number } = {},
): { readonly ok: true } | { readonly ok: false; reason: MoveMarkRefusal } {
	if (session === undefined) return { ok: false, reason: "no-session" };
	if (marks.size > 0) return { ok: false, reason: "busy" };
	if (readmissions.size > 0) return { ok: false, reason: "readmission-hold" };
	const now = deps.now();
	// Every link must name its interface (the sender does with a bind map):
	// a link that names none can be neither a survivor nor the radio's return.
	if (
		report === undefined ||
		now === undefined ||
		report.links.some((link) => link.iface === undefined)
	)
		return { ok: false, reason: "no-sender-receipts" };
	const incarnations = new Set<number>();
	const ips = new Set<string>();
	for (const link of report.links) {
		if (link.iface !== ifname) continue;
		if (link.incarnation !== undefined) incarnations.add(link.incarnation);
		if (link.ip !== undefined) ips.add(link.ip);
	}
	marks.set(ifname, {
		ifname,
		ifindex: options.ifindex,
		generation: session,
		session: report.session,
		incarnations,
		phase: "pending",
		renewedAt: now,
		ips,
		families: new Set([...ips].map((ip) => isIP(ip)).filter((f) => f > 0)),
		out: false,
		refused: false,
		firstOutAt: undefined,
		outGenerations: new Set(),
		lists: [],
		survivors: [],
		adoptedAt: undefined,
		withdrawnAt: undefined,
		readySince: undefined,
	});
	ended.delete(ifname);
	syncTicker();
	notify();
	return { ok: true };
}

/** Keep a pending mark alive; a released or ended one is not renewed. */
export function renewRoamingMoveMark(ifname: string): boolean {
	const mark = marks.get(ifname);
	const now = deps.now();
	if (mark?.phase !== "pending" || now === undefined) return false;
	mark.renewedAt = now;
	return true;
}

/** The move has its terminal result: clear the mark once the link is ready. */
export function releaseRoamingMoveMark(ifname: string): void {
	const mark = marks.get(ifname);
	if (!mark) return;
	mark.phase = "released";
	tickRoamingMoveMarks();
}

/** End one mark at once (cancel, stop, flag-off). */
export function cancelRoamingMoveMark(
	ifname: string,
	reason: "cancelled" | "stopped" | "flag-off" = "cancelled",
): void {
	const mark = marks.get(ifname);
	if (mark) end(mark, reason);
}

/** End every mark at once (stop, flag-off). */
export function clearRoamingMoveMarks(
	reason: "cancelled" | "stopped" | "flag-off",
): void {
	for (const mark of [...marks.values()]) end(mark, reason);
}

export function roamingMoveMarkState(
	ifname: string,
): MoveMarkState | undefined {
	const mark = marks.get(ifname);
	if (mark)
		return {
			state: "marked",
			phase: mark.phase,
			withdrawal:
				mark.withdrawnAt !== undefined
					? "withdrawn"
					: mark.firstOutAt !== undefined
						? "out"
						: "not-out",
		};
	const reason = ended.get(ifname);
	return reason === undefined ? undefined : { state: "ended", reason };
}

/** A link out for a move is not confirmed back yet: no planned move starts. */
export function roamingReadmissionHold(): boolean {
	return readmissions.size > 0;
}

export function roamingReadmissions(): readonly RoamingReadmission[] {
	const now = deps.now();
	return [...readmissions.values()].map((r) => ({
		ifname: r.ifname,
		slow: now !== undefined && now - r.clearedAt >= MOVE_READMIT_SLOW_MS,
	}));
}

/** The latest sender report the marks are judged on. */
export function roamingDeliveryReport(): DeliveryReport | undefined {
	return report;
}

/** A sender reply from the owned sender (the roaming observer's poll). */
export function noteRoamingDeliveryReport(
	stats: SenderStats | null | undefined,
): void {
	const next = deliveryReportOf(stats);
	if (next === undefined) return;
	// Replies can overtake each other only within one session.
	if (
		report !== undefined &&
		report.session === next.session &&
		next.sampledMs < report.sampledMs
	)
		return;
	report = next;
	if (marks.size > 0 || readmissions.size > 0) tickRoamingMoveMarks();
}

/**
 * A stream session starts following the networks. Marks and readmissions of
 * an earlier session go: its sender, and so its list, are gone.
 */
export function beginRoamingMoveSession(generation: number): void {
	if (session !== undefined && session !== generation)
		endRoamingMoveSession(session);
	session = generation;
}

/** The session stops following the networks: its marks and holds end. */
export function endRoamingMoveSession(generation: number): void {
	if (session !== generation) return;
	session = undefined;
	for (const mark of [...marks.values()])
		if (mark.generation === generation) end(mark, "session-ended", false);
	for (const r of [...readmissions.values()])
		if (r.generation === generation) readmissions.delete(r.ifname);
	// Its sender is retired with it; the next launch starts mark-free.
	releaseReversal();
	syncTicker();
}

/** The current session's live list leaves a marked link out. */
export function roamingMoveCarriedBy(generation: number): boolean {
	for (const mark of marks.values())
		if (mark.outGenerations.has(generation)) return true;
	return false;
}

/**
 * The adoption check saw the sender adopt the list of `generation`. Written
 * lists older than that are behind the sender now (the writer only ever
 * republishes its newest list), so their rows no longer limit the survivors.
 */
export function noteRoamingListAdopted(generation: number): void {
	const now = deps.now();
	if (now === undefined) return;
	for (const mark of marks.values()) {
		if (!mark.outGenerations.has(generation)) continue;
		mark.adoptedAt ??= now;
		// Every list judged before the adopted one is behind the sender, written
		// or not: the writer never lands an older list after a newer one.
		const adopted = mark.lists.find((list) => list.gens.has(generation));
		if (adopted !== undefined)
			mark.lists = mark.lists.filter((list) => list.seq >= adopted.seq);
		mark.survivors = intersect(mark.lists);
	}
	tickRoamingMoveMarks();
}

/** What the live refresh hands the writer, and how to record the result. */
export type RoamingMoveDecision = Readonly<{
	entries: ListEntry[];
	/**
	 * Every mark this list leaves out is still set and still has its
	 * survivors, right now: by the strict rule for a link this list takes out
	 * for the first time, by the keeping rule for one that is out already. The writer asks before it renames the list and
	 * before the sender is told to reload it.
	 */
	holds(): boolean;
	/** After the write: the publication that carried `entries`. */
	settle(publication: { ok: boolean; generation?: number }): void;
}>;

/**
 * What the carrier rule, which judges the same list first, decided on it
 * (`streaming/streamloop/srtla-ip-preparation.ts`).
 */
export type CarrierVerdict = Readonly<{
	/**
	 * A radio without carrier left this list with no backup but the links of
	 * this interface: they stay.
	 */
	onlyBackup(ifname: string): boolean;
}>;

const NO_CARRIER_VERDICT: CarrierVerdict = { onlyBackup: () => false };

/**
 * The rows that can be a survivor. A radio with a carrier mark is none,
 * however fresh its last ACK: read now, not when the list was judged.
 */
const withCarrier = (rows: readonly ListEntry[]): ListEntry[] =>
	rows.filter((entry) => !deps.carrierLost(entry.iface));

/** Taking a link out needs the strict rule, leaving it out the keeping one. */
const ruleFor = (out: boolean): DeliveryRule =>
	out ? keepsDelivering : deliversFreshly;

/** `mark` is still set, under its session, with a survivor in `list`. */
function stillOut(
	mark: Mark,
	list: readonly ListEntry[],
	now: number | undefined,
	rule: DeliveryRule = keepsDelivering,
): boolean {
	return (
		marks.get(mark.ifname) === mark &&
		report?.session === mark.session &&
		survivorsCover(
			mark.families,
			withCarrier(list.filter((entry) => !belongsTo(entry, mark.ifname))),
			report,
			now,
			rule,
		)
	);
}

/**
 * Every published mark still holds in every list that left its link out.
 * The adoption check asks before it signals the sender again: a list can be
 * on disk before its publication is recorded.
 */
export function roamingMoveListsHold(): boolean {
	// A mark whose link was out has ended, and the list that puts the link
	// back is not written yet: the sender could still read the old one.
	if (reversalAfter !== undefined) return false;
	const now = deps.now();
	for (const mark of marks.values())
		if (
			mark.refused ||
			(mark.firstOutAt !== undefined && !stillOut(mark, mark.survivors, now))
		)
			return false;
	return true;
}

/**
 * THE PUBLICATION RULE, applied by the stream session's live refresh to its
 * final list. Each marked link is left out only when every address family it
 * has in the list keeps another entry that delivers freshly (gate open, an
 * original ACKed within 1 s by the sample's true age); one that is out already
 * stays out by the keeping rule (`keepsDelivering`). A marked link that cannot be left out stays and its mark ends. A mark on a netdev that has
 * been replaced (`live` false) ends. A radio with a carrier mark is no
 * survivor, and a mark on an interface that the carrier rule's removals from
 * the same list rest on ends, whatever that link's survivors show.
 */
export function applyRoamingMoveMarks<E extends ListEntry>(
	entries: readonly E[],
	live: (ifname: string, ifindex: number | undefined) => boolean,
	carrier: CarrierVerdict = NO_CARRIER_VERDICT,
): Readonly<{
	entries: E[];
	holds: RoamingMoveDecision["holds"];
	settle: RoamingMoveDecision["settle"];
}> {
	if (marks.size === 0) {
		const judged = outEnds;
		return {
			entries: [...entries],
			holds: () => true,
			settle: (publication) => noteWritten(judged, publication.ok),
		};
	}
	const now = deps.now();
	for (const mark of [...marks.values()]) {
		if (!live(mark.ifname, mark.ifindex)) end(mark, "netdev-gone", false);
	}
	const marked = [...marks.values()];
	const isMarked = (entry: ListEntry) =>
		marked.some((mark) => belongsTo(entry, mark.ifname));
	const others = withCarrier(entries.filter((entry) => !isMarked(entry)));
	const out: Mark[] = [];
	// This list takes these links out for the first time.
	const first = new Set<Mark>();
	for (const mark of marked) {
		const mover = entries.filter((entry) => belongsTo(entry, mark.ifname));
		for (const entry of mover) {
			mark.ips.add(entry.ip);
			mark.families.add(isIP(entry.ip));
		}
		if (mark.session !== report?.session) {
			end(mark, mark.out ? "survivor-lost" : "no-survivor", false);
			continue;
		}
		// Before it first goes out: every incarnation it may have now.
		if (!mark.out && report !== undefined)
			for (const link of linksOf(report, mark.ifname, mark.ips))
				if (link.incarnation !== undefined)
					mark.incarnations.add(link.incarnation);
		// A link with no known family has nothing a survivor could cover.
		if (
			!survivorsCover(mark.families, others, report, now, ruleFor(mark.out))
		) {
			end(mark, mark.out ? "survivor-lost" : "no-survivor", false);
			continue;
		}
		// The move rule alone would let the link go, but a radio without
		// carrier left this list on its word.
		if (carrier.onlyBackup(mark.ifname)) {
			end(mark, "only-backup", false);
			continue;
		}
		out.push(mark);
		if (!mark.out) first.add(mark);
	}
	const kept = entries.filter(
		(entry) => !out.some((mark) => belongsTo(entry, mark.ifname)),
	);
	// Out from the moment the writer gets the list: a write that fails or
	// lands late may still reach the sender, so the withdrawal bound and the
	// survivor checks run from here, whatever the write's outcome.
	const written: ListEntry[] = kept.map(({ ip, iface, parentIface }) => ({
		ip,
		iface,
		parentIface,
	}));
	// After the ends above: this list already puts their links back.
	const judged = outEnds;
	const list = {
		seq: ++judgedLists,
		gens: new Set<number>(),
		rows: written,
	};
	for (const mark of out) {
		// Only rows every such list kept count, whichever one the sender holds.
		mark.lists.push(list);
		mark.survivors = intersect(mark.lists);
		mark.out = true;
		if (now !== undefined) mark.firstOutAt ??= now;
	}
	return {
		entries: kept,
		// Judged on the rows every list that left the link out kept, so a
		// later list never lends its survivors to this one.
		holds: () => {
			const at = deps.now();
			return out.every((mark) => {
				const rule = ruleFor(!first.has(mark));
				if (stillOut(mark, mark.survivors, at, rule)) return true;
				// The link was never taken out: the next check ends the mark.
				if (first.has(mark)) mark.refused = true;
				return false;
			});
		},
		settle: (publication) => {
			noteWritten(judged, publication.ok);
			if (!publication.ok || publication.generation === undefined) return;
			list.gens.add(publication.generation);
			for (const mark of out)
				if (marks.get(mark.ifname) === mark)
					mark.outGenerations.add(publication.generation);
		},
	};
}

/** One check of every mark and readmission (the ticker, and every report). */
export function tickRoamingMoveMarks(): void {
	const now = deps.now();
	if (now === undefined) {
		syncTicker();
		return;
	}
	for (const mark of [...marks.values()]) {
		if (now - mark.renewedAt > MOVE_MARK_EXPIRY_MS) {
			end(mark, "expired");
			continue;
		}
		if (
			mark.refused ||
			(mark.firstOutAt !== undefined && !stillOut(mark, mark.survivors, now))
		) {
			end(mark, "survivor-lost");
			continue;
		}
		if (mark.firstOutAt !== undefined && mark.withdrawnAt === undefined) {
			// Past the bound, a late receipt does not count.
			if (now - mark.firstOutAt > MOVE_WITHDRAWAL_MS) {
				end(mark, "no-withdrawal");
				continue;
			}
			if (
				mark.adoptedAt !== undefined &&
				report !== undefined &&
				report.session === mark.session &&
				report.sampledMs >= mark.adoptedAt &&
				report.sampledMs <= now &&
				linksOf(report, mark.ifname, mark.ips).length === 0
			)
				mark.withdrawnAt = now;
		}
		if (mark.phase === "released") {
			// Never out: nothing to wait for.
			if (!mark.out) {
				end(mark, "released");
				continue;
			}
			if (!deps.readmissionReady(mark.ifname)) mark.readySince = undefined;
			else mark.readySince ??= now;
			if (
				mark.readySince !== undefined &&
				now - mark.readySince >= MOVE_READMIT_SETTLE_MS
			)
				end(mark, "released");
		}
	}
	for (const r of [...readmissions.values()]) {
		// Back: surely its link, in a sample taken after the clear and not
		// from the future, and new unless the sender never dropped it. A new
		// sender process has new incarnations throughout.
		const back =
			report !== undefined &&
			report.sampledMs > r.clearedAt &&
			report.sampledMs <= now &&
			report.links.some(
				(link) =>
					link.iface === r.ifname &&
					(!r.withdrawn ||
						report?.session !== r.session ||
						(link.incarnation !== undefined &&
							!r.incarnations.has(link.incarnation))),
			);
		if (back) {
			readmissions.delete(r.ifname);
			continue;
		}
		if (now - r.lastTriggerAt >= MOVE_READMIT_RETRY_MS) {
			r.lastTriggerAt = now;
			reloads++;
			notify();
		}
	}
	syncTicker();
}

/** Test-only: replace the clock, timers and readiness; `null` restores. */
export function setRoamingMoveMarkDepsForTest(
	next: Partial<RoamingMoveMarkDeps> | null,
): void {
	if (ticker !== undefined) deps.clearInterval(ticker);
	ticker = undefined;
	deps = next === null ? defaultDeps : { ...defaultDeps, ...next };
	syncTicker();
}

/** Test-only: forget every mark, report, readmission and session. */
export function resetRoamingMoveMarkForTest(): void {
	if (ticker !== undefined) deps.clearInterval(ticker);
	ticker = undefined;
	marks.clear();
	ended.clear();
	readmissions.clear();
	report = undefined;
	session = undefined;
	outEnds = 0;
	judgedLists = 0;
	releaseReversal();
	addressesHeld = () => true;
}
