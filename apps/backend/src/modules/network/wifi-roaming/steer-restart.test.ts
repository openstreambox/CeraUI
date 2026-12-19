import { afterEach, describe, expect, test } from "bun:test";
import { userData, withBssid } from "../../../tests/helpers/nm-v1-model.ts";
import {
	checkModels,
	ID,
	moveOf,
	O,
	Rig,
	readyToMove,
	X,
	Y,
} from "../../../tests/helpers/steer-rig.ts";
import { FENCE_KEY, type Sample } from "./actuator-rules.ts";
import type { RadioIdentity } from "./nm-actuator.ts";
import type { Ending } from "./steer-operation.ts";
import { SteerRestart } from "./steer-restart.ts";
import { REFUSED_WAIT_MS, type RunnerRadio } from "./steer-runner.ts";

afterEach(checkModels);

type Iface = "wlan0" | "wlan1";

/** A backend that starts on the box `before` left behind. */
class Started {
	readonly r: Rig;
	readonly patched = new Map<string, boolean | null>();
	readonly restart: SteerRestart;
	log: string[] = [];
	clears = 0;
	waits = false;
	clear = (radio: RunnerRadio): Promise<string | null> =>
		this.r.runner.clearLeft(radio, "restart");

	constructor(before: Rig) {
		this.r = new Rig(O, X, before);
		const { r } = this;
		this.restart = new SteerRestart({
			patched: (radio) => {
				const answer = this.patched.get(radio);
				return answer === undefined ? true : answer;
			},
			actuator: r.act,
			gate: r.gate,
			clear: (radio) => {
				this.clears += 1;
				return this.clear(radio);
			},
			busy: () => r.runner.busy,
			now: () => r.nm.now,
			journal: (e) => this.log.push(`${e.radio} ${e.step}`),
		});
		r.restart = this.restart;
		this.restart.setRadios([r.row("wlan0"), r.row("wlan1")]);
	}

	/** Seconds of a running box: restart steps, and the reads each round. */
	async run(ms: number, rounds = true): Promise<void> {
		for (const end = this.r.nm.now + ms; this.r.nm.now < end; ) {
			this.r.round();
			this.restart.setRadios([this.r.row("wlan0"), this.r.row("wlan1")]);
			await this.restart.step();
			await this.r.run(250);
			if (rounds)
				for (const iface of ["wlan0", "wlan1"] as const) await this.read(iface);
		}
	}

	async read(iface: Iface): Promise<void> {
		const { r } = this;
		if (!this.restart.done(iface)) return;
		const bound = await r.act.bind(ID[iface] as RadioIdentity);
		const s = bound.ok ? await r.act.sample(bound.value) : null;
		if (!bound.ok || s === null || !s.ok) return r.gate.unread(iface);
		r.gate.read(iface, {
			station: bound.value,
			sample: s.value as Sample,
			scanning: r.nm.clientOf(r.dev(iface)).scanning,
			open: r.runner.openOn.includes(iface),
			nowMs: r.nm.now,
		});
	}

	/** Seconds until a steering request may go, or null. */
	async opens(seconds: number): Promise<number | null> {
		const at = this.r.nm.now;
		while (this.r.nm.now - at < seconds * 1000) {
			await this.run(250);
			if (this.closed() === null) return (this.r.nm.now - at) / 1000;
		}
		return null;
	}

	closed(): string | null {
		return this.restart.closed()?.why ?? this.r.gate.closed()?.why ?? null;
	}

	writes(iface: Iface): string[] {
		const { path } = this.r.dev(iface);
		const nonces = new Set<string>();
		return this.r.nm.reapplies.flatMap((w, i) => {
			const nonce = userData(w.settings).get(FENCE_KEY);
			const fence = nonce !== undefined && !nonces.has(nonce);
			if (nonce !== undefined) nonces.add(nonce);
			if (i < this.since || w.device !== path) return [];
			return [
				`${fence ? "fence" : "bssid"}${w.outcome === "ok" ? "" : " refused"}`,
			];
		});
	}
	since = 0;
	from(): this {
		this.since = this.r.nm.reapplies.length;
		return this;
	}
}

