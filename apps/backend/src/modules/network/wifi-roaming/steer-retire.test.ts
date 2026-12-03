import { afterEach, describe, expect, test } from "bun:test";
import {
	type Settings,
	userData,
	withUserData,
} from "../../../tests/helpers/nm-v1-model.ts";
import {
	checkModels,
	moveOf,
	O,
	Rig,
	readyToMove,
	X,
	Y,
} from "../../../tests/helpers/steer-rig.ts";
import { ssidKey } from "./steer-candidates.ts";
import {
	FLAG_OFF_MS,
	ownedLeft,
	type RetireWhy,
	SteerRetire,
	SteerSweep,
	SWEEP_EVERY_MS,
	SWEEP_FOR_MS,
} from "./steer-retire.ts";
import type { RunnerRadio } from "./steer-runner.ts";

afterEach(checkModels);

const STOP_MS = 2_000;

/** Another writer keeps the lock and changes something else. */
const touched = (s: Settings) =>
	withUserData(s, new Map(userData(s)).set("other", "1"));

async function radiosOf(r: Rig): Promise<RunnerRadio[] | null> {
	const list = await r.act.wifiRadios();
	return (
		list?.map((x) => ({
			id: x.identity.ifname,
			identity: x.identity,
			conn: x.activeConnection,
			ssid: ssidKey(x.ssid),
		})) ?? null
	);
}

/** Both radios locked where they are. */
async function bothLocked(): Promise<Rig> {
	const r = new Rig(O, Y);
	await r.locked("wlan0");
	await r.locked("wlan1");
	r.round();
	return r;
}

class Retiring {
	restartStops = 0;
	lists: () => Promise<RunnerRadio[] | null>;
	readonly retire: SteerRetire;
	left: Promise<readonly { radio: string; why: string }[]> | null = null;
	over: number | null = null;

	constructor(
		readonly r: Rig,
		known: readonly string[] = [],
	) {
		this.lists = () => radiosOf(r);
		this.retire = new SteerRetire({
			actuator: r.act,
			runner: r.runner,
			stopRestart: () => {
				this.restartStops += 1;
			},
			radios: () => this.lists(),
			now: () => r.nm.now,
			wait: (ms) => r.sleep(ms),
		});
		this.known = known;
	}
	private readonly known: readonly string[];

	go(why: RetireWhy, budgetMs: number): this {
		const at = this.r.nm.now;
		this.r.stepping = false;
		this.left = this.retire.begin(why, budgetMs, this.known);
		void this.left.then(() => {
			this.over = this.r.nm.now - at;
		});
		return this;
	}

	async finish(ms: number) {
		await this.r.run(ms);
		expect(this.over).not.toBeNull();
		return (await this.left) ?? [];
	}
}

const stop = (r: Rig, known: string[] = []) =>
	new Retiring(r, known).go("stop", STOP_MS);
const flagOff = (r: Rig, known: string[] = []) =>
	new Retiring(r, known).go("flag-off", FLAG_OFF_MS);

