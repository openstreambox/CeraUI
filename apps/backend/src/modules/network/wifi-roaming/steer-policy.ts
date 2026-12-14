/**
 * What to do with the client radios of one network, once a second: at most
 * one intent, the first rule that fires.
 *
 * - drift, lifetime, sweep, partner-gone: clear a lock this backend owns.
 * - rescue, probe: a radio whose link delivers nothing tries another AP.
 * - let-go: a locked radio that fades moves to a clearly better AP.
 * - split, hold: two radios on two APs, each locked where it is.
 *
 * Intents only. Whether one may be sent is decided again, on fresh reads, by
 * the operation that carries it out. Pure but for its own timers; every time
 * is CLOCK_BOOTTIME in ms.
 */

import { normalizeBssid } from "./policy.ts";
import {
	type ApSighting,
	type ApWants,
	BssHolds,
	fits,
	MoveSpacing,
	pickAp,
	type SteerNetwork,
	ssidKey,
} from "./steer-candidates.ts";
import type { DeadTrigger, StreamState, Trigger } from "./steer-receipt.ts";

export const LET_GO_DBM = -72;
export const LET_GO_DWELL_MS = 5_000;
/** 6 dB on NetworkManager's scale (0.6 dB a point). */
export const LET_GO_POINTS = 10;
/** A locked radio at or below this may ask for a scan, and is not locked again. */
export const WEAK_DBM = -70;
/** A fading lock is cleared this long after its dwell ended. */
export const LIFETIME_MS = 30_000;
/** From here on, only a rescue may still be sent on the pair. */
export const LIFETIME_CUTOFF_MS = 18_000;
export const RELOCK_MS = 60_000;
export const PARTNER_GONE_MS = 30_000;
/** A dead radio with no candidate this long after its scan loses its lock. */
export const RESCUE_CLEAR_MS = 10_000;
/** A stall move may take an AP NetworkManager last heard up to this long ago. */
export const STALL_SIGHTING_MS = 600_000;
/** A scan that ended this recently can still look like a stall, or meet a move. */
export const STALL_SCAN_TAIL_MS = 1_000;
/**
 * At the rescue level, while the stream runs, a radio whose best other AP was
 * last heard this long ago (or that has none listed) asks for a scan, at most
 * once per this time: a fire then finds its target listed and need not wait
 * on a scan. It is under STALL_SIGHTING_MS, so a sighting is refreshed before
 * it lapses.
 */
export const STALL_REFRESH_MS = 480_000;
/** Two radios' refresh scans start at least this far apart. */
export const STALL_REFRESH_GAP_MS = 30_000;
/**
 * One stall, from its first sign until the radio's link delivers again for
 * REVIVE_RESET_MS, moves the radio at most this often: a link the sender has
 * drained can look dead on every AP it is sent to.
 */
export const STALL_MOVES_MAX = 2;
/** It asks for at most this many scans for a target, ... */
export const STALL_SCANS_MAX = 2;
/** ... at least this far apart. */
export const STALL_SCAN_GAP_MS = 30_000;

/**
 * NetworkManager heard the AP within STALL_SIGHTING_MS of `now` (boottime
 * ms). LastSeen -1 (never) or a time after `now` is no age at all.
 */
export function listedFor(ap: { lastSeenS: number }, now: number): boolean {
	return heardWithin(ap, now, STALL_SIGHTING_MS);
}

function heardWithin(
	ap: { lastSeenS: number },
	now: number,
	ms: number,
): boolean {
	const at = ap.lastSeenS * 1000;
	return ap.lastSeenS > 0 && at <= now && now - at <= ms;
}

/**
 * `steer`: every rule. `rescue`: only the stall move, and its lock comes off
 * again once it held RESCUE_CLEAR_MS, so nothing stays pinned.
 */
export type SteerMode = "steer" | "rescue";
/**
 * A fresh lock with both radios dead on its access point is kept this long.
 * After the lock a move waits for the spacing, and by then a sighting from a
 * long scan is too old. The lock must last until the next scan has ended.
 */
export const RESCUE_LOCK_MS = 25_000;
/**
 * A dead radio nothing else can rescue (both locks free, no third link) is
 * reassociated where it is, at most this often.
 */
