import { describe, expect, test } from "bun:test";
import type { Applied, KernelEntry, Sample } from "./actuator-rules.ts";
import type { Station } from "./nm-actuator.ts";
import {
	AFTER_SCAN_MS,
	type GateEnded,
	type GateRead,
	QUEUE_WINDOW_MS,
	SteerGate,
} from "./steer-gate.ts";

const O = "AA:00:00:00:00:01";
const X = "AA:00:00:00:00:02";
const Y = "AA:00:00:00:00:03";
const T0 = 1_000;

const station = (over: Partial<Station> = {}): Station =>
	({
		identity: { ifname: "wlan0" },
		nm: { name: ":1.5", process: "77 1" },
		client: ":1.9",
		device: "/dev/1",
		activeConnection: "/ac/1",
		clientInterface: "/if/1",
		network: "/net/1",
		...over,
	}) as unknown as Station;

type Look = {
	at?: string | null;
	t?: number;
	lock?: string | null;
	back?: string | null;
	state?: string;
	v?: bigint;
	v2?: bigint;
	scanning?: boolean | null;
	open?: boolean;
	station?: Station;
	k1?: KernelEntry[];
	k2?: KernelEntry[];
};

function look(nowMs: number, p: Look = {}): GateRead {
	const at = p.at === undefined ? O : p.at;
	const lock = p.lock === undefined ? X : p.lock;
	const k: KernelEntry[] =
		at === null
			? []
			: [{ mac: at, authorized: true, tdls: false, assocAtMs: p.t ?? T0 }];
	const applied = (v: bigint): Applied => ({
		settings: [],
		v,
		activeConnection: "/ac/1",
		bssid: lock,
		marker: null,
		markerText: null,
		fence: null,
	});
	const sample: Sample = {
		k1: p.k1 ?? k,
		a1: applied(p.v ?? 20n),
		state: p.state ?? "completed",
		readback: p.back === undefined ? lock : p.back,
		a2: applied(p.v2 ?? p.v ?? 20n),
		k2: p.k2 ?? k,
	};
	return {
		station: p.station ?? station(),
		sample,
		scanning: p.scanning === undefined ? false : p.scanning,
		open: p.open ?? false,
		nowMs,
	};
}

const ended = (over: Partial<GateEnded> = {}): GateEnded => ({
	radio: "a",
	op: "move",
	ending: "ambiguous",
	target: X,
	from: { bssid: O, t: T0 },
	station: station(),
	mismatch: null,
	...over,
});

const why = (g: SteerGate) => g.closed()?.why ?? null;

