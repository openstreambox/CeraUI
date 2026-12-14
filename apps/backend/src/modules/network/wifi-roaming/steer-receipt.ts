/**
 * What the sender's own delivery counters say about a planned change of a
 * Wi-Fi radio: whether the links that stay carried the stream just now (the
 * receipt), whether a link is dead although its radio is associated, whether
 * nothing delivers at all, and whether that still holds at the moment a
 * change is about to be sent (the fences).
 *
 * Pure: reports in, verdicts out. Every time is CLOCK_MONOTONIC in ms, the
 * clock the sender samples its report on. Counters compare only within one
 * sender session and one incarnation of a link.
 */

import type { SenderStats } from "@ceraui/srtla-send/control";

/** A report older than this says nothing about the stream. */
export const REPORT_MAX_AGE_MS = 1_500;
/**
 * A link's last confirmed original may be this old: at a send transport
 * included, for what a round decides on at the moment it was sampled.
 */
export const FRESH_ACK_MS = 1_000;
export const RECEIPT_MIN_MS = 3_000;
export const RECEIPT_MAX_MS = 10_000;
export const RECEIPT_SETTLED = 200;
export const RECEIPT_SHARE = 0.8;
export const RECEIPT_DELIVERY = 0.95;
/** The window's rate against its median over this long. */
export const RATE_MEDIAN_MS = 60_000;
export const RATE_FLOOR = 0.5;
export const DEAD_MS = 2_000;
export const DEAD_SENT = 10;
/** A link new to the report has this long to register for the first time. */
export const REGISTER_MS = 10_000;
export const OUTAGE_MS = 3_000;
/**
 * A link held back for a reason other than silence, with nothing sent or
 * confirmed on it for this long, delivers nothing: the sender may latch its
 * gate within a second of the loss and stop counting, so the 2 s rules above
 * never see it.
 */
export const STALL_MS = 5_000;
export const OUTAGE_SENT = 30;
/** The sender samples once a second; a span may miss its length by this. */
const SAMPLE_JITTER_MS = 100;
const SAMPLE_PERIOD_MS = 1_000;

/**
 * The sender's reasons for holding a link it heard nothing on: the pull, and
 * the latch that pull escalates to. Its other reasons mean the link was heard.
 */
const SILENCE: ReadonlySet<string> = new Set(["silence", "silence pull"]);

export type SteerLink = Readonly<{
	/** The interface the link leaves from, `null` when the sender names none. */
	iface: string | null;
	ip: string | null;
	/** Registered with the receiver and heard lately. */
	connected: boolean;
	incarnation: number;
	sent: number;
	acked: number;
	settled: number;
	/** `null` before the first confirmed original of the incarnation. */
	ackAgeMs: number | null;
	gate: "open" | "pulled" | "latched";
	gateReason: string | null;
	gateAgeMs: number;
}>;

export type SteerReport = Readonly<{
	session: string;
	/** When the sender sampled it. */
	sampledMs: number;
	links: readonly SteerLink[];
}>;

/**
 * The delivery report in a sender reply, `undefined` unless every field is
 * there and the sample time is on this host's CLOCK_MONOTONIC.
 */
export function receiptReportOf(
	stats: SenderStats | null | undefined,
): SteerReport | undefined {
	if (!stats || (stats.delivery_report ?? 0) < 1) return undefined;
	const session = stats.sender_session_id;
	const sampledMs = stats.snapshot_mono_ms;
	if (session === undefined || sampledMs === undefined) return undefined;
	if (stats.snapshot_clock !== "monotonic") return undefined;
	const links: SteerLink[] = [];
	for (const l of stats.links) {
		if (
			l.incarnation === undefined ||
			l.originals_sent_total === undefined ||
			l.originals_acked_total === undefined ||
			l.originals_settled_total === undefined ||
			l.payload_gate === undefined ||
			l.payload_gate_age_ms === undefined
		)
			return undefined;
		links.push({
			iface: l.iface ?? null,
			ip: l.ip ?? null,
			connected: l.connected && !l.timed_out,
			incarnation: l.incarnation,
			sent: l.originals_sent_total,
			acked: l.originals_acked_total,
			settled: l.originals_settled_total,
			ackAgeMs: l.last_original_ack_age_ms ?? null,
			gate: l.payload_gate,
			gateReason: l.payload_gate_reason ?? null,
			gateAgeMs: l.payload_gate_age_ms,
		});
	}
	return { session, sampledMs, links };
}