export const REVIVE_SPACING_MS = 10_000;
/** Reassociations, locks and moves for one dead stretch, then it is given up. */
export const REVIVE_TRIES = 4;
/** Delivering this long ends the stretch, given up or not. */
export const REVIVE_RESET_MS = 15_000;
/** A driver fault this recent gets the radio reassociated once. */
export const FAULT_FRESH_MS = 30_000;

/** What a clear is decided on: activation, version and association. */
export type ReadOf = Readonly<{
	conn: string;
	v: bigint;
	association: string | null;
}>;

export type SteerRadio = Readonly<{
	/** The physical radio. */
	id: string;
	iface: string;
	/** The active connection; a new one starts with a clean record. */
	conn: string;
	/** SSID and key management. */
	net: string;
	network: SteerNetwork;
	steerable: boolean;
	/** A hotspot uses its phy or is set up on it, or that is not known. */
	hotspot: boolean;
	/** `fixed`: locked by somebody else, or by a write nobody can prove. */
	lock: "free" | "owned" | "fixed";
	lockBssid: string | null;
	/** Where a settled read found it, `null` when it is not settled. */
	at: string | null;
	/** The read a clear of it is decided on. */
	on: ReadOf;
	aps: readonly ApSighting[];
	signalDbm: number | null;
	/** Its signal is falling steadily. */
	fading: boolean;
	/** Originals its link carried lately. */
	sent: number;
	/** Associated, but its link delivers nothing while another one does. */
	dead: DeadTrigger | null;
	/** Its link delivered in the newest usable sender report. */
	delivers: boolean;
	/** When its driver last reported a firmware error, or null. */
	fault: number | null;
	/**
	 * The stall watch saw its frames go unacknowledged on `origin` and the
	 * stall is still current: nothing came in since.
	 */
	stalled?: Readonly<{ origin: string; at: number }> | null;
}>;

/** A dead radio being reassociated or moved, or given up on. */
export type SteerRevive = "trying" | "given-up";

export type SteerWorld = Readonly<{
	now: number;
	stream: StreamState;
	radios: readonly SteerRadio[];
	/** A person or another part of the box changes Wi-Fi, or just did. */
	wifiBusy: boolean;
	/** No operation, mismatch, pending roam or restart step is in the way. */
	steeringOpen: boolean;
	/** No operation is open that a clear would have to wait for. */
	repairsOpen: boolean;
	/** Nothing the sender sent is confirmed on any link. */
	outage: (Trigger & Readonly<{ sinceMs: number }>) | null;
	/** A link other than the pair's two radios delivers. */
	thirdLinkDelivers: boolean;
	/** NetworkManager dates its access points. */
	agesReadable: boolean;
}>;

export type SteerRule =
	| "drift"
	| "lifetime"
	| "sweep"
	| "partner-gone"
	| "rescue"
	| "stall"
	| "probe"
	| "let-go"
	| "split"
	| "hold";

export type SteerIntent = Readonly<{
	rule: SteerRule;
	op: "lock" | "move" | "clear";
	radio: string;
	iface: string;
	conn: string;
	net: string;
	/** Where the radio is; a clear may be due on one that is not settled. */
	origin: string | null;
	on: ReadOf;
	/** The AP to lock on or move to; `null` for a clear. */
	target: string | null;
	/** The radio the rule is about: a setup or stayer lock serves its move. */
	mover: string;
	partner: string | null;
	dead: DeadTrigger | null;
	outage: SteerWorld["outage"];
}>;

export type SteerNote = Readonly<{
	net: string;
	note: "single" | "one-bss" | "extra-radio";
}>;

export type SteerDecision = Readonly<{
	intent: SteerIntent | null;
	/**
	 * Radios a rule wants to move, with no access point to go to, or to lock
	 * where one was held: only a sighting ends that.
	 */
	scans: readonly string[];
	/** Radios to reassociate where they are: their link died there. */
	revive: readonly string[];
	notes: readonly SteerNote[];
}>;