describe("stopping", () => {
	test("clears every lock of ours, on both radios, well inside two seconds", async () => {
		const r = await bothLocked();
		const s = stop(r, ["wlan0", "wlan1"]);
		expect(await s.finish(STOP_MS + 100)).toEqual([]);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
		expect(s.over).toBeLessThan(STOP_MS);
		expect(
			r.events.flatMap((e) => (e.event === "sent" ? [e.rule] : [])),
		).toEqual(["stop", "stop"]);
	});

	test("ends at once with nothing locked", async () => {
		const r = new Rig(O, Y);
		const s = stop(r);
		expect(await s.finish(200)).toEqual([]);
		expect(s.over).toBeLessThan(200);
		expect(r.nm.reapplies).toEqual([]);
	});

	test("in the same step, nothing new is sent and what waits is dropped", async () => {
		const r = await readyToMove();
		r.runner.offer(moveOf(r));
		const s = stop(r, ["wlan1"]);
		// Before the first await: the restart has stopped, and the move is gone.
		expect(s.restartStops).toBe(1);
		r.runner.offer(moveOf(r));
		await s.finish(STOP_MS + 100);
		expect(r.writes("wlan0")).toEqual([]);
		expect(r.why()).toContain("stop");
		expect(r.lock("wlan1")).toBeNull();
	});

	test("a radio in an attempt, and its partner, keep their locks and are listed", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r0, O);
		const left = await stop(r, ["wlan0", "wlan1"]).finish(STOP_MS + 100);
		expect(left.map((l) => [l.radio, l.why]).sort()).toEqual([
			["wlan0", "attempt"],
			["wlan1", "attempt"],
		]);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([O, Y]);
		expect([r.owned("wlan0"), r.owned("wlan1")]).toEqual([true, true]);
	});

	test("an attempt that ends in time is followed by the clears", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r0, O);
		r.at(600, () => r.nm.finishAttempt(r.r0));
		const left = await stop(r, ["wlan0", "wlan1"]).finish(STOP_MS + 100);
		expect(left).toEqual([]);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
	});

	test("a write by another between the read and the clear: not ours any more, no second try", async () => {
		const r = await bothLocked();
		r.nm.beforeEach = (m) => {
			if (m.member !== "Reapply" || m.path !== r.r0.path) return;
			r.nm.beforeEach = null;
			r.nm.operatorReapply(r.r0, touched);
		};
		const clears = () => r.writes("wlan0").filter((b) => b === null).length;
		const left = await stop(r, ["wlan0", "wlan1"]).finish(STOP_MS + 100);
		expect(left).toEqual([]);
		expect(clears()).toBe(0);
		expect(r.lock("wlan0")).toBe(O);
		expect(
			r.nm.reapplies.filter(
				(w) => w.device === r.r0.path && w.outcome !== "ok",
			),
		).toHaveLength(1);
	});

	test("a clear without an answer is listed, not claimed", async () => {
		const r = await bothLocked();
		r.nm.beforeEach = (m) => {
			if (m.member === "Reapply" && m.path === r.r0.path)
				r.nm.holdReapplies = true;
		};
		const left = await stop(r, ["wlan0", "wlan1"]).finish(STOP_MS + 100);
		expect(left).toContainEqual({ radio: "wlan0", why: "open" });
		expect(r.lock("wlan0")).toBe(O);
		expect(r.owned("wlan0")).toBe(true);
	});

	test("reads that never answer: over at the deadline, with what was known to be locked", async () => {
		const r = await bothLocked();
		const s = new Retiring(r, ["wlan0", "wlan1"]);
		s.lists = () => new Promise(() => undefined);
		const left = await s.go("stop", STOP_MS).finish(STOP_MS + 100);
		expect(s.over).toBe(STOP_MS);
		expect(left).toEqual([
			{ radio: "wlan0", why: "unread" },
			{ radio: "wlan1", why: "unread" },
		]);
	});

	test("after the deadline it begins nothing", async () => {
		const r = await bothLocked();
		const s = new Retiring(r, ["wlan0", "wlan1"]);
		let answer: (v: RunnerRadio[] | null) => void = () => undefined;
		s.lists = () =>
			new Promise((ok) => {
				answer = ok;
			});
		await s.go("stop", STOP_MS).finish(STOP_MS + 100);
		const n = r.nm.reapplies.length;
		answer(await radiosOf(r));
		await r.run(2_000);
		expect(r.nm.reapplies).toHaveLength(n);
	});

	test("a clear on its way to the send does not go after the deadline", async () => {
		const r = await bothLocked();
		const n = r.writes("wlan0").length + r.writes("wlan1").length;
		const s = stop(r);
		r.nm.beforeEach = (m) => {
			if (m.member !== "Reapply") return;
			r.nm.beforeEach = null;
			r.nm.paused = true;
		};
		expect(await s.finish(STOP_MS + 100)).toEqual([
			{ radio: "wlan0", why: "unsent" },
		]);
		r.nm.paused = false;
		r.nm.pump();
		await r.run(2_000);
		expect(r.writes("wlan0").length + r.writes("wlan1").length).toBe(n);
	});

	test("a radio that cannot be bound, or read, keeps what was known of it", async () => {
		const a = await bothLocked();
		a.nm.clientOf(a.r0).networks.set("/extra", null);
		expect(await stop(a, ["wlan0"]).finish(STOP_MS + 100)).toEqual([
			{ radio: "wlan0", why: "unread" },
		]);
		const b = await bothLocked();
		const network = b.nm.networkOf(b.r0);
		b.nm.refuse = (c) => c.path === network;
		expect(await stop(b, ["wlan0"]).finish(STOP_MS + 100)).toEqual([
			{ radio: "wlan0", why: "unread" },
		]);
		expect([a.lock("wlan0"), b.lock("wlan0")]).toEqual([O, O]);
	});

	test("one failed list, and one clear that breaks, do not end it", async () => {
		const r = await bothLocked();
		const s = new Retiring(r);
		const { runner } = r;
		const real = runner.clearLeft.bind(runner);
		runner.clearLeft = async () => {
			runner.clearLeft = real;
			throw new Error("bus");
		};
		s.lists = async () => {
			s.lists = () => radiosOf(r);
			throw new Error("bus");
		};
		expect(await s.go("stop", STOP_MS).finish(STOP_MS + 100)).toEqual([]);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
	});

	test("a move still under way at the deadline is listed, known or not", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(200);
		r.nm.startAttempt(r.r0, X);
		expect(await stop(r).finish(STOP_MS + 100)).toContainEqual({
			radio: "wlan0",
			why: "open",
		});
	});

	test("a request still out on a radio that is gone from the list is waited for", async () => {
		const r = new Rig(O, Y);
		r.nm.beforeEach = (m) => {
			if (m.member === "Reapply" && m.path === r.r0.path)
				r.nm.holdReapplies = true;
		};
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		expect(r.runner.openOn).toEqual(["wlan0"]);
		const s = new Retiring(r);
		s.lists = async () => [];
		await s.go("stop", STOP_MS).finish(STOP_MS + 100);
		expect(s.over).toBe(STOP_MS);
	});

	test("after the deadline it reads no more", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r0, O);
		const s = stop(r);
		await s.finish(STOP_MS + 100);
		const n = r.nm.calls.length;
		await r.run(5_000);
		expect(r.nm.calls).toHaveLength(n);
	});

	test("a lock whose radio has gone is not left over", async () => {
		const r = await bothLocked();
		const s = new Retiring(r, ["wlan0", "wlan1"]);
		s.lists = async () =>
			(await radiosOf(r))?.filter((x) => x.id === "wlan1") ?? null;
		expect(await s.go("stop", STOP_MS).finish(STOP_MS + 100)).toEqual([]);
	});

	test("an unreadable list leaves what was known, listed", async () => {
		const r = await bothLocked();
		const s = new Retiring(r, ["wlan0"]);
		s.lists = async () => null;
		expect(await s.go("stop", STOP_MS).finish(STOP_MS + 100)).toEqual([
			{ radio: "wlan0", why: "unread" },
		]);
	});

	test("a lock the last round did not know of is cleared too", async () => {
		const r = await bothLocked();
		expect(await stop(r).finish(STOP_MS + 100)).toEqual([]);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
	});

	test("an operator's lock is left alone and not listed", async () => {
		const r = await bothLocked();
		r.nm.operatorReapply(r.r0, touched);
		expect(await stop(r, ["wlan0"]).finish(STOP_MS + 100)).toEqual([]);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("the quiet period does not hold it up", async () => {
		const r = await bothLocked();
		r.work = { quiet: true, generation: 7 };
		expect(await stop(r).finish(STOP_MS + 100)).toEqual([]);
		expect(r.lock("wlan0")).toBeNull();
	});
});