/** A radio can have one link per address family. */
const keyOf = (l: SteerLink) => `${l.iface} ${l.ip}`;

/** The links by interface and address, when each can be told apart. */
export type Membership = ReadonlyMap<
	string,
	Readonly<{ iface: string; incarnation: number }>
>;

export function membershipOf(r: SteerReport): Membership | null {
	const out = new Map<string, { iface: string; incarnation: number }>();
	for (const l of r.links) {
		if (l.iface === null || out.has(keyOf(l))) return null;
		out.set(keyOf(l), { iface: l.iface, incarnation: l.incarnation });
	}
	return out;
}

/** The same links; those on `rebuilt` may have registered again. */
export function sameMembership(
	a: Membership,
	b: Membership,
	rebuilt?: string,
): boolean {
	if (a.size !== b.size) return false;
	for (const [key, { iface, incarnation }] of a) {
		const other = b.get(key);
		if (other === undefined) return false;
		if (iface !== rebuilt && other.incarnation !== incarnation) return false;
	}
	return true;
}

const linksOn = (r: SteerReport, iface: string) =>
	r.links.filter((l) => l.iface === iface);

const linkAt = (r: SteerReport, key: string) =>
	r.links.find((l) => keyOf(l) === key);

/** Age of a report, `null` for one from the future. */
function ageOf(r: SteerReport, now: number): number | null {
	const age = now - r.sampledMs;
	return age >= 0 ? age : null;
}

export function reportUsable(
	r: SteerReport | undefined,
	now: number,
): r is SteerReport {
	if (r === undefined) return false;
	const age = ageOf(r, now);
	return age !== null && age <= REPORT_MAX_AGE_MS;
}

/** Gate open and an original confirmed at most 1 s ago, transport included. */
function delivers(l: SteerLink, age: number): boolean {
	return (
		l.gate === "open" && l.ackAgeMs !== null && l.ackAgeMs + age <= FRESH_ACK_MS
	);
}

/** A link on `iface` has a fresh confirmed original. */
export function deliversNow(
	r: SteerReport | undefined,
	iface: string,
	now: number,
): boolean {
	return deliversSince(r, iface, now, Number.NEGATIVE_INFINITY);
}

/**
 * As `deliversNow`, with that original confirmed after `since` (the report's
 * clock): a radio just reassociated may still show what it sent before.
 */
export function deliversSince(
	r: SteerReport | undefined,
	iface: string,
	now: number,
	since: number,
): boolean {
	if (!reportUsable(r, now)) return false;
	const age = now - r.sampledMs;
	return linksOn(r, iface).some(
		(l) =>
			delivers(l, age) &&
			l.ackAgeMs !== null &&
			r.sampledMs - l.ackAgeMs > since,
	);
}

/**
 * How long ago the last original of a link on `iface` that delivered when it
 * was sampled was confirmed. Round and sample both come once a second: a
 * round may read every sample almost a second late.
 */
export function deliveredAgo(
	r: SteerReport | undefined,
	iface: string,
	now: number,
): number | null {
	if (!reportUsable(r, now)) return null;
	const ages = linksOn(r, iface)
		.filter((l) => delivers(l, 0))
		.map((l) => l.ackAgeMs ?? 0);
	return ages.length === 0 ? null : Math.min(...ages) + now - r.sampledMs;
}

/** Originals the links on `iface` sent over the shortest receipt window. */
export function sentOn(history: ReportHistory, iface: string): number {
	const start = history.before(RECEIPT_MIN_MS);
	const end = history.newest;
	if (start === undefined || end === undefined) return 0;
	return linksOn(end, iface).reduce(
		(sum, l) => sum + (deltaOn(start, l)?.sent ?? 0),
		0,
	);
}

export type StreamState = "streaming" | "idle" | "unavailable";

export function streamState(
	stream: "idle" | "starting" | "streaming",
	r: SteerReport | undefined,
	now: number,
): StreamState {
	if (stream === "idle") return "idle";
	return reportUsable(r, now) ? "streaming" : "unavailable";
}