const start = (before: Rig) => new Started(before).from();

describe("a start under steer", () => {
	test("leaves a lock of ours behind by clearing it, before any fence", async () => {
		const before = await readyToMove();
		const s = start(before);
		expect(s.closed()).toBe("restart");
		await s.run(2_000);
		// Owned on wlan1, nothing on wlan0.
		expect(s.writes("wlan1")).toEqual(["bssid"]);
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.r.lock("wlan1")).toBeNull();
		expect(s.closed()).toBeNull();
	});

	test("a radio that cannot be locked gets nothing and holds nothing up (G40)", async () => {
		const s = start(await readyToMove());
		s.patched.set("wlan0", false);
		await s.run(2_000);
		expect(s.writes("wlan0")).toEqual([]);
		expect(s.closed()).toBeNull();
	});

	test("a radio whose answer is not known gets nothing and holds it up", async () => {
		const s = start(await readyToMove());
		s.patched.set("wlan0", null);
		await s.run(2_000);
		expect(s.writes("wlan0")).toEqual([]);
		expect(s.closed()).toBe("restart");
		s.patched.set("wlan0", true);
		await s.run(2_000);
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.closed()).toBeNull();
	});

	test("each radio is done once, and a later activation of it costs nothing", async () => {
		const s = start(await readyToMove());
		await s.run(20_000);
		s.r.nm.reactivate(s.r.r0, O);
		await s.run(5_000);
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.writes("wlan1")).toEqual(["bssid"]);
		expect(s.log).toEqual(
			["wlan0 fence", "wlan1 clear", "wlan0 done", "wlan1 done"].sort(
				(a, b) => s.log.indexOf(a) - s.log.indexOf(b),
			),
		);
	});

	test("cancels a move that committed and has not started", async () => {
		const before = await readyToMove();
		await before.offer(moveOf(before));
		await before.run(300);
		expect(before.lock("wlan0")).toBe(X);
		expect(before.owned("wlan0")).toBe(true);
		const s = start(before);
		await s.run(1_500);
		expect(s.writes("wlan0")).toEqual(["bssid"]);
		expect(s.r.lock("wlan0")).toBeNull();
		expect(s.r.nm.pendingRoams).toEqual([]);
		await s.run(3_000);
		expect(s.closed()).toBeNull();
		expect(s.r.nm.position(s.r.r0)).toBe(O);
	});

	test("waits for every attempt on the box, whichever network it is on", async () => {
		const before = await readyToMove();
		const other = before.nm.addWifi({
			iface: "wlan7",
			permMac: "02:11:22:33:44:77",
			ifindex: 9,
			aps: [Y],
			at: Y,
		});
		before.nm.startAttempt(other, Y);
		const s = start(before);
		await s.run(8_000);
		expect([...s.writes("wlan0"), ...s.writes("wlan1")]).toEqual([]);
		expect(s.closed()).toBe("restart");
		before.nm.finishAttempt(other);
		await s.run(1_500);
		expect(s.writes("wlan1")).toEqual(["bssid"]);
		// Once over it is over: another attempt holds nothing back.
		expect(s.restart.closed()).toBeNull();
		before.nm.startAttempt(other, Y);
		expect(s.restart.closed()).toBeNull();
	});

	test("waits while the client cannot be read", async () => {
		const s = start(await readyToMove());
		const { clientOwner } = s.r.nm;
		s.r.nm.clientOwner = null;
		await s.run(3_000);
		expect(s.writes("wlan0")).toEqual([]);
		expect(s.closed()).toBe("restart");
		s.r.nm.clientOwner = clientOwner;
		await s.run(2_000);
		expect(s.closed()).toBeNull();
	});

	test("a fence goes beside no operation and no attempt of the pair, on a fresh read", async () => {
		const fences = (s: Started) =>
			s.writes("wlan0").filter((w) => w.startsWith("fence"));
		// Nothing left behind, so both radios get a fence.
		const s = start(new Rig());
		const ops = s.r.runnerOps();
		await s.restart.step();
		expect(fences(s)).toEqual(["fence"]);

		const open = start(new Rig());
		open.restart.setRadios([open.r.row("wlan0"), open.r.row("wlan1")]);
		open.r.runnerOps().set("wlan1", {});
		await open.restart.step();
		expect(fences(open)).toEqual([]);
		open.r.runnerOps().clear();
		await open.run(1_500);
		expect(fences(open)).toEqual(["fence"]);
		expect(ops.size).toBe(0);

		// It begins after the wait for the box was over.
		for (const [iface, waits] of [
			["wlan1", true],
			["wlan7", false],
		] as const) {
			const t = start(new Rig());
			const other = t.r.nm.addWifi({
				iface: "wlan7",
				permMac: "02:11:22:33:44:77",
				ifindex: 9,
				aps: [Y],
				at: Y,
			});
			const d = iface === "wlan1" ? t.r.r1 : other;
			const { sample } = t.r.act;
			t.r.act.sample = async (station) => {
				t.r.act.sample = sample;
				const read = await sample(station);
				t.r.nm.startAttempt(d, Y);
				return read;
			};
			await t.restart.step();
			expect(fences(t)).toEqual(waits ? [] : ["fence"]);
			t.r.nm.finishAttempt(d);
			await t.run(1_500);
			expect(fences(t)).toEqual(["fence"]);
		}

		for (const [ms, sent] of [
			[100, 1],
			[101, 0],
		] as const) {
			const t = start(new Rig());
			const { clientStates } = t.r.act;
			t.r.act.clientStates = async (box) => {
				if (t.waits) t.r.nm.now += ms;
				t.waits = false;
				return clientStates(box);
			};
			const { sample } = t.r.act;
			t.r.act.sample = async (station) => {
				t.r.act.sample = sample;
				t.waits = true;
				return sample(station);
			};
			await t.restart.step();
			expect(fences(t)).toHaveLength(sent);
		}

		const stopped = start(new Rig());
		const { sample } = stopped.r.act;
		stopped.r.act.sample = async (station) => {
			const read = await sample(station);
			const { clientStates } = stopped.r.act;
			stopped.r.act.clientStates = async (box) => {
				stopped.restart.stop();
				return clientStates(box);
			};
			return read;
		};
		await stopped.restart.step();
		expect(fences(stopped)).toEqual([]);
	});

	test("a request of the old backend that arrives after the clear or the fence fails", async () => {
		for (const owned of [true, false]) {
			const before = await readyToMove();
			if (owned) {
				await before.locked("wlan0");
				before.round();
			}
			before.nm.holdReapplies = true;
			before.nm.afterEach = (c) => {
				if (c.path === before.counter.path && before.nm.held.length > 0)
					before.nm.releaseHeld();
			};
			await before.offer(moveOf(before));
			before.nm.afterEach = null;
			before.nm.holdReapplies = false;
			expect(before.nm.held.length).toBe(1);
			const s = start(before);
			await s.run(2_000);
			expect(s.writes("wlan0")).toEqual([owned ? "bssid" : "fence"]);
			s.from();
			s.r.nm.releaseHeld();
			await s.run(1_000);
			expect(s.writes("wlan0")).toEqual(["bssid refused"]);
			expect(s.r.lock("wlan0")).toBeNull();
		}
	});

	test("a write between the read and the fence: read again, until one commits", async () => {
		const s = start(await readyToMove());
		let n = 0;
		s.r.nm.beforeEach = (c) => {
			if (c.member !== "Reapply" || c.path !== s.r.r0.path || n >= 2) return;
			n += 1;
			s.r.nm.operatorReapply(s.r.r0, (x) => withBssid(x, n === 1 ? Y : X));
		};
		await s.run(6_000);
		s.r.nm.beforeEach = null;
		expect(s.writes("wlan0").filter((w) => w === "fence refused")).toHaveLength(
			2,
		);
		expect(s.writes("wlan0").at(-1)).toBe("fence");
		expect(s.restart.done("wlan0")).toBe(true);
		// The last lock is the one a roam may still follow, not the first read's.
		expect(s.r.gate.why("wlan0")).toBe("roam-pending");
	});

	test("tries again a second apart, not in a loop", async () => {
		const s = start(await readyToMove());
		s.r.nm.beforeEach = (c) => {
			if (c.member === "Reapply" && c.path === s.r.r0.path)
				s.r.r0.v = s.r.nm.nextId();
		};
		await s.run(10_000);
		s.r.nm.beforeEach = null;
		const n = s.writes("wlan0").length;
		expect(n).toBeGreaterThanOrEqual(8);
		expect(n).toBeLessThanOrEqual(10_000 / REFUSED_WAIT_MS + 1);
		await s.run(3_000);
		expect(s.restart.done("wlan0")).toBe(true);
	});

	test("an owned lock that somebody wrote over since is fenced and stays", async () => {
		const before = await readyToMove();
		before.nm.operatorReapply(before.r1, (x) => withBssid(x, X));
		const s = start(before);
		await s.run(1_500);
		expect(s.writes("wlan1")).toEqual(["fence"]);
		expect(s.r.lock("wlan1")).toBe(X);
	});

	test("so is one written over while its clear was on its way", async () => {
		const before = await readyToMove();
		const s = start(before);
		let once = true;
		s.r.nm.beforeEach = (c) => {
			if (c.member !== "Reapply" || c.path !== s.r.r1.path || !once) return;
			once = false;
			s.r.nm.operatorReapply(s.r.r1, (x) => withBssid(x, X));
		};
		await s.run(4_000);
		s.r.nm.beforeEach = null;
		expect(s.writes("wlan1")).toEqual(["bssid", "bssid refused", "fence"]);
		expect(s.r.lock("wlan1")).toBe(X);
		expect(s.restart.done("wlan1")).toBe(true);
	});

	test("a lock whose record was lost in the crash is an operator's: fenced, left alone", async () => {
		const before = await readyToMove();
		before.ownedText = null;
		const s = start(before);
		await s.run(1_500);
		expect(s.writes("wlan1")).toEqual(["fence"]);
		expect(s.r.lock("wlan1")).toBe(Y);
		expect(s.closed()).toBeNull();
	});

	test("a record of another NetworkManager is no record", async () => {
		const before = await readyToMove();
		before.nm.restartNm();
		const s = start(before);
		await s.run(1_500);
		expect(s.writes("wlan1")).toEqual(["fence"]);
	});

	test("an owned lock the client does not hold is cleared first and judged after", async () => {
		for (const refuses of [false, true]) {
			const before = await readyToMove();
			before.nm.clientDirect(before.r1, X);
			before.nm.clientOf(before.r1).rejectSet = refuses;
			const s = start(before);
			await s.run(2_000);
			expect(s.writes("wlan1")).toEqual(["bssid"]);
			expect(s.restart.closed()).toBeNull();
			expect(s.r.gate.why("wlan1")).toBe(refuses ? "set-rejected" : null);
		}
	});

	test("a foreign lock the client does not hold is fenced first and judged after", async () => {
		const before = new Rig(O, Y);
		before.nm.operatorReapply(before.r0, (x) => withBssid(x, O));
		before.nm.clientDirect(before.r0, null);
		const s = start(before);
		await s.run(1_500);
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.restart.closed()).toBeNull();
		expect(s.r.gate.why("wlan0")).toBe("lock-mismatch");
	});

	test("an owned radio without its link is cleared too, and the other is not held up", async () => {
		const before = await readyToMove();
		before.nm.linkLoss(before.r1);
		const s = start(before);
		await s.run(1_500);
		expect(s.writes("wlan1")).toEqual(["bssid"]);
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.restart.done("wlan0")).toBe(true);
		expect(s.restart.done("wlan1")).toBe(false);
		s.r.nm.selfRoam(s.r.r1, X);
		await s.run(1_500);
		expect(s.restart.closed()).toBeNull();
	});

	test("a pair in an attempt again is not unlocked; another network's radio holds nothing up", async () => {
		for (const [busy, other, pair] of [
			["wlan0", "wlan1", true],
			["wlan1", "wlan0", true],
			["wlan0", "wlan1", false],
		] as const) {
			const before = await readyToMove();
			await before.locked("wlan0");
			const s = start(before);
			s.restart.setRadios([]);
			await s.restart.step();
			const at = s.r.nm.position(s.r.dev(busy)) ?? "";
			s.r.nm.startAttempt(s.r.dev(busy), at);
			const rows = (["wlan0", "wlan1"] as const).map((i) => ({
				...s.r.row(i),
				ssid: pair ? "net" : i,
			}));
			s.r.runner.setRadios(rows);
			s.restart.setRadios(rows);
			for (let i = 0; i < 8; i++) {
				await s.restart.step();
				await s.r.run(250);
			}
			expect(s.writes(other)).toEqual(pair ? [] : ["bssid"]);
			expect(s.writes(busy)).toEqual([]);
			// Asked once a second, for either radio.
			expect(s.clears).toBeLessThanOrEqual(5);
			s.r.nm.finishAttempt(s.r.dev(busy));
			await s.run(5_000);
			expect(s.writes(other)).toEqual(["bssid"]);
			expect(s.writes(busy)).toEqual(["bssid"]);
		}
	});

	test("what ends a clear says whether the radio is fenced", async () => {
		const done: Record<Ending, boolean> = {
			cleared: true,
			ambiguous: true,
			"lock-mismatch": true,
			"set-rejected": true,
			"taken-over": false,
			"not-committed": false,
			teardown: false,
			settled: false,
			rejoined: false,
		};
		for (const [ending, over] of Object.entries(done)) {
			for (const op of ["clear", "recovery"] as const) {
				const before = await readyToMove();
				before.nm.linkLoss(before.r1);
				const s = start(before);
				await s.run(1_000);
				const bound = await s.r.act.bind(ID.wlan1 as RadioIdentity);
				if (!bound.ok) throw new Error(bound.reason);
				const e = {
					radio: "wlan1",
					station: bound.value,
					op,
					ending: ending as Ending,
					target: null,
					from: null,
					mismatch: null,
				};
				s.restart.ended(e);
				expect(s.restart.done("wlan1")).toBe(over && op === "clear");
				s.restart.ended(e);
				expect(s.log.filter((l) => l === "wlan1 done")).toHaveLength(
					over && op === "clear" ? 1 : 0,
				);
			}
		}
	});

	test("a clear that breaks is tried again", async () => {
		const s = start(await readyToMove());
		const { clear } = s;
		s.clear = async () => {
			throw new Error("bus");
		};
		await s.run(3_000);
		expect(s.writes("wlan1")).toEqual([]);
		s.clear = clear;
		await s.run(2_000);
		expect(s.writes("wlan1")).toEqual(["bssid"]);
	});

	test("without any radio it is over once the box is quiet", async () => {
		const s = start(await readyToMove());
		s.restart.setRadios([]);
		expect(s.closed()).toBe("restart");
		const { clientOwner } = s.r.nm;
		s.r.nm.clientOwner = null;
		await s.restart.step();
		expect(s.closed()).toBe("restart");
		s.r.nm.clientOwner = clientOwner;
		await s.restart.step();
		expect(s.closed()).toBeNull();
	});

	test("one step at a time", async () => {
		const s = start(await readyToMove());
		for (let i = 0; i < 8; i++) {
			await Promise.all([s.restart.step(), s.restart.step()]);
			await s.r.run(250);
		}
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.log.filter((l) => l === "wlan0 done")).toHaveLength(1);
	});

	test("a refusal that changed nothing is tried again after a second", async () => {
		const s = start(await readyToMove());
		let v = 0n;
		s.r.nm.beforeEach = (c) => {
			if (c.member !== "Reapply" || c.path !== s.r.r0.path) return;
			v = s.r.r0.v;
			s.r.r0.v = 999n;
		};
		s.r.nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === s.r.r0.path) s.r.r0.v = v;
		};
		await s.run(5_000);
		expect(s.writes("wlan0").length).toBeGreaterThanOrEqual(4);
		s.r.nm.beforeEach = null;
		s.r.nm.afterEach = null;
		await s.run(2_000);
		expect(s.restart.done("wlan0")).toBe(true);
	});

	test("a conflict whose answer was lost is seen by the read", async () => {
		const s = start(await readyToMove());
		let once = true;
		s.r.nm.beforeEach = (c) => {
			if (c.member !== "Reapply" || c.path !== s.r.r0.path || !once) return;
			once = false;
			s.r.nm.operatorReapply(s.r.r0, (x) => withBssid(x, X));
			s.r.nm.loseReply = (d) => d === c;
		};
		await s.run(4_000);
		s.r.nm.beforeEach = null;
		expect(s.writes("wlan0")).toEqual(["bssid", "fence refused", "fence"]);
		expect(s.restart.done("wlan0")).toBe(true);
	});

	test("a fence still on its way: a failed read changes nothing, the activation's end starts over", async () => {
		const before = await readyToMove();
		// Nothing owned: only fences.
		before.ownedText = null;
		const s = start(before);
		s.r.nm.holdReapplies = true;
		await s.run(1_000);
		expect(s.r.nm.held).toHaveLength(2);
		for (let i = 0; i < 12; i++) {
			s.r.nm.dropCall = (c) =>
				i % 2 === 0 &&
				c.member === "GetAppliedConnection" &&
				c.path === s.r.r0.path;
			await s.restart.step();
			await s.r.run(250);
		}
		s.r.nm.dropCall = null;
		expect(s.r.nm.held).toHaveLength(2);
		s.r.nm.reactivate(s.r.r0, O);
		await s.run(1_500);
		expect(s.r.nm.held).toHaveLength(3);
		s.r.nm.holdReapplies = false;
		s.r.nm.releaseHeld();
		await s.run(2_000);
		expect(s.writes("wlan0")).toEqual(["fence refused", "fence"]);
		expect(s.closed()).toBeNull();
	});

	test("an activation that ends during it starts over on the next one", async () => {
		const before = await readyToMove();
		before.nm.linkLoss(before.r1);
		const s = start(before);
		await s.run(1_000);
		expect(s.restart.done("wlan1")).toBe(false);
		s.r.nm.reactivate(s.r.r1, Y);
		await s.run(3_000);
		expect(s.writes("wlan1")).toEqual(["bssid", "fence"]);
		expect(s.closed()).toBeNull();
	});

	test("a fence without an answer is sent again, and an answer that was lost still counts", async () => {
		const s = start(await readyToMove());
		s.r.nm.loseReply = (c) => c.member === "Reapply" && c.path === s.r.r0.path;
		await s.run(1_500);
		expect(s.writes("wlan0")).toEqual(["fence"]);
		expect(s.restart.done("wlan0")).toBe(true);
		const t = start(await readyToMove());
		t.r.nm.dropCall = (c) => c.member === "Reapply" && c.path === t.r.r0.path;
		await t.run(24_000);
		expect(t.writes("wlan0")).toEqual([]);
		await t.run(4_000);
		expect(t.writes("wlan0")).toEqual(["fence"]);
		expect(t.restart.done("wlan0")).toBe(true);
	});

	test("a radio that turns up later is fenced before anything is steered", async () => {
		const s = start(await readyToMove());
		s.r.nm.now += 1;
		const both = [s.r.row("wlan0"), s.r.row("wlan1")];
		s.restart.setRadios([both[0] as (typeof both)[0]]);
		for (let i = 0; i < 8; i++) {
			await s.restart.step();
			await s.r.run(250);
		}
		expect(s.restart.closed()).toBeNull();
		s.restart.setRadios(both);
		expect(s.restart.closed()).toEqual({ radio: "wlan1", why: "restart" });
		await s.run(2_000);
		expect(s.writes("wlan1")).toEqual(["bssid"]);
		expect(s.restart.closed()).toBeNull();
	});

	test("nothing is steered until it is over, and repairs are not held up", async () => {
		const before = await readyToMove();
		const s = start(before);
		s.r.round();
		await s.r.offer(s.r.intent("hold", "lock", "wlan0", O));
		expect(s.r.why()).toEqual(["restart"]);
		s.r.nm.linkLoss(s.r.r1);
		await s.r.look("wlan1");
		expect(s.r.lock("wlan1")).toBeNull();
	});
});

