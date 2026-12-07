import { describe, expect, it } from "vitest";

import { streamKbpsByDevice } from "./link-traffic";

describe("streamKbpsByDevice", () => {
	it("sums a device's fresh rows, a CLAT translator's row with its modem", () => {
		const kbps = streamKbpsByDevice({
			links: [
				{ iface: "eth0", stale: false, bitrate_bps: 2_663_000 },
				{ iface: "wwan0", stale: false, bitrate_bps: 26_000 },
				{
					iface: "clat0",
					device_iface: "wwan0",
					stale: false,
					bitrate_bps: 1_000_000,
				},
				{ iface: "wlan0", stale: true, bitrate_bps: 9_000_000 },
			],
		});
		expect(Object.fromEntries(kbps)).toEqual({ eth0: 2663, wwan0: 1026 });
	});

	it("leaves out a device with a row that reports no rate", () => {
		const rows = [
			{ iface: "wwan0", stale: false, bitrate_bps: 26_000 },
			{ iface: "clat0", device_iface: "wwan0", stale: false },
			{ iface: "wwan1", stale: false, bitrate_bps: Number.NaN },
			{ iface: "wwan2", stale: false, bitrate_bps: -1 },
		];
		expect(streamKbpsByDevice({ links: rows }).size).toBe(0);
	});

	it("gives nothing for a stale or absent feed", () => {
		const row = { iface: "wwan0", stale: false, bitrate_bps: 26_000 };
		expect(streamKbpsByDevice({ stale: true, links: [row] }).size).toBe(0);
		expect(streamKbpsByDevice(null).size).toBe(0);
		expect(streamKbpsByDevice(undefined).size).toBe(0);
	});

	it("sums a device's rows in bits, then rounds once to whole kbps", () => {
		const kbps = streamKbpsByDevice({
			links: [
				// 1.4 + 1.4 kbps is 3 kbps; rounding each row first would give 2.
				{ iface: "wwan0", stale: false, bitrate_bps: 1_400 },
				{
					iface: "clat0",
					device_iface: "wwan0",
					stale: false,
					bitrate_bps: 1_400,
				},
				{ iface: "eth0", stale: false, bitrate_bps: 2_663_499 },
				{ iface: "wlan0", stale: false, bitrate_bps: 1_234_567 },
				{ iface: "usb0", stale: false, bitrate_bps: 499 },
			],
		});
		expect(Object.fromEntries(kbps)).toEqual({
			wwan0: 3,
			eth0: 2663,
			wlan0: 1235,
			usb0: 0,
		});
	});

	it("reads a measured zero as zero, not unknown", () => {
		const kbps = streamKbpsByDevice({
			links: [{ iface: "wwan0", stale: false, bitrate_bps: 0 }],
		});
		expect(kbps.get("wwan0")).toBe(0);
	});
});
