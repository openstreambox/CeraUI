/**
 * Which access points a radio may be moved to: seen recently in
 * NetworkManager's own scan, part of the same network, strong enough, and not
 * held for a recent failure there. Also how far apart moves must be.
 *
 * Pure: no IO. Every time is CLOCK_BOOTTIME in ms, the clock NetworkManager's
 * `LastSeen` is on (in whole seconds there). Never the wall clock, which can
 * step.
 */

/** A sighting's `LastSeen` may be this far behind now. */
export const CURRENT_MS = 2_000;
/**
 * A scan's result comes at its end, and on a connected radio that is seconds
 * after it heard the access points on its first channels. One heard since our
 * own request counts this long after that scan ended, ...
 */
export const SCAN_ENDED_MS = 4_000;
/** ... but never when it was heard longer ago than this. */
export const SCAN_HEARD_MS = 15_000;
/** After a failure, a sighting counts this long past its whole second. */
export const AFTER_FAILURE_MS = 2_000;
/** -70 dBm on NetworkManager's scale. */
export const MIN_STRENGTH = 50;
/** What a 5 GHz AP is worth over a 2.4 GHz one, in strength points. */
export const FIVE_GHZ_POINTS = 10;
export const HOLD_MIN_MS = 10_000;
export const HOLD_MAX_MS = 80_000;
/** A repeat this soon after a release doubles the hold. */
export const HOLD_REPEAT_MS = 120_000;
export const SPACING_PLANNED_MS = 20_000;
export const SPACING_URGENT_MS = 10_000;
export const SPACING_ANY_MS = 2_000;
export const SPACING_PROBE_MS = 60_000;
/** A completed scan must show some AP as current within this. */
export const SIGHTING_MS = 60_000;

export type ApSecurity = Readonly<{
	wpaFlags: number;
	rsnFlags: number;
	privacy: boolean;
}>;

/** The last scan this process asked for and NetworkManager took. */
export type OwnScan = Readonly<{
	askedMs: number;
	/** When the radio's last scan ended; before `askedMs`, none has since. */
	endedMs: number;
}>;

/** One access point as NetworkManager lists it. */
export type ApSighting = Readonly<{
	bssid: string;
	ssid: Uint8Array;
	/** Null when not all of it could be read. */
	security: ApSecurity | null;
	/** 0-100. */
	strength: number;
	frequency: number;
	/** `LastSeen`: whole seconds of CLOCK_BOOTTIME, -1 for never. */
	lastSeenS: number;
	/** The last scan asked for on the radio whose list this is. */
	scan?: OwnScan | null;
}>;

/** The network a radio is on, from its applied connection and its own AP. */
export type SteerNetwork = Readonly<{
	ssid: Uint8Array;
	/** Null while its own access point's is not known. */
	security: ApSecurity | null;
	/** `802-11-wireless.band` and `.channel`, when set. */
	band: "a" | "bg" | null;
	channel: number | null;
}>;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** What is not known fits nothing, not even another unknown. */
export function sameSecurity(
	a: ApSecurity | null,
	b: ApSecurity | null,
): boolean {
	return (
		a !== null &&
		b !== null &&
		a.wpaFlags === b.wpaFlags &&
		a.rsnFlags === b.rsnFlags &&
		a.privacy === b.privacy
	);
}

/**
 * Seen at most 2 s ago, or heard in a scan of our own that has just ended, by
 * a time that can be one. That a scan ended proves nothing by itself: the
 * access point's own time must lie after the request.
 */
export function currentSighting(ap: ApSighting, nowMs: number): boolean {
	const seen = ap.lastSeenS * 1000;
	if (!(seen > 0 && seen <= nowMs)) return false;
	if (nowMs - seen <= CURRENT_MS) return true;
	const { scan } = ap;
	return (
		scan != null &&
		scan.endedMs >= scan.askedMs &&
		scan.endedMs <= nowMs &&
		nowMs - scan.endedMs <= SCAN_ENDED_MS &&
		// Whole seconds, so compared as such.
		ap.lastSeenS >= Math.floor(scan.askedMs / 1000) &&
		nowMs - seen <= SCAN_HEARD_MS
	);
}

/** Surely seen after the evidence, whatever rounding `LastSeen` went through. */
export function sightingAfter(ap: ApSighting, evidenceMs: number): boolean {
	return (
		ap.lastSeenS * 1000 >=
		Math.ceil(evidenceMs / 1000) * 1000 + AFTER_FAILURE_MS
	);
}

const isFiveGhz = (mhz: number) => mhz >= 4_900;
const isTwoGhz = (mhz: number) => mhz >= 2_400 && mhz < 2_500;

