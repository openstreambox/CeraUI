import { describe, expect, test } from "bun:test";
import {
	type ApSighting,
	type ApWants,
	BssHolds,
	COUNTED_MAX,
	currentSighting,
	fits,
	HOLDS_MAX,
	MoveSpacing,
	pickAp,
	SightingHealth,
	type SteerNetwork,
	sightingAfter,
} from "./steer-candidates.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const NET: SteerNetwork = {
	ssid: bytes("venue"),
	security: { wpaFlags: 0, rsnFlags: 0x188, privacy: true },
	band: null,
	channel: null,
};
const A = "02:00:00:00:00:0A";
const B = "02:00:00:00:00:0B";
const C = "02:00:00:00:00:0C";
const NOW = 1_000_000;
const ap = (bssid: string, over: Partial<ApSighting> = {}): ApSighting => ({
	bssid,
	ssid: bytes("venue"),
	security: NET.security,
	strength: 70,
	frequency: 5180,
	lastSeenS: NOW / 1000,
	...over,
});

describe("freshness", () => {
	test("current: at most 2 s by boottime (G12)", () => {
		expect(currentSighting(ap(A, { lastSeenS: 998 }), NOW)).toBe(true);
		expect(currentSighting(ap(A, { lastSeenS: 997 }), NOW)).toBe(false);
	});
	test("current: heard since our own scan request, and that scan just ended", () => {
		// Asked at 987 s, ended at 996 s, 4 s ago. Heard early in it.
		const scan = { askedMs: 987_000, endedMs: 996_000 };
		const seen = (lastSeenS: number, over = {}) =>
			currentSighting(ap(A, { lastSeenS, scan: { ...scan, ...over } }), NOW);
		expect(seen(987)).toBe(true);
		expect(seen(986)).toBe(false);
		expect(seen(990, { endedMs: 995_999 })).toBe(false);
		// A scan that has not ended shows nothing; nor does one from ahead.
		expect(seen(990, { askedMs: 989_000, endedMs: 988_000 })).toBe(false);
		expect(seen(990, { endedMs: 1_000_001 })).toBe(false);
		// It ended before this request: the request's own scan has not.
		const late = { askedMs: 997_000 };
		expect(seen(997, { ...late, endedMs: 996_999 })).toBe(false);
		expect(seen(997, { ...late, endedMs: 997_000 })).toBe(true);
		// Never more than 15 s ago.
		expect(seen(985, { askedMs: 984_000 })).toBe(true);
		expect(seen(984, { askedMs: 984_000 })).toBe(false);
		// Still the plain rule, whatever the scan was.
		expect(seen(998, { endedMs: 900_000 })).toBe(true);
	});
	test("heard in the very second of our request counts as heard since", () => {
		// `LastSeen` has whole seconds: 987 is all it can say about 987.9 s.
		const scan = { askedMs: 987_250, endedMs: 999_000 };
		const seen = (lastSeenS: number) =>
			currentSighting(ap(A, { lastSeenS, scan }), NOW);
		expect(seen(987)).toBe(true);
		expect(seen(986)).toBe(false);
	});
	test("a scan nobody here asked for keeps the 2 s rule", () => {
		for (const scan of [{}, { scan: null }])
			expect(currentSighting(ap(A, { lastSeenS: 997, ...scan }), NOW)).toBe(
				false,
			);
	});
	test("a time that cannot be is not fresh (G14)", () => {
		for (const lastSeenS of [-1, 0, 1001, Number.NaN])
			expect(currentSighting(ap(A, { lastSeenS }), NOW)).toBe(false);
		expect(currentSighting(ap(A, { lastSeenS: 0 }), 1500)).toBe(false);
	});
	test("after a failure: two seconds past its whole second (G13)", () => {
		// Evidence at 995.1 s: 996 rounded up, and 2 s on top.
		expect(sightingAfter(ap(A, { lastSeenS: 997 }), 995_100)).toBe(false);
		expect(sightingAfter(ap(A, { lastSeenS: 998 }), 995_100)).toBe(true);
		expect(sightingAfter(ap(A, { lastSeenS: 997 }), 995_000)).toBe(true);
	});
});