describe("a lock the client does not hold (G49)", () => {
	test("closes the box, on whatever radio, at the read that shows it", () => {
		const g = new SteerGate();
		expect(g.closed()).toBeNull();
		g.read("a", look(0, { back: null }));
		expect(g.closed()).toEqual({ radio: "a", why: "lock-mismatch" });
		expect(g.marked("a")).toBe(true);
		expect(g.marked("b")).toBe(false);
		g.read("b", look(0));
		expect(why(g)).toBe("lock-mismatch");
	});
	test("opens on another version with equal locks; on the same one it stays shut and says a pin was changing", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null, v: 20n }));
		g.read("a", look(1, { v: 20n }));
		expect(g.closed()).toEqual({ radio: "a", why: "pin-changing" });
		expect(g.marked("a")).toBe(true);
		// Not equal after all: the client really holds something else.
		g.read("a", look(1, { back: Y, v: 20n }));
		expect(why(g)).toBe("lock-mismatch");
		g.read("a", look(1, { v: 20n }));
		expect(g.why("a")).toBe("pin-changing");
		g.read("a", look(2, { v: 21n }));
		expect(g.closed()).toBeNull();
	});
	test("another version that differs too stays closed, and counts from there", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null, v: 20n }));
		g.read("a", look(1, { back: Y, v: 21n }));
		g.read("a", look(2, { v: 21n }));
		expect(why(g)).toBe("pin-changing");
		g.read("a", look(3, { v: 20n }));
		expect(g.closed()).toBeNull();
	});
	test("opens with a new activation", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null }));
		g.read("a", look(1, { station: station({ activeConnection: "/ac/2" }) }));
		expect(g.closed()).toBeNull();
	});
	test("opens with a new NetworkManager, and with the radio gone", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null }));
		g.read(
			"a",
			look(1, {
				station: station({ nm: { name: ":1.6", process: "78 1" } as never }),
			}),
		);
		expect(g.closed()).toBeNull();
		g.read("a", look(2, { back: null }));
		g.gone("a");
		expect(g.closed()).toBeNull();
	});
	test("a restarted client on the same activation does not open it", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null }));
		g.read(
			"a",
			look(1, {
				back: null,
				station: station({ client: ":1.30", network: "/n/2" }),
			}),
		);
		expect(why(g)).toBe("lock-mismatch");
		expect(g.marked("a")).toBe(true);
	});
	test("a new activation that differs as well is marked again", () => {
		const g = new SteerGate();
		const other = station({ activeConnection: "/ac/2" });
		g.read("a", look(0, { back: null }));
		g.read("a", look(1, { back: null, station: other }));
		expect(why(g)).toBe("lock-mismatch");
	});
	test("reads that do not belong together, or failed ones, change nothing", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null, v: 20n, v2: 21n }));
		expect(g.closed()).toBeNull();
		g.read("a", look(1, { back: null }));
		const torn = look(2, { v: 22n, v2: 23n });
		g.read("a", torn);
		expect(why(g)).toBe("lock-mismatch");
		g.unread("a");
		expect(why(g)).toBe("lock-mismatch");
	});
	test("while our own write is on its way the operation judges it, not the gate", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: O, open: true }));
		expect(g.closed()).toBeNull();
	});
	test("how an operation ended marks it at once, and keeps its name", () => {
		for (const ending of ["lock-mismatch", "set-rejected"] as const) {
			const g = new SteerGate();
			g.ended(ended({ op: "clear", ending, target: null, mismatch: 20n }));
			expect(g.closed()).toEqual({ radio: "a", why: ending });
			g.read("a", look(1, { lock: null, back: X, v: 20n }));
			expect(why(g)).toBe(ending);
			g.read("a", look(2, { lock: null, v: 21n }));
			expect(g.closed()).toBeNull();
		}
	});
	test("a refused clear stays one, also once the client holds nothing", () => {
		const g = new SteerGate();
		g.ended(
			ended({
				op: "clear",
				ending: "set-rejected",
				target: null,
				mismatch: 20n,
			}),
		);
		g.read("a", look(1, { lock: null, v: 20n }));
		expect(why(g)).toBe("set-rejected");
	});
	test("`set-rejected` under a new version that differs is a mismatch like any", () => {
		const g = new SteerGate();
		g.ended(
			ended({
				op: "clear",
				ending: "set-rejected",
				target: null,
				mismatch: 20n,
			}),
		);
		g.read("a", look(1, { back: Y, v: 21n }));
		expect(why(g)).toBe("lock-mismatch");
	});
	test("two marked radios: both have to come right", () => {
		const g = new SteerGate();
		g.read("a", look(0, { back: null }));
		g.read("b", look(0, { back: null }));
		g.read("a", look(1, { v: 21n }));
		expect(g.closed()).toEqual({ radio: "b", why: "lock-mismatch" });
	});
});