/** What a radio's activation has been through. */
type RadioRecord = {
	conn: string;
	weakSince: number | null;
	/** End of the dwell; the lock's lifetime runs from here. */
	fadedAt: number | null;
	aloneSince: number | null;
	deadSince: number | null;
	/** The lock on it was first seen then. */
	ownedSince: number | null;
	clearedAt: number | null;
	revive: Revive | null;
	/** The last driver fault it was reassociated for. */
	faultSeen: number | null;
	/** The stall it is in, at the rescue level, until it delivers again. */
	stall: StallEpisode | null;
};

type StallEpisode = {
	moves: number;
	scans: number;
	scanAt: number;
	aliveSince: number | null;
};

type Revive = {
	lastAt: number;
	tries: number;
	gaveUp: boolean;
	aliveSince: number | null;
};

type Pair = Readonly<{ one: SteerRadio; two: SteerRadio }>;

export class SteerPolicy {
	readonly holds = new BssHolds();
	readonly spacing = new MoveSpacing();
	private readonly records = new Map<string, RadioRecord>();
	/** The other radio of the last pair each radio was in. */
	private readonly pairOf = new Map<string, string>();
	readonly mode: SteerMode;
	/** The rescue level's last refresh scan, per radio and of any radio. */
	private readonly refreshed = new Map<string, number>();
	private lastRefresh = Number.NEGATIVE_INFINITY;

	constructor(options: Readonly<{ mode?: SteerMode }> = {}) {
		this.mode = options.mode ?? "steer";
	}

	decide(world: SteerWorld): SteerDecision {
		const { radios, now } = world;
		const scans: string[] = [];
		const revive: string[] = [];
		const notes: SteerNote[] = [];
		const nets = [...new Set(radios.map((r) => r.net))].sort();
		this.unread(radios.map((r) => r.id));
		// Time off the list is no delivery: a stall's recovery starts again.
		const listed = new Set(radios.map((r) => r.id));
		for (const [id, rec] of this.records)
			if (!listed.has(id) && rec.stall !== null) rec.stall.aliveSince = null;
		for (const r of radios) this.follow(r, radios, now, !world.repairsOpen);
		// A hold ends at the sighting, whether or not a move is ready just then:
		// by the time one is, the sighting may be too old.
		for (const r of radios)
			for (const ap of r.aps) this.holds.held(ssidKey(ap.ssid), ap, now);
		const pairs: Pair[] = [];
		for (const net of nets) {
			const on = radios
				.filter((r) => r.net === net && r.steerable && r.lock !== "fixed")
				.sort((a, b) => (a.id < b.id ? -1 : 1));
			const [one, two] = on;
			if (on.length > 2) notes.push({ net, note: "extra-radio" });
			if (one === undefined) continue;
			if (two === undefined) {
				notes.push({ net, note: "single" });
				continue;
			}
			this.pairOf.set(one.id, two.id);
			this.pairOf.set(two.id, one.id);
			pairs.push({ one, two });
			const inView = new Set(
				[one, two].flatMap((r) =>
					r.aps
						.filter((ap) => sameNetwork(ap, r.network))
						.map((ap) => ap.bssid),
				),
			);
			if (one.at !== null && one.at === two.at && inView.size <= 1)
				notes.push({ net, note: "one-bss" });
		}
		const intent =
			this.repair(world) ?? this.steer(world, pairs, scans, revive);
		return {
			intent,
			scans: [...new Set(scans)],
			revive: [...new Set(revive)],
			notes,
		};
	}

	/** An intent's request went out. */
	sent(intent: SteerIntent, now: number): void {
		// A lock for a rescue is on the partner; the try is the dead radio's.
		if (intent.rule === "rescue" && intent.op !== "clear") {
			const rv = this.records.get(intent.mover)?.revive;
			if (rv != null) rv.tries += 1;
		}
		if (intent.rule === "stall" && intent.op === "move") {
			const ep = this.records.get(intent.radio)?.stall;
			if (ep != null) ep.moves += 1;
		}
		if (intent.op === "move") this.spacing.moved(intent.radio, now);
		else this.spacing.sent(now);
		if (intent.rule === "probe" && intent.op === "move")
			this.spacing.probed(intent.net, now);
	}

	/** A move of `radio` settled where it was sent: a lock's lifetime ends. */
	moved(radio: string, _now: number): void {
		const r = this.records.get(radio);
		if (r === undefined) return;
		r.fadedAt = null;
		r.weakSince = null;
		r.deadSince = null;
	}

