/** What one round reads, and what it hands to the parts it is made of. */

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { Box, O, X, Y } from "../../../tests/helpers/steer-box.ts";
import type { SteerRadio, SteerWorld } from "./steer-policy.ts";
import type { RunnerEvent } from "./steer-runner.ts";

let boxes: Box[] = [];
const keep = (b: Box): Box => {
	boxes.push(b);
	return b;
};
afterEach(() => {
	for (const b of boxes) b.verify();
	boxes = [];
});

const split = async () => keep(await Box.split());
const carrying = async () => {
	const b = await split();
	b.startStream();
	await b.run(75_000);
	b.lines.length = 0;
	return b;
};
const ID0 = "02:11:22:33:44:55#3";
const ID1 = "02:11:22:33:44:66#4";

function worldsOf(b: Box): SteerWorld[] {
	const worlds: SteerWorld[] = [];
	const decide = b.co.policy.decide.bind(b.co.policy);
	b.co.policy.decide = (w) => {
		worlds.push(w);
		return decide(w);
	};
	return worlds;
}
const one = async (b: Box) => {
	const worlds = worldsOf(b);
	await b.round();
	const [w] = worlds;
	if (w === undefined) throw new Error("nothing was decided");
	return w;
};

describe("a radio that cannot be read", () => {
	const gaps = [
		[
			"no radio",
			(b: Box) => {
				b.act.wifiRadios = async () => null;
			},
		],
		[
			"no clock",
			(b: Box) => {
				spyOn(b.co["deps"], "boottimeMs").mockReturnValue(undefined);
			},
		],
	] as const;
	test("none can: each of them is unread", async () => {
		const b = await split();
		const unread = spyOn(b.co.gate, "unread");
		b.act.wifiRadios = async () => null;
		await b.round();
		expect(unread.mock.calls).toEqual([[ID0], [ID1]]);
	});

	for (const [name, gap] of gaps)
		test(`${name} can be read: a reassociated radio's delivery starts over`, async () => {
			const b = await carrying();
			const w = await one(b);
			const { policy } = b.co;
			const at = (s: number, dead: boolean) =>
				policy.decide({
					...w,
					now: w.now + s * 1000,
					thirdLinkDelivers: false,
					radios: w.radios.map((r) => ({
						...r,
						lock: "free",
						lockBssid: null,
						...(r.id === ID0 && dead
							? { delivers: false, dead: {} as SteerRadio["dead"] }
							: { delivers: true, dead: null }),
					})),
				});
			expect(at(1, true).revive).toEqual([ID0]);
			for (let s = 2; s <= 12; s++) at(s, false);
			gap(b);
			await b.round();
			for (let s = 13; s <= 27; s++) at(s, false);
			expect(policy.revived(ID0)).toBe("trying");
			at(28, false);
			expect(policy.revived(ID0)).toBeNull();
		});

	for (const [name, gap] of gaps)
		test(`${name} can be read: a stalled radio's delivery starts over`, async () => {
			const b = keep(await Box.split({ mode: "rescue" }));
			b.startStream();
			await b.run(5_000);
			const w = await one(b);
			const { policy } = b.co;
			const at = (s: number, stalled: boolean) =>
				policy.decide({
					...w,
					now: w.now + s * 1000,
					radios: w.radios.map((r) => ({
						...r,
						// No other access point to move to: it can only scan, twice.
						aps: [],
						delivers: true,
						dead: null,
						stalled:
							r.id === ID0 && stalled && r.at !== null
								? { origin: r.at, at: w.now + s * 1000 }
								: null,
					})),
				}).scans;
			expect(at(0, true)).toContain(ID0);
			expect(at(30, true)).toContain(ID0);
			for (let s = 31; s <= 41; s++) at(s, false);
			gap(b);
			await b.round();
			for (let s = 42; s <= 56; s++) at(s, false);
			expect(at(90, true)).not.toContain(ID0);
			for (let s = 91; s <= 106; s++) at(s, false);
			expect(at(140, true)).toContain(ID0);
		});

	test("on another activation than the list says", async () => {
		const b = await split();
		const unread = spyOn(b.co.gate, "unread");
		const list = b.act.wifiRadios;
		b.act.wifiRadios = async () =>
			(await list())?.map((r) =>
				r.identity.ifname === "wlan1" ? { ...r, activeConnection: "/x" } : r,
			) ?? null;
		await b.round();
		expect(unread.mock.calls).toEqual([[ID1]]);
	});

	for (const part of ["bind", "sample"] as const)
		test(`its ${part} fails: unread, and nothing is moved without it`, async () => {
			const b = await split();
			const unread = spyOn(b.co.gate, "unread");
			b.co.gate.closed = () => null;
			b.co.restart.closed = () => null;
			const real = b.act[part] as (x: never) => Promise<unknown>;
			const of = (x: unknown) => JSON.stringify(x).includes("wlan1");
			b.act[part] = (async (x: never) =>
				of(x) ? { ok: false, reason: "gone" } : real(x)) as never;
			const w = await one(b);
			expect(unread.mock.calls).toEqual([[ID1]]);
			expect(b.status.waiting).toBe("radios-unreadable");
			expect(w.steeringOpen).toBe(false);
		});

	test("the sweep that has not passed closes by itself", async () => {
		const b = await split();
		Object.defineProperty(b.co.sweep, "passed", { get: () => false });
		expect((await one(b)).steeringOpen).toBe(false);
		expect(b.status.waiting).toBe("start-sweep");
	});
});

