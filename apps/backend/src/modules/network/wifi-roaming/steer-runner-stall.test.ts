import { afterEach, describe, expect, test } from "bun:test";
import { checkModels, O, Rig, X, Y } from "../../../tests/helpers/steer-rig.ts";

afterEach(checkModels);

/** wlan0 on O stalled while streaming; its partner is not locked. */
function stalled(): Rig {
	const r = new Rig(O, Y, null, "rescue");
	r.stream = { state: "streaming", epoch: 3 };
	return r;
}
const stallOf = (r: Rig) =>
	r.intent("stall", "move", "wlan0", X, { partner: null });

describe("a stall move", () => {
	test("goes out on one radio, with no partner, lock or sender report", async () => {
		const r = stalled();
		await r.offer(stallOf(r));
		expect(r.why()).toEqual([]);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.writes("wlan1")).toEqual([]);
		expect(r.refreshes).toBe(0);
		expect(r.fences.at(-1)).toEqual({ kind: "stall", epoch: 3 });
		r.at(300, () => r.nm.runRoams());
		await r.run(1_500);
		expect(r.nm.position(r.r0)).toBe(X);
		expect(r.last("ended")).toMatchObject({ ending: "settled", at: X });
	});

	test("takes a target NetworkManager last heard a while ago, without a scan", async () => {
		const r = stalled();
		// 90 s: well past a current sighting, and after the boot 100 s ago.
		r.aps.set(X, 90_000);
		await r.offer(stallOf(r));
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("is not sent once the stream is idle", async () => {
		const r = stalled();
		r.stream = { state: "idle", epoch: 3 };
		await r.offer(stallOf(r));
		expect(r.why()).toEqual(["stream-changed"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("is not sent while the stream stops or starts", async () => {
		const r = stalled();
		r.stream = { state: "starting", epoch: 3 };
		await r.offer(stallOf(r));
		expect(r.why()).toEqual(["stream-changed"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("is not sent while the radio scans, nor just after a scan", async () => {
		const scanning = stalled();
		scanning.nm.clientOf(scanning.r0).scanning = true;
		await scanning.offer(stallOf(scanning));
		expect(scanning.why()).toEqual(["scanning"]);
		expect(scanning.writes("wlan0")).toEqual([]);

		const tail = stalled();
		tail.r0.lastScan = BigInt(tail.nm.now - 200);
		await tail.offer(stallOf(tail));
		expect(tail.why()).toEqual(["scanning"]);
		expect(tail.writes("wlan0")).toEqual([]);

		const before = stalled();
		before.r0.lastScan = BigInt(before.nm.now - 5_000);
		await before.offer(stallOf(before));
		expect(before.writes("wlan0")).toEqual([X]);
	});

	// The target is missing at first, so the runner asks a scan of its own,
	// and is back for the retry.
	const missing = (r: Rig) => {
		r.aps.delete(X);
		r.at(300, () => r.aps.set(X, 0));
	};

	test("asked a scan: is not sent on an unreadable scan time", async () => {
		const unread = stalled();
		missing(unread);
		unread.act.lastScan = async () => null;
		await unread.offer(stallOf(unread));
		await unread.run(1_500);
		expect(unread.nm.scans.length).toBeGreaterThan(0);
		expect(unread.why()).toEqual(["scan-unknown"]);
		expect(unread.writes("wlan0")).toEqual([]);
	});

	test("asked a scan: is not sent just after a scan that ended before it asked", async () => {
		// A scan that ended 50 ms before the runner asked for its own.
		const earlier = stalled();
		missing(earlier);
		earlier.r0.lastScan = BigInt(earlier.nm.now - 50);
		await earlier.offer(stallOf(earlier));
		await earlier.run(1_500);
		expect(earlier.nm.scans.length).toBeGreaterThan(0);
		expect(earlier.why()).toEqual(["scanning"]);
		expect(earlier.writes("wlan0")).toEqual([]);
	});

	test("asked a scan: is sent after its own scan ends", async () => {
		const r = stalled();
		r.aps.delete(X);
		r.at(300, () => {
			r.r0.lastScan = BigInt(r.nm.now);
			r.aps.set(X, 0);
		});
		await r.offer(stallOf(r));
		await r.run(1_500);
		expect(r.nm.scans.length).toBeGreaterThan(0);
		expect(r.writes("wlan0")[0]).toBe(X);
	});

	test("does not take a target whose last sighting has an unknown age", async () => {
		const r = stalled();
		// LastSeen -1: the sighting's age reads as one second in the future.
		r.aps.set(X, r.nm.now + 1_000);
		await r.offer(stallOf(r));
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("is refused at the steer level, where partner checks apply", async () => {
		const r = new Rig(O, Y);
		r.stream = { state: "streaming", epoch: 3 };
		await r.offer(stallOf(r));
		expect(r.why()).toEqual(["not-rescue"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("is not sent once frames come in again", async () => {
		const r = stalled();
		r.stallCurrent = () => false;
		await r.offer(stallOf(r));
		expect(r.why()).toEqual(["recovered"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("its lock comes off as a round's clear", async () => {
		const r = stalled();
		await r.offer(stallOf(r));
		r.at(300, () => r.nm.runRoams());
		await r.run(1_500);
		expect(r.owned("wlan0")).toBe(true);
		await r.run(20_000);
		r.round();
		await r.offer(r.intent("stall", "clear", "wlan0", null, { partner: null }));
		await r.run(1_500);
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.owned("wlan0")).toBe(false);
	});
});
