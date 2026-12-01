/*
  Whether the sender can bind an address on an interface right now: IPv4 when
  getifaddrs lists it there, IPv6 when /proc/net/if_inet6 lists it there and
  it is neither tentative (duplicate address detection, run again whenever the
  carrier returns) nor failed. A table that cannot be read counts as bindable.
*/

import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";

import {
	addressBindable,
	expandIpv6,
	type KernelAddresses,
	parseIfInet6,
	rowAddressesBindable,
} from "./kernel-addresses.ts";

const IF_INET6 = [
	"00000000000000000000000000000001 01 80 10 80       lo",
	"20010db8000000000000000000000020 04 40 00 00    wlan0",
	"fe800000000000000000000000000001 04 40 20 80    wlan0",
	"20010db8000000000000000000000030 05 40 00 40    wlan1",
	"20010db8000000000000000000000031 05 40 00 08    wlan1",
	"20010db8000000000000000000000032 05 40 00 20    wlan1",
	"not a line",
].join("\n");

function source(
	ipv4: Record<string, string[]>,
	inet6: string | null = IF_INET6,
): KernelAddresses {
	return {
		ipv4: (ifname) =>
			ipv4[ifname]?.map(
				(address) => ({ address, family: "IPv4" }) as NetworkInterfaceInfo,
			),
		inet6: () => (inet6 === null ? undefined : parseIfInet6(inet6)),
	};
}

describe("kernel addresses", () => {
	test("parses /proc/net/if_inet6 and skips other lines", () => {
		const entries = parseIfInet6(IF_INET6);
		expect(entries).toHaveLength(6);
		expect(entries[1]).toEqual({
			address: "20010db8000000000000000000000020",
			ifname: "wlan0",
			flags: 0,
		});
	});

	test("expands IPv6 addresses to the table's form", () => {
		expect(expandIpv6("2001:DB8::20")).toBe("20010db8000000000000000000000020");
		expect(expandIpv6("::1")).toBe("00000000000000000000000000000001");
		expect(expandIpv6("fe80::1%wlan0")).toBe(
			"fe800000000000000000000000000001",
		);
		expect(expandIpv6("::ffff:192.0.2.1")).toBe(
			"00000000000000000000ffffc0000201",
		);
		expect(expandIpv6("192.0.2.1")).toBeUndefined();
		expect(expandIpv6("not an address")).toBeUndefined();
	});

	test("an IPv4 address is bindable only on the interface that holds it", () => {
		const kernel = source({ wlan0: ["192.168.178.20"] });
		expect(addressBindable("wlan0", "192.168.178.20", kernel)).toBe(true);
		expect(addressBindable("wlan1", "192.168.178.20", kernel)).toBe(false);
		expect(addressBindable("wlan0", "192.168.178.21", kernel)).toBe(false);
	});

	test("a tentative or failed IPv6 address is not bindable; a deprecated one is", () => {
		const kernel = source({});
		expect(addressBindable("wlan0", "2001:db8::20", kernel)).toBe(true);
		expect(addressBindable("wlan1", "2001:db8::30", kernel)).toBe(false);
		expect(addressBindable("wlan1", "2001:db8::31", kernel)).toBe(false);
		expect(addressBindable("wlan1", "2001:db8::32", kernel)).toBe(true);
		expect(addressBindable("wlan1", "2001:db8::20", kernel)).toBe(false);
	});

	test("IPv4 addresses that cannot be read count as bindable", () => {
		const failing: KernelAddresses = {
			ipv4: () => {
				throw new Error("getifaddrs failed");
			},
			inet6: () => [],
		};
		expect(addressBindable("wlan0", "192.168.178.20", failing)).toBe(true);
	});

	test("an IPv6 table that cannot be read counts as bindable", () => {
		expect(addressBindable("wlan0", "2001:db8::99", source({}, null))).toBe(
			true,
		);
	});

	test("a row is bindable only when every address it lists is", () => {
		const kernel = source({ wlan0: ["192.168.178.20"], wlan1: [] });
		expect(rowAddressesBindable("wlan0", undefined, kernel)).toBe(true);
		expect(rowAddressesBindable("wlan0", {}, kernel)).toBe(true);
		expect(
			rowAddressesBindable(
				"wlan0",
				{ ip: "192.168.178.20", ipv6: "2001:db8::20" },
				kernel,
			),
		).toBe(true);
		// The IPv4 lease is back, the IPv6 address is not.
		expect(
			rowAddressesBindable(
				"wlan0",
				{ ip: "192.168.178.20", ipv6: "2001:db8::21" },
				kernel,
			),
		).toBe(false);
		// The IPv6 address is back, the IPv4 lease is still pending.
		expect(
			rowAddressesBindable(
				"wlan1",
				{ ip: "192.168.178.30", ipv6: "2001:db8::32" },
				kernel,
			),
		).toBe(false);
		// A link-local IPv4 row is held like any other.
		expect(
			rowAddressesBindable(
				"wlan0",
				{ ip: "169.254.89.96" },
				source({ wlan0: ["169.254.89.96"] }),
			),
		).toBe(true);
	});
});
