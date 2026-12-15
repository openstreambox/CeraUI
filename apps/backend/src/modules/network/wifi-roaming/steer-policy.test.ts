import { describe, expect, test } from "bun:test";
import {
	SILENT_SECONDS,
	silentLink,
} from "../../../tests/helpers/silent-link-07eb56f.ts";
import {
	DEFAULT_SEARCH_POLICY,
	type SignalSample,
	signalSlope,
} from "./policy.ts";
import {
	type ApSighting,
	type SteerNetwork,
	ssidKey,
} from "./steer-candidates.ts";
import {
	REVIVE_TRIES,
	type SteerIntent,
	SteerPolicy,
	type SteerRadio,
	type SteerWorld,
} from "./steer-policy.ts";
import {
	type DeadTrigger,
	deadWhileAssociated,
	ReportHistory,
} from "./steer-receipt.ts";

const NET: SteerNetwork = {
	ssid: new TextEncoder().encode("venue"),
	security: { wpaFlags: 0, rsnFlags: 0x188, privacy: true },
	band: null,
	channel: null,
};
const X = "02:00:00:00:00:0A";
const Y = "02:00:00:00:00:0B";
const Z = "02:00:00:00:00:0C";
const NOW = 1_000_000;

const seen = (now: number, strength: Record<string, number>): ApSighting[] =>
	Object.entries(strength).map(([bssid, s]) => ({
		bssid,
		ssid: NET.ssid,
		security: NET.security,
		strength: s,
		frequency: 5180,
		lastSeenS: Math.floor(now / 1000),
	}));

const radio = (
	id: string,
	at: string | null,
	over: Partial<SteerRadio> = {},
): SteerRadio => ({
	id,
	iface: `wlan-${id}`,
	conn: `/conn/${id}`,
	net: "venue/psk",
	network: NET,
	steerable: true,
	hotspot: false,
	lock: "free",
	lockBssid: null,
	at,
	on: { conn: `/conn/${id}`, v: 1n, association: at },
	aps: seen(NOW, { [X]: 80, [Y]: 70 }),
	signalDbm: -55,
	fading: false,
	sent: 100,
	dead: null,
	delivers: at !== null,
	fault: null,
	...over,
});
const locked = (id: string, at: string, over: Partial<SteerRadio> = {}) =>
	radio(id, at, { lock: "owned", lockBssid: at, ...over });

const world = (
	radios: SteerRadio[],
	over: Partial<SteerWorld> = {},
): SteerWorld => ({
	now: NOW,
	stream: "streaming",
	radios,
	wifiBusy: false,
	steeringOpen: true,
	repairsOpen: true,
	outage: null,
	thirdLinkDelivers: false,
	agesReadable: true,
	...over,
});
const decide = (
	radios: SteerRadio[],
	over: Partial<SteerWorld> = {},
	p = new SteerPolicy(),
): SteerIntent | null => p.decide(world(radios, over)).intent;

/** The same radios later, their access points seen again. */
const later = (radios: SteerRadio[], now: number): SteerRadio[] =>
	radios.map((r) => ({
		...r,
		aps: r.aps.map((ap) => ({ ...ap, lastSeenS: Math.floor(now / 1000) })),
	}));
/** One decision a second from NOW to NOW + `s`, the last one's result. */
function run(p: SteerPolicy, radios: SteerRadio[], s: number, from = NOW) {
	let last: SteerIntent | null = null;
	for (let i = 0; i <= s; i++) {
		const now = from + i * 1000;
		last = p.decide(world(later(radios, now), { now })).intent;
	}
	return last;
}

const trigger = (iface: string): DeadTrigger => ({
	session: "s",
	sampledMs: 1,
	membership: new Map(),
	sent: new Map(),
	iface,
});
const dead = (r: SteerRadio): SteerRadio => ({
	...r,
	dead: trigger(r.iface),
	delivers: false,
});