describe("switching off at run time", () => {
	test("waits out a move in flight, then clears both", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(200);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		r.nm.startAttempt(r.r0, X);
		const s = flagOff(r, ["wlan1"]);
		r.at(5_000, () => r.nm.finishAttempt(r.r0));
		expect(await s.finish(FLAG_OFF_MS)).toEqual([]);
		expect(r.nm.position(r.r0)).toBe(X);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
		expect(s.over).toBeGreaterThan(5_000);
		expect(s.over).toBeLessThan(8_000);
	});

	test("the budget is an attempt and five seconds more", () => {
		expect(FLAG_OFF_MS).toBe(40_000);
	});

	test("a shutdown in between leaves it two seconds, not the forty", async () => {
		for (const known of [["wlan0", "wlan1"], []]) {
			const r = await bothLocked();
			r.nm.startAttempt(r.r0, O);
			const s = flagOff(r, known);
			await r.run(10_000);
			expect(s.over).toBeNull();
			const at = r.nm.now;
			const stopped = s.retire.begin("stop", STOP_MS, known);
			let after: number | null = null;
			void stopped.then(() => {
				after = r.nm.now - at;
			});
			await r.run(STOP_MS + 100);
			expect(after as number | null).toBe(STOP_MS);
			expect((await stopped).map((l) => l.radio).sort()).toEqual([
				"wlan0",
				"wlan1",
			]);
			// The first one ends with it, and nothing goes out any more.
			expect(s.over).toBeLessThan(13_000);
			r.nm.finishAttempt(r.r0);
			const n = r.nm.reapplies.length;
			await r.run(60_000);
			expect(r.nm.reapplies).toHaveLength(n);
		}
	});

	test("a second one neither starts it again nor gives it more time", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r0, O);
		const s = flagOff(r);
		await r.run(FLAG_OFF_MS - 5_000);
		void s.retire.begin("flag-off", FLAG_OFF_MS, []);
		await r.run(5_100);
		expect(s.over).toBe(FLAG_OFF_MS);
		expect(s.restartStops).toBe(1);
		const n = r.nm.calls.length;
		await r.run(FLAG_OFF_MS);
		expect(r.nm.calls).toHaveLength(n);
	});

	test("an attempt that outlives it: listed, kept in the file, and cleared by the next start", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r0, O);
		const left = await flagOff(r).finish(FLAG_OFF_MS + 100);
		expect(left.map((l) => l.radio).sort()).toEqual(["wlan0", "wlan1"]);
		expect(ownedLeft(r.ownedText)).toBe(true);
		r.nm.finishAttempt(r.r0);
		const s = new Swept(r);
		await s.run(5_000);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
	});

	test("a clear that keeps being refused is tried once a second, not more", async () => {
		const r = await bothLocked();
		r.nm.refuse = (c) => c.member === "Reapply" && c.path === r.r0.path;
		const n = r.nm.calls.length;
		await flagOff(r).finish(FLAG_OFF_MS + 100);
		const tries = r.nm.calls
			.slice(n)
			.filter((c) => c.member === "Reapply" && c.path === r.r0.path).length;
		expect(tries).toBeGreaterThan(20);
		expect(tries).toBeLessThanOrEqual(41);
	});
});