	/** A clear of `radio` was confirmed. */
	cleared(radio: string, now: number): void {
		const r = this.records.get(radio);
		if (r === undefined) return;
		// Whatever took it off: a lock that faded is not set again at once.
		if (r.fadedAt !== null) r.clearedAt = now;
		r.fadedAt = null;
		r.weakSince = null;
		r.deadSince = null;
	}

	/** Whether a dead radio is being revived, or was given up on. */
	revived(radio: string): SteerRevive | null {
		const rv = this.records.get(radio)?.revive;
		if (rv == null) return null;
		return rv.gaveUp ? "given-up" : "trying";
	}

	/** The radio's lock, or its partner's, is too near its end to steer. */
	cutOff(radio: string, now: number): boolean {
		return [radio, this.pairOf.get(radio)].some((id) => {
			const at = id === undefined ? null : this.records.get(id)?.fadedAt;
			return at != null && now - at >= LIFETIME_CUTOFF_MS;
		});
	}

	/** The radio's lock, or its partner's, is due to be cleared. */
	clearDue(radio: string, now: number): boolean {
		return [radio, this.pairOf.get(radio)].some((id) => {
			const at = id === undefined ? null : this.records.get(id)?.fadedAt;
			return at != null && now - at >= LIFETIME_MS;
		});
	}

	/**
	 * Radios nobody could read this round, all but `read`. What they delivered
	 * until now proves nothing about the gap, so that starts over. The tries
	 * stay: coming back is no recovery.
	 */
	unread(read: readonly string[] = []): void {
		for (const [id, { revive }] of this.records)
			if (revive !== null && !read.includes(id)) revive.aliveSince = null;
	}

	private follow(
		r: SteerRadio,
		radios: readonly SteerRadio[],
		now: number,
		open: boolean,
	): void {
		let rec = this.records.get(r.id);
		if (rec === undefined || rec.conn !== r.conn) {
			// A stall episode outlives a new activation: only delivery on it ends it.
			const stall = rec?.stall ? { ...rec.stall, aliveSince: null } : null;
			rec = {
				conn: r.conn,
				weakSince: null,
				fadedAt: null,
				aloneSince: null,
				deadSince: null,
				ownedSince: null,
				clearedAt: null,
				// The tries outlive an activation, the delivery does not.
				revive: rec?.revive ? { ...rec.revive, aliveSince: null } : null,
				faultSeen: null,
				stall,
			};
			this.records.set(r.id, rec);
		}
		const weak =
			r.lock === "owned" &&
			((r.signalDbm !== null && r.signalDbm <= LET_GO_DBM) || r.fading);
		if (!weak) rec.weakSince = null;
		else rec.weakSince ??= now;
		// Once the dwell is over, only a move or a clear ends the lifetime.
		if (rec.weakSince !== null && now - rec.weakSince >= LET_GO_DWELL_MS)
			rec.fadedAt ??= now;
		// A move under way that nobody has proven yet ends no lifetime.
		if (r.lock === "free" && rec.fadedAt !== null) rec.clearedAt = now;
		if (r.lock === "free" || (r.lock === "fixed" && !open)) rec.fadedAt = null;
		const partner = radios.some(
			(o) =>
				o.id !== r.id &&
				o.net === r.net &&
				// Without an association it carries nothing, activated or not.
				o.at !== null &&
				(o.steerable || o.lock === "fixed"),
		);
		if (partner || r.lock !== "owned") rec.aloneSince = null;
		else rec.aloneSince ??= now;
		if (r.dead === null) rec.deadSince = null;
		else rec.deadSince ??= now;
		const rv = rec.revive;
		if (rv !== null) {
			// Only delivery ends it: a missing report or a total outage does not.
			if (!r.delivers || r.dead !== null) rv.aliveSince = null;
			else rv.aliveSince ??= now;
			if (rv.aliveSince !== null && now - rv.aliveSince >= REVIVE_RESET_MS)
				rec.revive = null;
		}
		if (r.lock !== "owned") rec.ownedSince = null;
		else rec.ownedSince ??= now;
		if (r.stalled != null)
			rec.stall ??= {
				moves: 0,
				scans: 0,
				scanAt: Number.NEGATIVE_INFINITY,
				aliveSince: null,
			};
		const ep = rec.stall;
		if (ep !== null) {
			// Only delivery ends it, as for a revive.
			if (!r.delivers || r.dead !== null || r.stalled != null)
				ep.aliveSince = null;
			else ep.aliveSince ??= now;
			if (ep.aliveSince !== null && now - ep.aliveSince >= REVIVE_RESET_MS)
				rec.stall = null;
		}
	}