describe("split and hold", () => {
	test("a fresh shared pair: the busier radio is locked first", () => {
		const pair = [radio("a", X, { sent: 10 }), radio("b", X, { sent: 90 })];
		expect(decide(pair)).toMatchObject({
			rule: "split",
			op: "lock",
			radio: "b",
			origin: X,
			target: X,
			mover: "b",
		});
	});
	test("then the lighter one moves to the other AP", () => {
		const pair = [radio("a", X, { sent: 10 }), locked("b", X, { sent: 90 })];
		expect(decide(pair)).toMatchObject({
			rule: "split",
			op: "move",
			radio: "a",
			origin: X,
			target: Y,
		});
	});
	test("no candidate: nothing is locked, a scan is asked on the mover", () => {
		const alone = seen(NOW, { [X]: 80 });
		const r = new SteerPolicy().decide(
			world([
				radio("a", X, { sent: 10, aps: alone }),
				radio("b", X, { sent: 90, aps: alone }),
			]),
		);
		expect(r.intent).toBeNull();
		expect(r.scans).toEqual(["a"]);
		expect(r.notes).toEqual([{ net: "venue/psk", note: "one-bss" }]);
	});
	test("on two APs the free one is held where it is; then nothing", () => {
		expect(decide([locked("a", X), radio("b", Y)])).toMatchObject({
			rule: "hold",
			op: "lock",
			radio: "b",
			target: Y,
		});
		expect(decide([radio("a", X), radio("b", Y)])).toMatchObject({
			rule: "hold",
			op: "lock",
		});
		const held = new SteerPolicy().decide(
			world([locked("a", X), locked("b", Y)]),
		);
		expect(held).toMatchObject({ intent: null, scans: [] });
	});
	test("a radio that is not settled, or fixed by somebody else, is left alone", () => {
		expect(decide([radio("a", null), radio("b", X)])).toBeNull();
		expect(
			decide([radio("a", X, { lock: "fixed", lockBssid: X }), radio("b", X)]),
		).toBeNull();
	});
	test("a radio that is not steerable is nobody's partner", () => {
		expect(
			decide([radio("a", X), radio("b", X, { steerable: false })]),
		).toBeNull();
	});
	test("with equal load the locked radio is the one that stays", () => {
		expect(decide([locked("a", X), radio("b", X)])).toMatchObject({
			op: "move",
			radio: "b",
		});
		expect(decide([radio("a", X), locked("b", X)])).toMatchObject({
			op: "move",
			radio: "a",
		});
	});
	test("the stayer's lock, and a lock in place, wait 2 s after any request", () => {
		for (const pair of [
			[radio("a", X, { sent: 10 }), radio("b", X, { sent: 90 })],
			[locked("a", X), radio("b", Y)],
		]) {
			const p = new SteerPolicy();
			p.spacing.sent(NOW - 1_000);
			expect(run(p, pair, 0)).toBeNull();
			expect(run(p, pair, 0, NOW + 1_000)).toMatchObject({ op: "lock" });
		}
	});
	test("a stayer that may not be locked stops the split", () => {
		const p = new SteerPolicy();
		p.holds.evidence("venue", X, { association: "1", kind: "local" }, NOW);
		const pair = [radio("a", X, { sent: 10 }), radio("b", X, { sent: 90 })];
		expect(run(p, pair, 0)).toBeNull();
	});
	test("a third radio is left free and named; one radio is `single`", () => {
		const r = new SteerPolicy().decide(
			world([locked("a", X), locked("b", Y), radio("c", X)]),
		);
		expect(r.intent).toBeNull();
		expect(r.notes).toEqual([{ net: "venue/psk", note: "extra-radio" }]);
		expect(new SteerPolicy().decide(world([radio("a", X)])).notes).toEqual([
			{ net: "venue/psk", note: "single" },
		]);
	});
	describe("a hold that has run out, on the access point a radio is on", () => {
		const asks = (
			radios: (at: number) => SteerRadio[],
			after: number,
			hold: readonly string[] = [X],
		) => {
			const p = new SteerPolicy();
			for (const bssid of hold)
				p.holds.evidence(
					"venue",
					bssid,
					{ association: "1", kind: "local" },
					NOW,
				);
			const now = NOW + after;
			const d = p.decide(world(radios(now), { now, stream: "idle" }));
			return { rule: d.intent?.rule ?? null, scans: d.scans };
		};
		/** Both seen a minute ago: nothing here ends the hold by itself. */
		const apart = () => [
			radio("a", X, { aps: seen(NOW - 60_000, { [X]: 80, [Y]: 70 }) }),
			locked("b", Y, { aps: seen(NOW - 60_000, { [X]: 80, [Y]: 70 }) }),
		];

		test("asks for a scan: nothing else would end it while idle", () => {
			expect(asks(apart, 10_000)).toEqual({ rule: null, scans: ["a"] });
		});
		test("asks for one when its own access point is not listed", () => {
			const gone = () => [radio("a", X, { aps: [] }), locked("b", Y)];
			expect(asks(gone, 10_000)).toEqual({ rule: null, scans: ["a"] });
		});
		test("asks for none while the hold runs", () => {
			expect(asks(apart, 9_999)).toEqual({ rule: null, scans: [] });
		});
		test("asks for none without a hold", () => {
			expect(asks(apart, 10_000, [])).toEqual({ rule: "hold", scans: [] });
		});
		test("asks for none on a radio that is locked already", () => {
			const both = () => [locked("a", X), locked("b", Y)];
			expect(asks(both, 10_000)).toEqual({ rule: null, scans: [] });
		});
		test("a scan that hears it lets the lock go out", () => {
			const heard = (at: number) =>
				apart().map((r) => ({ ...r, aps: seen(at, { [X]: 80, [Y]: 70 }) }));
			expect(asks(heard, 10_000)).toEqual({ rule: "hold", scans: [] });
		});
		test("a shared access point: the lock before a split asks too", () => {
			const shared = (at: number) =>
				["a", "b"].map((id) =>
					radio(id, X, {
						aps: [...seen(NOW - 60_000, { [X]: 80 }), ...seen(at, { [Y]: 70 })],
					}),
				);
			expect(asks(shared, 10_000)).toEqual({ rule: null, scans: ["a"] });
			expect(asks(shared, 9_999)).toEqual({ rule: null, scans: [] });
		});
		test("ends when its access point is heard, with no move ready just then", () => {
			// Two radios scan in turn: the one's results are too old again by the
			// time the other one's arrive.
			const both = (a: Record<string, number>, b: Record<string, number>) => [
				radio("a", X, { aps: seen(NOW - 60_000, a) }),
				radio("b", X, { aps: seen(NOW - 60_000, b) }),
			];
			const p = new SteerPolicy();
			p.holds.evidence("venue", X, { association: "1", kind: "local" }, NOW);
			const at = (ms: number, radios: SteerRadio[]) =>
				p.decide(world(radios, { now: NOW + ms, stream: "idle" })).intent;
			const old = { [X]: 80, [Y]: 70 };
			const [a, b] = both(old, old) as [SteerRadio, SteerRadio];
			const heardX = { ...a, aps: seen(NOW + 10_000, { [X]: 80 }) };
			const heardY = { ...b, aps: seen(NOW + 20_000, { [Y]: 70 }) };
			expect(
				at(9_999, [{ ...heardX, aps: seen(NOW + 9_000, { [X]: 80 }) }, b]),
			).toBeNull();
			expect(p.holds.active()).toHaveLength(1);
			expect(at(10_500, [heardX, b])).toBeNull();
			expect(p.holds.active()).toEqual([]);
			expect(at(20_500, [a, heardY])).toMatchObject({
				rule: "split",
				op: "lock",
				radio: "a",
			});
		});
		test("stays for an access point of another network", () => {
			const p = new SteerPolicy();
			p.holds.evidence("venue", X, { association: "1", kind: "local" }, NOW);
			const now = NOW + 10_500;
			const aps = seen(NOW + 10_000, { [X]: 80 }).map((ap) => ({
				...ap,
				ssid: Buffer.from("other"),
			}));
			const r = radio("a", X, { aps });
			p.decide(world([r], { now, stream: "idle" }));
			expect(p.holds.active()).toHaveLength(1);
		});
		test("not for a lock given up for a fading signal", () => {
			const p = new SteerPolicy();
			const r = apart();
			const fading = locked("a", X, { signalDbm: -80 });
			for (const ms of [6_000, 0])
				p.decide(
					world([fading, locked("b", Y)], {
						now: NOW - ms,
						stream: "idle",
						steeringOpen: false,
					}),
				);
			p.cleared("a", NOW);
			const d = p.decide(world(r, { stream: "idle" }));
			expect([d.intent, d.scans]).toEqual([null, []]);
		});
	});
	test("never locked where it just failed, until the hold has run", () => {
		const p = new SteerPolicy();
		p.holds.evidence("venue", Y, { association: "1", kind: "local" }, NOW);
		const pair = [locked("a", X), radio("b", Y)];
		expect(run(p, pair, 9)).toBeNull();
		const unseen = [locked("a", X), radio("b", Y, { aps: [] })];
		expect(run(p, unseen, 5)).toBeNull();
		expect(run(p, pair, 0, NOW + 12_000)).toMatchObject({ rule: "hold" });
		expect(
			decide([locked("a", X), dead(radio("b", Y))], { stream: "idle" }),
		).toBeNull();
	});
	test("radios on different networks are no pair", () => {
		expect(
			decide([radio("a", X), radio("b", X, { net: "other/psk" })]),
		).toBeNull();
	});
	test("no move while the stream's state is unknown or the gate is shut", () => {
		const pair = [radio("a", X, { sent: 10 }), radio("b", X, { sent: 90 })];
		for (const over of [
			{ stream: "unavailable" as const },
			{ steeringOpen: false },
			{ wifiBusy: true },
			{ agesReadable: false },
		])
			expect(decide(pair, over)).toBeNull();
		expect(decide(pair, { stream: "idle" })).not.toBeNull();
	});
	test("ages nobody can read: no move, but the scan that could show them", () => {
		const p = new SteerPolicy();
		const old = (id: string, sent: number) =>
			radio(id, X, {
				sent,
				aps: seen(1_000, { [X]: 80, [Y]: 70 }),
			});
		const { intent, scans } = p.decide(
			world([old("a", 10), old("b", 90)], { agesReadable: false }),
		);
		expect(intent).toBeNull();
		expect(scans).toEqual(["a"]);
	});
	test("20 s between two planned moves of a radio", () => {
		const p = new SteerPolicy();
		const pair = [radio("a", X, { sent: 10 }), locked("b", X, { sent: 90 })];
		const i = p.decide(world(pair)).intent;
		if (!i) throw new Error("no intent");
		p.sent(i, NOW);
		expect(run(p, pair, 19)).toBeNull();
		expect(run(p, pair, 0, NOW + 20_000)).toMatchObject({ op: "move" });
	});
});

describe("repairs", () => {
	test("sweep: an owned lock on a radio that is not steerable, after quiet", () => {
		const left = locked("a", X, { steerable: false });
		expect(decide([left])).toMatchObject({
			rule: "sweep",
			op: "clear",
			radio: "a",
		});
		expect(decide([left], { wifiBusy: true })).toBeNull();
		expect(decide([left], { repairsOpen: false })).toBeNull();
		// Where it is says nothing while it is not settled.
		expect(decide([locked("a", X, { at: null }), locked("b", Y)])).toBeNull();
		expect(
			decide([
				radio("a", X, { steerable: false, lock: "fixed", lockBssid: X }),
			]),
		).toBeNull();
	});
	test("a clear names the pair's other radio, whose attempt it waits for", () => {
		const p = new SteerPolicy();
		const pair = [
			locked("a", X, { signalDbm: -74, aps: seen(NOW, { [X]: 55 }) }),
			locked("b", Y),
		];
		run(p, pair, 34);
		expect(run(p, pair, 0, NOW + 35_000)).toMatchObject({
			rule: "lifetime",
			radio: "a",
			partner: "b",
		});
		expect(decide([locked("a", X, { steerable: false })])).toMatchObject({
			rule: "sweep",
			partner: null,
		});
	});
	test("drift: an owned lock that is not where the radio is (G41)", () => {
		const drifted = radio("a", Y, { lock: "owned", lockBssid: X });
		for (const over of [
			{},
			{ wifiBusy: true },
			{ stream: "unavailable" as const },
			{ steeringOpen: false },
		])
			expect(decide([drifted, locked("b", X)], over)).toMatchObject({
				rule: "drift",
				op: "clear",
				radio: "a",
			});
	});
	test("a partner gone for 30 s ends the lock (G23)", () => {
		const p = new SteerPolicy();
		expect(run(p, [locked("a", X)], 29)).toBeNull();
		expect(run(p, [locked("a", X)], 0, NOW + 30_000)).toMatchObject({
			rule: "partner-gone",
			op: "clear",
			radio: "a",
		});
		const back = new SteerPolicy();
		run(back, [locked("a", X)], 20);
		run(back, [locked("a", X), locked("b", Y)], 0, NOW + 21_000);
		expect(run(back, [locked("a", X)], 28, NOW + 22_000)).toBeNull();
	});
	test("a partner without its link is gone too, activated or not (G23)", () => {
		for (const over of [{}, { lock: "fixed", lockBssid: Y }] as const) {
			const p = new SteerPolicy();
			const off = radio("b", null, over);
			expect(run(p, [locked("a", X), off], 29)).toBeNull();
			expect(run(p, [locked("a", X), off], 0, NOW + 30_000)).toMatchObject({
				rule: "partner-gone",
				radio: "a",
			});
		}
	});
	test("a partner somebody else locked is still there", () => {
		const p = new SteerPolicy();
		const fixed = radio("b", Y, { lock: "fixed", lockBssid: Y });
		expect(run(p, [locked("a", X), fixed], 60)).toBeNull();
		const q = new SteerPolicy();
		const out = { ...fixed, steerable: false };
		expect(run(q, [locked("a", X), out], 60)).toBeNull();
	});
});