/** What a link has been through since it entered the report. */
type LinkPast = {
	/** It has been connected since then. */
	connected: boolean;
	/** Since when no report shows it working, `null` while one does. */
	downMs: number | null;
};

/** The reports of one sender session, newest last. */
export class ReportHistory {
	private readonly reports: SteerReport[] = [];
	private past = new Map<string, LinkPast>();
	/** Interfaces on which an original was confirmed in this session. */
	private readonly worked = new Set<string>();

	/** Adds a newer report; a new session drops what came before it. */
	add(r: SteerReport): void {
		const last = this.reports.at(-1);
		if (last !== undefined) {
			if (last.session !== r.session) this.clear();
			else if (r.sampledMs <= last.sampledMs) return;
		}
		this.reports.push(r);
		this.follow(r, last?.session === r.session ? last.sampledMs : null);
		const keep = r.sampledMs - RATE_MEDIAN_MS - RECEIPT_MAX_MS;
		while ((this.reports[0]?.sampledMs ?? keep) < keep) this.reports.shift();
	}

	clear(): void {
		this.reports.length = 0;
		this.past.clear();
		this.worked.clear();
	}

	private follow(r: SteerReport, lastMs: number | null): void {
		const at = r.sampledMs;
		// What a link did in a hole between the reports is not known.
		const joined =
			lastMs !== null && at - lastMs <= 2 * SAMPLE_PERIOD_MS + SAMPLE_JITTER_MS;
		const past = new Map<string, LinkPast>();
		for (const l of r.links) {
			const p = this.past.get(keyOf(l)) ?? {
				connected: false,
				downMs: null,
			};
			if (l.connected) p.connected = true;
			if (l.iface !== null && l.acked > 0) this.worked.add(l.iface);
			if (l.connected && !silent(l) && !this.unanswered(l)) p.downMs = null;
			else if (p.downMs === null || !joined) p.downMs = at;
			past.set(keyOf(l), p);
		}
		this.past = past;
	}

	/** It sent in the last 2 s, and nothing was confirmed. */
	unanswered(l: SteerLink): boolean {
		const start = this.before(DEAD_MS);
		const d = start && deltaOn(start, l);
		return d != null && d.sent >= DEAD_SENT && d.acked === 0;
	}

	/** Held back for 5 s, with nothing sent or confirmed on it in that time. */
	stalled(l: SteerLink): boolean {
		if (l.gate === "open" || l.gateAgeMs < STALL_MS) return false;
		if (l.ackAgeMs !== null && l.ackAgeMs < STALL_MS) return false;
		const start = this.before(STALL_MS);
		const d = start && deltaOn(start, l);
		return d != null && d.sent === 0 && d.acked === 0;
	}

	/**
	 * The sender cannot get a link registered that worked in this session. One
	 * that just entered the report gets longer.
	 */
	givenUp(l: SteerLink): boolean {
		const p = this.past.get(keyOf(l));
		const now = this.newest?.sampledMs;
		if (p === undefined || p.downMs === null || now === undefined) return false;
		if (l.iface === null || !this.worked.has(l.iface)) return false;
		const need = p.connected ? DEAD_MS : REGISTER_MS;
		return now - p.downMs >= need - SAMPLE_JITTER_MS;
	}

	get newest(): SteerReport | undefined {
		return this.reports.at(-1);
	}

	get all(): readonly SteerReport[] {
		return this.reports;
	}

	/** The newest report at least `ms` (less jitter) before the last one. */
	before(ms: number): SteerReport | undefined {
		const end = this.newest;
		if (end === undefined) return undefined;
		const from = [...this.reports]
			.reverse()
			.find((r) => end.sampledMs - r.sampledMs >= ms - SAMPLE_JITTER_MS);
		if (from === undefined) return undefined;
		// A hole in the series: the span says nothing about the last `ms`.
		return end.sampledMs - from.sampledMs <=
			ms + SAMPLE_PERIOD_MS + SAMPLE_JITTER_MS
			? from
			: undefined;
	}
}

type Delta = { sent: number; acked: number; settled: number };

/** The sender heard nothing on it and holds it back. */
const silent = (l: SteerLink) =>
	l.gate !== "open" && SILENCE.has(l.gateReason ?? "");

