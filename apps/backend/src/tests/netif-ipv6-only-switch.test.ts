import { afterEach, expect, spyOn, test } from "bun:test";
import type WebSocket from "ws";
import * as runner from "../helpers/run.ts";
import * as network from "../modules/network/network-interfaces.ts";
import { resetBondFixture } from "./helpers/bond-toggle-fixture.ts";

const run = spyOn(runner, "run");
const environment = process.env.NODE_ENV;

afterEach(() => {
	process.env.NODE_ENV = environment;
	network.setBondDisableGuardContext(undefined, false);
	network.setIpv6LinkUser("relay", false);
	resetBondFixture();
	network.resetNetifSnapshotForTest();
});

test("a link with only an IPv6 address can be switched off and on again", async () => {
	run.mockImplementation(async (command, args = []) => {
		if (command === "ifconfig")
			return [
				"eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500",
				"        inet 192.0.2.7  netmask 255.255.255.0  broadcast 192.0.2.255",
				"        RX packets 1  bytes 1 (1.0 B)",
				"        TX packets 1  bytes 1 (1.0 B)",
				"",
				"wwan0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500",
				"        inet6 2001:db8:5::2  prefixlen 64  scopeid 0x0<global>",
				"        RX packets 1  bytes 1 (1.0 B)",
				"        TX packets 1  bytes 1 (1.0 B)",
			].join("\n");
		return command === "ip" && args[0] === "-6"
			? "3: wwan0    inet6 2001:db8:5::2/64 scope global dynamic"
			: "";
	});
	await network.updateNetif();
	network.setIpv6LinkUser("relay", true);
	const offered = () => network.netIfBuildMsg().wwan0?.ipv6Eligible;
	// The page knows no IPv4 address for this link, which arrives here as "".
	const switchTo = (enabled: boolean) =>
		network.handleNetif({ send: () => {} } as unknown as WebSocket, {
			name: "wwan0",
			ip: "",
			enabled,
		});

	expect(offered()).toBe(true);
	expect(switchTo(false)).toMatchObject({ ok: true });
	expect(offered()).toBe(false);
	expect(switchTo(true)).toMatchObject({ ok: true });
	expect(offered()).toBe(true);

	// An address the page has not seen yet is still a reason to refuse.
	expect(
		network.handleNetif({ send: () => {} } as unknown as WebSocket, {
			name: "eth0",
			ip: "",
			enabled: false,
		}),
	).toEqual({ ok: false, reason: "stale_address" });
});

const LINK = { enabled: true, error: 0, tp: 0, txb: 0, rxb: 0 };
const LAN = { ...LINK, ip: "192.0.2.7", netmask: "255.255.255.0" };
const IPV6_MODEM = { ...LINK, ipv6: "2001:db8:5::2" };

test.each([
	["an IPv6-only modem next to a port without an address", LINK, "wwan0"],
	["an IPv4 port next to an IPv6-only modem", LAN, "eth0"],
])("the bond keeps its last link: %s", (_name, eth0, off) => {
	// The guard that protects the last link stands down in tests otherwise.
	process.env.NODE_ENV = "production";
	network.setBondDisableGuardContext(
		{ isStillReal: () => true, refresh: () => {} },
		true,
	);
	network.setIpv6LinkUser("relay", true);
	Object.assign(network.getNetworkInterfaces(), {
		eth0: { ...eth0 },
		wwan0: { ...IPV6_MODEM },
	});
	const outcome = network.handleNetif(
		{ send: () => {} } as unknown as WebSocket,
		{ name: off, ip: network.netIfBuildMsg()[off]?.ip ?? "", enabled: false },
	);
	expect(outcome).toMatchObject(
		off === "eth0" ? { ok: true } : { ok: false, reason: "disable_all_refused" },
	);
});