describe("let go (G22)", () => {
	const fade = { signalDbm: -74 };
	const APS = { [X]: 55, [Y]: 70, [Z]: 80 };
	const pair = (over: Partial<SteerRadio> = {}) => [
		locked("a", X, { ...fade, aps: seen(NOW, APS), ...over }),
		locked("b", Y),
	];
	test("after 5 s at -72 dBm, to an AP at least 6 dB stronger", () => {
		const p = new SteerPolicy();
		expect(run(p, pair(), 4)).toBeNull();
		expect(run(p, pair(), 0, NOW + 5_000)).toMatchObject({
			rule: "let-go",
			op: "move",
			radio: "a",
			origin: X,
			target: Z,
		});
	});
	test("4 dB stronger is not enough; a scan is asked below -70", () => {
		const p = new SteerPolicy();
		const radios = pair({ aps: seen(NOW, { [X]: 55, [Z]: 62 }) });
		expect(run(p, radios, 10)).toBeNull();
		const now = NOW + 11_000;
		expect(p.decide(world(later(radios, now), { now })).scans).toEqual(["a"]);
	});
	test("a dip shorter than 5 s, or a free radio, starts nothing", () => {
		const p = new SteerPolicy();
		run(p, pair(), 4);
		run(p, pair({ signalDbm: -60 }), 0, NOW + 5_000);
		expect(run(p, pair(), 4, NOW + 6_000)).toBeNull();
		const free = [
			radio("a", X, { ...fade, aps: seen(NOW, APS) }),
			locked("b", Y),
		];
		const q = new SteerPolicy();
		for (let i = 0; i < 40; i++) {
			const r = run(q, free, 0, NOW + i * 1000);
			expect(r?.rule).not.toBe("let-go");
			expect(r?.rule).not.toBe("lifetime");
		}
	});
	test("a weak free radio asks for no scan", () => {
		const far = seen(NOW, { [X]: 55 });
		const free = [
			radio("a", X, { ...fade, aps: far }),
			locked("b", Y, { aps: far }),
		];
		const p = new SteerPolicy();
		p.holds.evidence("venue", X, { association: "1", kind: "local" }, NOW);
		expect(p.decide(world(free)).scans).toEqual([]);
	});
	test("a steady fall counts like a weak signal", () => {
		const p = new SteerPolicy();
		const radios = pair({ signalDbm: -66, fading: true });
		expect(run(p, radios, 4)).toBeNull();
		expect(run(p, radios, 0, NOW + 5_000)).toMatchObject({ rule: "let-go" });
	});
	test("one drop of 12 dB at a strong signal costs a clear and a minute unlocked", () => {
		// -45 dBm for 10 s, then -57 dBm for good: still a strong signal.
		const p = new SteerPolicy();
		const samples: SignalSample[] = [];
		const only = seen(NOW, { [X]: 80 });
		let fadeS = 0;
		let clearedAt: number | null = null;
		let lockedAt: number | null = null;
		for (let s = 0; s < 150 && lockedAt === null; s++) {
			const now = NOW + s * 1000;
			const dbm = s < 10 ? -45 : -57;
			samples.push({ at: now, dbm });
			const slope = signalSlope(
				samples,
				now,
				DEFAULT_SEARCH_POLICY.slopeWindowMs,
			);
			const fading =
				slope !== null && slope <= DEFAULT_SEARCH_POLICY.fadeSlopeDbPerS;
			if (fading) fadeS++;
			const over = { signalDbm: dbm, fading, aps: only };
			const a = clearedAt === null ? locked("a", X, over) : radio("a", X, over);
			const i = p.decide(
				world(later([a, locked("b", Y)], now), { now }),
			).intent;
			if (i?.rule === "lifetime") {
				clearedAt = s;
				p.cleared("a", now);
			} else if (i?.rule === "hold") lockedAt = s;
		}
		// The drop at 10 s reads as a fall long enough for the 5 s dwell.
		expect(fadeS).toBeGreaterThanOrEqual(6);
		if (clearedAt === null || lockedAt === null) throw new Error("no clear");
		expect(clearedAt - 10).toBeGreaterThanOrEqual(30);
		expect(clearedAt - 10).toBeLessThanOrEqual(40);
		expect(lockedAt - clearedAt).toBe(60);
	});
	const stuck = () => pair({ aps: seen(NOW, { [X]: 55 }) });
	test("no better AP: cleared 30 s after the dwell, in every state", () => {
		for (const over of [
			{},
			{ wifiBusy: true },
			{ stream: "unavailable" as const },
			{ steeringOpen: false },
		]) {
			const p = new SteerPolicy();
			for (let i = 0; i < 35; i++) {
				const now = NOW + i * 1000;
				expect(
					p.decide(world(later(stuck(), now), { now, ...over })).intent,
				).toBeNull();
			}
			const now = NOW + 35_000;
			expect(
				p.decide(world(later(stuck(), now), { now, ...over })).intent,
			).toMatchObject({ rule: "lifetime", op: "clear", radio: "a" });
		}
	});
	test("from 18 s on no planned move of either radio of the pair (G32)", () => {
		const p = new SteerPolicy();
		run(p, stuck(), 5);
		expect(run(p, pair(), 0, NOW + 22_000)).toMatchObject({ rule: "let-go" });
		expect(run(p, pair(), 0, NOW + 23_000)).toBeNull();
		expect(p.cutOff("a", NOW + 22_900)).toBe(false);
		expect(p.cutOff("a", NOW + 23_000)).toBe(true);
		// The pair's other radio too.
		expect(p.cutOff("b", NOW + 23_000)).toBe(true);
	});
	test("near the end of a lock's life the pair is neither split nor locked", () => {
		const p = new SteerPolicy();
		const shared = [
			locked("a", X, { ...fade, sent: 90, aps: seen(NOW, { [X]: 55 }) }),
			radio("b", X, { sent: 10 }),
		];
		run(p, shared, 5);
		expect(run(p, shared, 0, NOW + 22_000)).toMatchObject({ rule: "split" });
		expect(run(p, shared, 0, NOW + 23_000)).toBeNull();
		const apart = [shared[0] as SteerRadio, radio("b", Y)];
		const q = new SteerPolicy();
		q.holds.evidence("venue", Y, { association: "1", kind: "local" }, NOW);
		run(q, apart, 5);
		expect(run(q, apart, 0, NOW + 22_000)).toMatchObject({ rule: "hold" });
		expect(run(q, apart, 0, NOW + 23_000)).toBeNull();
	});
	test("a free radio that was weak starts its dwell when it is locked", () => {
		const p = new SteerPolicy();
		const aps = seen(NOW, APS);
		const weak = (over: Partial<SteerRadio>) => [
			radio("a", X, { ...fade, aps, ...over }),
			locked("b", Y),
		];
		run(p, weak({}), 10);
		const now = NOW + 11_000;
		const held = weak({ lock: "owned", lockBssid: X });
		expect(run(p, held, 4, now)).toBeNull();
		expect(run(p, held, 0, now + 5_000)).toMatchObject({ rule: "let-go" });
	});
	test("20 s after the radio's last move, and beside an owned partner only", () => {
		const p = new SteerPolicy();
		p.spacing.moved("a", NOW - 10_000);
		run(p, pair(), 5);
		expect(run(p, pair(), 0, NOW + 9_000)).toBeNull();
		expect(run(p, pair(), 0, NOW + 10_000)).toMatchObject({ rule: "let-go" });
		const q = new SteerPolicy();
		q.holds.evidence("venue", Y, { association: "1", kind: "local" }, NOW);
		const free = [pair()[0] as SteerRadio, radio("b", Y, { aps: [] })];
		expect(run(q, free, 8)).toBeNull();
	});
	test("a signal that comes back does not stop the clock; a move does", () => {
		const p = new SteerPolicy();
		run(p, stuck(), 5);
		const strong = pair({ signalDbm: -50, aps: seen(NOW, { [X]: 55 }) });
		expect(run(p, strong, 0, NOW + 35_000)).toMatchObject({ rule: "lifetime" });
		const q = new SteerPolicy();
		run(q, stuck(), 5);
		q.moved("a", NOW + 10_000);
		const there = [locked("a", Z), locked("b", Y)];
		expect(run(q, there, 40, NOW + 11_000)).toBeNull();
	});
	test("once due, the clear goes before anything else on the pair", () => {
		const p = new SteerPolicy();
		run(p, stuck(), 5);
		const [a, b] = stuck() as [SteerRadio, SteerRadio];
		const now = NOW + 35_000;
		const i = p.decide(
			world(later([a, dead({ ...b, aps: seen(NOW, { [Z]: 90 }) })], now), {
				now,
				thirdLinkDelivers: true,
			}),
		).intent;
		expect(i).toMatchObject({ rule: "lifetime", radio: "a" });
	});
	test("not locked again for 60 s, nor at -70 dBm or below", () => {
		const p = new SteerPolicy();
		run(p, stuck(), 5);
		const i = run(p, stuck(), 0, NOW + 35_000);
		if (!i) throw new Error("no clear");
		p.cleared("a", NOW + 36_000);
		const free = (dbm: number | null) => [
			radio("a", X, { signalDbm: dbm, aps: seen(NOW, { [X]: 80 }) }),
			locked("b", Y),
		];
		expect(run(p, free(-50), 59, NOW + 36_000)).toBeNull();
		expect(run(p, free(-70), 0, NOW + 96_000)).toBeNull();
		expect(run(p, free(null), 0, NOW + 97_000)).toBeNull();
		expect(run(p, free(-69), 0, NOW + 98_000)).toMatchObject({ op: "lock" });
	});
	test("a let-go that is cancelled counts as that clear (G22)", () => {
		const free = later([radio("a", X, { signalDbm: -50 }), locked("b", Y)], 0);
		const at = (ms: number) => later(free, NOW + ms);
		for (const seenFirst of [true, false]) {
			const p = new SteerPolicy();
			run(p, stuck(), 8);
			if (seenFirst)
				p.decide(world(at(9_000), { now: NOW + 9_000, repairsOpen: false }));
			p.cleared("a", NOW + 9_000);
			expect(run(p, at(9_000), 59, NOW + 9_000)).toBeNull();
			expect(run(p, at(69_000), 0, NOW + 69_000)).toMatchObject({ op: "lock" });
		}
	});
	test("a clear of a lock that had not faded costs no minute", () => {
		const p = new SteerPolicy();
		const strong = [locked("a", X), locked("b", Y)];
		run(p, strong, 8);
		p.cleared("a", NOW + 9_000);
		const free = later([radio("a", X), locked("b", Y)], NOW + 10_000);
		expect(run(p, free, 0, NOW + 10_000)).toMatchObject({ op: "lock" });
	});
	test("a move that nobody has proven yet ends no lifetime", () => {
		for (const [open, rule] of [
			[true, "lifetime"],
			[false, undefined],
		] as const) {
			const p = new SteerPolicy();
			run(p, stuck(), 8);
			const [a, b] = stuck() as [SteerRadio, SteerRadio];
			const now = NOW + 9_000;
			p.decide(
				world(later([{ ...a, lock: "fixed" }, b], now), {
					now,
					repairsOpen: !open,
				}),
			);
			expect(run(p, stuck(), 0, NOW + 35_000)?.rule).toBe(rule);
		}
	});
	test("a clear carries the read it was decided on", () => {
		const p = new SteerPolicy();
		const on = { conn: "/conn/a", v: 7n, association: `${X} 123` };
		const left = locked("a", X, { steerable: false, on });
		expect(p.decide(world([left])).intent).toMatchObject({ op: "clear", on });
		// Not its partner's.
		const two = [locked("a", X), locked("b", Y)];
		run(p, two, 1);
		expect(p.decide(world([left, locked("b", Y)])).intent).toMatchObject({
			partner: "b",
			on,
		});
	});
	test("a clear that is due waits behind a hotspot command on its radio (G24)", () => {
		const p = new SteerPolicy();
		run(p, stuck(), 5);
		const now = NOW + 35_000;
		const [a, b] = later(stuck(), now) as [SteerRadio, SteerRadio];
		const here = { ...a, steerable: false, hotspot: true };
		const busy = { now, wifiBusy: true };
		expect(p.decide(world([here, b], busy)).intent).toBeNull();
		expect(p.decide(world([here, b], { now })).intent).toMatchObject({
			rule: "lifetime",
			radio: "a",
		});
		// On any other radio it goes, whatever somebody does on Wi-Fi.
		expect(p.decide(world([a, b], busy)).intent).toMatchObject({
			rule: "lifetime",
			radio: "a",
		});
	});
	test("a new activation starts with a clean record", () => {
		const p = new SteerPolicy();
		run(p, stuck(), 5);
		const next = stuck().map((r) => ({ ...r, conn: `${r.conn}2` }));
		expect(run(p, next, 4, NOW + 34_000)).toBeNull();
	});
});