/** A backend in `off` or `observe`, after `before` on the same box. */
class Swept {
	readonly r: Rig;
	readonly sweep: SteerSweep;
	lists = 0;
	list: () => Promise<RunnerRadio[] | null>;
	qualified = { qualified: true, counter: true };
	patched = true;
	probes = 0;

	constructor(before: Rig) {
		this.r = new Rig(O, Y, before);
		const { r } = this;
		r.runner.stop("off");
		this.list = () => radiosOf(r);
		this.sweep = new SteerSweep({
			actuator: {
				instance: r.act.instance,
				bind: (i) => r.act.bind(i),
				sample: (s) => r.act.sample(s),
				owned: (s) => r.act.owned(s),
				qualification: async () => ({
					version: null,
					daemon: null,
					...this.qualified,
				}),
			},
			radios: () => {
				this.lists += 1;
				return this.list();
			},
			patched: async () => {
				this.probes += 1;
				return this.patched;
			},
			clear: (radio, box) => r.runner.clearLeft(radio, "start-sweep", box),
			now: () => r.nm.now,
		});
	}

	/** Seconds of a running box, the sweep looked at each second. */
	async run(ms: number): Promise<void> {
		for (const end = this.r.nm.now + ms; this.r.nm.now < end; ) {
			await this.sweep.step();
			await this.r.run(1_000);
		}
	}