/** What link `y` counted since report `a`, within one incarnation. */
function deltaOn(a: SteerReport, y: SteerLink): Delta | null {
	const x = linkAt(a, keyOf(y));
	if (x === undefined || x.incarnation !== y.incarnation) return null;
	const d = {
		sent: y.sent - x.sent,
		acked: y.acked - x.acked,
		settled: y.settled - x.settled,
	};
	return d.sent < 0 || d.acked < 0 || d.settled < 0 ? null : d;
}

/**
 * Originals per second across all links. Where one of them cannot be counted
 * (built anew, come or gone), endless: a rate that is too low would lower the
 * median, and let a move go that has to be refused.
 */
function rateBetween(a: SteerReport, b: SteerReport): number {
	const span = b.sampledMs - a.sampledMs;
	if (a.links.length !== b.links.length) return Number.POSITIVE_INFINITY;
	let sent = 0;
	for (const l of b.links) {
		const d = l.iface === null ? null : deltaOn(a, l);
		if (d === null) return Number.POSITIVE_INFINITY;
		sent += d.sent;
	}
	return (sent * 1000) / span;
}

/**
 * Median rate over the last minute, never below the true one; `null` without a
 * minute of reports.
 */
function medianRate(reports: readonly SteerReport[]): number | null {
	const end = reports.at(-1);
	const first = reports[0];
	if (end === undefined || first === undefined) return null;
	if (end.sampledMs - first.sampledMs < RATE_MEDIAN_MS) return null;
	const recent = reports.filter(
		(r) => end.sampledMs - r.sampledMs <= RATE_MEDIAN_MS,
	);
	const rates: number[] = [];
	for (let i = 1; i < recent.length; i++) {
		rates.push(
			rateBetween(recent[i - 1] as SteerReport, recent[i] as SteerReport),
		);
	}
	rates.sort((a, b) => a - b);
	const mid = rates.length >> 1;
	return rates.length % 2 === 1
		? (rates[mid] as number)
		: ((rates[mid - 1] as number) + (rates[mid] as number)) / 2;
}

/** What a planned change was admitted on. */
export type PlannedBaseline = Readonly<{
	session: string;
	sampledMs: number;
	windowMs: number;
	settled: number;
	mover: string;
	stayers: readonly string[];
	membership: Membership;
}>;

export type ReceiptRefusal =
	| "no-report"
	| "mapping"
	| "mover"
	| "no-stayer"
	| "membership"
	| "counters"
	| "settled"
	| "gate"
	| "share"
	| "delivery"
	/** The sender has not run for a minute: there is no usual rate yet. */
	| "first-minute"
	| "rate";

export type ReceiptResult =
	| Readonly<{ ok: true; baseline: PlannedBaseline }>
	| Readonly<{ ok: false; reason: ReceiptRefusal }>;

export type MovePath = "in-bond" | "mark-first";

/**
 * The receipt, over the shortest window ending now in which the links that
 * stay settled enough originals. `sinceMs` is the earliest sample it may
 * start from (the withdrawal, on the mark-first path).
 */
