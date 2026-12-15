import { describe, expect, test } from "bun:test";

import {
	createRoutineReadTraceGate,
	isRoutineRead,
	ROUTINE_READ_TRACE_INTERVAL_MS,
} from "./run-trace.ts";

describe("isRoutineRead: the polled network reads", () => {
	test.each([
		["ip", ["rule", "show"]],
		["ip", ["-4", "-j", "rule", "show"]],
		["ip", ["-N", "route", "show", "default", "dev", "eth0"]],
		["ip", ["route", "show", "table", "48001"]],
		["ip", ["addr", "show"]],
		["ip", ["-4", "-o", "addr", "show"]],
		["ip", ["-N", "route", "get", "8.8.8.8", "fibmatch"]],
		["ip", ["-f", "inet", "route", "list"]],
		["tc", ["qdisc", "show", "dev", "eth0"]],
		["tc", ["-s", "qdisc", "show", "dev", "eth0"]],
		["tc", ["filter", "show", "dev", "eth0", "parent", "ca00:"]],
		["nft", ["list", "table", "inet", "ceralive_share"]],
		["nft", ["list", "ruleset"]],
		["nft", ["-j", "list", "ruleset"]],
		["iw", ["dev", "wlan0", "station", "dump"]],
		["/usr/sbin/iw", ["reg", "get"]],
		["iw", ["phy"]],
		["iw", ["dev"]],
		["iw", ["phy", "phy0", "info"]],
		["iw", ["dev", "wlan0", "link"]],
		["iw", ["dev", "wlan0", "info"]],
		["iw", ["dev", "wlan0", "station", "get", "aa:bb:cc:dd:ee:ff"]],
		["iw", ["list"]],
		["nft", ["list", "tables"]],
		["nft", ["list", "counter", "inet", "q5", "rx"]],
		["ip", ["-j", "link", "show", "dev", "eth0"]],
		["ip", ["-6", "-N", "route", "show"]],
		["ifconfig", ["-a"]],
		[
			"nmcli",
			["--terse", "--fields", "DEVICE,TYPE,STATE,CON-UUID", "device", "status"],
		],
		[
			"nmcli",
			["--terse", "--fields", "UUID,ACTIVE,DEVICE", "connection", "show"],
		],
		[
			"nmcli",
			[
				"--terse",
				"--escape",
				"no",
				"--show-secrets",
				"--get-values",
				"ipv4.method",
				"connection",
				"show",
				"0c1d2e3f",
			],
		],
		[
			"nmcli",
			[
				"--mode",
				"multiline",
				"--terse",
				"--fields",
				"WIFI-PROPERTIES",
				"device",
				"show",
				"wlan0",
			],
		],
		["mmcli", ["-K", "-L"]],
		["mmcli", ["-K", "-m", "0"]],
		["mmcli", ["-K", "-i", "1"]],
	] as const)("%s %p is a routine read", (bin, args) => {
		expect(isRoutineRead(bin, [...args])).toBe(true);
	});
});