describe("a read and an ending that cross", () => {
	/** While the radios are sampled, something else happens. */
	const during = (b: Box, run: () => void) => {
		const real = b.act.sample;
		b.act.sample = async (s) => {
			const r = await real(s);
			run();
			return r;
		};
	};

	test("an operation ended: neither the gate nor the runner is told of it", async () => {
		const b = await split();
		const read = spyOn(b.co.gate, "read");
		const lost = spyOn(b.co.runner, "lost");
		await b.round();
		expect(read).toHaveBeenCalledTimes(2);
		expect(lost).toHaveBeenCalledTimes(2);
		during(b, () => {
			b.co["endings"] += 1;
		});
		await b.round();
		expect(read).toHaveBeenCalledTimes(2);
		expect(lost).toHaveBeenCalledTimes(2);
	});

	test("a stop: the runner is not told, and nothing is decided", async () => {
		const b = await split();
		const lost = spyOn(b.co.runner, "lost");
		const worlds = worldsOf(b);
		during(b, () => {
			b.co["stopped"] = true;
		});
		await b.round();
		expect(lost).not.toHaveBeenCalled();
		expect(worlds).toEqual([]);
		b.co["stopped"] = false;
	});

	test("a radio whose restart step is not done is not judged", async () => {
		const b = await split();
		const read = spyOn(b.co.gate, "read");
		b.co.restart.done = () => false;
		await b.round();
		expect(read).not.toHaveBeenCalled();
	});

	test("a roam that may still come: the client's scanning is read", async () => {
		const b = await split();
		const read = spyOn(b.co.gate, "read");
		await b.round();
		expect(read.mock.calls[0]?.[1].scanning).toBeNull();
		b.co.gate.why = () => "roam-pending";
		await b.round();
		expect(read.mock.calls.at(-1)?.[1].scanning).toBe(false);
	});

	test("each ending is counted, reaches the gate and runs a round", async () => {
		const b = keep(new Box(O, O));
		const ended = spyOn(b.co.gate, "ended");
		await b.run(8_000);
		expect(b.co["endings"]).toBe(2);
		expect(ended).toHaveBeenCalledTimes(2);
		const { deps } = b.co.runner as unknown as {
			deps: {
				changed(): void;
				movePath(): string;
				gate: { marked(id: string): boolean };
			};
		};
		b["againDue"] = false;
		deps.changed();
		expect(b["againDue"]).toBe(true);
		b.co.gate.marked = (id) => id === ID1;
		expect([ID0, ID1].map((id) => deps.gate.marked(id))).toEqual([false, true]);
		expect(deps.movePath()).toBe("in-bond");
	});
});

