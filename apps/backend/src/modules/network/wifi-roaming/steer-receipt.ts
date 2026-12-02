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
/** A link's last confirmed original may be this old, transport included. */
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
export const OUTAGE_MS = 3_000;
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

/** Interface to incarnation, when every link leaves from its own interface. */
export type Membership = ReadonlyMap<string, number>;

export function membershipOf(r: SteerReport): Membership | null {
	const out = new Map<string, number>();
	for (const l of r.links) {
		if (l.iface === null || out.has(l.iface)) return null;
		out.set(l.iface, l.incarnation);
	}
	return out;
}

export function sameMembership(a: Membership, b: Membership): boolean {
	if (a.size !== b.size) return false;
	for (const [iface, inc] of a) if (b.get(iface) !== inc) return false;
	return true;
}

const linkOn = (r: SteerReport, iface: string) =>
	r.links.find((l) => l.iface === iface);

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

/** The link on `iface` has a fresh confirmed original. */
export function deliversNow(
	r: SteerReport | undefined,
	iface: string,
	now: number,
): boolean {
	if (!reportUsable(r, now)) return false;
	const l = linkOn(r, iface);
	return l !== undefined && delivers(l, now - r.sampledMs);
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

/** The reports of one sender session, newest last. */
export class ReportHistory {
	private readonly reports: SteerReport[] = [];

	/** Adds a newer report; a new session drops what came before it. */
	add(r: SteerReport): void {
		const last = this.reports.at(-1);
		if (last !== undefined) {
			if (last.session !== r.session) this.reports.length = 0;
			else if (r.sampledMs <= last.sampledMs) return;
		}
		this.reports.push(r);
		const keep = r.sampledMs - RATE_MEDIAN_MS - RECEIPT_MAX_MS;
		while ((this.reports[0]?.sampledMs ?? keep) < keep) this.reports.shift();
	}

	clear(): void {
		this.reports.length = 0;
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

/** What `iface` counted between two reports of one incarnation. */
function deltaOn(a: SteerReport, b: SteerReport, iface: string): Delta | null {
	const x = linkOn(a, iface);
	const y = linkOn(b, iface);
	if (x === undefined || y === undefined) return null;
	if (x.incarnation !== y.incarnation) return null;
	const d = {
		sent: y.sent - x.sent,
		acked: y.acked - x.acked,
		settled: y.settled - x.settled,
	};
	return d.sent < 0 || d.acked < 0 || d.settled < 0 ? null : d;
}

/** Originals per second across every link both reports count. */
function rateBetween(a: SteerReport, b: SteerReport): number | null {
	const span = b.sampledMs - a.sampledMs;
	if (span <= 0) return null;
	let sent = 0;
	let seen = 0;
	for (const l of b.links) {
		if (l.iface === null) continue;
		const d = deltaOn(a, b, l.iface);
		if (d === null) continue;
		seen += 1;
		sent += d.sent;
	}
	return seen === 0 ? null : (sent * 1000) / span;
}

/** Median rate over the last minute, `null` without a minute of reports. */
function medianRate(reports: readonly SteerReport[]): number | null {
	const end = reports.at(-1);
	const first = reports[0];
	if (end === undefined || first === undefined) return null;
	if (
		end.sampledMs - first.sampledMs <
		RATE_MEDIAN_MS - SAMPLE_PERIOD_MS - SAMPLE_JITTER_MS
	)
		return null;
	const recent = reports.filter(
		(r) => end.sampledMs - r.sampledMs <= RATE_MEDIAN_MS,
	);
	const rates: number[] = [];
	for (let i = 1; i < recent.length; i++) {
		const rate = rateBetween(
			recent[i - 1] as SteerReport,
			recent[i] as SteerReport,
		);
		if (rate !== null) rates.push(rate);
	}
	if (rates.length === 0) return null;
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
	if (membership.has(want.mover) !== (want.path === "in-bond"))
		return no("mover");
	const stayers = [...membership.keys()].filter((i) => i !== want.mover);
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
		for (const iface of membership.keys()) {
			const d = deltaOn(start, end, iface);
			if (d === null) return no("counters");
			total += d.sent;
			if (iface === want.mover) continue;
			sent += d.sent;
			acked += d.acked;
			settled += d.settled;
		}
		if (settled < RECEIPT_SETTLED) continue;
		const open = stayers.every((iface) => {
			const a = linkOn(start, iface);
			const b = linkOn(end, iface);
			return (
				a?.gate === "open" && b?.gate === "open" && b.gateAgeMs >= windowMs
			);
		});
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
	| "outage-over";

function commonFence(
	base: Readonly<{ session: string; membership: Membership }>,
	r: SteerReport | undefined,
	now: number,
	lists: ListState,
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
	return members === null || !sameMembership(members, base.membership)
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
	return base.stayers.every((iface) => deliversNow(r, iface, now))
		? null
		: "stayer-stale";
}

/** A report a rescue or a probe was triggered on. */
export type Trigger = Readonly<{
	session: string;
	sampledMs: number;
	membership: Membership;
	/** Originals sent on all links in that report. */
	sent: number;
}>;

export type DeadTrigger = Trigger & Readonly<{ iface: string }>;

const totalSent = (r: SteerReport) => r.links.reduce((n, l) => n + l.sent, 0);

function triggerOf(r: SteerReport, membership: Membership): Trigger {
	return {
		session: r.session,
		sampledMs: r.sampledMs,
		membership,
		sent: totalSent(r),
	};
}

/** The link on `iface` is held for silence, or sent and got nothing back. */
function deadOn(history: ReportHistory, iface: string): boolean {
	const end = history.newest;
	const link = end && linkOn(end, iface);
	if (end === undefined || link === undefined) return false;
	if (link.gate !== "open" && SILENCE.has(link.gateReason ?? "")) return true;
	const start = history.before(DEAD_MS);
	const d = start && deltaOn(start, end, iface);
	return d != null && d.sent >= DEAD_SENT && d.acked === 0;
}

/**
 * The radio on `iface` is associated but its link delivers nothing, while
 * another link does, so it is this path and not the receiver.
 */
export function deadWhileAssociated(
	history: ReportHistory,
	iface: string,
	now: number,
): DeadTrigger | null {
	const end = history.newest;
	if (!reportUsable(end, now)) return null;
	const membership = membershipOf(end);
	if (membership === null || !deadOn(history, iface)) return null;
	for (const other of membership.keys())
		if (other !== iface && deliversNow(end, other, now))
			return { ...triggerOf(end, membership), iface };
	return null;
}

/** A rescue may be sent now. */
export function rescueFence(
	trigger: DeadTrigger,
	history: ReportHistory,
	now: number,
	lists: ListState,
): FenceRefusal | null {
	const r = history.newest;
	const refused = commonFence(trigger, r, now, lists);
	if (refused !== null) return refused;
	return deadWhileAssociated(history, trigger.iface, now) === null
		? "recovered"
		: null;
}

/**
 * A rescue may first lock the free `partner` in place: some link other than
 * both radios delivers, so the lock cannot move the only carrier.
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
	for (const other of trigger.membership.keys())
		if (
			other !== trigger.iface &&
			other !== partner &&
			deliversNow(history.newest, other, now)
		)
			return null;
	return "no-other-link";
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
	for (const iface of membership.keys()) {
		const d = deltaOn(start, end, iface);
		if (d === null || d.acked > 0) return null;
		sent += d.sent;
	}
	if (sent < OUTAGE_SENT) return null;
	return { ...triggerOf(end, membership), sinceMs: start.sampledMs };
}

/** A probe, or the setup lock before it, may be sent now. */
export function probeFence(
	outage: Trigger & Readonly<{ sinceMs: number }>,
	history: ReportHistory,
	now: number,
	lists: ListState,
): FenceRefusal | null {
	const r = history.newest;
	const refused = commonFence(outage, r, now, lists);
	if (refused !== null || r === undefined) return refused ?? "no-report";
	const since = now - outage.sinceMs;
	const age = now - r.sampledMs;
	if (
		r.links.some((l) => l.ackAgeMs !== null && l.ackAgeMs + age < since) ||
		totalSent(r) <= outage.sent
	)
		return "outage-over";
	return null;
}