describe("isRoutineRead: everything else keeps its trace", () => {
	test.each([
		// Changes.
		["ip", ["rule", "add", "fwmark", "0x1", "table", "100"]],
		["ip", ["route", "replace", "default", "via", "10.0.0.1"]],
		["ip", ["link", "set", "dev", "eth0", "up"]],
		["ip", ["route", "flush", "table", "100"]],
		["tc", ["qdisc", "replace", "dev", "eth0", "root", "fq_codel"]],
		["tc", ["filter", "del", "dev", "eth0"]],
		["nft", ["add", "table", "inet", "ceralive_share"]],
		["nft", ["-f", "/run/ceralive/share.nft"]],
		["iw", ["dev", "wlan0", "station", "del", "aa:bb:cc:dd:ee:ff"]],
		["iw", ["reg", "set", "DE"]],
		["iw", ["dev", "wlan0", "scan"]],
		["ifconfig", ["eth0", "up"]],
		["nmcli", ["connection", "up", "0c1d2e3f"]],
		["nmcli", ["device", "wifi", "list"]],
		["nmcli", ["radio", "wifi", "off"]],
		["mmcli", ["-m", "0", "--enable"]],
		["mmcli", ["-m", "0", "--simple-connect", "apn=internet"]],
		// Reads in another namespace or from a batch file are not routine.
		["ip", ["-n", "test", "rule", "show"]],
		["ip", ["-batch", "/tmp/x"]],
		["tc", ["-b", "/tmp/x"]],
		// A read word as the value of a change: an SSID, a key, a name.
		["iw", ["dev", "wlan0", "connect", "link"]],
		["iw", ["dev", "wlan0", "connect", "info"]],
		["iw", ["dev", "wlan0", "connect", "dump"]],
		["iw", ["dev", "wlan0", "connect", "get"]],
		["iw", ["dev", "wlan0", "connect", "-w", "station", "dump"]],
		["iw", ["dev", "wlan0", "set", "type", "managed", "info"]],
		// nft parses the whole argv itself: a separator starts a new command.
		["nft", ["list", "ruleset", ";", "add", "table", "inet", "demo"]],
		["nft", ["list", "ruleset;", "add", "table", "inet", "demo"]],
		["nft", ["list", "ruleset; add table inet demo"]],
		["nft", ["list", "table", "inet", "x", "\n", "flush", "ruleset"]],
		["nft", ["list", "flowtable", "inet", "x", "y", "z"]],
		["nft", ["list", "unknown"]],
		// Options and objects the classifier does not know keep their line.
		["ip", ["unknown", "show"]],
		["ip", ["-X", "rule", "show"]],
		["ip", ["netns", "exec", "x", "ip", "rule", "show"]],
		["tc", ["-unknown", "qdisc", "show"]],
		["tc", ["unknown", "show"]],
		// Commands outside the network-read set.
		["systemctl", ["is-active", "ceralive"]],
		["journalctl", ["-k", "-b", "-o", "json"]],
		["ip", ["addr"]],
	] as const)("%s %p is not a routine read", (bin, args) => {
		expect(isRoutineRead(bin, [...args])).toBe(false);
	});
});

describe("createRoutineReadTraceGate", () => {
	function gate() {
		let now = 1_000_000;
		const g = createRoutineReadTraceGate({ now: () => now, maxKeys: 3 });
		return {
			g,
			advance(ms: number) {
				now += ms;
			},
		};
	}

	test("the first run of a command is traced, repeats are not", () => {
		const { g, advance } = gate();
		expect(g.shouldTrace("ip rule show")).toBe(true);
		advance(5_000);
		expect(g.shouldTrace("ip rule show")).toBe(false);
		advance(5_000);
		expect(g.shouldTrace("ip rule show")).toBe(false);
	});

	test("each distinct command is traced on its first run", () => {
		const { g } = gate();
		expect(g.shouldTrace("ip rule show")).toBe(true);
		expect(g.shouldTrace("ip route show table 48001")).toBe(true);
		expect(g.shouldTrace("ip route show table 48002")).toBe(true);
	});

	test("a repeat is traced again once the heartbeat interval has passed", () => {
		const { g, advance } = gate();
		expect(g.shouldTrace("ip rule show")).toBe(true);
		advance(ROUTINE_READ_TRACE_INTERVAL_MS - 1);
		expect(g.shouldTrace("ip rule show")).toBe(false);
		advance(1);
		expect(g.shouldTrace("ip rule show")).toBe(true);
		advance(5_000);
		expect(g.shouldTrace("ip rule show")).toBe(false);
	});

	test("after a failure the next run is traced again", () => {
		const { g, advance } = gate();
		expect(g.shouldTrace("ip rule show")).toBe(true);
		advance(5_000);
		expect(g.shouldTrace("ip rule show")).toBe(false);
		g.failed("ip rule show");
		advance(5_000);
		expect(g.shouldTrace("ip rule show")).toBe(true);
		advance(5_000);
		expect(g.shouldTrace("ip rule show")).toBe(false);
	});

	test("the remembered set is bounded; the oldest command is forgotten first", () => {
		const { g } = gate();
		expect(g.shouldTrace("a")).toBe(true);
		expect(g.shouldTrace("b")).toBe(true);
		expect(g.shouldTrace("c")).toBe(true);
		expect(g.shouldTrace("d")).toBe(true);
		expect(g.size()).toBe(3);
		// "a" was evicted, so it counts as new again; "d" is still remembered.
		expect(g.shouldTrace("d")).toBe(false);
		expect(g.shouldTrace("a")).toBe(true);
	});
});