describe("fit (G4a)", () => {
	const want = (over: Partial<ApWants> = {}): ApWants => ({
		network: NET,
		own: A,
		partner: B,
		allowPartner: false,
		...over,
	});
	test("another network, weaker security or too weak a signal does not fit", () => {
		expect(fits(ap(C), want())).toBe(true);
		expect(fits(ap(C, { ssid: bytes("venue2"), strength: 99 }), want())).toBe(
			false,
		);
		expect(fits(ap(C, { ssid: bytes("venuf") }), want())).toBe(false);
		for (const security of [
			{ ...NET.security, privacy: false },
			{ ...NET.security, wpaFlags: 0x100 },
			{ ...NET.security, rsnFlags: 0x108 },
		])
			expect(fits(ap(C, { security }), want())).toBe(false);
		expect(fits(ap(C, { strength: 50 }), want())).toBe(true);
		expect(fits(ap(C, { strength: 49 }), want())).toBe(false);
	});
	test("security that is not known fits nothing, not even itself", () => {
		const none = { network: { ...NET, security: null } };
		expect(fits(ap(C, { security: null }), want())).toBe(false);
		expect(fits(ap(C), want(none))).toBe(false);
		expect(fits(ap(C, { security: null }), want(none))).toBe(false);
	});
	test("never its own; the partner's only where the rule allows it", () => {
		expect(fits(ap(A), want())).toBe(false);
		expect(fits(ap(B), want())).toBe(false);
		expect(fits(ap(B), want({ allowPartner: true }))).toBe(true);
	});
	test("the profile's band and channel", () => {
		const on = (band: "a" | "bg" | null, channel: number | null) =>
			want({ network: { ...NET, band, channel } });
		const two = ap(C, { frequency: 2437 });
		expect(fits(two, on("a", null))).toBe(false);
		expect(fits(two, on("bg", null))).toBe(true);
		expect(fits(ap(C), on("bg", null))).toBe(false);
		expect(fits(ap(C), on("a", 36))).toBe(true);
		expect(fits(ap(C), on("a", 40))).toBe(false);
		expect(fits(two, on("bg", 6))).toBe(true);
		expect(fits(ap(C, { frequency: 2484 }), on("bg", 14))).toBe(true);
	});
});

describe("picking", () => {
	const holds = () => new BssHolds();
	const pick = (
		aps: ApSighting[],
		over: Partial<ApWants> = {},
		h = holds(),
		now = NOW,
	) =>
		pickAp(
			aps,
			{ network: NET, own: A, partner: B, allowPartner: false, ...over },
			h,
			now,
		)?.bssid;

	test("the strongest current AP, 5 GHz ten points ahead", () => {
		expect(pick([ap(B), ap(C, { strength: 60 })])).toBe(C);
		const d = "02:00:00:00:00:0D";
		const two = { frequency: 2437 };
		expect(pick([ap(C, { ...two, strength: 79 }), ap(d)])).toBe(d);
		expect(
			pick([ap(C, { ...two, strength: 81 }), ap(d)], { allowPartner: true }),
		).toBe(C);
		expect(
			pick([ap(C, { ...two, strength: 79 }), ap(d)], { allowPartner: true }),
		).toBe(d);
		expect(pick([ap(C, { lastSeenS: 990 })])).toBeUndefined();
	});
	test("a split takes 2.4 GHz only without a 5 GHz AP but the partner's", () => {
		const two = ap(C, { frequency: 2437, strength: 99 });
		const d = ap("02:00:00:00:00:0D", { strength: 51 });
		expect(pick([two, d])).toBe(d.bssid);
		expect(pick([two, ap(B)])).toBe(C);
		expect(pick([two, d], { allowPartner: true })).toBe(C);
	});
	test("with the partner allowed, another AP still goes first", () => {
		const own = { allowPartner: true };
		expect(pick([ap(B, { strength: 95 }), ap(C, { strength: 55 })], own)).toBe(
			C,
		);
		expect(pick([ap(B, { strength: 95 })], own)).toBe(B);
	});
	test("a held AP is no candidate until its hold has run and it is seen again", () => {
		const h = holds();
		h.evidence("venue", C, { association: "x", kind: "dead" }, NOW);
		expect(pick([ap(C)], {}, h)).toBeUndefined();
		expect(pick([ap(C, { lastSeenS: 1010 })], {}, h, NOW + 10_000)).toBe(C);
	});
	test("a better floor: at least this much stronger than now", () => {
		expect(
			pick([ap(C, { strength: 70 })], { minStrength: 71 }),
		).toBeUndefined();
		expect(pick([ap(C, { strength: 71 })], { minStrength: 71 })).toBe(C);
	});
});