export function findReceipt(
	history: ReportHistory,
	want: Readonly<{ mover: string; path: MovePath; sinceMs?: number }>,
): ReceiptResult {
	const no = (reason: ReceiptRefusal): ReceiptResult => ({ ok: false, reason });
	const end = history.newest;
	if (end === undefined) return no("no-report");
	const membership = membershipOf(end);
	if (membership === null) return no("mapping");
	const ifaces = new Set([...membership.values()].map((l) => l.iface));
	if (ifaces.has(want.mover) !== (want.path === "in-bond")) return no("mover");
	const stayers = [...ifaces].filter((i) => i !== want.mover);
	if (stayers.length === 0) return no("no-stayer");
	const median = medianRate(history.all);
	if (median === null) return no("first-minute");

	const starts = history.all.filter((r) => {
		const span = end.sampledMs - r.sampledMs;
		return (
			span >= RECEIPT_MIN_MS &&
			span <= RECEIPT_MAX_MS &&
			r.sampledMs >= (want.sinceMs ?? Number.NEGATIVE_INFINITY)
		);
	});
	for (const start of [...starts].reverse()) {
		const windowMs = end.sampledMs - start.sampledMs;
		const then = membershipOf(start);
		if (then === null || !sameMembership(then, membership))
			return no("membership");
		let sent = 0;
		let acked = 0;
		let settled = 0;
		let total = 0;
		for (const l of end.links) {
			const d = deltaOn(start, l);
			if (d === null) return no("counters");
			total += d.sent;
			if (l.iface === want.mover) continue;
			sent += d.sent;
			acked += d.acked;
			settled += d.settled;
		}
		if (settled < RECEIPT_SETTLED) continue;
		const open = end.links.every(
			(l) =>
				l.iface === want.mover ||
				(linkAt(start, keyOf(l))?.gate === "open" &&
					l.gate === "open" &&
					l.gateAgeMs >= windowMs),
		);
		if (!open) return no("gate");
		if (sent < RECEIPT_SHARE * total) return no("share");
		if (acked < RECEIPT_DELIVERY * settled) return no("delivery");
		if ((total * 1000) / windowMs < RATE_FLOOR * median) return no("rate");
		return {
			ok: true,
			baseline: {
				session: end.session,
				sampledMs: end.sampledMs,
				windowMs,
				settled,
				mover: want.mover,
				stayers,
				membership,
			},
		};
	}
	return no("settled");
}

/** Where the lists CeraUI published stand with the sender. */
export type ListState = Readonly<{
	/** When the sender adopted the last published list. */
	adoptedMs: number | null;
	/** A list is written or queued that the sender has not adopted. */
	pending: boolean;
}>;

export type FenceRefusal =
	| "no-report"
	| "report-stale"
	| "list"
	| "session"
	| "membership"
	| "stayer-stale"
	| "no-other-link"
	| "recovered"
	| "outage-over"
	| "survivor-back"
	| "mover-carries";

function commonFence(
	base: Readonly<{ session: string; membership: Membership }>,
	r: SteerReport | undefined,
	now: number,
	lists: ListState,
	rebuilt?: string,
): FenceRefusal | null {
	if (r === undefined) return "no-report";
	if (!reportUsable(r, now)) return "report-stale";
	if (
		lists.pending ||
		lists.adoptedMs === null ||
		r.sampledMs <= lists.adoptedMs
	)
		return "list";
	if (r.session !== base.session) return "session";
	const members = membershipOf(r);
	return members === null || !sameMembership(members, base.membership, rebuilt)
		? "membership"
		: null;
}

/** A planned move or lock may be sent now; a refusal says why not. */
export function plannedFence(
	base: PlannedBaseline,
	r: SteerReport | undefined,
	now: number,
	lists: ListState,
): FenceRefusal | null {
	const refused = commonFence(base, r, now, lists);
	if (refused !== null || r === undefined) return refused ?? "no-report";
	const age = now - r.sampledMs;
	return r.links.every((l) => l.iface === base.mover || delivers(l, age))
		? null
		: "stayer-stale";
}

/** A report a rescue or a probe was triggered on. */
export type Trigger = Readonly<{
	session: string;
	sampledMs: number;
	membership: Membership;
	/** Originals sent on each link in that report. */
	sent: ReadonlyMap<string, number>;
}>;

export type DeadTrigger = Trigger & Readonly<{ iface: string }>;

function triggerOf(r: SteerReport, membership: Membership): Trigger {
	return {
		session: r.session,
		sampledMs: r.sampledMs,
		membership,
		sent: new Map(r.links.map((l) => [keyOf(l), l.sent])),
	};
}

/**
 * Every link on `iface` is held for silence, sent and got nothing back, is
 * held back with its counters still, or cannot be registered any more.
 */
function deadOn(history: ReportHistory, end: SteerReport, iface: string) {
	const links = linksOn(end, iface);
	return (
		links.length > 0 &&
		links.every(
			(l) =>
				silent(l) ||
				history.unanswered(l) ||
				history.stalled(l) ||
				history.givenUp(l),
		)
	);
}

/**
 * The radio on `iface` is associated but its link delivered nothing when it
 * was sampled, while another link did, so it is this path and not the
 * receiver. How late the report was read changes nothing about that.
 */