function channelOf(mhz: number): number | null {
	if (mhz === 2484) return 14;
	if (isTwoGhz(mhz)) return (mhz - 2407) / 5;
	if (isFiveGhz(mhz) && mhz < 5_950) return (mhz - 5000) / 5;
	return null;
}

export type ApWants = Readonly<{
	network: SteerNetwork;
	/** Where the radio is now. */
	own: string;
	/** Where the other radio is, `null` when there is none. */
	partner: string | null;
	/** Rescue, probe and let-go may take the partner's AP; a split may not. */
	allowPartner: boolean;
	/** Only an AP at least this strong. */
	minStrength?: number;
}>;

/** The AP is one the radio could be moved to, freshness and holds aside. */
export function fits(ap: ApSighting, want: ApWants): boolean {
	const { network } = want;
	if (ap.bssid === want.own) return false;
	if (!want.allowPartner && ap.bssid === want.partner) return false;
	if (!sameBytes(ap.ssid, network.ssid)) return false;
	if (!sameSecurity(ap.security, network.security)) return false;
	if (ap.strength < Math.max(MIN_STRENGTH, want.minStrength ?? 0)) return false;
	if (network.band === "a" && !isFiveGhz(ap.frequency)) return false;
	if (network.band === "bg" && !isTwoGhz(ap.frequency)) return false;
	return (
		network.channel === null || channelOf(ap.frequency) === network.channel
	);
}

const score = (ap: ApSighting) =>
	ap.strength + (isFiveGhz(ap.frequency) ? FIVE_GHZ_POINTS : 0);

/** The text a hold is filed under for these SSID bytes. */
export const ssidKey = (ssid: Uint8Array): string =>
	ssid.every((b) => b >= 0x20 && b < 0x7f)
		? new TextDecoder().decode(ssid)
		: `hex:${Array.from(ssid, (b) => b.toString(16).padStart(2, "0")).join("")}`;

/** The best AP to move to now. */
export function pickAp(
	aps: readonly ApSighting[],
	want: ApWants,
	holds: BssHolds,
	nowMs: number,
): ApSighting | undefined {
	const net = ssidKey(want.network.ssid);
	let usable = aps.filter(
		(ap) =>
			fits(ap, want) &&
			currentSighting(ap, nowMs) &&
			!holds.held(net, ap, nowMs),
	);
	// A split exists to add capacity; 2.4 GHz is its last choice. The other
	// rules leave a dead or fading AP, and take an AP of their own first.
	const first = want.allowPartner
		? usable.filter((ap) => ap.bssid !== want.partner)
		: usable.filter((ap) => isFiveGhz(ap.frequency));
	if (first.length > 0) usable = first;
	let best: ApSighting | undefined;
	for (const ap of usable)
		if (best === undefined || score(ap) > score(best)) best = ap;
	return best;
}

/** Counted failures kept per access point: every radio's, and to spare. */
export const COUNTED_MAX = 64;
/** Access points kept; a hold in force is never dropped for a new one. */
export const HOLDS_MAX = 256;

export type Evidence = Readonly<{
	/** The association it happened on: BSSID and completion time. */
	association: string;
	kind: "reason-3" | "local" | "dead" | "failed-move";
}>;

type Hold = {
	/** Latest evidence of the hold in force, or of the last one. */
	evidenceMs: number;
	holdMs: number;
	releasedMs: number | null;
	counted: Set<string>;
};

/** Access points a radio failed on, and how long each is left alone. */
export class BssHolds {
	private readonly holds = new Map<string, Hold>();
	/** Until then every access point without a place is held. */
	private fullUntilMs = Number.NEGATIVE_INFINITY;

	/** One failure on `bssid`; the same association and kind counts once. */
	evidence(net: string, bssid: string, e: Evidence, nowMs: number): void {
		const key = JSON.stringify([net, bssid]);
		const tag = `${e.kind} ${e.association}`;
		const old = this.holds.get(key);
		const counted = old?.counted ?? new Set<string>();
		// The newest last, so the oldest goes first.
		const known = counted.delete(tag);
		counted.add(tag);
		for (const oldest of counted) {
			if (counted.size <= COUNTED_MAX) break;
			counted.delete(oldest);
		}
		if (known) return;
		if (old !== undefined && old.releasedMs === null) {
			old.evidenceMs = nowMs;
			return;
		}
		const repeat =
			old?.releasedMs != null && nowMs - old.releasedMs <= HOLD_REPEAT_MS;
		if (old === undefined && !this.place()) {
			this.fullUntilMs = nowMs + HOLD_MIN_MS;
			return;
		}
		this.holds.delete(key);
		this.holds.set(key, {
			evidenceMs: nowMs,
			holdMs: repeat
				? Math.min((old?.holdMs ?? HOLD_MIN_MS) * 2, HOLD_MAX_MS)
				: HOLD_MIN_MS,
			releasedMs: null,
			counted,
		});
	}

