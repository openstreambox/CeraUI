import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";

import {
	applyRoamingMoveMarks,
	beginRoamingMoveSession,
	cancelRoamingMoveMark,
	endRoamingMoveSession,
	MOVE_MARK_EXPIRY_MS,
	noteRoamingDeliveryReport,
	noteRoamingListAdopted,
	onRoamingMoveMarkChange,
	releaseRoamingMoveMark,
	renewRoamingMoveMark,
	resetRoamingMoveMarkForTest,
	roamingMoveMarkState,
	setRoamingMoveMark,
	setRoamingMoveMarkDepsForTest,
} from "../roaming-move-mark.ts";
import type { SteerView } from "./steer-coordinator.ts";
import { SteerLoop, SteerMarkPoll } from "./steer-loop.ts";

/** A clock that runs what is due, in order. */
class Clock {
	now = 1_000_000;
	private jobs: { at: number; every: number | null; run: () => void }[] = [];
	get pending(): number {
		return this.jobs.length;
	}
	private add(ms: number, every: number | null, run: () => void) {
		const job = { at: this.now + ms, every, run };
		this.jobs.push(job);
		return () => {
			this.jobs = this.jobs.filter((j) => j !== job);
		};
	}
	readonly timers = {
		after: (ms: number, run: () => void) => this.add(ms, null, run),
		every: (ms: number, run: () => void) => this.add(ms, ms, run),
	};
	async run(ms: number) {
		const end = this.now + ms;
		for (;;) {
			const [job] = this.jobs
				.filter((j) => j.at <= end)
				.sort((a, b) => a.at - b.at);
			if (job === undefined) break;
			this.now = Math.max(this.now, job.at);
			if (job.every === null) this.jobs = this.jobs.filter((j) => j !== job);
			else job.at += job.every;
			job.run();
			await new Promise((r) => setImmediate(r));
		}
		this.now = end;
	}
}

const VIEW: SteerView = { radios: [], skipped: [], publishing: false };
const settle = () => new Promise((r) => setImmediate(r));

describe("rounds", () => {
	function loop(over: { due?: () => number | null } = {}) {
		const clock = new Clock();
		const open: (() => void)[] = [];
		const seen: SteerView[] = [];
		const errors: unknown[] = [];
		let steps = 0;
		const l = new SteerLoop({
			round: (v) => {
				seen.push(v);
				return new Promise((r) => open.push(r));
			},
			runner: {
				dueMs: over.due ?? (() => null),
				step: async () => {
					steps += 1;
				},
			},
			timers: clock.timers,
			failed: (e) => errors.push(e),
		});
		return { clock, open, seen, errors, l, steps: () => steps };
	}

	test("never overlap; what comes during one is one more after it", async () => {
		const t = loop();
		const second: SteerView = { ...VIEW, publishing: true };
		void t.l.round(VIEW);
		t.l.again();
		t.l.again();
		void t.l.round(second);
		expect(t.seen).toEqual([VIEW]);
		t.open.shift()?.();
		await settle();
		expect(t.seen).toEqual([VIEW, second]);
		t.open.shift()?.();
		await settle();
		expect(t.seen).toHaveLength(2);
		t.l.again();
		expect(t.seen).toEqual([VIEW, second, second]);
	});

	test("none before the radios were read", () => {
		const t = loop();
		t.l.again();
		expect(t.seen).toEqual([]);
	});

	test("one that fails does not end them", async () => {
		const errors: unknown[] = [];
		const l = new SteerLoop({
			round: () => Promise.reject(new Error("bus")),
			runner: { dueMs: () => null, step: async () => undefined },
			timers: new Clock().timers,
			failed: (e) => errors.push(e),
		});
		await l.round(VIEW);
		await l.round(VIEW);
		expect(errors).toHaveLength(2);
	});

	test("stop waits for the one in flight and begins nothing more", async () => {
		const t = loop({ due: () => 100 });
		void t.l.round(VIEW);
		t.l.again();
		t.l.arm();
		let over = false;
		const stop = t.l.stop().then(() => {
			over = true;
		});
		await settle();
		expect(over).toBe(false);
		t.open.shift()?.();
		await stop;
		t.l.again();
		t.l.arm();
		void t.l.round(VIEW);
		expect(t.seen).toHaveLength(1);
		expect(t.clock.pending).toBe(0);
	});

	test("an open operation is read when it is due, until it is over", async () => {
		let due: number | null = 100;
		const t = loop({ due: () => due });
		t.l.arm();
		t.l.arm();
		expect(t.clock.pending).toBe(1);
		await t.clock.run(1_000);
		expect(t.steps()).toBe(10);
		due = null;
		await t.clock.run(1_000);
		expect(t.steps()).toBe(11);
		expect(t.clock.pending).toBe(0);
	});

	test("a round that opened an operation has it read", async () => {
		let due: number | null = null;
		const t = loop({ due: () => due });
		void t.l.round(VIEW);
		due = 100;
		t.open.shift()?.();
		await settle();
		await t.clock.run(100);
		expect(t.steps()).toBe(1);
	});

	test("reads that fail go on, and never overlap", async () => {
		const clock = new Clock();
		const errors: unknown[] = [];
		const open: ((e: Error) => void)[] = [];
		const l = new SteerLoop({
			round: async () => undefined,
			runner: {
				dueMs: () => 100,
				step: () => new Promise((_, no) => open.push(no)),
			},
			timers: clock.timers,
			failed: (e) => errors.push(e),
		});
		l.arm();
		await clock.run(500);
		l.arm();
		await clock.run(500);
		expect(open).toHaveLength(1);
		open[0]?.(new Error("gone"));
		await settle();
		expect(errors).toHaveLength(1);
		await clock.run(100);
		expect(open).toHaveLength(2);
	});
});

