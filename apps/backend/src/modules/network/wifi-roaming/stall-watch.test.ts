import { describe, expect, test } from "bun:test";
import {
	ARM_MS,
	CONFIRM_MS,
	HOLD_MS,
	parseStallStation,
	STALL_MS,
	StallWatch,
	type StallWatchDeps,
	TXWAIT_MS,
} from "./stall-watch.ts";

const AP = "aa:bb:cc:00:00:01";

/** A radio's counters and clock, stepped 20 ms at a time. */
function sim() {
	const s = {
		t: 1_000,
		rx: 0,
		tx: 0,
		txb: 0,
		pb: 0,
		carrier: true,
		/** The access point's last activity: an rx or an acked tx. */
		lastAck: 1_000,
		on: true,
		generation: 1,
		why: null as string | null,
		connectedS: 100 as number | null,
		stationBssid: AP,
		stationReads: 0,
		/** Runs while a station read or a hold ask is awaited. */
		duringStation: null as (() => void) | null,
		duringHold: null as (() => void) | null,
	};
	const deps: StallWatchDeps = {
		now: () => s.t,
		counters: async () => ({
			carrier: s.carrier,
			rx: s.rx,
			tx: s.tx,
			txBytes: s.txb,
		}),
		peerBytes: async () => s.pb,
		station: async () => {
			s.stationReads += 1;
			s.duringStation?.();
			return s.carrier
				? {
						bssid: s.stationBssid,
						inactiveMs: s.t - s.lastAck,
						connectedS: s.connectedS,
					}
				: null;
		},
		stream: () => ({ on: s.on, generation: s.generation }),
		hold: async () => {
			s.duringHold?.();
			return s.why;
		},
	};
	const w = new StallWatch(deps);
	w.watch([{ id: "r1", ifname: "wlan0", bssid: AP }]);
	const run = async (ms: number, f: () => void, step = 20) => {
		for (let e = 0; e < ms; e += step) {
			s.t += step;
			f();
			await w.tick();
		}
	};
	/** 2 Mbit/s out on this radio and as much on the others, 100 packets/s back. */
	const flow = () => {
		s.rx += 2;
		s.tx += 4;
		s.txb += 5_000;
		s.pb += 5_000;
		s.lastAck = s.t;
	};
	/** Nothing received; `n` frames sent per tick, none acked unless `acked`. */
	const stall =
		(n: number, acked = false) =>
		() => {
			s.tx += n;
			s.txb += n * 1_250;
			s.pb += 5_000;
			if (acked && n > 0) s.lastAck = s.t;
		};
	return { s, w, run, flow, stall };
}

