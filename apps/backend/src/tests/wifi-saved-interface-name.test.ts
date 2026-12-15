/*
  Regression: a saved Connect activated a profile that NetworkManager could not
  run on the chosen radio.

  NetworkManager can bind a profile to an interface by name
  (`connection.interface-name`) instead of, or as well as, by MAC. A box had
  three profiles for one SSID: one bound to wlan0 and two bound to the names of
  USB adapters that were not plugged in. Saved profiles were attributed by MAC
  only, so the first profile listed claimed the SSID on wlan0, `nmcli connection
  up uuid <x> ifname wlan0` exited 4 ("interface names of the device and the
  connection didn't match") and the operator was told to check a password that
  the join never used.

  A profile bound to an interface name belongs to that interface only, and it
  wins over an unbound profile for the same SSID whatever order nmcli lists
  them in, the same way a MAC binding does.
*/

import { describe, expect, test } from "bun:test";

import { registerSavedWifiConnection } from "../modules/wifi/wifi.ts";
import type {
	MacAddress,
	SSID,
	WifiInterface,
} from "../modules/wifi/wifi-interfaces.ts";

const ONBOARD: MacAddress = "aa:bb:cc:dd:ee:01";
const STICK: MacAddress = "aa:bb:cc:dd:ee:02";
const NETWORK: SSID = "Venue";
const ABSENT_STICK = "wlx001122334455";
const OTHER_ABSENT_STICK = "wlx00aabbccddee";

const FOR_ABSENT = "11111111-0000-4000-8000-000000000001";
const FOR_ONBOARD = "11111111-0000-4000-8000-000000000002";
const FOR_OTHER_ABSENT = "11111111-0000-4000-8000-000000000003";
const UNBOUND = "11111111-0000-4000-8000-000000000004";

function makeInterface(id: number, ifname: string): WifiInterface {
	return {
		id,
		ifname,
		conn: null,
		hw: "Test Adapter",
		available: new Map(),
		saved: {},
		savedAll: {},
	};
}

describe("interface-name bound saved profiles", () => {
	test("the profile bound to this interface is the one Connect uses, whatever the listing order", () => {
		const interfaces = { [ONBOARD]: makeInterface(0, "wlan0") };

		registerSavedWifiConnection(
			interfaces,
			"",
			NETWORK,
			FOR_ABSENT,
			ABSENT_STICK,
		);
		registerSavedWifiConnection(interfaces, "", NETWORK, FOR_ONBOARD, "wlan0");
		registerSavedWifiConnection(
			interfaces,
			"",
			NETWORK,
			FOR_OTHER_ABSENT,
			OTHER_ABSENT_STICK,
		);

		expect(interfaces[ONBOARD]?.saved[NETWORK]).toBe(FOR_ONBOARD);
		expect(interfaces[ONBOARD]?.savedAll[NETWORK]).toEqual([FOR_ONBOARD]);
	});

	test("a profile bound to another interface name is not offered on this one", () => {
		const interfaces = { [ONBOARD]: makeInterface(0, "wlan0") };

		registerSavedWifiConnection(
			interfaces,
			"",
			NETWORK,
			FOR_ABSENT,
			ABSENT_STICK,
		);

		expect(interfaces[ONBOARD]?.saved[NETWORK]).toBeUndefined();
		expect(interfaces[ONBOARD]?.savedAll[NETWORK]).toBeUndefined();
	});

	test("an unbound profile still serves an interface whose name-bound profile is elsewhere", () => {
		const interfaces = { [ONBOARD]: makeInterface(0, "wlan0") };

		registerSavedWifiConnection(
			interfaces,
			"",
			NETWORK,
			FOR_ABSENT,
			ABSENT_STICK,
		);
		registerSavedWifiConnection(interfaces, "", NETWORK, UNBOUND);

		expect(interfaces[ONBOARD]?.saved[NETWORK]).toBe(UNBOUND);
	});

	test("a name binding wins over an unbound profile listed before it", () => {
		const interfaces = {
			[ONBOARD]: makeInterface(0, "wlan0"),
			[STICK]: makeInterface(1, "wlan1"),
		};

		registerSavedWifiConnection(interfaces, "", NETWORK, UNBOUND);
		registerSavedWifiConnection(interfaces, "", NETWORK, FOR_ONBOARD, "wlan0");

		expect(interfaces[ONBOARD]?.saved[NETWORK]).toBe(FOR_ONBOARD);
		expect(interfaces[STICK]?.saved[NETWORK]).toBe(UNBOUND);
	});

	test("a profile bound to a present MAC and another interface name is not offered", () => {
		const interfaces = {
			[ONBOARD]: makeInterface(0, "wlan0"),
			[STICK]: makeInterface(1, "wlan1"),
		};

		registerSavedWifiConnection(
			interfaces,
			ONBOARD,
			NETWORK,
			FOR_ABSENT,
			"wlan1",
		);

		expect(interfaces[ONBOARD]?.saved[NETWORK]).toBeUndefined();
		expect(interfaces[STICK]?.saved[NETWORK]).toBeUndefined();
	});

	test("a MAC binding still wins over a name binding on the same radio", () => {
		const interfaces = { [ONBOARD]: makeInterface(0, "wlan0") };

		registerSavedWifiConnection(interfaces, ONBOARD, NETWORK, FOR_ONBOARD);
		registerSavedWifiConnection(interfaces, "", NETWORK, UNBOUND, "wlan0");

		expect(interfaces[ONBOARD]?.saved[NETWORK]).toBe(FOR_ONBOARD);
	});
});

describe("the active profile keeps its SSID", () => {
	for (const order of ["active first", "active last"] as const) {
		test(`an active unbound profile stays saved over an inactive bound one (${order})`, () => {
			const onboard = makeInterface(0, "wlan0");
			onboard.conn = UNBOUND;
			const interfaces = { [ONBOARD]: onboard };
			const register = {
				unbound: () =>
					registerSavedWifiConnection(interfaces, "", NETWORK, UNBOUND),
				bound: () =>
					registerSavedWifiConnection(
						interfaces,
						"",
						NETWORK,
						FOR_ONBOARD,
						"wlan0",
					),
			};
			if (order === "active first") {
				register.unbound();
				register.bound();
			} else {
				register.bound();
				register.unbound();
			}

			expect(onboard.saved[NETWORK]).toBe(UNBOUND);
			expect(onboard.savedAll[NETWORK]?.sort()).toEqual(
				[FOR_ONBOARD, UNBOUND].sort(),
			);
		});
	}
});