describe("the sender is asked four times a second", () => {
	let clock: Clock;
	let polls: number;
	let streaming: boolean;
	let poll: SteerMarkPoll;
	let off: () => void;
	let tick: (() => void) | null;

	const link = (iface: string, ip: string) => ({
		ip,
		iface,
		incarnation: 1,
		payload_gate: "open",
		last_original_ack_age_ms: 20,
	});
	const MOVER = { iface: "wlan1", ip: "192.0.2.11" };
	const MODEM = { iface: "usb0", ip: "192.0.2.12" };
	/** The sender's sample of the last whole second. */
	const report = (links = [MODEM]) =>
		({
			delivery_report: 1,
			sender_session_id: "s",
			snapshot_mono_ms: clock.now - (clock.now % 1_000),
			snapshot_clock: "monotonic",
			links: links.map((l) => link(l.iface, l.ip)),
		}) as unknown as SenderStats;

	beforeEach(() => {
		resetRoamingMoveMarkForTest();
		clock = new Clock();
		polls = 0;
		streaming = true;
		tick = null;
		let cancel: (() => void) | null = null;
		setRoamingMoveMarkDepsForTest({
			now: () => clock.now,
			setInterval: (run, ms) => {
				tick = run;
				cancel = clock.timers.every(ms, run);
				return 1;
			},
			clearInterval: () => cancel?.(),
			readmissionReady: () => true,
		});
		beginRoamingMoveSession(1);
		poll = new SteerMarkPoll({
			out: () => roamingMoveMarkState("wlan1")?.state === "marked",
			streaming: () => streaming,
			poll: async () => {
				polls += 1;
				noteRoamingDeliveryReport(report());
			},
			timers: clock.timers,
			failed: (e) => {
				throw e;
			},
		});
		off = onRoamingMoveMarkChange(() => poll.check());
		noteRoamingDeliveryReport(report([MOVER, MODEM]));
	});

	afterEach(() => {
		off();
		poll.stop();
		resetRoamingMoveMarkForTest();
		setRoamingMoveMarkDepsForTest(null);
	});

	const mark = () => {
		expect(setRoamingMoveMark("wlan1")).toEqual({ ok: true });
		const list = applyRoamingMoveMarks([MOVER, MODEM], () => true);
		list.settle({ ok: true, generation: 2 });
		noteRoamingListAdopted(2);
	};
	/** It did ask before. */
	const asked = () => expect(polls).toBeGreaterThan(0);
	const quiet = async () => {
		polls = 0;
		await clock.run(5_000);
		expect(polls).toBe(0);
	};

	test("only while a link of ours is out", async () => {
		await quiet();
		noteRoamingDeliveryReport(report([MOVER, MODEM]));
		mark();
		await clock.run(1_000);
		expect(polls).toBe(4);
		expect(tick).not.toBeNull();
	});

	test("not any more once the mark is cancelled", async () => {
		mark();
		await clock.run(1_000);
		asked();
		cancelRoamingMoveMark("wlan1");
		await quiet();
	});

	test("not any more once a released link is back", async () => {
		mark();
		await clock.run(1_000);
		asked();
		releaseRoamingMoveMark("wlan1");
		await clock.run(1_000);
		expect(roamingMoveMarkState("wlan1")?.state).not.toBe("marked");
		await quiet();
	});

	test("not any more once the mark ran out", async () => {
		mark();
		renewRoamingMoveMark("wlan1");
		await clock.run(MOVE_MARK_EXPIRY_MS - 1_000);
		expect(roamingMoveMarkState("wlan1")?.state).toBe("marked");
		asked();
		await clock.run(2_000);
		expect(roamingMoveMarkState("wlan1")?.state).not.toBe("marked");
		await quiet();
	});

	test("not any more once the stream ends, even if the mark stayed", async () => {
		mark();
		await clock.run(1_000);
		asked();
		streaming = false;
		await clock.run(250);
		await quiet();
	});

	test("the end of the session ends the mark and it", async () => {
		mark();
		await clock.run(1_000);
		asked();
		endRoamingMoveSession(1);
		await quiet();
	});

	test("a read that fails is told, and the next one comes", async () => {
		const errors: unknown[] = [];
		let reads = 0;
		const failing = new SteerMarkPoll({
			out: () => true,
			streaming: () => true,
			poll: async () => {
				reads += 1;
				throw "no answer";
			},
			timers: clock.timers,
			failed: (e) => errors.push(e),
		});
		failing.check();
		await clock.run(500);
		failing.stop();
		expect(reads).toBe(2);
		expect(errors).toEqual(["no answer", "no answer"]);
	});

	test("stop ends it whatever is out", async () => {
		mark();
		await clock.run(1_000);
		asked();
		poll.stop();
		await quiet();
	});
});