	private record(r: SteerRadio): RadioRecord | undefined {
		return this.records.get(r.id);
	}

	/** Clears, which go whatever the stream does. */
	private repair(w: SteerWorld): SteerIntent | null {
		if (!w.repairsOpen) return null;
		// A hotspot command comes first on the radio it uses.
		const owned = w.radios.filter(
			(r) => r.lock === "owned" && !(r.hotspot && w.wifiBusy),
		);
		const clear = (
			rule: SteerRule,
			due: (r: SteerRadio) => boolean,
		): SteerIntent | null => {
			const r = owned.find(due);
			const other = w.radios.find((o) => o.id === this.pairOf.get(r?.id ?? ""));
			return r === undefined
				? null
				: intentOf(rule, "clear", r, null, r, other ?? null);
		};
		const rescue =
			this.mode === "rescue"
				? clear("stall", (r) => {
						const at = this.record(r)?.ownedSince;
						return at != null && w.now - at >= RESCUE_CLEAR_MS;
					})
				: null;
		return (
			rescue ??
			clear("lifetime", (r) => {
				const at = this.record(r)?.fadedAt;
				return at != null && w.now - at >= LIFETIME_MS;
			}) ??
			clear(
				"drift",
				(r) => r.steerable && r.at !== null && r.at !== r.lockBssid,
			) ??
			clear("sweep", (r) => !r.steerable && !w.wifiBusy) ??
			clear("partner-gone", (r) => {
				const at = this.record(r)?.aloneSince;
				return at != null && w.now - at >= PARTNER_GONE_MS;
			})
		);
	}

	private steer(
		w: SteerWorld,
		pairs: readonly Pair[],
		scans: string[],
		revive: string[],
	): SteerIntent | null {
		if (w.stream === "unavailable") return null;
		if (!w.steeringOpen || w.wifiBusy) return null;
		// While one radio's link is dead the other one may be all there is:
		// nothing is planned on that pair, a lock in place included.
		const stall = this.stall(w, pairs, scans);
		if (stall !== null) return w.agesReadable ? stall : null;
		if (this.mode === "rescue") return null;
		const whole = pairs.filter(
			(p) => p.one.dead === null && p.two.dead === null,
		);
		for (const [rule, on] of [
			[(p: Pair) => this.rescue(w, p, scans, revive), pairs],
			[(p: Pair) => this.probe(w, p, scans), pairs],
			[(p: Pair) => this.letGo(w, p, scans), whole],
			[(p: Pair) => this.split(w, p, scans), whole],
			[(p: Pair) => this.hold(w, p, scans), whole],
		] as const)
			for (const pair of on) {
				const intent = rule(pair);
				if (intent === null) continue;
				// The scans asked for so far may make the ages readable again.
				return w.agesReadable ? intent : null;
			}
		return null;
	}

