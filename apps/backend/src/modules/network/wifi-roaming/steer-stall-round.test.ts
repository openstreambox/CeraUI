/** The stall watch's fire, as a round of the rescue level takes it. */

import { afterEach, describe, expect, test } from "bun:test";

import { Box, O } from "../../../tests/helpers/steer-box.ts";
import type { StallFire } from "./stall-watch.ts";
import type { SteerWorld } from "./steer-policy.ts";

let boxes: Box[] = [];
afterEach(() => {
	const all = boxes;
	boxes = [];
	for (const b of all) b.verify();
});
const ID0 = "02:11:22:33:44:55#3";

async function streaming(current: { now: boolean }): Promise<Box> {
	const b = new Box(O, O, null, {
		mode: "rescue",
		stallCurrent: () => current.now,
	});
	boxes.push(b);
	await b.run(8_000);
	b.startStream();
	await b.run(30_000);
	b.lines.length = 0;
	return b;
}
const fireOf = (b: Box): StallFire => ({
	radio: ID0,
	ifname: "wlan0",
	origin: O,
	path: "mintx",
	stalledMs: 420,
	inactiveMs: 430,
	txDuring: 12,
	at: b.nm.now,
	generation: 1,
});
function worldsOf(b: Box): SteerWorld[] {
	const worlds: SteerWorld[] = [];
	const decide = b.co.policy.decide.bind(b.co.policy);
	b.co.policy.decide = (w) => {
		worlds.push(w);
		return decide(w);
	};
	return worlds;
}

describe("the rescue level", () => {
	test("locks and moves nothing on its own", async () => {
		const b = await streaming({ now: true });
		await b.run(30_000);
		expect(b.co.policy.mode).toBe("rescue");
		expect(b.nm.position(b.r0)).toBe(O);
		expect(b.nm.position(b.r1)).toBe(O);
		expect(b.lines.filter((l) => l.event === "steer-sent")).toEqual([]);
	});

	test("a fire moves the radio off the AP it stalled on", async () => {
		const b = await streaming({ now: true });
		const worlds = worldsOf(b);
		b.co.stalled(fireOf(b));
		await b.round();
		expect(worlds[0]?.radios.find((r) => r.id === ID0)?.stalled).toEqual({
			origin: O,
			at: b.nm.now,
		});
		expect(b.lines.find((l) => l.event === "steer-stall")).toMatchObject({
			radio: ID0,
			origin: O,
			path: "mintx",
		});
		await b.run(5_000);
		expect(b.nm.position(b.r0)).not.toBe(O);
		expect(b.lines.find((l) => l.event === "steer-sent")).toMatchObject({
			radio: ID0,
			rule: "stall",
			op: "move",
		});
	});

	test("a fire whose origin comes from the station dump in lower case still moves the radio", async () => {
		// The watch reads the AP from `iw station dump` and lowercases it; the
		// round sees the same AP from NetworkManager in upper case.
		const b = await streaming({ now: true });
		b.co.stalled({ ...fireOf(b), origin: O.toLowerCase() });
		expect(b.co.status().holds).toEqual([
			expect.objectContaining({ bssid: O }),
		]);
		await b.round();
		await b.run(5_000);
		expect(b.nm.position(b.r0)).not.toBe(O);
		expect(b.lines.find((l) => l.event === "steer-sent")).toMatchObject({
			radio: ID0,
			rule: "stall",
			op: "move",
		});
	});

	test("a fire named by the observer's radio id is matched by its interface", async () => {
		const b = await streaming({ now: true });
		const worlds = worldsOf(b);
		b.co.stalled({ ...fireOf(b), radio: "02:11:22:33:44:55/1:1:p" });
		await b.round();
		expect(worlds[0]?.radios.find((r) => r.id === ID0)?.stalled).toEqual({
			origin: O,
			at: b.nm.now,
		});
		const real = b.act.lastScan;
		b.act.lastScan = async () => b.nm.now - 500;
		expect(await b.co.hold("02:11:22:33:44:55/1:1:p", "wlan0")).toBe(
			"scanning",
		);
		b.act.lastScan = real;
	});

	test("a fire on an interface the box does not list is dropped", async () => {
		const b = await streaming({ now: true });
		const worlds = worldsOf(b);
		b.co.stalled({ ...fireOf(b), radio: "x/9", ifname: "wlan9" });
		await b.round();
		expect(worlds[0]?.radios.every((r) => r.stalled === null)).toBe(true);
		expect(b.lines.find((l) => l.event === "steer-stall")).toMatchObject({
			ifname: "wlan9",
			dropped: "unknown-radio",
		});
	});

	test("a fire that no longer stands is dropped", async () => {
		const current = { now: true };
		const b = await streaming(current);
		const worlds = worldsOf(b);
		b.co.stalled(fireOf(b));
		current.now = false;
		await b.round();
		expect(worlds[0]?.radios.find((r) => r.id === ID0)?.stalled).toBeNull();
		current.now = true;
		await b.round();
		expect(worlds[1]?.radios.find((r) => r.id === ID0)?.stalled).toBeNull();
		expect(b.nm.position(b.r0)).toBe(O);
	});

	test("the watch is held while the radio scans, Wi-Fi is busy or an operation is open", async () => {
		const b = await streaming({ now: true });
		expect(await b.co.hold(ID0, "wlan0")).toBeNull();
		const real = b.act.lastScan;
		b.act.lastScan = async () => b.nm.now - 500;
		expect(await b.co.hold(ID0, "wlan0")).toBe("scanning");
		b.act.lastScan = real;
		b.work = { quiet: true, generation: 1 };
		expect(await b.co.hold(ID0, "wlan0")).toBe("wifi-busy");
		b.work = { quiet: false, generation: 1 };
		Object.defineProperty(b.co.runner, "busy", { get: () => true });
		expect(await b.co.hold(ID0, "wlan0")).toBe("operation-open");
	});
});