describe("rescue (G16a, G48)", () => {
	const APS = seen(NOW, { [X]: 80, [Y]: 70, [Z]: 60 });
	test("a dead radio moves; the partner's AP is the last choice", () => {
		const pair = [dead(locked("a", X, { aps: APS })), locked("b", Y)];
		expect(decide(pair)).toMatchObject({
			rule: "rescue",
			op: "move",
			radio: "a",
			target: Z,
		});
		const only = [
			dead(locked("a", X, { aps: seen(NOW, { [Y]: 70 }) })),
			locked("b", Y),
		];
		expect(decide(only)).toMatchObject({ rule: "rescue", target: Y });
	});
	test("a free partner is locked first while a third link delivers", () => {
		const pair = [dead(locked("a", X, { aps: APS })), radio("b", Y)];
		expect(decide(pair, { thirdLinkDelivers: true })).toMatchObject({
			rule: "rescue",
			op: "lock",
			radio: "b",
			target: Y,
			mover: "a",
		});
	});
	test("a free partner is locked in place even on an AP that is on hold", () => {
		// The hold says where not to go; the partner stays where it is.
		const p = new SteerPolicy();
		p.holds.evidence(
			ssidKey(NET.ssid),
			Y,
			{ kind: "reason-3", association: "partner" },
			NOW - 1_000,
		);
		const pair = [dead(locked("a", X, { aps: APS })), radio("b", Y)];
		expect(decide(pair, { thirdLinkDelivers: true }, p)).toMatchObject({
			rule: "rescue",
			op: "lock",
			radio: "b",
			target: Y,
		});
		// The rescue itself does not go there.
		const beside = [dead(locked("a", X, { aps: APS })), locked("b", Y)];
		expect(decide(beside, { thirdLinkDelivers: true }, p)).toMatchObject({
			rule: "rescue",
			op: "move",
			target: Z,
		});
		const only = [
			dead(locked("a", X, { aps: seen(NOW, { [Y]: 70 }) })),
			locked("b", Y),
		];
		expect(decide(only, { thirdLinkDelivers: true }, p)).toBeNull();
	});
	test("never the only link that delivers: the dead lock is cleared instead", () => {
		const pair = [dead(locked("a", X, { aps: APS })), radio("b", Y)];
		expect(decide(pair)).toMatchObject({
			rule: "rescue",
			op: "clear",
			radio: "a",
		});
		// The clear alone: no reassociation of the same radio beside it.
		expect(new SteerPolicy().decide(world(pair)).revive).toEqual([]);
		expect(
			decide([dead(radio("a", X, { aps: APS })), radio("b", Y)]),
		).toBeNull();
	});
	test("both locks free and no third link: reassociated where it is, never locked or moved", () => {
		const p = new SteerPolicy();
		const at = (radios: SteerRadio[], s: number) =>
			p.decide(world(later(radios, NOW + s * 1000), { now: NOW + s * 1000 }));
		// A candidate is in view the whole time: still no lock and no move.
		const free = [dead(radio("a", X, { aps: APS })), radio("b", X)];
		const asked: number[] = [];
		for (let s = 0; s <= 60; s++) {
			const d = at(free, s);
			expect(d.intent).toBeNull();
			if (d.revive.includes("a")) asked.push(s);
		}
		expect(asked).toEqual([0, 10, 20, 30]);
		expect(p.revived("a")).toBe("given-up");
	});
	test("a dead radio that cannot be moved is reassociated a few times, then given up until it delivers again", () => {
		const p = new SteerPolicy();
		const at = (radios: SteerRadio[], s: number) =>
			p.decide(world(later(radios, NOW + s * 1000), { now: NOW + s * 1000 }));
		const stuck = [
			dead(radio("a", X, { aps: seen(NOW, { [X]: 80 }) })),
			radio("b", Y),
		];
		const asked: number[] = [];
		for (let s = 0; s <= 60; s++)
			if (at(stuck, s).revive.includes("a")) asked.push(s);
		expect(asked).toEqual([0, 10, 20, 30]);
		expect(p.revived("a")).toBe("given-up");
		// A blip of delivery changes nothing; delivering for a while does.
		const alive = stuck.map((r) => ({ ...r, dead: null, delivers: true }));
		at(alive, 61);
		expect(at(stuck, 62).revive).toEqual([]);
		// Not dead but not delivering either (no report, a total outage): no reset.
		const unknown = stuck.map((r) => ({ ...r, dead: null, delivers: false }));
		for (let s = 63; s <= 90; s++) at(unknown, s);
		expect(p.revived("a")).toBe("given-up");
		at(stuck, 91);
		for (let s = 63; s <= 78; s++) at(alive, s + 29);
		expect(p.revived("a")).toBeNull();
		expect(at(stuck, 108).revive).toEqual(["a"]);
	});
	test("locks and moves count against the same budget: given up with candidates in view", () => {
		const p = new SteerPolicy();
		const at = (radios: SteerRadio[], s: number) =>
			p.decide(world(later(radios, NOW + s * 1000), { now: NOW + s * 1000 }));
		const free = [dead(radio("a", X, { aps: APS })), radio("b", X)];
		const held = [dead(radio("a", X, { aps: APS })), locked("b", X)];
		const ops: string[] = [];
		for (let s = 0; s <= 300; s++) {
			const d = at(s % 40 < 20 ? free : held, s);
			if (d.revive.length > 0) ops.push("reattach");
			if (d.intent !== null) {
				ops.push(d.intent.op);
				p.sent(d.intent, NOW + s * 1000);
			}
		}
		expect(ops.length).toBe(REVIVE_TRIES);
		expect(p.revived("a")).toBe("given-up");
	});
	describe("away in the middle of the delivery that ends it", () => {
		const a = radio("a", X, { aps: seen(NOW, { [X]: 80 }) });
		const b = radio("b", Y);
		const again = { ...a, conn: "/conn/a2", on: { ...a.on, conn: "/conn/a2" } };
		const ways: [string, SteerRadio, (p: SteerPolicy, s: number) => void][] = [
			["out of the list", a, (p, s) => void at(p, [b], s)],
			["activated anew, never out of the list", again, () => undefined],
			["no radio could be read", a, (p) => p.unread()],
		];
		const at = (p: SteerPolicy, radios: SteerRadio[], s: number) =>
			p.decide(world(later(radios, NOW + s * 1000), { now: NOW + s * 1000 }));

		for (const [name, back, gap] of ways)
			test(`${name}: the tries stay, and the delivery counts from its return`, () => {
				const p = new SteerPolicy();
				for (let s = 0; s <= 40; s++) at(p, [dead(a), b], s);
				expect(p.revived("a")).toBe("given-up");
				for (let s = 41; s <= 50; s++) at(p, [a, b], s);
				gap(p, 51);
				for (let s = 52; s <= 66; s++) at(p, [back, b], s);
				expect(p.revived("a")).toBe("given-up");
				expect(at(p, [dead(back), b], 67).revive).toEqual([]);
				for (let s = 68; s <= 83; s++) at(p, [back, b], s);
				expect(p.revived("a")).toBeNull();
			});
	});
	test("a revived radio never moves onto the AP its partner carries on", () => {
		const p = new SteerPolicy();
		const at = (radios: SteerRadio[], s: number) =>
			p.decide(world(later(radios, NOW + s * 1000), { now: NOW + s * 1000 }));
		const pair = [
			dead(radio("a", X, { aps: seen(NOW, { [X]: 80, [Y]: 70 }) })),
			radio("b", Y),
		];
		for (let s = 0; s <= 40; s++) {
			const d = at(pair, s);
			expect(d.intent).toBeNull();
		}
	});
	test("a third link or a locked partner leaves it to the rescue: no reassociation", () => {
		for (const [b, over] of [
			[radio("b", Y), { thirdLinkDelivers: true }],
			[locked("b", Y), {}],
		] as const) {
			const p = new SteerPolicy();
			const d = p.decide(world([dead(radio("a", X, { aps: APS })), b], over));
			expect(d.revive).toEqual([]);
			expect(p.revived("a")).toBeNull();
		}
	});
	test("a driver fault gets a carried radio reassociated once, before its silence shows", () => {
		const p = new SteerPolicy();
		const pair = [radio("a", X, { fault: NOW - 1_000 }), locked("b", Y)];
		expect(p.decide(world(pair)).revive).toEqual(["a"]);
		expect(p.decide(world(pair, { now: NOW + 1_000 })).revive).toEqual([]);
		const again = [radio("a", X, { fault: NOW + 1_500 }), locked("b", Y)];
		expect(p.decide(world(again, { now: NOW + 2_000 })).revive).toEqual(["a"]);
		// Too old, or nobody else carries: left alone.
		const old = [radio("a", X, { fault: NOW - 31_000 }), locked("b", Y)];
		expect(new SteerPolicy().decide(world(old)).revive).toEqual([]);
		const alone = [radio("a", X, { fault: NOW }), radio("b", null)];
		expect(new SteerPolicy().decide(world(alone)).revive).toEqual([]);
		// Associated and not dead, but not shown delivering: maybe the only carrier.
		const unshown = [
			radio("a", X, { fault: NOW }),
			radio("b", Y, { delivers: false }),
		];
		expect(new SteerPolicy().decide(world(unshown)).revive).toEqual([]);
		// Shown delivering while it reconnects (no position): not settled.
		const moving = [
			radio("a", X, { fault: NOW }),
			radio("b", null, { delivers: true }),
		];
		expect(new SteerPolicy().decide(world(moving)).revive).toEqual([]);
		// Both faulted at once: one at a time, the other next round.
		const both = [radio("a", X, { fault: NOW }), radio("b", Y, { fault: NOW })];
		const q = new SteerPolicy();
		expect(q.decide(world(both)).revive).toHaveLength(1);
		expect(q.decide(world(both, { now: NOW + 1_000 })).revive).toHaveLength(1);
		expect(q.decide(world(both, { now: NOW + 2_000 })).revive).toEqual([]);
	});
	test("a dead radio whose partner is not shown delivering is not reassociated", () => {
		const p = new SteerPolicy();
		const pair = [
			dead(radio("a", X, { aps: APS })),
			radio("b", Y, { delivers: false }),
		];
		expect(p.decide(world(pair)).revive).toEqual([]);
		expect(p.revived("a")).toBeNull();
	});
	test("a partner that is not settled, or fixed, stops the move", () => {
		for (const b of [
			radio("b", null),
			radio("b", Y, { lock: "fixed", lockBssid: Y }),
		])
			expect(
				decide([dead(radio("a", X, { aps: APS })), b], {
					thirdLinkDelivers: true,
				}),
			).toBeNull();
	});
	test("a scan at once; with no candidate 10 s later the lock is cleared", () => {
		const p = new SteerPolicy();
		const pair = [
			dead(locked("a", X, { aps: seen(NOW, { [X]: 80 }) })),
			locked("b", Y),
		];
		const first = p.decide(world(pair));
		expect(first).toMatchObject({ intent: null, scans: ["a"] });
		expect(run(p, pair, 9)).toBeNull();
		expect(run(p, pair, 0, NOW + 10_000)).toMatchObject({
			rule: "rescue",
			op: "clear",
			radio: "a",
		});
	});
	test("at most one per radio in 10 s (G17)", () => {
		const p = new SteerPolicy();
		const pair = [dead(locked("a", X, { aps: APS })), locked("b", Y)];
		const i = p.decide(world(pair)).intent;
		if (!i) throw new Error("no intent");
		p.sent(i, NOW);
		expect(run(p, pair, 0, NOW + 9_000)).toBeNull();
		expect(run(p, pair, 0, NOW + 10_000)).toMatchObject({ rule: "rescue" });
	});
	describe("on a link the sender gave up on", () => {
		const replay = (aps: (s: number) => SteerRadio["aps"]) => {
			const p = new SteerPolicy();
			const history = new ReportHistory();
			const out: [number, SteerIntent][] = [];
			for (let s = 0; s < SILENT_SECONDS; s++) {
				const now = NOW + s * 1000;
				history.add({
					session: "s",
					sampledMs: now,
					links: [
						{ ip: "192.0.2.5", gateAgeMs: 1000, ...silentLink("wlan-a", s) },
						{
							...silentLink("wlan-b", 0),
							ip: "192.0.2.6",
							gateAgeMs: 600_000,
							sent: 100 * s,
							acked: 100 * s,
							settled: 100 * s,
						},
					],
				});
				const { intent } = p.decide(
					world(
						[
							locked("a", X, {
								aps: aps(s),
								dead: deadWhileAssociated(history, "wlan-a", now),
							}),
							locked("b", Y),
						],
						{ now },
					),
				);
				if (intent !== null) out.push([s, intent]);
			}
			return out;
		};
		test("an access point that turns up at second 8 is taken", () => {
			const out = replay((s) =>
				seen(NOW + s * 1000, s < 8 ? { [X]: 80 } : { [X]: 80, [Z]: 60 }),
			);
			expect(out[0]?.[0]).toBe(8);
			expect(out[0]?.[1]).toMatchObject({
				rule: "rescue",
				op: "move",
				target: Z,
			});
		});
		test("with none, its lock is cleared 10 s after it first read dead", () => {
			const out = replay((s) => seen(NOW + s * 1000, { [X]: 80 }));
			expect(out[0]?.[0]).toBe(11);
			expect(out[0]?.[1]).toMatchObject({
				rule: "rescue",
				op: "clear",
				radio: "a",
			});
		});
	});
	test("both dead while a modem delivers: one at a time, each once in 10 s", () => {
		const p = new SteerPolicy();
		const pair = [
			dead(locked("a", X, { aps: APS })),
			dead(locked("b", Y, { aps: APS })),
		];
		const sent: [number, string | undefined][] = [];
		for (let s = 0; s < 30; s++) {
			const now = NOW + s * 1000;
			const i = p.decide(
				world(later(pair, now), { now, thirdLinkDelivers: true }),
			).intent;
			if (i === null) continue;
			expect(i).toMatchObject({ rule: "rescue", op: "move" });
			p.sent(i, now);
			sent.push([s, i.radio]);
		}
		for (const radio of ["a", "b"]) {
			const at = sent.filter(([, r]) => r === radio).map(([s]) => s);
			expect(at).toHaveLength(3);
			for (let i = 1; i < at.length; i++)
				expect((at[i] ?? 0) - (at[i - 1] ?? 0)).toBeGreaterThanOrEqual(10);
		}
		expect(new Set(sent.map(([s]) => s)).size).toBe(sent.length);
	});
	describe("both dead on one access point, and only one of them sees another", () => {
		// The radios scan in turn, so one can know of an access point the
		// other one does not.
		const blind = (at: number) => ({ aps: seen(at, { [X]: 80 }) });
		const sees = (at: number) => ({ aps: seen(at, { [X]: 80, [Z]: 60 }) });
		const third = { thirdLinkDelivers: true };
		const after = (p: SteerPolicy, s: number, a: SteerRadio, b: SteerRadio) =>
			p.decide(world([a, b], { now: NOW + s * 1000, ...third })).intent;
		/** Dead and without a candidate for 12 s, both free. */
		const long = () => {
			const p = new SteerPolicy();
			for (let s = 0; s <= 12; s++)
				expect(
					after(
						p,
						s,
						dead(radio("a", X, blind(NOW + s * 1000))),
						dead(radio("b", X, blind(NOW + s * 1000))),
					),
				).toBeNull();
			return p;
		};
		for (const [blindId, seeingId] of [
			["a", "b"],
			["b", "a"],
		] as const) {
			const order = (x: SteerRadio, y: SteerRadio): [SteerRadio, SteerRadio] =>
				x.id === "a" ? [x, y] : [y, x];
			test(`the lock put on ${blindId} stays for the move of ${seeingId}`, () => {
				const p = long();
				const at = (s: number) => NOW + s * 1000;
				const free = (s: number) => dead(radio(blindId, X, blind(at(s))));
				const held = (s: number) => dead(locked(blindId, X, blind(at(s))));
				const mover = (s: number) => dead(radio(seeingId, X, sees(at(s))));
				const lock = after(p, 13, ...order(free(13), mover(13)));
				expect(lock).toMatchObject({
					rule: "rescue",
					op: "lock",
					radio: blindId,
					mover: seeingId,
				});
				if (!lock) throw new Error("no lock");
				p.sent(lock, at(13));
				// Within the spacing nothing goes, the clear of that lock included.
				expect(after(p, 13.3, ...order(held(13.3), mover(13.3)))).toBeNull();
				expect(after(p, 14, ...order(held(14), mover(14)))).toBeNull();
				expect(after(p, 15, ...order(held(15), mover(15)))).toMatchObject({
					rule: "rescue",
					op: "move",
					radio: seeingId,
					target: Z,
				});
			});
			test(`that lock on ${blindId} outlives a candidate lost again, by 25 s`, () => {
				const p = long();
				const at = (s: number) => NOW + s * 1000;
				const lock = after(
					p,
					13,
					...order(
						dead(radio(blindId, X, blind(at(13)))),
						dead(radio(seeingId, X, sees(at(13)))),
					),
				);
				if (!lock) throw new Error("no lock");
				p.sent(lock, at(13));
				const pair = (s: number) =>
					order(
						dead(locked(blindId, X, blind(at(s)))),
						dead(radio(seeingId, X, blind(at(s)))),
					);
				for (let s = 14; s < 39; s++)
					expect(after(p, s, ...pair(s))).toBeNull();
				expect(after(p, 39, ...pair(39))).toMatchObject({
					rule: "rescue",
					op: "clear",
					radio: blindId,
					partner: seeingId,
				});
				expect(
					p.decide(
						world(pair(39), {
							now: at(39),
							repairsOpen: false,
							...third,
						}),
					).intent,
				).toBeNull();
				// Free again, and locked anew: that lock gets its own 25 s.
				expect(
					after(
						p,
						40,
						...order(
							dead(radio(blindId, X, blind(at(40)))),
							dead(radio(seeingId, X, blind(at(40)))),
						),
					),
				).toBeNull();
				for (let s = 41; s < 66; s++)
					expect(after(p, s, ...pair(s))).toBeNull();
				expect(after(p, 66, ...pair(66))).toMatchObject({ op: "clear" });
			});
			test(`the lock on ${blindId} is still there for the next scan of ${seeingId}`, () => {
				// A scan takes 12.7 s, the access point was heard at its start, and
				// the spacing after the lock makes it too old. The next scan ends
				// 16 s later.
				const p = long();
				const at = (s: number) => NOW + s * 1000;
				const pair = (s: number, aps: ReturnType<typeof blind>, own: boolean) =>
					order(
						dead(
							own
								? locked(blindId, X, blind(at(s)))
								: radio(blindId, X, blind(at(s))),
						),
						dead(radio(seeingId, X, aps)),
					);
				const lock = after(p, 13, ...pair(13, sees(at(13)), false));
				if (!lock) throw new Error("no lock");
				p.sent(lock, at(13));
				for (let s = 14; s < 29; s++)
					expect(after(p, s, ...pair(s, blind(at(s)), true))).toBeNull();
				expect(after(p, 29, ...pair(29, sees(at(29)), true))).toMatchObject({
					rule: "rescue",
					op: "move",
					radio: seeingId,
					target: Z,
				});
			});
			test(`the move of ${seeingId} goes before a clear of ${blindId} that is due`, () => {
				const p = new SteerPolicy();
				const at = (s: number) => NOW + s * 1000;
				const pair = (s: number, b: ReturnType<typeof blind>) =>
					order(
						dead(locked(blindId, X, blind(at(s)))),
						dead(locked(seeingId, X, b)),
					);
				for (let s = 0; s < 25; s++)
					expect(after(p, s, ...pair(s, blind(at(s))))).toBeNull();
				// Due in this very round: without a candidate it goes out.
				const alone = new SteerPolicy();
				for (let s = 0; s < 25; s++) after(alone, s, ...pair(s, blind(at(s))));
				expect(after(alone, 25, ...pair(25, blind(at(25))))).toMatchObject({
					op: "clear",
				});
				expect(after(p, 25, ...pair(25, sees(at(25))))).toMatchObject({
					rule: "rescue",
					op: "move",
					radio: seeingId,
					target: Z,
				});
			});
		}
		test("with no candidate for either, the first radio is cleared first", () => {
			const p = new SteerPolicy();
			const pair = (s: number) =>
				[
					dead(locked("a", X, blind(NOW + s * 1000))),
					dead(locked("b", X, blind(NOW + s * 1000))),
				] as const;
			for (let s = 0; s < 25; s++) expect(after(p, s, ...pair(s))).toBeNull();
			expect(after(p, 25, ...pair(25))).toMatchObject({
				op: "clear",
				radio: "a",
				partner: "b",
			});
		});
		for (const [what, partner] of [
			["the other radio is fine", (s: number) => radio("b", X, blind(s))],
			[
				"it is dead elsewhere",
				(s: number) => dead(radio("b", Y, { aps: seen(s, { [Y]: 80 }) })),
			],
		] as const)
			test(`a fresh lock goes after 10 s when ${what}`, () => {
				const p = new SteerPolicy();
				const pair = (s: number) =>
					[
						dead(locked("a", X, blind(NOW + s * 1000))),
						partner(NOW + s * 1000),
					] as const;
				for (let s = 0; s < 10; s++) expect(after(p, s, ...pair(s))).toBeNull();
				expect(after(p, 10, ...pair(10))).toMatchObject({
					op: "clear",
					radio: "a",
				});
			});
		test("a lock that has been there all along is cleared 10 s after the link died", () => {
			const p = new SteerPolicy();
			const pair = (s: number, d: (r: SteerRadio) => SteerRadio) =>
				[
					d(locked("a", X, blind(NOW + s * 1000))),
					locked("b", Y, blind(NOW + s * 1000)),
				] as const;
			for (let s = 0; s < 30; s++)
				expect(after(p, s, ...pair(s, (r) => r))).toBeNull();
			for (let s = 30; s < 40; s++)
				expect(after(p, s, ...pair(s, dead))).toBeNull();
			expect(after(p, 40, ...pair(40, dead))).toMatchObject({
				rule: "rescue",
				op: "clear",
				radio: "a",
			});
		});
	});
	test("idle or unknown stream: no rescue", () => {
		const pair = [dead(locked("a", X, { aps: APS })), locked("b", Y)];
		for (const stream of ["idle", "unavailable"] as const)
			expect(decide(pair, { stream })).toBeNull();
	});
	test("a rescue goes before a split on another network", () => {
		const other = { net: "a-first/psk" };
		expect(
			decide([
				radio("c", X, other),
				radio("d", X, other),
				dead(locked("a", X, { aps: APS })),
				locked("b", Y),
			]),
		).toMatchObject({ rule: "rescue", radio: "a" });
	});
});