	sent(): number {
		return this.r.nm.reapplies.length;
	}
}

describe("the start sweep", () => {
	test("retires what a dead instance left, on both radios", async () => {
		const r = await bothLocked();
		const s = new Swept(r);
		await s.run(5_000);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
	});

	test("a radio that is not in any round is read too", async () => {
		const r = await bothLocked();
		const s = new Swept(r);
		s.r.runner.setRadios([]);
		await s.run(5_000);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
	});

	test("a marked lock that is not in the owned file is left alone", async () => {
		const r = await bothLocked();
		r.nm.operatorReapply(r.r0, touched);
		const s = new Swept(r);
		await s.run(5_000);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([O, null]);
	});

	test("without an owned file there is nothing to do, and nothing to read", async () => {
		expect(ownedLeft(null)).toBe(false);
		expect(ownedLeft("{")).toBe(false);
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		expect(ownedLeft(r.ownedText)).toBe(true);
		const empty = JSON.parse(r.ownedText ?? "{}");
		expect(ownedLeft(JSON.stringify({ ...empty, devices: {} }))).toBe(false);
		r.ownedText = null;
		const s = new Swept(r);
		await s.run(5_000);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("a file of an earlier NetworkManager instance retires nothing", async () => {
		const r = await bothLocked();
		const text = r.ownedText ?? "";
		r.ownedText = text.replace(/"process":"[^"]*"/, '"process":"1:1"');
		expect(r.ownedText).not.toBe(text);
		const s = new Swept(r);
		const n = s.sent();
		await s.run(30_000);
		expect(s.sent()).toBe(n);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([O, Y]);
	});

	test("a lock of the running backend is no leftover", async () => {
		const r = await bothLocked();
		const s = new Swept(r);
		await s.run(5_000);
		const now = new Rig(O, Y, s.r);
		await now.locked("wlan0");
		const own = new SteerSweep({
			actuator: now.act,
			radios: () => radiosOf(now),
			patched: async () => true,
			clear: (radio, box) => now.runner.clearLeft(radio, "start-sweep", box),
			now: () => now.nm.now,
		});
		await own.step();
		await now.run(1_000);
		expect(now.lock("wlan0")).toBe(O);
	});

	test("waits for the partner's attempt, and then goes", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r0, O);
		const s = new Swept(r);
		await s.run(8_000);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([O, Y]);
		expect(s.sweep.left.map((l) => l.radio).sort()).toEqual(["wlan0", "wlan1"]);
		r.nm.finishAttempt(r.r0);
		await s.run(4_000);
		expect([r.lock("wlan0"), r.lock("wlan1")]).toEqual([null, null]);
		expect(s.sweep.left).toEqual([]);
	});

	test("reads every ten seconds for two minutes, then never again", async () => {
		const s = new Swept(new Rig(O, Y));
		await s.run(SWEEP_FOR_MS + 30_000);
		expect(s.lists).toBe(SWEEP_FOR_MS / SWEEP_EVERY_MS + 1);
		expect(s.sweep.over).toBe(true);
	});

	test("says what it found and what each waits for", async () => {
		const s = new Swept(await bothLocked());
		await s.sweep.step();
		expect(s.sweep.left).toEqual([
			{ radio: "wlan0", why: "open" },
			{ radio: "wlan1", why: "operation-open" },
		]);
		// A radio that cannot be read is still what it was.
		s.r.nm.clientOf(s.r.r0).networks.set("/extra", null);
		await s.run(3_000);
		expect(s.sweep.left).toContainEqual({ radio: "wlan0", why: "open" });
	});

	test("a list that breaks is read again at the next turn", async () => {
		const s = new Swept(await bothLocked());
		const { list } = s;
		s.list = () => Promise.reject(new Error("bus"));
		await s.run(3_000);
		expect(s.sweep.passed).toBe(false);
		s.list = list;
		await s.run(12_000);
		expect(s.r.lock("wlan0")).toBeNull();
	});

	test("does not read again while a read is out", async () => {
		const s = new Swept(new Rig(O, Y));
		let go: (v: null) => void = () => undefined;
		s.list = () =>
			new Promise((ok) => {
				go = ok;
			});
		void s.sweep.step();
		await s.r.run(30_000);
		void s.sweep.step();
		await s.r.flush();
		expect(s.lists).toBe(1);
		go(null);
	});

	test("only a radio with a lock of ours is asked whether it can be unlocked", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		r.round();
		const s = new Swept(r);
		await s.sweep.step();
		expect(s.probes).toBe(1);
		const none = new Swept(new Rig(O, Y));
		await none.sweep.step();
		expect(none.probes).toBe(0);
	});

	test("takes nothing off where NetworkManager does not let it (G40)", async () => {
		const s = new Swept(await bothLocked());
		s.patched = false;
		const n = s.sent();
		await s.run(5_000);
		expect(s.sent()).toBe(n);
		expect(s.sweep.left).toEqual([
			{ radio: "wlan0", why: "no-actuator" },
			{ radio: "wlan1", why: "no-actuator" },
		]);
		s.patched = true;
		await s.run(5_000);
		expect([s.r.lock("wlan0"), s.r.lock("wlan1")]).toEqual([null, null]);
	});

	test("its two minutes begin with its first turn", async () => {
		const s = new Swept(new Rig(O, Y));
		await s.r.run(SWEEP_FOR_MS + 10_000);
		expect(s.sweep.over).toBe(false);
		await s.run(20_000);
		expect(s.lists).toBe(2);
	});

	test("without the counter connection it only says so", async () => {
		const s = new Swept(await bothLocked());
		s.qualified = { qualified: true, counter: false };
		const n = s.sent();
		await s.run(3_000);
		expect(s.sent()).toBe(n);
		expect(s.sweep.why).toBe("no-counter");
		s.qualified = { qualified: true, counter: true };
		await s.run(10_000);
		expect(s.sweep.why).toBeNull();
		expect(s.r.lock("wlan0")).toBeNull();
	});

	test("on a build without the change it only says so", async () => {
		const s = new Swept(await bothLocked());
		s.qualified = { qualified: false, counter: true };
		const n = s.sent();
		await s.run(3_000);
		expect(s.sent()).toBe(n);
		expect(s.sweep.why).toBe("nm-unqualified");
	});

	test("an unreadable list is read again at the next turn", async () => {
		const s = new Swept(await bothLocked());
		const list = s.list;
		s.list = async () => null;
		await s.run(3_000);
		expect(s.lists).toBe(1);
		expect(s.sweep.passed).toBe(false);
		s.list = list;
		await s.run(12_000);
		expect(s.r.lock("wlan0")).toBeNull();
	});

	test("its first pass is over before anything else may start", async () => {
		const s = new Swept(new Rig(O, Y));
		expect(s.sweep.passed).toBe(false);
		await s.sweep.step();
		expect(s.sweep.passed).toBe(true);
	});

	test("a stop during its first clear names the lock that is being cleared", async () => {
		const s = new Swept(await bothLocked());
		const seen: unknown[] = [];
		s.r.nm.afterEach = (c) => {
			if (c.member === "Reapply") seen.push(s.sweep.left);
		};
		await s.sweep.step();
		expect(seen[0]).toEqual([{ radio: "wlan0", why: "unsent" }]);
	});

	test("sends nothing, not even a tick, during Wi-Fi work, and goes after it", async () => {
		const s = new Swept(await bothLocked());
		s.r.work = { quiet: true, generation: 3 };
		const n = s.sent();
		await s.run(5_000);
		expect(s.sent()).toBe(n);
		expect([s.r.lock("wlan0"), s.r.lock("wlan1")]).toEqual([O, Y]);
		expect(s.sweep.left).toEqual([
			{ radio: "wlan0", why: "wifi-busy" },
			{ radio: "wlan1", why: "wifi-busy" },
		]);
		s.r.work = { quiet: false, generation: 3 };
		await s.run(4_000);
		expect([s.r.lock("wlan0"), s.r.lock("wlan1")]).toEqual([null, null]);
	});

	test("gives way to Wi-Fi work that begins while a clear is on its way", async () => {
		// Not quiet: over again already, so what was read may be out of date.
		for (const quiet of [true, false]) {
			const s = new Swept(await bothLocked());
			s.r.work = { quiet: false, generation: 3 };
			s.r.nm.afterEach = (c) => {
				if (c.member === "Reapply" && c.path === s.r.counter.path)
					s.r.work = { quiet, generation: s.r.work.generation + 1 };
			};
			await s.sweep.step();
			await s.r.flush();
			expect([s.r.lock("wlan0"), s.r.lock("wlan1")]).toEqual([O, Y]);
			expect(s.sweep.left[0]).toEqual({ radio: "wlan0", why: "wifi-busy" });
			s.r.nm.afterEach = null;
			s.r.work = { quiet: false, generation: 9 };
			await s.run(4_000);
			expect([s.r.lock("wlan0"), s.r.lock("wlan1")]).toEqual([null, null]);
		}
	});
});