describe("holds (G15, G16)", () => {
	const ev = (association: string) => ({ association, kind: "dead" }) as const;
	const seen = (h: BssHolds, s: number, ms: number) =>
		h.held("venue", ap(C, { lastSeenS: s }), ms);

	test("10 s from the latest evidence, then a sighting after it", () => {
		const h = new BssHolds();
		h.evidence("venue", C, ev("1"), NOW);
		expect(seen(h, 1009, NOW + 9_990)).toBe(true);
		expect(seen(h, 1001, NOW + 10_000)).toBe(true);
		expect(seen(h, 1010, NOW + 10_000)).toBe(false);
		// Once over, it stays over.
		expect(seen(h, 1010, NOW + 11_000)).toBe(false);
	});
	test("keyed by network and BSSID", () => {
		const h = new BssHolds();
		h.evidence("venue", C, ev("1"), NOW);
		expect(h.held("other", ap(C), NOW)).toBe(false);
		expect(h.held("venue", ap(B), NOW)).toBe(false);
	});
	test("doubles for a repeat within 120 s of the release, capped at 80 s", () => {
		const h = new BssHolds();
		let t = NOW;
		for (const want of [10, 20, 40, 80, 80]) {
			h.evidence("venue", C, ev(`a${t}`), t);
			const end = t + want * 1000;
			expect(seen(h, Math.floor(end / 1000) - 1, end - 10)).toBe(true);
			expect(seen(h, end / 1000, end)).toBe(false);
			t = end + 100_000;
		}
		// 120 s after a release the count starts over.
		t += 21_000;
		h.evidence("venue", C, ev("late"), t);
		expect(seen(h, (t + 10_000) / 1000, t + 10_000)).toBe(false);
	});
	test("one association and kind count once", () => {
		const h = new BssHolds();
		for (let i = 0; i < 10; i++)
			h.evidence("venue", C, ev("same"), NOW + i * 1000);
		expect(seen(h, 1010, NOW + 10_000)).toBe(false);
		// Also after the release.
		h.evidence("venue", C, ev("same"), NOW + 11_000);
		expect(seen(h, 1011, NOW + 11_000)).toBe(false);
		h.evidence(
			"venue",
			C,
			{ association: "same", kind: "reason-3" },
			NOW + 12_000,
		);
		expect(seen(h, 1012, NOW + 12_000)).toBe(true);
	});
	test("new evidence during a hold renews it and does not double it", () => {
		const h = new BssHolds();
		h.evidence("venue", C, ev("1"), NOW);
		h.evidence("venue", C, ev("2"), NOW + 5_000);
		expect(seen(h, 1014, NOW + 14_000)).toBe(true);
		expect(seen(h, 1015, NOW + 15_000)).toBe(false);
	});
	test("evidence during a doubled hold keeps its length", () => {
		const h = new BssHolds();
		h.evidence("venue", C, ev("1"), NOW);
		expect(seen(h, 1010, NOW + 10_000)).toBe(false);
		h.evidence("venue", C, ev("2"), NOW + 11_000);
		h.evidence("venue", C, ev("3"), NOW + 12_000);
		expect(seen(h, 1031, NOW + 31_000)).toBe(true);
		expect(seen(h, 1032, NOW + 32_000)).toBe(false);
	});
	test("only so many failures and access points are kept, the newest", () => {
		const h = new BssHolds();
		const counted = (bssid: string) =>
			h["holds"].get(JSON.stringify(["venue", bssid]))?.counted;
		for (let i = 0; i < COUNTED_MAX * 3; i++)
			for (const again of ["live", `a${i}`])
				h.evidence("venue", C, ev(again), NOW + i);
		expect(counted(C)?.size).toBe(COUNTED_MAX);
		// The one that kept coming still counts once.
		h.delivered("venue", C, NOW + 1_000);
		h.evidence("venue", C, ev("live"), NOW + 2_000);
		expect(seen(h, 1002, NOW + 2_000)).toBe(false);

		// Others failed, one of them is still held.
		for (let i = 0; i < HOLDS_MAX * 2; i++) {
			h.evidence("venue", `ap${i}`, ev("1"), NOW + 2_000 + i);
			if (i > 0) h.delivered("venue", `ap${i}`, NOW + 2_000 + i);
		}
		expect(h["holds"].size).toBe(HOLDS_MAX);
		expect(counted(C)).toBeUndefined();
		expect(h.active().map((a) => a.bssid)).toEqual(["ap0"]);
	});
	test("holds in force are never dropped, nor more of them kept than fit", () => {
		const h = new BssHolds();
		const t = 1_000_000;
		// Every place taken by a hold that has run out and was not seen since.
		for (let i = 0; i < HOLDS_MAX; i++)
			h.evidence("venue", `ap${i}`, ev("1"), t);
		const later = t + 300_000;
		const of = (bssid: string, atMs: number) =>
			h.held("venue", ap(bssid, { lastSeenS: atMs / 1000 }), atMs);
		expect(of("new", later)).toBe(false);
		h.evidence("venue", "new", ev("1"), later);
		h.evidence("venue", "newer", ev("1"), later + 1_000);
		expect(h["holds"].size).toBe(HOLDS_MAX);
		expect(h["holds"].has(JSON.stringify(["venue", "ap0"]))).toBe(true);
		// No place for it: until it would have run out, every other one is held.
		const until = later + 11_000;
		for (const bssid of ["new", "newer", "other"]) {
			expect(of(bssid, until - 1)).toBe(true);
			expect(of(bssid, until)).toBe(false);
		}
		// One ended: its place is taken by the next.
		expect(of("ap7", later)).toBe(false);
		h.evidence("venue", "next", ev("1"), until);
		expect(h["holds"].has(JSON.stringify(["venue", "ap7"]))).toBe(false);
		expect(h["holds"].size).toBe(HOLDS_MAX);
		expect(of("next", until + 9_000)).toBe(true);
		expect(of("other", until + 1_000)).toBe(false);
	});
	test("fresh delivery on it releases it at once and keeps the count", () => {
		const h = new BssHolds();
		h.evidence("venue", C, ev("1"), NOW);
		h.delivered("venue", C, NOW + 1_000);
		expect(seen(h, 1001, NOW + 1_000)).toBe(false);
		h.evidence("venue", C, ev("2"), NOW + 2_000);
		expect(seen(h, 1021, NOW + 21_000)).toBe(true);
		expect(seen(h, 1022, NOW + 22_000)).toBe(false);
	});
});