describe("what the rules are given", () => {
	test("Wi-Fi work, an open operation, and ages nobody can read", async () => {
		const b = await split();
		expect(await one(b)).toMatchObject({
			wifiBusy: false,
			repairsOpen: true,
			agesReadable: true,
		});
		b.work = { quiet: true, generation: 1 };
		Object.defineProperty(b.co.runner, "busy", { get: () => true });
		b.co["health"].unreadable = () => true;
		expect(await one(b)).toMatchObject({
			wifiBusy: true,
			repairsOpen: false,
			agesReadable: false,
		});
		b.work = { quiet: false, generation: 1 };
		b.co["health"].unreadable = () => false;
		await b.round();
		expect(b.status.waiting).toBe("operation-open");
	});

	test("a radio's link is not the third one, nor is one of no interface", async () => {
		const b = await carrying();
		expect((await one(b)).thirdLinkDelivers).toBe(true);
		b.dead.add("usb0");
		await b.run(4_000);
		expect((await one(b)).thirdLinkDelivers).toBe(false);
		b.dead.clear();
		const reply = b.co.senderReply.bind(b.co);
		b.co.senderReply = (s) =>
			reply(
				s && {
					...s,
					links: s.links.map((l) =>
						l.iface === "usb0" ? { ...l, iface: undefined } : l,
					) as typeof s.links,
				},
			);
		await b.run(4_000);
		expect((await one(b)).thirdLinkDelivers).toBe(false);
	});

	test("a dead link, and an outage, only while the sender reports", async () => {
		for (const [cut, outage, dead] of [
			[["wlan0"], false, [true, false]],
			[["wlan0", "wlan1", "usb0"], true, [false, false]],
		] as const) {
			const b = await carrying();
			for (const i of cut) b.dead.add(i);
			await b.run(6_000);
			const w = await one(b);
			expect(w.outage !== null).toBe(outage);
			expect(w.radios.map((r) => r.dead !== null)).toEqual([...dead]);
			b.co.sender.state = () => "unavailable";
			const none = await one(b);
			expect(none.outage).toBeNull();
			expect(none.radios.map((r) => r.dead)).toEqual([null, null]);
		}
	});

	test("delivery counts for an access point from one second on it", async () => {
		const b = await carrying();
		const delivered = spyOn(b.co.policy.holds, "delivered");
		b.nm.selfRoam(b.r1, Y);
		const at = b.nm.now;
		b.nm.now += 300;
		await b.round();
		b.nm.now = at + 1_100;
		await b.round();
		const on = delivered.mock.calls.filter(([, bssid]) => bssid === Y);
		expect(on.every(([, , now]) => now - at >= 1_000)).toBe(true);
	});

	test("and only what was confirmed since it is there", async () => {
		for (const [assoc, ackAge, late, counts] of [
			[999, 100, 0, false],
			[1_000, 100, 0, true],
			[1_200, 400, 900, false],
			[1_300, 400, 900, true],
		] as const) {
			const b = await carrying();
			b.nm.selfRoam(b.r1, Y);
			const at = b.nm.now;
			// The sender's sample: the last original was confirmed `ackAge` before it.
			const { newest } = b.co.sender.history;
			if (newest === undefined) throw new Error("no report");
			const links = newest.links.map((l) => ({ ...l, ackAgeMs: ackAge }));
			const sampledMs = at + assoc - late;
			const report = { ...newest, sampledMs, links };
			Object.defineProperty(b.co.sender.history, "newest", {
				get: () => report,
			});
			b.nm.now = at + assoc;
			const delivered = spyOn(b.co.policy.holds, "delivered");
			await b.round();
			expect([
				assoc,
				late,
				delivered.mock.calls.some(([, bssid]) => bssid === Y),
			]).toEqual([assoc, late, counts]);
		}
	});

	test("a report read late in its second says the same", async () => {
		const b = await carrying();
		b.dead.add(b.nm.position(b.r1) as string);
		const worlds = worldsOf(b);
		const deadAt: number[] = [];
		for (let i = 0; i < 5; i++) {
			await b.run(1_000);
			b.nm.now += 985;
			await b.round();
			b.nm.now -= 985;
			const w = worlds.at(-1);
			expect(w?.thirdLinkDelivers).toBe(true);
			if (w?.radios[1]?.dead != null) deadAt.push(i);
		}
		expect(deadAt.length).toBeGreaterThan(0);
	});

	test("delivery counts for where the radio was when it was confirmed", async () => {
		const b = await carrying();
		const delivered = spyOn(b.co.policy.holds, "delivered");
		b.nm.now += 985;
		await b.round();
		// Both radios, each on its own access point.
		expect(new Set(delivered.mock.calls.map(([, bssid]) => bssid)).size).toBe(
			2,
		);
	});

	test("a radio whose lock is not surely ours is not changed", async () => {
		const b = await split();
		const locks = async () => (await one(b)).radios.map((r) => r.lock);
		expect(await locks()).toEqual(["owned", "owned"]);
		b.co.gate.marked = (id) => id === ID1;
		expect(await locks()).toEqual(["owned", "fixed"]);
		b.co.gate.marked = () => false;
		const sample = b.act.sample;
		b.act.sample = async (s) => {
			const r = await sample(s);
			if (!r.ok || s.device !== b.r0.path) return r;
			return { ok: true, value: { ...r.value, readback: Y } };
		};
		expect(await locks()).toEqual(["fixed", "owned"]);
	});

	test("an access point's security belongs to one activation", async () => {
		const b = await split();
		await b.round();
		const known = b.co["security"].get(ID0);
		if (known === undefined) throw new Error("not known");
		b.r0.aps.length = 0;
		expect((await one(b)).radios[0]?.network.security).toEqual(known.security);
		b.co["security"].set(ID0, { ...known, conn: "/another" });
		expect((await one(b)).radios[0]?.network.security).toBeNull();
	});

	test("a radio that is gone is forgotten", async () => {
		const b = await split();
		b.co.clientState("wlan1", "completed");
		await b.round();
		const keys = () => [
			[...b.co["security"].keys()],
			[...b.co["settled"].keys()],
		];
		expect(keys()).toEqual([
			[ID0, ID1],
			["wlan0", "wlan1"],
		]);
		const list = b.act.wifiRadios;
		b.act.wifiRadios = async () =>
			(await list())?.filter((r) => r.identity.ifname === "wlan0") ?? null;
		await b.round();
		expect(keys()).toEqual([[ID0], ["wlan0"]]);
	});

	test("only a scan NetworkManager took is counted", async () => {
		const b = keep(new Box(O, O));
		b.scanToSee = true;
		b.nm.refuse = (c) => c.member === "RequestScan";
		await b.run(9_000);
		expect(b.status.scans).toBe(0);
	});
});

