/*
  Waiting for NetworkManager to finish an activation that nmcli gave up on:
  settled means neither activating nor deactivating; an unreadable state is
  not an answer; the bound holds on the monotonic clock even when a read hangs.
*/

import { expect, test } from "bun:test";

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

test("an unreadable state keeps waiting instead of counting as settled", async () => {
	const states = [Number.NaN, Number.NaN, 30];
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

test("a read that hangs is cut off at the bound", async () => {
	const started = Date.now();
	await waitForWifiDeviceSettled("wlA", {
		pollMs: 1,
		maxMs: 30,
		readState: () => new Promise<number>(() => {}),
	});
	expect(Date.now() - started).toBeLessThan(1_000);
});