describe("probe (G18)", () => {
	const outage = {
		session: "s",
		sampledMs: 1,
		membership: new Map(),
		sent: new Map(),
		sinceMs: 0,
	};
	const shared = () => [
		locked("a", X, { sent: 10 }),
		locked("b", X, { sent: 90 }),
	];
	test("the lighter radio of a shared pair tries another AP", () => {
		expect(decide(shared(), { outage })).toMatchObject({
			rule: "probe",
			op: "move",
			radio: "a",
			target: Y,
		});
	});
	test("a free partner is locked first, with nothing else delivering", () => {
		const [a] = shared() as [SteerRadio, SteerRadio];
		expect(decide([a, radio("b", X, { sent: 90 })], { outage })).toMatchObject({
			rule: "probe",
			op: "lock",
			radio: "b",
			mover: "a",
		});
	});
	test("a free partner on an AP that is on hold is locked for the probe too", () => {
		const p = new SteerPolicy();
		p.holds.evidence(
			ssidKey(NET.ssid),
			X,
			{ kind: "reason-3", association: "shared" },
			NOW - 1_000,
		);
		const [a] = shared() as [SteerRadio, SteerRadio];
		const pair = [a, radio("b", X, { sent: 90 })];
		expect(decide(pair, { outage }, p)).toMatchObject({
			rule: "probe",
			op: "lock",
			radio: "b",
			target: X,
		});
	});
	test("not near the end of a lock's life", () => {
		const p = new SteerPolicy();
		const faded = { signalDbm: -74, sent: 10 };
		const alone = seen(NOW, { [X]: 55 });
		const b = locked("b", X, { sent: 90, aps: alone });
		run(p, [locked("a", X, { ...faded, aps: alone }), b], 5);
		const pair = [locked("a", X, faded), b];
		const at = (now: number) =>
			p.decide(world(later(pair, now), { now, outage })).intent;
		expect(at(NOW + 22_000)).toMatchObject({ rule: "probe" });
		expect(at(NOW + 23_000)).toBeNull();
	});
	test("not while the stream is idle", () => {
		const d = decide(shared(), { outage, stream: "idle" });
		expect(d?.rule).not.toBe("probe");
	});
	test("not on two APs, and once per network per 60 s", () => {
		expect(decide([locked("a", X), locked("b", Y)], { outage })).toBeNull();
		const p = new SteerPolicy();
		const i = p.decide(world(shared(), { outage })).intent;
		if (!i) throw new Error("no intent");
		p.sent(i, NOW);
		for (const s of [10, 30, 59]) {
			const now = NOW + s * 1000;
			const d = p.decide(world(later(shared(), now), { now, outage })).intent;
			expect(d?.rule).not.toBe("probe");
		}
		const now = NOW + 60_000;
		expect(
			p.decide(world(later(shared(), now), { now, outage })).intent,
		).toMatchObject({ rule: "probe" });
	});
});

