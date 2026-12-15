import { expect, test } from "bun:test";
import { reconcileHybridStationChannel } from "../modules/wifi/wifi-hotspot-config.ts";
import { settlePending } from "../modules/wifi/wifi-hotspot-monitor.ts";
import {
	resetWifiMutationTokensForTests,
	wifiMutationSnapshot,
} from "../modules/wifi/wifi-mutation-tokens.ts";
import { hybridFixture, MAC } from "./helpers/wifi-hybrid-start.ts";

for (const followsStation of [true, false]) {
	test(`legal station roam ${followsStation ? "keeps an AP that follows it" : "stops only the mismatched AP UUID"}`, async () => {
		const f = await hybridFixture();
		try {
			expect(await f.start()).toEqual({ success: true });
			settlePending("wlan0", true);
			f.effects.length = 0;
			f.target.frequency(2437, "", 6);
			if (!followsStation)
				f.target.reportTarget({ frequency: 2412, channel: 1 });
			await f.observeRoam(() => reconcileHybridStationChannel(MAC, f.row));
			expect(f.effects.filter((effect) => effect.startsWith("down:"))).toEqual(
				followsStation ? [] : ["down:test-ap"],
			);
			expect(f.row.conn).toBe("station-uuid");
			expect(f.saved().channel).toBe("ch_11");
			expect([...f.target.objects.keys()]).toEqual([
				"wlan0",
				"clap-wlan0",
				"clap-sentinel",
			]);
			expect(f.row.concurrentHotspot?.activeConn).toBe(
				followsStation ? "test-ap" : undefined,
			);
		} finally {
			await f.restore();
		}
	});
}

test("a station gap stops only the observed AP with the channel reason", async () => {
	const f = await hybridFixture();
	try {
		expect(await f.start()).toEqual({ success: true });
		settlePending("wlan0", true);
		f.effects.length = 0;
		f.target.station("--");
		await f.observeRoam(() => reconcileHybridStationChannel(MAC, f.row));
		expect(f.effects.filter((effect) => effect.startsWith("down:"))).toEqual([
			"down:test-ap",
		]);
		expect(
			f.frames.some((frame) =>
				frame.includes('"reason":"hybrid-channel-not-permitted"'),
			),
		).toBe(true);
		expect([...f.target.objects.keys()]).toEqual([
			"wlan0",
			"clap-wlan0",
			"clap-sentinel",
		]);
		expect(f.saved().channel).toBe("ch_11");
	} finally {
		await f.restore();
	}
});

test("the automated stop after a station roam holds a Wi-Fi mutation token; a kept AP takes none", async () => {
	resetWifiMutationTokensForTests();
	const open = () =>
		wifiMutationSnapshot().outstanding.map((token) => token.source);
	const f = await hybridFixture();
	try {
		expect(await f.start()).toEqual({ success: true });
		settlePending("wlan0", true);
		f.effects.length = 0;

		// The AP follows the station: nothing is stopped, nothing counted.
		f.target.frequency(2437, "", 6);
		const kept = wifiMutationSnapshot().generation;
		await f.observeRoam(() => reconcileHybridStationChannel(MAC, f.row));
		expect(f.effects.filter((effect) => effect.startsWith("down:"))).toEqual(
			[],
		);
		expect(wifiMutationSnapshot().generation).toBe(kept);

		const during: string[][] = [];
		const push = f.effects.push.bind(f.effects);
		f.effects.push = (...items: string[]) => {
			if (items.some((item) => item.startsWith("down:"))) during.push(open());
			return push(...items);
		};
		f.target.station("--");
		await f.observeRoam(() => reconcileHybridStationChannel(MAC, f.row));
		expect(during.length).toBeGreaterThan(0);
		for (const sources of during)
			expect(sources).toContain("hotspot-reconcile");
		expect(open()).toEqual([]);
	} finally {
		await f.restore();
		resetWifiMutationTokensForTests();
	}
});