	/**
	 * The stall watch's move: a radio whose frames went unacknowledged moves to
	 * the strongest other AP of its network that is not held. A sighting from
	 * NetworkManager's list up to STALL_SIGHTING_MS old will do; the runner
	 * asks for one scan before the move when the AP is not current.
	 */
	private stall(
		w: SteerWorld,
		pairs: readonly Pair[],
		scans: string[],
	): SteerIntent | null {
		// At the steer level the pair rules keep their partner checks.
		if (this.mode !== "rescue" || w.stream !== "streaming") return null;
		for (const r of w.radios) {
			const s = r.stalled;
			if (s == null || !r.steerable || r.lock === "fixed") continue;
			if (r.at === null || normalizeBssid(r.at) !== normalizeBssid(s.origin))
				continue;
			const ep = this.record(r)?.stall ?? null;
			if (ep !== null && ep.moves >= STALL_MOVES_MAX) continue;
			const pair = pairs.find((p) => p.one.id === r.id || p.two.id === r.id);
			const partner =
				pair === undefined ? null : pair.one.id === r.id ? pair.two : pair.one;
			const net = ssidKey(r.network.ssid);
			const want: ApWants = {
				network: r.network,
				own: r.at,
				partner: partner?.at ?? null,
				allowPartner: true,
			};
			const target = r.aps
				.filter(
					(ap) =>
						fits(ap, want) &&
						listedFor(ap, w.now) &&
						!this.holds.held(net, ap, w.now),
				)
				.sort((a, b) => b.strength - a.strength)[0];
			if (target === undefined) {
				if (
					ep === null ||
					(ep.scans < STALL_SCANS_MAX && w.now - ep.scanAt >= STALL_SCAN_GAP_MS)
				) {
					if (ep !== null) {
						ep.scans += 1;
						ep.scanAt = w.now;
					}
					// It counts as the radio's refresh scan, too.
					this.refreshed.set(r.id, w.now);
					this.lastRefresh = w.now;
					scans.push(r.id);
				}
				continue;
			}
			if (!this.spacing.allows(r.id, "urgent", w.now)) continue;
			return intentOf("stall", "move", r, target.bssid, r, partner);
		}
		this.refresh(w, scans);
		return null;
	}

	/**
	 * One radio per STALL_REFRESH_GAP_MS whose best other AP is about to lapse
	 * from the list asks for a scan (STALL_REFRESH_MS), unless a scan is asked
	 * for already.
	 */
	private refresh(w: SteerWorld, scans: string[]): void {
		if (!w.agesReadable || scans.length > 0) return;
		if (w.now - this.lastRefresh < STALL_REFRESH_GAP_MS) return;
		for (const r of w.radios) {
			if (!r.steerable || r.lock === "fixed" || r.at === null) continue;
			const asked = this.refreshed.get(r.id);
			if (asked !== undefined && w.now - asked < STALL_REFRESH_MS) continue;
			const want: ApWants = {
				network: r.network,
				own: r.at,
				partner: null,
				allowPartner: true,
			};
			const heard = r.aps.some(
				(ap) => fits(ap, want) && heardWithin(ap, w.now, STALL_REFRESH_MS),
			);
			if (heard) continue;
			this.refreshed.set(r.id, w.now);
			this.lastRefresh = w.now;
			scans.push(r.id);
			return;
		}
	}

	private rescue(
		w: SteerWorld,
		{ one, two }: Pair,
		scans: string[],
		revive: string[],
	): SteerIntent | null {
		if (w.stream !== "streaming") return null;
		let clear: SteerIntent | null = null;
		for (const [r, partner] of [
			[one, two],
			[two, one],
		] as const) {
			// The partner carries alone, and both locks are free: nothing else
			// would bring this one back.
			const alone =
				!w.thirdLinkDelivers &&
				partner.at !== null &&
				partner.delivers &&
				partner.dead === null &&
				partner.lock !== "owned" &&
				r.lock !== "owned";
			if (r.dead === null) {
				// One reassociation at a time, and only while the partner is
				// settled where it is and delivers.
				const settled =
					partner.at !== null && partner.dead === null && partner.delivers;
				if (revive.length === 0 && settled && this.faulted(r, w.now))
					revive.push(r.id);
				continue;
			}
			if (r.at === null) continue;
			const off =
				r.lock === "owned" && w.repairsOpen
					? intentOf("rescue", "clear", r, null, r, partner)
					: null;
			const rv = this.record(r)?.revive ?? null;
			// A revived radio leaves the AP its partner carries on, too.
			const target = this.pick(r, partner, w.now, rv === null && !alone);
			const stage = alone
				? this.revive(r, w.now, revive)
				: rv !== null && !this.budgetLeft(rv)
					? "given-up"
					: null;
			if (stage === "given-up") {
				clear ??= off;
				continue;
			}
			if (target === null) {
				scans.push(r.id);
				if (this.clearsDead(r, partner, w.now)) clear ??= off;
				continue;
			}
			if (!this.spacing.allows(r.id, "urgent", w.now)) continue;
			if (partner.at === null) continue;
			if (partner.lock === "owned")
				return intentOf("rescue", "move", r, target, r, partner);
			if (w.thirdLinkDelivers) return setupLock("rescue", r, partner, null);
			clear ??= off;
		}
		// Only when neither radio can be moved or locked now: the other one's
		// rescue may need the lock a clear would take away.
		return clear;
	}