describe("a lock left on a radio that a hotspot now uses", () => {
	test("is not cleared while the hotspot command is still fresh, not even at the send", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		const sweep = r.intent("sweep", "clear", "wlan0", null);
		r.work = { quiet: true, generation: 1 };
		await r.offer(sweep);
		await r.run(500);
		expect(r.lock("wlan0")).toBe(O);
		expect(r.why()).toEqual(["wifi-busy"]);
		r.work = { quiet: false, generation: 1 };
		await r.offer(sweep);
		await r.run(500);
		expect(r.lock("wlan0")).toBeNull();
	});

	test("a command that comes while the clear is being prepared stops it too", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		r.nm.beforeEach = (m) => {
			if (m.member === "Reapply") r.work = { quiet: true, generation: 1 };
		};
		await r.offer(r.intent("sweep", "clear", "wlan0", null));
		await r.run(500);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("a clear for a radio that is in no round is not sent", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		const clear = r.intent("lifetime", "clear", "wlan0", null);
		r.runner.setRadios([]);
		await r.offer(clear);
		expect(r.why()).toEqual(["radio-gone"]);
	});

	test("no clear of the rounds goes to it in the quiet period, not even at the send", async () => {
		for (const rule of ["lifetime", "partner-gone"] as const)
			for (const late of [false, true]) {
				const r = new Rig(O, Y);
				await r.locked("wlan0");
				r.work = { quiet: true, generation: 1 };
				r.reserved = async () => !late;
				r.nm.afterEach = (m) => {
					if (m.member === "Reapply" && m.path === r.counter.path)
						r.reserved = async () => true;
				};
				await r.offer(r.intent(rule, "clear", "wlan0", null));
				await r.run(500);
				expect(r.lock("wlan0")).toBe(O);
				expect(r.why()).toEqual(["reserved"]);
				r.work = { quiet: false, generation: 1 };
				await r.offer(r.intent(rule, "clear", "wlan0", null));
				await r.run(500);
				expect(r.lock("wlan0")).toBeNull();
			}
	});

	test("other clears go out in the quiet period", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		r.work = { quiet: true, generation: 1 };
		await r.offer(r.intent("lifetime", "clear", "wlan0", null));
		await r.run(500);
		expect(r.lock("wlan0")).toBeNull();
	});
});