export function deadWhileAssociated(
	history: ReportHistory,
	iface: string,
	now: number,
): DeadTrigger | null {
	const end = history.newest;
	if (!reportUsable(end, now)) return null;
	const membership = membershipOf(end);
	if (membership === null || !deadOn(history, end, iface)) return null;
	return end.links.some((l) => l.iface !== iface && delivers(l, 0))
		? { ...triggerOf(end, membership), iface }
		: null;
}

/**
 * A rescue may be sent now. The sender may have rebuilt the dead link's socket
 * since the trigger; that it is still dead is read again here.
 */
export function rescueFence(
	trigger: DeadTrigger,
	history: ReportHistory,
	now: number,
	lists: ListState,
): FenceRefusal | null {
	const r = history.newest;
	const refused = commonFence(trigger, r, now, lists, trigger.iface);
	if (refused !== null) return refused;
	if (r === undefined) return "no-report";
	const age = now - r.sampledMs;
	return deadWhileAssociated(history, trigger.iface, now) !== null &&
		r.links.some((l) => l.iface !== trigger.iface && delivers(l, age))
		? null
		: "recovered";
}

/**
 * A rescue may first lock the free `partner` in place: some link other than
 * both radios delivers, or the partner does. A lock written where the partner
 * already is does not reassociate it, so it cannot cut the only carrier; the
 * dead radio's move waits for that lock.
 */
export function setupLockFence(
	trigger: DeadTrigger,
	partner: string,
	history: ReportHistory,
	now: number,
	lists: ListState,
): FenceRefusal | null {
	const refused = rescueFence(trigger, history, now, lists);
	if (refused !== null) return refused;
	if (deliversNow(history.newest, partner, now)) return null;
	for (const { iface } of trigger.membership.values())
		if (
			iface !== trigger.iface &&
			iface !== partner &&
			deliversNow(history.newest, iface, now)
		)
			return null;
	return "no-other-link";
}

/**
 * A rushed move may be sent now: no link delivers, the mover's included. A
 * survivor that delivers again makes it an ordinary planned move once more; a
 * mover that delivers again where it is shows that AP still carries, so it
 * stays there and no move goes.
 */
export function rushFence(
	mover: string,
	r: SteerReport | undefined,
	now: number,
): FenceRefusal | null {
	if (r === undefined) return "no-report";
	if (!reportUsable(r, now)) return "report-stale";
	const age = now - r.sampledMs;
	if (r.links.some((l) => l.iface !== mover && delivers(l, age)))
		return "survivor-back";
	return deliversNow(r, mover, now) ? "mover-carries" : null;
}

/** Nothing sent in the last 3 s was confirmed on any link. */
export function nothingDelivers(
	history: ReportHistory,
	now: number,
): (Trigger & Readonly<{ sinceMs: number }>) | null {
	const end = history.newest;
	if (!reportUsable(end, now)) return null;
	const membership = membershipOf(end);
	const start = history.before(OUTAGE_MS);
	const then = start && membershipOf(start);
	if (membership === null || start === undefined || !then) return null;
	if (!sameMembership(then, membership)) return null;
	let sent = 0;
	for (const l of end.links) {
		const d = deltaOn(start, l);
		if (d === null || d.acked > 0) return null;
		sent += d.sent;
	}
	if (sent < OUTAGE_SENT) return null;
	// What was sent and what was confirmed count from the same moment.
	return { ...triggerOf(start, membership), sinceMs: start.sampledMs };
}

/** A probe by `mover`, or the setup lock before it, may be sent now. */
export function probeFence(
	outage: Trigger & Readonly<{ sinceMs: number }>,
	mover: string,
	history: ReportHistory,
	now: number,
	lists: ListState,
): FenceRefusal | null {
	const r = history.newest;
	const refused = commonFence(outage, r, now, lists, mover);
	if (refused !== null || r === undefined) return refused ?? "no-report";
	const since = now - outage.sinceMs;
	const age = now - r.sampledMs;
	const tried = r.links.some((l) => {
		const key = keyOf(l);
		const rebuilt = outage.membership.get(key)?.incarnation !== l.incarnation;
		return l.sent > (rebuilt ? 0 : (outage.sent.get(key) ?? 0));
	});
	const acked = r.links.some(
		(l) => l.ackAgeMs !== null && l.ackAgeMs + age < since,
	);
	return acked || !tried ? "outage-over" : null;
}
