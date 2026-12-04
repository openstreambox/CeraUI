/*
  Waiting for NetworkManager to finish an activation that nmcli gave up on:
  settled means neither activating nor deactivating; an unreadable state is
  not an answer; the bound holds on the monotonic clock even when a read hangs.
*/

import { expect, spyOn, test } from "bun:test";

import { waitForWifiDeviceSettled } from "../modules/wifi/wifi-device-settled.ts";

test("waits through activating and deactivating states until the device settles", async () => {
	const states = [50, 70, 110, 100];
	const seen: number[] = [];
	await waitForWifiDeviceSettled("wlA", {
		pollMs: 1,
		readState: async () => {
			const state = states.shift() ?? 100;
			seen.push(state);
			return state;
		},
	});
	expect(seen).toEqual([50, 70, 110, 100]);
});

test("an unreadable or unknown state keeps waiting instead of counting as settled", async () => {
	const states = [Number.NaN, 0, 30];
	let reads = 0;
	await waitForWifiDeviceSettled("wlA", {
		pollMs: 1,
		readState: async () => {
			reads += 1;
			const state = states.shift();
			if (state === undefined) throw new Error("no more reads expected");
			return state;
		},
	});
	expect(reads).toBe(3);
});

test("a device that never settles is waited for only up to the bound", async () => {
	let now = 0;
	let reads = 0;
	await waitForWifiDeviceSettled("wlA", {
		pollMs: 1,
		maxMs: 50,
		now: () => now,
		readState: async () => {
			reads += 1;
			now += 10;
			return 50;
		},
	});
	expect(reads).toBeGreaterThan(1);
	expect(reads).toBeLessThanOrEqual(6);
});

test("a read that hangs is waited for up to the bound, and no longer", async () => {
	const started = performance.now();
	await waitForWifiDeviceSettled("wlA", {
		pollMs: 1,
		maxMs: 40,
		readState: () => new Promise<number>(() => {}),
	});
	const waited = performance.now() - started;
	expect(waited).toBeGreaterThanOrEqual(35);
	expect(waited).toBeLessThan(1_000);
});

test("a device that settles on the first read leaves no timer running", async () => {
	const created = new Set<unknown>();
	const set = spyOn(globalThis, "setTimeout");
	const clear = spyOn(globalThis, "clearTimeout");
	const realSet = set.getMockImplementation() ?? setTimeout;
	set.mockImplementation(((...args: Parameters<typeof setTimeout>) => {
		const timer = (realSet as typeof setTimeout)(...args);
		created.add(timer);
		return timer;
	}) as typeof setTimeout);
	try {
		await waitForWifiDeviceSettled("wlA", { readState: async () => 100 });
		const cleared = new Set(clear.mock.calls.map(([timer]) => timer));
		expect(created.size).toBe(1);
		for (const timer of created) expect(cleared.has(timer)).toBe(true);
	} finally {
		for (const timer of created)
			clearTimeout(timer as ReturnType<typeof setTimeout>);
		set.mockRestore();
		clear.mockRestore();
	}
});