describe("once nothing may be sent any more", () => {
	test("a move that lands elsewhere is not cleared by its own operation", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(200);
		r.runner.seal("stop");
		const n = r.nm.reapplies.length;
		r.nm.selfRoam(r.r0, Y);
		await r.run(5_000);
		expect(r.nm.reapplies).toHaveLength(n);
	});

	test("nor when that clear was already on its way to the send", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(200);
		r.nm.selfRoam(r.r0, Y);
		r.nm.beforeEach = (m) => {
			if (m.member === "Reapply") r.runner.seal("stop");
		};
		const n = r.writes("wlan0").length;
		await r.run(5_000);
		expect(r.writes("wlan0")).toHaveLength(n);
	});

	test("a request without an answer is not fenced", async () => {
		const r = new Rig(O, Y);
		r.nm.holdReapplies = false;
		r.nm.beforeEach = (m) => {
			if (m.member === "Reapply" && m.path === r.r0.path)
				r.nm.holdReapplies = true;
		};
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		r.runner.seal("stop");
		const n = r.nm.calls.filter((c) => c.member === "Reapply").length;
		await r.run(60_000);
		expect(r.nm.calls.filter((c) => c.member === "Reapply")).toHaveLength(n);
	});
});

describe("a fence on its way to the send", () => {
	test("is held back once nothing may be sent any more", async () => {
		const r = new Rig(O, Y);
		r.nm.beforeEach = (m) => {
			if (m.member === "Reapply" && m.path === r.r0.path)
				r.nm.holdReapplies = true;
		};
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		r.nm.holdReapplies = false;
		let fencing = false;
		r.nm.afterEach = (m) => {
			if (m.member !== "Reapply") return;
			expect(m.path).toBe(r.counter.path);
			fencing = true;
			r.runner.seal("stop");
		};
		r.nm.beforeEach = null;
		await r.run(60_000);
		expect(fencing).toBe(true);
		expect(r.last("fence")).toBeUndefined();
	});
});