describe("whether this NetworkManager can do it", () => {
	const probes = (b: Box) => {
		const probe = spyOn(b.act, "probe");
		return () => probe.mock.calls.length;
	};

	test("another one is asked at once, for all of it", async () => {
		const b = await split();
		b.nm.restartNm();
		b.nm.packageVersion = "1.52.1-1";
		await b.run(1_500);
		expect(b.status.waiting).toBe("nm-unqualified");
		const c = await split();
		c.nm.restartNm();
		c.nm.patched = false;
		await c.run(1_500);
		expect(c.status.waiting).toBe("no-actuator");
	});

	test("no answer: not before 10 s again", async () => {
		const b = keep(new Box(O, O));
		b.nm.patched = false;
		const asked = probes(b);
		await b.run(5_000);
		expect(asked()).toBe(2);
		await b.run(8_000);
		expect(asked()).toBe(4);
	});
});

describe("disconnects and the journal", () => {
	test("who ended it is told apart", async () => {
		const b = await split();
		const evidence = spyOn(b.co.policy.holds, "evidence");
		b.co.clientReason("wlan0", 3);
		b.co.clientReason("wlan1", -4);
		expect(evidence.mock.calls.map(([, at, e]) => [at, e.kind])).toEqual([
			[O, "reason-3"],
			[X, "local"],
		]);
	});

	const intent = {
		rule: "split",
		op: "move",
		radio: ID1,
		target: X,
		origin: O,
	};
	const note = (b: Box, e: object) => b.co["note"](e as unknown as RunnerEvent);

	test("a decision that a newer one took over is a line", async () => {
		const b = await split();
		note(b, { event: "superseded", intent });
		expect(b.events("steer-superseded")).toEqual([
			{ event: "steer-superseded", ...intent },
		]);
	});

	test("a refusal is told again once a request went out", async () => {
		const b = await split();
		const refuse = () => note(b, { event: "not-sent", intent, why: "spacing" });
		refuse();
		refuse();
		expect(b.events("steer-not-sent")).toHaveLength(1);
		note(b, { event: "sent", radio: ID1, rule: "split", op: "move" });
		refuse();
		expect(b.events("steer-not-sent")).toHaveLength(2);
	});

	test("a sighting that was wrong, and not one that may have been right", async () => {
		const b = await split();
		const ended = (over: object) => {
			b.lines.length = 0;
			note(b, {
				event: "ended",
				radio: ID1,
				target: Y,
				from: { bssid: X, t: 1 },
				refused: null,
				undo: null,
				...over,
			});
			return b.events("stale-sighting").length;
		};
		b.co["sightedMs"].set(Y, b.nm.now - 15_000);
		b.co["sightedMs"].set(X, b.nm.now);
		for (const undo of ["link-loss", "off-target"])
			expect(ended({ undo })).toBe(1);
		expect(ended({ refused: "incompatible" })).toBe(1);
		expect(ended({ undo: "not-started" })).toBe(0);
		expect(ended({ refused: "version-mismatch" })).toBe(0);
		// A lock where it is, or a clear.
		expect(ended({ undo: "link-loss", target: X })).toBe(0);
		expect(ended({ undo: "link-loss", target: null })).toBe(0);
		b.co["sightedMs"].set(Y, b.nm.now - 18_001);
		expect(ended({ undo: "link-loss" })).toBe(0);
	});
});

