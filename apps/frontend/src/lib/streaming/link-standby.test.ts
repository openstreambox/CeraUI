import { describe, expect, it } from "vitest";

import {
	isStandbyRow,
	linkDevices,
	linkShare,
	linkSharePercent,
	STANDBY_SHARE,
} from "./link-standby";

// A two-link run: Ethernet carries the stream, the modem is registered (the
// sender's score for it is high) and gets only probe copies.
const eth = {
	iface: "eth0",
	stale: false,
	weight_percent: 4,
	bitrate_bps: 2_663_000,
};
const modem = {
	iface: "wwan0",
	stale: false,
	weight_percent: 96,
	bitrate_bps: 26_000,
};

describe("linkShare", () => {
	it("is each row's part of the measured bytes, not the sender's score", () => {
		const feed = { links: [eth, modem] };
		expect(linkSharePercent(eth, feed)).toBe(99);
		expect(linkSharePercent(modem, feed)).toBe(1);
	});

	it("is unknown when a fresh row reports no rate", () => {
		const { bitrate_bps: _drop, ...noRate } = modem;
		const feed = { links: [eth, noRate] };
		expect(linkShare(eth, feed)).toBeNull();
		expect(linkShare(noRate, feed)).toBeNull();
	});

	it("is unknown for a stale row, a stale feed or a silent bond", () => {
		expect(
			linkShare(
				{ ...eth, stale: true },
				{ links: [{ ...eth, stale: true }, modem] },
			),
		).toBeNull();
		expect(linkShare(eth, { stale: true, links: [eth, modem] })).toBeNull();
		const silent = [
			{ ...eth, bitrate_bps: 0 },
			{ ...modem, bitrate_bps: 0 },
		];
		expect(linkShare(silent[0], { links: silent })).toBeNull();
	});

	it("leaves stale rows out of the total", () => {
		const staleRow = { ...modem, stale: true, bitrate_bps: 9_000_000 };
		expect(linkSharePercent(eth, { links: [eth, staleRow] })).toBe(100);
	});
});

describe("isStandbyRow", () => {
	it("calls a registered link standby while others carry the stream", () => {
		const feed = { links: [eth, modem] };
		expect(isStandbyRow(modem, feed)).toBe(true);
		expect(isStandbyRow(eth, feed)).toBe(false);
	});

	it("never calls a link the sender does not count as connected standby", () => {
		const dead = { ...modem, weight_percent: 0, bitrate_bps: 0 };
		expect(isStandbyRow(dead, { links: [eth, dead] })).toBe(false);
	});

	it("is not standby once the link carries a real part", () => {
		const busy = { ...modem, bitrate_bps: 3_000_000 };
		expect(isStandbyRow(busy, { links: [eth, busy] })).toBe(false);
		// Just over the threshold (about 2.2 %) is a part, not standby; just under is.
		const over = { ...modem, bitrate_bps: 60_000 };
		expect(linkShare(over, { links: [eth, over] })).toBeGreaterThan(
			STANDBY_SHARE,
		);
		expect(isStandbyRow(over, { links: [eth, over] })).toBe(false);
		const under = { ...modem, bitrate_bps: 50_000 };
		expect(linkShare(under, { links: [eth, under] })).toBeLessThan(
			STANDBY_SHARE,
		);
		expect(isStandbyRow(under, { links: [eth, under] })).toBe(true);
	});

	it("is not standby with no total to compare against", () => {
		const idle = [
			{ ...eth, bitrate_bps: 0 },
			{ ...modem, bitrate_bps: 0 },
		];
		expect(isStandbyRow(idle[1], { links: idle })).toBe(false);
		expect(isStandbyRow(modem, { stale: true, links: [eth, modem] })).toBe(
			false,
		);
	});
});

describe("linkDevices", () => {
	it("lists the standby device and every connected one", () => {
		const feed = { links: [eth, modem] };
		expect([...linkDevices(feed).standby]).toEqual(["wwan0"]);
		expect([...linkDevices(feed).members].sort()).toEqual(["eth0", "wwan0"]);
	});

	it("counts a CLAT translator's row for its modem", () => {
		const clat = {
			iface: "clat0",
			device_iface: "wwan0",
			stale: false,
			weight_percent: 96,
			bitrate_bps: 26_000,
		};
		const feed = { links: [eth, clat] };
		expect([...linkDevices(feed).standby]).toEqual(["wwan0"]);
		expect(linkDevices(feed).members.has("wwan0")).toBe(true);
		expect(linkDevices(feed).members.has("clat0")).toBe(false);
		// The modem's own row carrying keeps the device off standby.
		const own = { ...modem, bitrate_bps: 2_000_000 };
		expect(linkDevices({ links: [eth, own, clat] }).standby.size).toBe(0);
	});

	it("keeps a device off standby when another of its rows carries", () => {
		const clat = { ...modem, weight_percent: 50, bitrate_bps: 2_000_000 };
		const feed = { links: [eth, modem, clat] };
		expect(linkDevices(feed).standby.has("wwan0")).toBe(false);
	});

	it("lets an idle unregistered sibling row neither add nor block", () => {
		const unregistered = { ...modem, weight_percent: 0, bitrate_bps: 0 };
		expect(
			linkDevices({ links: [eth, modem, unregistered] }).standby.has("wwan0"),
		).toBe(true);
		expect(linkDevices({ links: [eth, unregistered] }).standby.size).toBe(0);
	});

	it("leaves out stale rows and weight-0 rows from live members", () => {
		const feed = {
			links: [
				{ ...eth, stale: true },
				{ ...modem, weight_percent: 0 },
			],
		};
		expect(linkDevices(feed).members.size).toBe(0);
		expect(linkDevices({ stale: true, links: [eth] }).members.size).toBe(0);
		expect(linkDevices(null).members.size).toBe(0);
	});
});