	/**
	 * A dead radio with both locks free and no third link: reassociate it where
	 * it is first, since a driver that stopped sending often starts again on a
	 * new association. It is not moved from here: with both locks free, the
	 * partner would have to be locked in place first. After a few tries it is
	 * given up, and stays so until it delivers again.
	 */
	private revive(r: SteerRadio, now: number, out: string[]): "given-up" | null {
		const rec = this.record(r);
		if (rec === undefined) return null;
		rec.revive ??= {
			lastAt: Number.NEGATIVE_INFINITY,
			tries: 0,
			gaveUp: false,
			aliveSince: null,
		};
		const rv = rec.revive;
		if (!this.budgetLeft(rv)) return "given-up";
		if (now - rv.lastAt >= REVIVE_SPACING_MS && out.length === 0) {
			out.push(r.id);
			rv.tries += 1;
			rv.lastAt = now;
		}
		return null;
	}

	/**
	 * Reassociations, locks and moves all count against one budget, so a
	 * stretch ends given up however many APs come into view.
	 */
	private budgetLeft(rv: Revive): boolean {
		if (rv.tries >= REVIVE_TRIES) rv.gaveUp = true;
		return !rv.gaveUp;
	}

	/**
	 * A firmware error the driver reported and recovered from may leave the
	 * radio associated and sending nothing. Reassociate it once per error,
	 * before the silence shows.
	 */
	private faulted(r: SteerRadio, now: number): boolean {
		const rec = this.record(r);
		if (rec === undefined || r.fault === null || r.at === null) return false;
		if (rec.faultSeen === r.fault || now - r.fault > FAULT_FRESH_MS)
			return false;
		rec.faultSeen = r.fault;
		return true;
	}

	/**
	 * With no candidate, a dead radio keeps its lock for 10 s. A fresh lock gets
	 * its own time: one set for the partner's rescue is younger than the silence.
	 */
	private clearsDead(r: SteerRadio, partner: SteerRadio, now: number): boolean {
		const rec = this.record(r);
		if (rec?.deadSince == null || rec.ownedSince === null) return false;
		const shared = partner.dead !== null && partner.at === r.at;
		return (
			now - rec.deadSince >= RESCUE_CLEAR_MS &&
			now - rec.ownedSince >= (shared ? RESCUE_LOCK_MS : RESCUE_CLEAR_MS)
		);
	}

	private probe(
		w: SteerWorld,
		pair: Pair,
		scans: string[],
	): SteerIntent | null {
		if (w.stream !== "streaming" || w.outage === null) return null;
		const { light, busy } = byLoad(pair);
		if (light.at === null || light.at !== busy.at) return null;
		if (this.cutOff(light.id, w.now)) return null;
		if (!this.spacing.allowsProbe(light.net, w.now)) return null;
		const target = this.pick(light, busy, w.now, true);
		if (target === null) {
			scans.push(light.id);
			return null;
		}
		if (!this.spacing.allows(light.id, "urgent", w.now)) return null;
		return busy.lock === "owned"
			? intentOf("probe", "move", light, target, light, busy, w.outage)
			: setupLock("probe", light, busy, w.outage);
	}

	private letGo(
		w: SteerWorld,
		{ one, two }: Pair,
		scans: string[],
	): SteerIntent | null {
		for (const [r, partner] of [
			[one, two],
			[two, one],
		] as const) {
			if (r.lock !== "owned" || r.at === null) continue;
			const own = r.aps.find((ap) => ap.bssid === r.at);
			const better =
				own === undefined
					? null
					: this.pick(r, partner, w.now, true, own.strength + LET_GO_POINTS);
			if (better === null) {
				if (r.signalDbm !== null && r.signalDbm <= WEAK_DBM) scans.push(r.id);
				continue;
			}
			if (this.record(r)?.fadedAt == null) continue;
			if (this.cutOff(r.id, w.now)) continue;
			if (!this.spacing.allows(r.id, "planned", w.now)) continue;
			if (partner.at !== null && partner.lock === "owned")
				return intentOf("let-go", "move", r, better, r, partner);
		}
		return null;
	}