describe("a roam that may still come (G52)", () => {
	const pending = (over: Partial<GateEnded> = {}) => {
		const g = new SteerGate();
		g.ended(ended(over));
		return g;
	};
	test("after a write of ours that ended unproven or overtaken", () => {
		for (const ending of ["ambiguous", "taken-over"] as const)
			for (const op of ["move", "lock", "clear"] as const) {
				const g = pending({ ending, op });
				expect(g.closed()).toEqual({ radio: "a", why: "roam-pending" });
				// A pending roam is not a mismatch: a lost link still opens its clear.
				expect(g.marked("a")).toBe(false);
				expect(g.why("a")).toBe("roam-pending");
				expect(g.why("b")).toBeNull();
			}
	});
	test("a clear that asked for no roam adds none, and one awaited stays", () => {
		for (const ending of ["ambiguous", "taken-over", "cleared"] as const) {
			const clear = ended({ op: "clear", ending, target: null });
			const g = new SteerGate();
			g.ended(clear);
			expect(g.closed()).toBeNull();
			const h = pending();
			h.ended(clear);
			// The client still holds the lock the roam came from.
			h.read("a", look(0));
			expect(why(h)).toBe("roam-pending");
		}
	});
	test("overtaken and read mismatched: both, and the mismatch is what shows", () => {
		const g = pending({ ending: "taken-over", mismatch: 21n });
		expect(why(g)).toBe("lock-mismatch");
		g.read("a", look(1, { v: 22n }));
		expect(why(g)).toBe("roam-pending");
	});
	test("not after an operation that knows how it ended, or wrote nothing", () => {
		for (const ending of [
			"settled",
			"cleared",
			"rejoined",
			"not-committed",
			"teardown",
		] as const)
			expect(pending({ ending }).closed()).toBeNull();
		expect(
			pending({ op: "recovery", ending: "taken-over", target: null }).closed(),
		).toBeNull();
	});
	test("locks agree on the target and the radio is still at home: it waits", () => {
		const g = pending();
		for (let t = 0; t < QUEUE_WINDOW_MS; t += 1_000) {
			g.read("a", look(t));
			expect(why(g)).toBe("roam-pending");
		}
	});
	test("the roam ran: an attempt, or settled on another association", () => {
		for (const l of [
			{ state: "authenticating" },
			{ at: X },
			{ at: O, t: T0 + 5_000 },
			{ at: Y, lock: Y },
			// Another AP, associated in the same second.
			{ at: Y, t: T0 },
		]) {
			const g = pending();
			g.read("a", look(0, l));
			expect(g.closed()).toBeNull();
		}
	});
	test("a lock where the radio is: settled, nothing is under way", () => {
		const g = pending({ op: "lock", target: O });
		g.read("a", look(0, { lock: O }));
		expect(g.closed()).toBeNull();
	});
	test("unset and settled: the client took a clear", () => {
		const g = pending();
		g.read("a", look(0, { lock: null }));
		expect(g.closed()).toBeNull();
	});
	test("so is a radio nobody had locked, found unlocked", () => {
		const g = new SteerGate();
		g.pending("a", station(), { bssid: O, t: T0 }, null);
		g.read("a", look(0, { lock: null }));
		expect(g.closed()).toBeNull();
	});
	test("an operator's pin the client took ends it, one it refused does not", () => {
		const took = pending({ ending: "taken-over" });
		took.read("a", look(0, { lock: Y, v: 21n }));
		expect(took.closed()).toBeNull();
		const refused = pending({ ending: "taken-over" });
		refused.read("a", look(0, { lock: Y, back: X, v: 21n }));
		expect(why(refused)).toBe("lock-mismatch");
		expect(refused.why("a")).toBe("lock-mismatch");
		// Right again on a later version with our old lock: the roam may come.
		refused.read("a", look(1, { lock: X, v: 22n }));
		expect(why(refused)).toBe("roam-pending");
	});
	test("a pin read in two halves proves nothing", () => {
		const g = pending({ ending: "taken-over" });
		g.read("a", look(0, { lock: Y, v: 21n, v2: 22n }));
		expect(why(g)).toBe("roam-pending");
	});
	test("a new version with the same lock proves nothing", () => {
		const g = pending();
		g.read("a", look(0, { v: 30n }));
		expect(why(g)).toBe("roam-pending");
	});
	test("a teardown ends it: another activation, or the radio gone", () => {
		const g = pending();
		g.read("a", look(0, { station: station({ activeConnection: "/ac/2" }) }));
		expect(g.closed()).toBeNull();
		const h = pending();
		h.gone("a");
		expect(h.closed()).toBeNull();
		const i = pending();
		i.ended(ended({ ending: "teardown" }));
		expect(i.closed()).toBeNull();
	});
	test("another radio's evidence says nothing about this one", () => {
		const g = pending();
		g.read("b", look(0, { at: X }));
		g.gone("b");
		expect(why(g)).toBe("roam-pending");
	});
	test("a later operation's end sets a new reference", () => {
		const g = pending();
		g.ended(ended({ from: { bssid: Y, t: 9 }, target: O }));
		g.read("a", look(0, { at: Y, t: 9, lock: O }));
		expect(why(g)).toBe("roam-pending");
	});
	test("a restart's read is a reference like any (no admission)", () => {
		const g = new SteerGate();
		g.pending("a", station(), { bssid: O, t: T0 }, X);
		g.read("a", look(0));
		expect(why(g)).toBe("roam-pending");
		g.read("a", look(1, { at: X }));
		expect(g.closed()).toBeNull();
	});
});