describe("the queue window after a start", () => {
	test("a roam that arrives half a second later is waited for, and ends it", async () => {
		const before = new Rig(O, Y);
		// What the old backend wrote just before its record: an unowned move.
		before.nm.operatorReapply(before.r0, (x) => withBssid(x, X));
		const s = start(before);
		await s.run(500);
		expect(s.closed()).toBe("roam-pending");
		s.r.nm.startAttempt(s.r.r0, X);
		await s.run(500);
		s.r.nm.finishAttempt(s.r.r0);
		expect(await s.opens(3)).toBeLessThanOrEqual(1);
	});

	test("one that never comes holds steering for ten seconds", async () => {
		const before = new Rig(O, Y);
		before.nm.operatorReapply(before.r0, (x) => withBssid(x, X));
		const s = start(before);
		const at = await s.opens(20);
		expect(at).toBeGreaterThanOrEqual(10);
		expect(at).toBeLessThanOrEqual(12);
	});

	test("an association between the read and the fence counts from there", async () => {
		const before = new Rig(O, Y);
		before.nm.operatorReapply(before.r0, (x) => withBssid(x, X));
		const s = start(before);
		let once = true;
		s.r.nm.beforeEach = (c) => {
			if (c.member !== "Reapply" || c.path !== s.r.r0.path || !once) return;
			once = false;
			// Another roam by itself, then a late write of the old backend.
			s.r.nm.selfRoam(s.r.r0, Y);
			s.r.nm.operatorReapply(s.r.r0, (x) => withBssid(x, X));
			s.r.r0.v = s.r.nm.nextId();
		};
		await s.run(4_000);
		s.r.nm.beforeEach = null;
		expect(s.restart.closed()).toBeNull();
		expect(s.r.gate.why("wlan0")).toBe("roam-pending");
	});

	test("free, settled radios open at once", async () => {
		const s = start(new Rig(O, X));
		expect(await s.opens(5)).toBeLessThanOrEqual(1.5);
	});
});

describe("a stop while the start is still under way", () => {
	test("no fence and no clear goes out after it", async () => {
		const s = start(await readyToMove());
		s.restart.stop();
		await s.run(5_000);
		expect([s.writes("wlan0"), s.writes("wlan1")]).toEqual([[], []]);
		expect(s.closed()).toBe("restart");
	});

	test("not even one whose reads are already out", async () => {
		const s = start(await readyToMove());
		s.r.nm.beforeEach = (m) => {
			if (m.member === "GetAppliedConnection") s.restart.stop();
		};
		await s.run(5_000);
		expect([s.writes("wlan0"), s.writes("wlan1")]).toEqual([[], []]);
	});
});