	private split(
		w: SteerWorld,
		pair: Pair,
		scans: string[],
	): SteerIntent | null {
		const { light, busy } = byLoad(pair);
		if (light.at === null || light.at !== busy.at) return null;
		const target = this.pick(light, busy, w.now, false);
		if (target === null) {
			scans.push(light.id);
			return null;
		}
		if (this.cutOff(light.id, w.now)) return null;
		if (busy.lock === "owned")
			return this.spacing.allows(light.id, "planned", w.now)
				? intentOf("split", "move", light, target, light, busy)
				: null;
		if (!this.mayLock(busy, w.now, scans)) return null;
		return this.spacing.allows(busy.id, "lock", w.now)
			? intentOf("split", "lock", busy, busy.at, busy, light)
			: null;
	}

	private hold(
		w: SteerWorld,
		{ one, two }: Pair,
		scans: string[],
	): SteerIntent | null {
		if (one.at === null || two.at === null || one.at === two.at) return null;
		for (const [r, partner] of [
			[one, two],
			[two, one],
		] as const) {
			if (r.lock !== "free" || !this.mayLock(r, w.now, scans)) continue;
			if (this.cutOff(r.id, w.now)) continue;
			if (!this.spacing.allows(r.id, "lock", w.now)) continue;
			return intentOf("hold", "lock", r, r.at, r, partner);
		}
		return null;
	}

	/**
	 * Not on an access point that just failed the radio. After a fading lock was
	 * given up, not again until the radio is well. Nobody scans for a radio
	 * that stays where it is, so a hold that has run out asks for its sighting.
	 */
	private mayLock(r: SteerRadio, now: number, scans: string[]): boolean {
		const own = r.aps.find((ap) => ap.bssid === r.at);
		const net = ssidKey(r.network.ssid);
		if (
			own === undefined
				? this.holds.active().some((h) => h.net === net && h.bssid === r.at)
				: this.holds.held(net, own, now)
		) {
			if (r.at !== null && this.holds.awaitsSighting(net, r.at, now))
				scans.push(r.id);
			return false;
		}
		const at = this.record(r)?.clearedAt;
		if (at == null) return true;
		return (
			now - at >= RELOCK_MS && r.signalDbm !== null && r.signalDbm > WEAK_DBM
		);
	}

	private pick(
		r: SteerRadio,
		partner: SteerRadio,
		now: number,
		allowPartner: boolean,
		minStrength?: number,
	): string | null {
		if (r.at === null) return null;
		const want: ApWants = {
			network: r.network,
			own: r.at,
			partner: partner.at,
			allowPartner,
			...(minStrength === undefined ? {} : { minStrength }),
		};
		return pickAp(r.aps, want, this.holds, now)?.bssid ?? null;
	}
}

const sameNetwork = (ap: ApSighting, network: SteerNetwork) =>
	ap.ssid.length === network.ssid.length &&
	ap.ssid.every((b, i) => b === network.ssid[i]);

/** The radio that carried less, and the other one. A lock breaks a tie. */
function byLoad({ one, two }: Pair): { light: SteerRadio; busy: SteerRadio } {
	const oneBusy =
		one.sent !== two.sent ? one.sent > two.sent : two.lock !== "owned";
	return oneBusy ? { light: two, busy: one } : { light: one, busy: two };
}

function intentOf(
	rule: SteerRule,
	op: SteerIntent["op"],
	r: SteerRadio,
	target: string | null,
	mover: SteerRadio,
	partner: SteerRadio | null,
	outage: SteerWorld["outage"] = null,
): SteerIntent {
	return {
		rule,
		op,
		radio: r.id,
		iface: r.iface,
		conn: r.conn,
		net: r.net,
		origin: r.at,
		on: r.on,
		target,
		mover: mover.id,
		partner: partner?.id ?? null,
		dead: mover.dead,
		outage,
	};
}

/** Lock the free partner in place before `mover` moves. */
function setupLock(
	rule: "rescue" | "probe",
	mover: SteerRadio,
	partner: SteerRadio,
	outage: SteerWorld["outage"],
): SteerIntent {
	return intentOf(rule, "lock", partner, partner.at, mover, mover, outage);
}