describe("stall watch (gate rev 6)", () => {
	test("an armed radio that stops receiving while it sends is fired on, path mintx", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		expect(w.status("r1")?.armed).toBe(true);
		const start = s.t;
		await run(STALL_MS - 40, stall(1));
		expect(w.drain().fires).toEqual([]);
		await run(200, stall(1));
		const { fires } = w.drain();
		expect(fires).toHaveLength(1);
		const [fire] = fires;
		expect(fire).toMatchObject({
			radio: "r1",
			ifname: "wlan0",
			origin: AP,
			path: "mintx",
		});
		expect(fire?.stalledMs).toBeGreaterThanOrEqual(STALL_MS);
		expect(fire?.inactiveMs).toBeGreaterThanOrEqual(CONFIRM_MS);
		expect((fire?.at ?? 0) - start).toBeLessThan(STALL_MS + 60);
	});

	test("frames the access point acks are no stall: nothing fires", async () => {
		const { w, run, flow, stall } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(2_000, stall(1, true));
		expect(w.drain().fires).toEqual([]);
	});

	test("a drained stall: two frames, one sent after the last activity and unacked for 400 ms", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		const last = s.lastAck;
		await run(40, stall(1));
		await run(TXWAIT_MS - 40, stall(0));
		expect(w.drain().fires).toEqual([]);
		await run(100, stall(0));
		const { fires } = w.drain();
		expect(fires.map((f) => f.path)).toEqual(["unacked"]);
		// The second frame's interval ends 40 ms after the last activity.
		expect(fires[0]?.at).toBeGreaterThanOrEqual(last + 40 + TXWAIT_MS);
	});

	test("one frame sent within the margin of the last activity proves nothing", async () => {
		const { w, run, flow, stall } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(20, stall(1));
		await run(1_500, stall(0));
		expect(w.drain().fires).toEqual([]);
	});

	test("not armed before the hold after the start, nor without steady flow", async () => {
		const { w, run, flow, stall } = sim();
		await run(ARM_MS + 1_000, flow);
		await run(800, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toEqual(["hold-assoc"]);
	});

	test("no stream, no fire", async () => {
		const { w, run, flow, stall, s } = sim();
		s.on = false;
		await run(HOLD_MS + 1_000, flow);
		expect(w.status("r1")?.armed).toBe(false);
		await run(800, stall(1));
		expect(w.drain().fires).toEqual([]);
	});

	test("a sample gap of more than 100 ms restarts the stall clock", async () => {
		const { w, run, flow, stall } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(300, stall(1));
		await run(150, stall(1), 150);
		await run(200, stall(1));
		expect(w.drain().fires).toEqual([]);
		await run(260, stall(1));
		expect(w.drain().fires).toHaveLength(1);
	});

	test("after a fire the radio is held for 10 s", async () => {
		const { w, run, flow, stall } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(600, stall(1));
		expect(w.drain().fires).toHaveLength(1);
		await run(ARM_MS + 1_000, flow);
		await run(800, stall(1));
		expect(w.drain().fires).toEqual([]);
		await run(HOLD_MS, flow);
		await run(800, stall(1));
		expect(w.drain().fires).toHaveLength(1);
	});

	test("a hold (scan, Wi-Fi work) at the confirmation holds the stall", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		s.why = "busy";
		await run(800, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toEqual(["busy"]);
	});

	test("a young association read at the confirmation holds the stall", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		s.connectedS = 3;
		await run(800, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toEqual(["hold-assoc"]);
	});

	test("a fire is current until something is received or it ages", async () => {
		const { w, run, flow, stall } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(600, stall(1));
		const [fire] = w.drain().fires;
		if (fire === undefined) throw new Error("no fire");
		expect(w.current(fire)).toBe(true);
		await run(40, stall(1));
		expect(w.current(fire)).toBe(true);
		await run(20, flow);
		expect(w.current(fire)).toBe(false);
	});

	test("a fire stands through the scan it waits on while the sender drains the link", async () => {
		// The bench case: the target AP was not listed, so the move waited on a
		// scan; meanwhile the sender drained the stalled link to a trickle, the
		// watch went to no-flow, and the fire lapsed before the scan ended.
		const { w, run, flow, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		let n = 0;
		const drained = () => {
			n += 1;
			// One unacked keepalive every 500 ms; the stream goes the other way.
			if (n % 25 === 0) {
				s.tx += 1;
				s.txb += 100;
			}
			s.pb += 10_000;
		};
		await run(STALL_MS + 100, () => {
			s.tx += 1;
			s.txb += 1_250;
			s.pb += 5_000;
		});
		const [fire] = w.drain().fires;
		if (fire === undefined) throw new Error("no fire");
		await run(3_000, drained);
		expect(w.drain().held.map((h) => h.why)).toContain("no-flow");
		expect(w.status("r1")?.flowing).toBe(false);
		expect(w.current(fire)).toBe(true);
		await run(fire.at + HOLD_MS - 100 - s.t, drained);
		expect(w.current(fire)).toBe(true);
		await run(200, drained);
		expect(w.current(fire)).toBe(false);
	});

	test("a confirmation under way does not survive a new stream", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		// Acked frames: the stall is read, but not confirmed.
		await run(STALL_MS + 100, stall(1, true));
		expect(w.drain().fires).toEqual([]);
		s.generation = 2;
		await run(1_000, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toContain("stream-changed");
	});

	test("a fire is dropped, and no longer current, once its stream stops or changes", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(STALL_MS + 100, stall(1));
		const [fire] = w.drain().fires;
		expect(fire?.generation).toBe(1);
		expect(fire && w.current(fire)).toBe(true);
		s.generation = 2;
		expect(fire && w.current(fire)).toBe(false);
		s.generation = 1;
		s.on = false;
		expect(fire && w.current(fire)).toBe(false);

		const two = sim();
		await two.run(HOLD_MS + 1_000, two.flow);
		await two.run(STALL_MS + 100, two.stall(1));
		two.s.on = false;
		await two.run(20, two.stall(0));
		expect(two.w.drain().fires).toEqual([]);
	});

	test("steady flow arms once the stream runs, also when it never stopped flowing", async () => {
		const { w, run, flow, s } = sim();
		s.on = false;
		await run(HOLD_MS + 1_000, flow);
		expect(w.status("r1")?.armed).toBe(false);
		s.on = true;
		await run(ARM_MS + 500, flow);
		expect(w.status("r1")?.armed).toBe(true);
		s.generation = 2;
		await run(ARM_MS - 500, flow);
		expect(w.status("r1")?.armed).toBe(false);
		await run(1_000, flow);
		expect(w.status("r1")?.armed).toBe(true);
	});

	test("a station on another access point than the watched one is an association change", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		s.connectedS = null;
		s.stationBssid = "aa:bb:cc:00:00:02";
		await run(STALL_MS + 300, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toEqual(["hold-assoc"]);
	});

	test("an association change during the station read holds the stall", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		const B = "aa:bb:cc:00:00:02";
		// The round sees the move to B while the read is under way, and the
		// read already answers from B, with no connected time.
		s.duringStation = () => {
			s.duringStation = null;
			w.watch([{ id: "r1", ifname: "wlan0", bssid: B }]);
			s.stationBssid = B;
			s.connectedS = null;
		};
		await run(STALL_MS + 300, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toEqual(["hold-assoc"]);
	});

	test("an association change during the hold ask holds the stall", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		s.duringHold = () => {
			s.duringHold = null;
			w.watch([{ id: "r1", ifname: "wlan0", bssid: "aa:bb:cc:00:00:02" }]);
		};
		await run(STALL_MS + 300, stall(1));
		const out = w.drain();
		expect(out.fires).toEqual([]);
		expect(out.held.map((h) => h.why)).toEqual(["hold-assoc"]);
	});

	test("the carrier going down ends a stall without a fire", async () => {
		const { w, run, flow, stall, s } = sim();
		await run(HOLD_MS + 1_000, flow);
		await run(200, stall(1));
		s.carrier = false;
		await run(400, stall(1));
		expect(w.drain().fires).toEqual([]);
		expect(w.status("r1")?.armed).toBe(false);
	});

	test("the station table: the access point, its inactive and connected time", () => {
		const out = [
			"Station AA:BB:CC:00:00:01 (on wlan0)",
			"\tinactive time:\t412 ms",
			"\trx bytes:\t1000",
			"\tconnected time:\t37 seconds",
		].join("\n");
		expect(parseStallStation(out)).toEqual({
			bssid: AP,
			inactiveMs: 412,
			connectedS: 37,
		});
		expect(parseStallStation("")).toBeNull();
	});
});