describe("a lock of ours while the Wi-Fi client holds another", () => {
	test("is left to the restart sequence: nothing else takes it off", async () => {
		for (const rule of ["start-sweep", "stop", "flag-off"] as const) {
			const r = await bothLocked();
			r.nm.clientDirect(r.r0, X);
			const n = r.nm.reapplies.length;
			const [one, two] = [r.row("wlan0"), r.row("wlan1")];
			expect(await r.runner.clearLeft(one, rule, [one, two])).toBe(
				"lock-mismatch",
			);
			expect(r.nm.reapplies).toHaveLength(n);
			expect(await r.runner.clearLeft(two, rule, [one, two])).toBeNull();
		}
	});

	test("nor one that is still marked from an earlier look", async () => {
		const r = await bothLocked();
		r.gate.marked = (id) => id === "wlan0";
		const [one, two] = [r.row("wlan0"), r.row("wlan1")];
		expect(await r.runner.clearLeft(one, "start-sweep", [one, two])).toBe(
			"lock-mismatch",
		);
	});

	test("the restart sequence does", async () => {
		const r = await bothLocked();
		r.nm.clientDirect(r.r0, null);
		const [one, two] = [r.row("wlan0"), r.row("wlan1")];
		expect(await r.runner.clearLeft(one, "restart", [one, two])).toBeNull();
		await r.run(1_000);
		expect(r.lock("wlan0")).toBeNull();
	});
});

describe("a clear of any radio of the box", () => {
	test("waits for an attempt of its partner, not of another network's radio", async () => {
		const r = await bothLocked();
		r.nm.startAttempt(r.r1, Y);
		const [one, two] = [r.row("wlan0"), r.row("wlan1")];
		expect(await r.runner.clearLeft(one, "start-sweep", [one, two])).toBe(
			"attempt",
		);
		expect(
			await r.runner.clearLeft(one, "start-sweep", [
				one,
				{ ...two, ssid: "other" },
			]),
		).toBeNull();
	});
});
