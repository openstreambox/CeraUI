import { afterEach, describe, expect, test } from "bun:test";
import { checkModels, O, Rig, X, Y } from "../../../tests/helpers/steer-rig.ts";

afterEach(checkModels);

/** wlan0 on O stalled while streaming; its partner is not locked. */
function stalled(): Rig {
	const r = new Rig(O, Y);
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

	test("takes a target NetworkManager last heard minutes ago, without a scan", async () => {
		const r = stalled();
		r.aps.set(X, 300_000);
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