	/** Room for one more: the oldest hold that has ended goes. */
	private place(): boolean {
		if (this.holds.size < HOLDS_MAX) return true;
		for (const [oldest, hold] of this.holds)
			if (hold.releasedMs !== null) return this.holds.delete(oldest);
		return false;
	}

	/** An original was just confirmed on a link associated with `bssid`. */
	delivered(net: string, bssid: string, nowMs: number): void {
		const hold = this.holds.get(JSON.stringify([net, bssid]));
		if (hold !== undefined) hold.releasedMs ??= nowMs;
	}

	/** Whether `ap` is held; a hold that has run out ends at a new sighting. */
	held(net: string, ap: ApSighting, nowMs: number): boolean {
		const hold = this.holds.get(JSON.stringify([net, ap.bssid]));
		if (hold === undefined) return nowMs < this.fullUntilMs;
		if (hold.releasedMs !== null) return false;
		if (nowMs - hold.evidenceMs < hold.holdMs) return true;
		if (!currentSighting(ap, nowMs) || !sightingAfter(ap, hold.evidenceMs))
			return true;
		hold.releasedMs = nowMs;
		return false;
	}

	/** A hold in force that has run out, and waits for a new sighting. */
	awaitsSighting(net: string, bssid: string, nowMs: number): boolean {
		const hold = this.holds.get(JSON.stringify([net, bssid]));
		return (
			hold !== undefined &&
			hold.releasedMs === null &&
			nowMs - hold.evidenceMs >= hold.holdMs
		);
	}

	/** Every hold in force, for the status file. */
	active(): {
		net: string;
		bssid: string;
		evidenceMs: number;
		holdMs: number;
	}[] {
		return [...this.holds].flatMap(([key, hold]) => {
			if (hold.releasedMs !== null) return [];
			const [net, bssid] = JSON.parse(key) as [string, string];
			return [{ net, bssid, evidenceMs: hold.evidenceMs, holdMs: hold.holdMs }];
		});
	}
}

/** How long operations and moves stay apart. */
export class MoveSpacing {
	private sentAt: number | null = null;
	private readonly movedAt = new Map<string, number>();
	private readonly probedAt = new Map<string, number>();

	/** An operation sent its request, whatever it was. */
	sent(nowMs: number): void {
		this.sentAt = nowMs;
	}

	/** A move of `radio` was sent. */
	moved(radio: string, nowMs: number): void {
		this.movedAt.set(radio, nowMs);
		this.sent(nowMs);
	}

	probed(net: string, nowMs: number): void {
		this.probedAt.set(net, nowMs);
	}

	/**
	 * `gap`: keep the box-wide gap after any request. A rushed move leaves it
	 * out: it goes when no link delivers, so there is nothing left for the gap
	 * to keep from a second reassociation.
	 */
	allows(
		radio: string,
		kind: "planned" | "urgent" | "lock",
		nowMs: number,
		gap = true,
	): boolean {
		if (gap && this.sentAt !== null && nowMs - this.sentAt < SPACING_ANY_MS)
			return false;
		if (kind === "lock") return true;
		const last = this.movedAt.get(radio);
		return (
			last === undefined ||
			nowMs - last >=
				(kind === "planned" ? SPACING_PLANNED_MS : SPACING_URGENT_MS)
		);
	}

	allowsProbe(net: string, nowMs: number): boolean {
		const last = this.probedAt.get(net);
		return last === undefined || nowMs - last >= SPACING_PROBE_MS;
	}
}

/**
 * Whether NetworkManager still dates its access points. A scan completed and
 * a minute later no AP of any radio had a time in the last 15 s: the ages
 * cannot be trusted, and nothing may be moved on them.
 */
export class SightingHealth {
	private readonly lastScan = new Map<string, number>();
	/** The first completed scan no such sighting has followed. */
	private waitingSince: number | null = null;

	/** The `LastScan` of `radio` was read. The first read only sets the base. */
	scanned(radio: string, lastScan: number, nowMs: number): void {
		const old = this.lastScan.get(radio);
		this.lastScan.set(radio, lastScan);
		if (old === undefined || old === lastScan) return;
		this.waitingSince ??= nowMs;
	}

	saw(aps: readonly ApSighting[], nowMs: number): void {
		const read = ({ lastSeenS }: ApSighting) =>
			lastSeenS > 0 &&
			lastSeenS * 1000 <= nowMs &&
			nowMs - lastSeenS * 1000 <= SCAN_HEARD_MS;
		if (aps.some(read)) this.waitingSince = null;
	}

	unreadable(nowMs: number): boolean {
		return (
			this.waitingSince !== null && nowMs - this.waitingSince > SIGHTING_MS
		);
	}
}