test("an access point seen too long ago to matter is not kept", async () => {
	const b = await split();
	const sighted = b.co["sightedMs"];
	for (let i = 0; i < 100; i++) sighted.set(`ap${i}`, b.nm.now - 18_001);
	sighted.set("recent", b.nm.now - 10_000);
	await b.round();
	expect([...sighted.keys()].filter((k) => k.startsWith("ap"))).toEqual([]);
	expect(sighted.has("recent")).toBe(true);
	expect(sighted.has(X)).toBe(true);
});

test("what NetworkManager still lists is not kept for that, nor a time to come", async () => {
	const b = await split();
	const sighted = b.co["sightedMs"];
	const was = b.co["deps"].actuator.accessPoints;
	const row = { path: "/ap", ssid: new Uint8Array(), security: null };
	b.co["deps"].actuator.accessPoints = async (s) => {
		const now = b.nm.now / 1000;
		const at = (bssid: string, lastSeen: number) => ({
			...row,
			bssid,
			lastSeen,
			strength: 50,
			frequency: 5180,
		});
		return [
			...((await was(s)) ?? []),
			at("old", now - 19),
			at("to come", now + 100),
			at("recent", now - 10),
		];
	};
	sighted.set("to come before", b.nm.now + 100_000);
	await b.round();
	expect([...sighted.keys()].sort()).toEqual([O, X, Y, "recent"].sort());
});

describe("stopping", () => {
	test("locks that cannot be read any more are named, and the restart ends", async () => {
		const b = await split();
		const restart = spyOn(b.co.restart, "stop");
		b.nm.owner = null;
		await b.stop();
		expect(restart).toHaveBeenCalled();
		expect(b.status.leftover.map((l) => l.radio)).toEqual([ID0, ID1]);
	});

	test("what a sweep could not take off shows while it runs", async () => {
		const first = await split();
		first.stopped = true;
		const b = keep(new Box(O, O, first));
		Object.defineProperty(b.co.sweep, "left", {
			get: () => [{ radio: ID0, bssid: O }],
		});
		expect(b.status.leftover).toMatchObject([{ radio: ID0 }]);
	});

	test("a sweep alone knows the radios, and does nothing after a stop", async () => {
		const b = keep(new Box(O, O));
		const radios = spyOn(b.co.runner, "setRadios");
		const step = spyOn(b.co.sweep, "step");
		await b.co.sweepOnly();
		expect(radios.mock.calls[0]?.[0].map((r) => r.id)).toEqual([ID0, ID1]);
		expect(step).toHaveBeenCalledTimes(1);
		await b.stop();
		await b.co.sweepOnly();
		expect(step).toHaveBeenCalledTimes(1);
	});
});