describe("stall: the fast loss detector's move", () => {
	const stalled = (at: number = NOW) => ({ origin: X, at });
	// The stall rule runs at the rescue level only.
	const rdecide = (
		radios: Parameters<typeof decide>[0],
		over: Parameters<typeof decide>[1] = {},
		p: SteerPolicy = new SteerPolicy({ mode: "rescue" }),
	) => decide(radios, over, p);

	test("a stalled single radio moves to the best other access point, no partner", () => {
		const r = radio("a", X, { stalled: stalled() });
		expect(rdecide([radio("a", X)])).toBeNull();
		expect(rdecide([r])).toMatchObject({
			rule: "stall",
			op: "move",
			radio: "a",
			origin: X,
			target: Y,
			partner: null,
		});
	});

	test("in a pair it names the partner, and goes before the pair rules", () => {
		const a = radio("a", X, { stalled: stalled() });
		expect(rdecide([a, radio("b", Y)])).toMatchObject({
			rule: "stall",
			radio: "a",
			target: Y,
			partner: "b",
		});
	});

	test("a sighting up to 600 s old will do, an older one is asked for again", () => {
		const aps = (ageS: number) => [
			...seen(NOW, { [X]: 80 }),
			...seen(NOW - ageS * 1000, { [Y]: 70 }),
		];
		expect(
			rdecide([radio("a", X, { stalled: stalled(), aps: aps(30) })]),
		).toMatchObject({ rule: "stall", target: Y });
		const p = new SteerPolicy({ mode: "rescue" });
		const d = p.decide(
			world([radio("a", X, { stalled: stalled(), aps: aps(601) })]),
		);
		expect(d.intent).toBeNull();
		expect(d.scans).toEqual(["a"]);
	});

	test("not when the radio already left the access point it stalled on", () => {
		expect(rdecide([radio("a", Y, { stalled: stalled() })])).toBeNull();
	});

	test("not on a held access point, nor a fixed lock, nor without a stream", () => {
		const p = new SteerPolicy({ mode: "rescue" });
		p.holds.evidence(
			ssidKey(NET.ssid),
			Y,
			{ association: `${Y} 1`, kind: "failed-move" },
			NOW,
		);
		expect(rdecide([radio("a", X, { stalled: stalled() })], {}, p)).toBeNull();
		expect(
			rdecide([radio("a", X, { stalled: stalled(), lock: "fixed" })]),
		).toBeNull();
		expect(
			rdecide([radio("a", X, { stalled: stalled() })], { stream: "idle" }),
		).toBeNull();
	});

	test("urgent spacing: not again within 10 s of a move", () => {
		const p = new SteerPolicy({ mode: "rescue" });
		const r = radio("a", X, { stalled: stalled() });
		const first = rdecide([r], {}, p);
		if (first === null) throw new Error("no move");
		p.sent(first, NOW);
		expect(rdecide([r], { now: NOW + 5_000 }, p)).toBeNull();
	});

	test("steer mode: a stall is left to the steer rules and their partner checks", () => {
		const a = radio("a", X, { stalled: stalled() });
		expect(decide([a])).toBeNull();
		expect(decide([a, radio("b", Y)])?.rule).not.toBe("stall");
	});

	test("a sighting of unknown or future age does not count: a scan is asked for", () => {
		// LastSeen -1 at 138 s after boot is no sighting 139 s old.
		const now = 138_000;
		for (const lastSeenS of [-1, (now + 5_000) / 1000]) {
			const aps = [
				...seen(now, { [X]: 80 }),
				...seen(now, { [Y]: 70 }).map((ap) => ({ ...ap, lastSeenS })),
			];
			const p = new SteerPolicy({ mode: "rescue" });
			const r = radio("a", X, { stalled: stalled(now), aps });
			const d = p.decide(world([r], { now }));
			expect(d.intent).toBeNull();
			expect(d.scans).toEqual(["a"]);
		}
	});

	test("a target heard over 8 min ago is refreshed by a scan before its 10 min lapse, with no fire", () => {
		const aps = (ageS: number) => [
			...seen(NOW, { [X]: 80 }),
			...seen(NOW - ageS * 1000, { [Y]: 70 }),
		];
		const fresh = new SteerPolicy({ mode: "rescue" });
		const young = fresh.decide(world([radio("a", X, { aps: aps(470) })]));
		expect(young).toMatchObject({ intent: null, scans: [] });
		const p = new SteerPolicy({ mode: "rescue" });
		const r = radio("a", X, { aps: aps(481) });
		expect(p.decide(world([r]))).toMatchObject({ intent: null, scans: ["a"] });
		// Not again while that scan runs, nor before 8 min have passed.
		expect(p.decide(world([r], { now: NOW + 1_000 })).scans).toEqual([]);
		expect(p.decide(world([r], { now: NOW + 479_000 })).scans).toEqual([]);
		expect(p.decide(world([r], { now: NOW + 480_000 })).scans).toEqual(["a"]);
		// No other AP of the network listed at all: the same 8 min pace.
		const alone = new SteerPolicy({ mode: "rescue" });
		const one = radio("a", X, { aps: seen(NOW, { [X]: 80 }) });
		expect(alone.decide(world([one])).scans).toEqual(["a"]);
		expect(alone.decide(world([one], { now: NOW + 60_000 })).scans).toEqual([]);
	});

	test("a stall with no target listed asks for two scans 30 s apart, then waits for delivery", () => {
		const p = new SteerPolicy({ mode: "rescue" });
		const aps = seen(NOW, { [X]: 80 });
		const at = (dt: number, over = {}) =>
			p.decide(
				world([radio("a", X, { stalled: stalled(NOW + dt), aps, ...over })], {
					now: NOW + dt,
				}),
			).scans;
		expect(at(0)).toEqual(["a"]);
		expect(at(1_000)).toEqual([]);
		expect(at(29_000)).toEqual([]);
		expect(at(30_000)).toEqual(["a"]);
		for (const dt of [60_000, 90_000, 300_000]) expect(at(dt)).toEqual([]);
		// 15 s of delivery end that stall; the next one may scan again.
		for (const dt of [301_000, 316_000])
			expect(at(dt, { stalled: null })).toEqual([]);
		expect(at(317_000)).toEqual(["a"]);
	});

	test("time away from the list or a new activation does not count as delivery for a stall", () => {
		for (const back of [{}, { conn: "/conn/a2" }]) {
			const p = new SteerPolicy({ mode: "rescue" });
			const aps = seen(NOW, { [X]: 80 });
			const at = (dt: number, over = {}) =>
				p.decide(
					world([radio("a", X, { stalled: stalled(NOW + dt), aps, ...over })], {
						now: NOW + dt,
					}),
				).scans;
			expect(at(0)).toEqual(["a"]);
			expect(at(30_000)).toEqual(["a"]);
			// 2 s of delivery, then 20 s gone from the list.
			expect(at(31_000, { stalled: null })).toEqual([]);
			expect(at(33_000, { stalled: null })).toEqual([]);
			for (const dt of [34_000, 44_000, 53_000])
				expect(p.decide(world([], { now: NOW + dt })).scans).toEqual([]);
			// Back for 2 s of delivery: the stall's budget still stands.
			expect(at(53_000, { stalled: null, ...back })).toEqual([]);
			expect(at(55_000, { stalled: null, ...back })).toEqual([]);
			expect(at(56_000, back)).toEqual([]);
			expect(at(90_000, back)).toEqual([]);
		}
	});

	test("a new activation of a radio never off the list restarts a stall's delivery", () => {
		const p = new SteerPolicy({ mode: "rescue" });
		const aps = seen(NOW, { [X]: 80 });
		const at = (s: number, over: Partial<SteerRadio>) =>
			p.decide(
				world([radio("a", X, { aps, ...over })], { now: NOW + s * 1000 }),
			).scans;
		const back = { conn: "/conn/a2" };
		expect(at(0, { stalled: stalled() })).toEqual(["a"]);
		expect(at(30, { stalled: stalled(NOW + 30_000) })).toEqual(["a"]);
		for (let s = 31; s <= 44; s++) expect(at(s, {})).toEqual([]);
		// 13 s before and 14 s after it: neither is the 15 s that ends the stall.
		for (let s = 45; s <= 59; s++) expect(at(s, back)).toEqual([]);
		const again = { ...back, stalled: stalled(NOW + 60_000) };
		expect(at(60, again)).toEqual([]);
		expect(at(95, again)).toEqual([]);
		// 15 s on the new activation do end it.
		for (let s = 96; s <= 111; s++) expect(at(s, back)).toEqual([]);
		expect(at(142, again)).toEqual(["a"]);
	});

	test("refresh scans of two radios start 30 s apart", () => {
		const aps = [
			...seen(NOW, { [X]: 80 }),
			...seen(NOW - 500_000, { [Y]: 70 }),
		];
		const p = new SteerPolicy({ mode: "rescue" });
		const pair = [radio("a", X, { aps }), radio("b", X, { aps })];
		expect(p.decide(world(pair)).scans).toEqual(["a"]);
		expect(p.decide(world(pair, { now: NOW + 29_000 })).scans).toEqual([]);
		expect(p.decide(world(pair, { now: NOW + 30_000 })).scans).toEqual(["b"]);
	});

	test("no refresh scan without a stream, at the steer level, while Wi-Fi is busy, or on a fixed radio", () => {
		const aps = [
			...seen(NOW, { [X]: 80 }),
			...seen(NOW - 500_000, { [Y]: 70 }),
		];
		const r = radio("a", X, { aps });
		const scans = (
			p: SteerPolicy,
			over: Partial<SteerWorld> = {},
			rr: SteerRadio = r,
		) => p.decide(world([rr], over)).scans;
		const rescue = () => new SteerPolicy({ mode: "rescue" });
		expect(scans(rescue(), { stream: "idle" })).toEqual([]);
		expect(scans(new SteerPolicy())).toEqual([]);
		expect(scans(rescue(), { wifiBusy: true })).toEqual([]);
		expect(scans(rescue(), { agesReadable: false })).toEqual([]);
		expect(scans(rescue(), {}, { ...r, lock: "fixed" })).toEqual([]);
		expect(scans(rescue(), {}, { ...r, steerable: false })).toEqual([]);
		expect(scans(rescue(), {}, { ...r, at: null })).toEqual([]);
	});

	test("rescue mode: only the stall rule moves, and its lock comes off after 10 s", () => {
		const pair = [radio("a", X, { dead: null }), radio("b", X)];
		const steer = new SteerPolicy();
		const rescue = new SteerPolicy({ mode: "rescue" });
		const both = (p: SteerPolicy) =>
			[0, 1, 2, 3, 4, 5, 6].map((s) => run(p, pair, s));
		expect(both(steer).some((i) => i !== null)).toBe(true);
		expect(both(rescue).every((i) => i === null)).toBe(true);
		expect(
			decide([radio("a", X, { stalled: stalled() })], {}, rescue),
		).toMatchObject({ rule: "stall", op: "move" });
		const p = new SteerPolicy({ mode: "rescue" });
		const moved = [locked("a", Y), radio("b", X)];
		expect(p.decide(world(moved)).intent).toBeNull();
		expect(
			p.decide(world(later(moved, NOW + 10_000), { now: NOW + 10_000 })).intent,
		).toMatchObject({ rule: "stall", op: "clear", radio: "a" });
	});
});