describe("the queue window (G36)", () => {
	const g0 = () => {
		const g = new SteerGate();
		g.ended(ended());
		return g;
	};
	/** A read a second; the second the gate opens, or null. */
	const opensAt = (g: SteerGate, seconds: number, at: (s: number) => Look) => {
		for (let s = 0; s <= seconds; s++) {
			g.read("a", look(s * 1_000, at(s)));
			if (g.closed() === null) return s;
		}
		return null;
	};
	test("ten quiet seconds on the old association", () => {
		expect(QUEUE_WINDOW_MS).toBe(10_000);
		expect(opensAt(g0(), 30, () => ({}))).toBe(10);
	});
	test("a failed read starts it again", () => {
		const g = g0();
		for (let s = 0; s <= 6; s++) g.read("a", look(s * 1_000));
		g.unread("a");
		for (let s = 7; s <= 16; s++) {
			g.read("a", look(s * 1_000));
			expect(why(g)).toBe("roam-pending");
		}
		g.read("a", look(17_000));
		expect(g.closed()).toBeNull();
	});
	test("so does a read in which the kernel did not list it, or not twice the same", () => {
		expect(
			opensAt(g0(), 30, (s) =>
				s === 5 ? { at: null, state: "completed" } : {},
			),
		).toBe(16);
		expect(opensAt(g0(), 30, (s) => (s === 5 ? { k2: [] } : {}))).toBe(16);
		expect(opensAt(g0(), 30, (s) => (s === 5 ? { k1: [] } : {}))).toBe(16);
	});
	test("a client whose scan state cannot be read keeps it shut", () => {
		expect(opensAt(g0(), 30, () => ({ scanning: null }))).toBeNull();
	});
	test("a scan across its end holds it until a second after the scan", () => {
		expect(AFTER_SCAN_MS).toBe(1_000);
		expect(opensAt(g0(), 30, (s) => ({ scanning: s >= 8 && s <= 14 }))).toBe(
			16,
		);
	});
	test("a scan seen and over earlier in the window does not hold it", () => {
		expect(opensAt(g0(), 30, (s) => ({ scanning: s >= 2 && s <= 4 }))).toBe(10);
	});
	test("a second scan holds it again", () => {
		expect(
			opensAt(g0(), 30, (s) => ({ scanning: s === 3 || (s >= 10 && s < 13) })),
		).toBe(14);
	});
	test("the roam that was waiting behind the scan runs: that opens it", () => {
		expect(
			opensAt(g0(), 30, (s) => ({
				scanning: s >= 8 && s <= 14,
				state: s === 15 ? "associating" : "completed",
			})),
		).toBe(15);
	});
	test("a client that searches while the kernel still lists the old association is waited for", () => {
		expect(opensAt(g0(), 30, () => ({ state: "scanning", back: X }))).toBe(10);
	});
	test("a radio that had no association: ten seconds without one", () => {
		const g = new SteerGate();
		g.pending("a", station(), null, X);
		expect(opensAt(g, 30, () => ({ at: null, state: "disconnected" }))).toBe(
			10,
		);
		const i = new SteerGate();
		i.pending("a", station(), null, X);
		const half = [{ mac: X, authorized: false, tdls: false, assocAtMs: null }];
		expect(
			opensAt(i, 30, (s) => ({
				at: null,
				state: "disconnected",
				...(s === 5 ? { k1: half, k2: half } : {}),
			})),
		).toBe(16);
		const h = new SteerGate();
		h.pending("a", station(), null, X);
		// One that turned up is somewhere else than before.
		h.read("a", look(0));
		expect(h.closed()).toBeNull();
	});
	test("it is counted for each radio on its own", () => {
		const g = g0();
		g.ended(ended({ radio: "b" }));
		for (let s = 0; s <= 5; s++) g.read("a", look(s * 1_000));
		for (let s = 6; s <= 10; s++) {
			g.read("a", look(s * 1_000));
			g.read("b", look(s * 1_000));
		}
		expect(g.closed()).toEqual({ radio: "b", why: "roam-pending" });
		expect(g.why("a")).toBeNull();
	});
});
