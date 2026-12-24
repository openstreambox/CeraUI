import { describe, expect, it } from "bun:test";
import {
	isEthernetUplinkIface,
	parseHasDefaultRoute,
	parseIpRules,
} from "../modules/network/uplink-steering/route-parsers.ts";
import { missingOwnNetworksRules } from "../modules/network/uplink-steering/route-policy.ts";

const IP_RULE_SHOW_COMPLETE = `0:\tfrom all lookup local
100:\tfrom 192.168.2.100 lookup 110
100:\tfrom 10.0.0.5 lookup 100
100:\tfrom 10.0.1.5 lookup 101
32766:\tfrom all lookup main
32767:\tfrom all lookup default
`;

const IP_ROUTE_TABLE_110 = `default via 192.168.2.1 dev wlan0 proto static
192.168.2.0/24 dev wlan0 proto kernel scope link src 192.168.2.100
`;
const IP_ROUTE_TABLE_100 = `default via 10.0.0.1 dev usb0
10.0.0.0/24 dev usb0 proto kernel scope link src 10.0.0.5
`;
// A table that exists but has NO default route (link-scope only).
const IP_ROUTE_TABLE_NO_DEFAULT = `10.0.0.0/24 dev usb0 proto kernel scope link src 10.0.0.5
`;

describe("parseIpRules", () => {
	it("parses every `from <src> lookup <table>` line", () => {
		const rules = parseIpRules(IP_RULE_SHOW_COMPLETE);
		expect(rules).not.toBeNull();
		expect(rules).toContainEqual({ src: "192.168.2.100", table: "110" });
		expect(rules).toContainEqual({ src: "10.0.0.5", table: "100" });
		expect(rules).toContainEqual({ src: "10.0.1.5", table: "101" });
		// base rules with `from all` are captured too
		expect(rules).toContainEqual({ src: "all", table: "local" });
	});

	it("returns null for malformed/unparseable output (no rule line)", () => {
		expect(parseIpRules("this is not ip rule output at all")).toBeNull();
		expect(parseIpRules("")).toBeNull();
		expect(parseIpRules("\n\n   \n")).toBeNull();
	});
});

describe("missingOwnNetworksRules", () => {
	// Without /etc/protocols iproute2 prints a protocol by its number.
	it.each([
		["tcp", "udp"],
		["ipproto-6", "ipproto-17"],
	])("finds installed rules printed as %s and %s", (tcp, udp) => {
		const rule = (selector: string, clients = "to 10.42.0.0/16 ") =>
			`99:\tfrom all ${clients}iif lo ipproto ${selector} lookup main suppress_prefixlength 0\n`;
		const missing = (...installed: string[]) =>
			missingOwnNetworksRules(
				IP_RULE_SHOW_COMPLETE + installed.map((one) => rule(one)).join(""),
			).map((argv) => argv.join(" "));
		const addTcp =
			"rule add priority 99 to 10.42.0.0/16 iif lo ipproto 6 lookup main suppress_prefixlength 0";
		const addSrt =
			"rule add priority 99 to 10.42.0.0/16 iif lo ipproto 17 sport 4001 lookup main suppress_prefixlength 0";
		const srt = `${udp} sport 4001`;

		expect(missing(tcp, srt)).toEqual([]);
		expect(missing(tcp)).toEqual([addSrt]);
		expect(missing(srt)).toEqual([addTcp]);
		expect(missing()).toEqual([addTcp, addSrt]);
		// Another port or every UDP packet is not this rule, nor is one for every client.
		expect(missing(tcp, `${udp} sport 40010`, udp)).toEqual([addSrt]);
		expect(missingOwnNetworksRules(rule(tcp, "") + rule(srt, ""))).toHaveLength(
			2,
		);
	});
});

// ─── parseHasDefaultRoute ────────────────────────────────────────────────────

describe("parseHasDefaultRoute", () => {
	it("is true when a default route is present", () => {
		expect(parseHasDefaultRoute(IP_ROUTE_TABLE_110)).toBe(true);
		expect(parseHasDefaultRoute(IP_ROUTE_TABLE_100)).toBe(true);
	});

	it("is false when the table has no default route", () => {
		expect(parseHasDefaultRoute(IP_ROUTE_TABLE_NO_DEFAULT)).toBe(false);
		expect(parseHasDefaultRoute("")).toBe(false);
	});
});

describe("isEthernetUplinkIface", () => {
	it("recognizes wired interfaces only", () => {
		for (const name of ["eth0", "enp1s0", "enx344b50000000"])
			expect(isEthernetUplinkIface(name)).toBe(true);
		for (const name of ["wlan1", "wwan0", "ppp0", "usb0", "lo"])
			expect(isEthernetUplinkIface(name)).toBe(false);
	});
});