describe("spacing (G17)", () => {
	test("20 s planned, 10 s rescue or probe, 2 s between any two operations", () => {
		const s = new MoveSpacing();
		expect(s.allows("r1", "planned", NOW)).toBe(true);
		s.moved("r1", NOW);
		expect(s.allows("r2", "lock", NOW + 1_990)).toBe(false);
		expect(s.allows("r2", "planned", NOW + 2_000)).toBe(true);
		expect(s.allows("r1", "lock", NOW + 2_000)).toBe(true);
		expect(s.allows("r1", "urgent", NOW + 9_990)).toBe(false);
		expect(s.allows("r1", "urgent", NOW + 10_000)).toBe(true);
		expect(s.allows("r1", "planned", NOW + 19_990)).toBe(false);
		expect(s.allows("r1", "planned", NOW + 20_000)).toBe(true);
	});
	test("a lock or a clear spaces operations, not moves", () => {
		const s = new MoveSpacing();
		s.sent(NOW);
		expect(s.allows("r1", "planned", NOW + 1_000)).toBe(false);
		expect(s.allows("r1", "planned", NOW + 2_000)).toBe(true);
	});
	test("one probe per network per 60 s", () => {
		const s = new MoveSpacing();
		expect(s.allowsProbe("net", NOW)).toBe(true);
		s.probed("net", NOW);
		expect(s.allowsProbe("net", NOW + 59_990)).toBe(false);
		expect(s.allowsProbe("other", NOW)).toBe(true);
		expect(s.allowsProbe("net", NOW + 60_000)).toBe(true);
	});
});

describe("unreadable AP ages (G14)", () => {
	const fresh = () => {
		const h = new SightingHealth();
		h.scanned("r1", 0, NOW - 1_000);
		return h;
	};
	test("60 s after a completed scan with no current sighting since", () => {
		const h = fresh();
		expect(h.unreadable(NOW + 100_000)).toBe(false);
		h.scanned("r1", 1, NOW);
		expect(h.unreadable(NOW + 60_000)).toBe(false);
		expect(h.unreadable(NOW + 60_001)).toBe(true);
		// Later scans do not restart the minute.
		h.scanned("r1", 2, NOW + 61_000);
		expect(h.unreadable(NOW + 61_000)).toBe(true);
		h.saw([ap(A, { lastSeenS: (NOW + 62_000) / 1000 })], NOW + 62_000);
		expect(h.unreadable(NOW + 200_000)).toBe(false);
		h.scanned("r1", 3, NOW + 200_000);
		expect(h.unreadable(NOW + 261_000)).toBe(true);
	});
	test("an old sighting is not one", () => {
		const h = fresh();
		h.scanned("r1", 1, NOW);
		h.saw([ap(A, { lastSeenS: -1 })], NOW + 1_000);
		expect(h.unreadable(NOW + 61_000)).toBe(true);
	});
	test("one heard during a long scan is: its age is read, if not current", () => {
		const h = fresh();
		h.scanned("r1", 1, NOW);
		const seen = (ms: number) => ap(A, { lastSeenS: (NOW - ms) / 1000 });
		expect(currentSighting(seen(15_000), NOW)).toBe(false);
		h.saw([seen(16_000)], NOW);
		expect(h.unreadable(NOW + 60_001)).toBe(true);
		h.saw([seen(15_000)], NOW);
		expect(h.unreadable(NOW + 60_001)).toBe(false);
	});
	test("nor is a time ahead, or none", () => {
		const h = fresh();
		h.scanned("r1", 1, 10_000);
		for (const lastSeenS of [0, -1, 11, Number.NaN])
			h.saw([ap(A, { lastSeenS })], 10_000);
		expect(h.unreadable(70_001)).toBe(true);
	});
	test("a scan time read again, or another radio's, is no new scan", () => {
		const h = fresh();
		h.scanned("r1", 1, NOW);
		h.saw([ap(A)], NOW);
		for (let i = 1; i < 5; i++) {
			h.scanned("r2", 77, NOW + i * 1_000);
			h.scanned("r1", 1, NOW + i * 1_000);
		}
		expect(h.unreadable(NOW + 120_000)).toBe(false);
	});
});

test("a hold waits for a sighting once it has run out, and no longer", () => {
	const h = new BssHolds();
	expect(h.awaitsSighting("n", "b", 50_000)).toBe(false);
	h.evidence("n", "b", { association: "1", kind: "local" }, 1_000);
	expect(h.awaitsSighting("n", "b", 10_999)).toBe(false);
	expect(h.awaitsSighting("n", "b", 11_000)).toBe(true);
	h.delivered("n", "b", 12_000);
	expect(h.awaitsSighting("n", "b", 50_000)).toBe(false);
});
