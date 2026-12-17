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

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import {
	registerSavedWifiConnection,
	wifiBuildMsg,
	wifiConnectRadio,
	wifiDisconnect,
	wifiSiblingConnections,
} from "../modules/wifi/wifi.ts";
import {
	addWifiInterface,
	clearWifiInterfacesForTest,
} from "../modules/wifi/wifi-connections.ts";
import * as activity from "../modules/wifi/wifi-hotspot-activity.ts";
import {
	getWifiIdToMacAddress,
	type MacAddress,
	type SSID,
	type WifiInterface,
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

describe("an active profile that is not the Connect choice", () => {
	const KEY_MGMT = { [UNBOUND]: "wpa-psk", [FOR_ONBOARD]: "sae" };

	function onboardRow(conn: string | null): WifiInterface {
		const onboard = makeInterface(0, "wlan0");
		onboard.conn = conn;
		clearWifiInterfacesForTest();
		addWifiInterface(ONBOARD, onboard);
		getWifiIdToMacAddress()[0] = ONBOARD;
		const interfaces = { [ONBOARD]: onboard };
		registerSavedWifiConnection(interfaces, "", NETWORK, UNBOUND);
		registerSavedWifiConnection(interfaces, "", NETWORK, FOR_ONBOARD, "wlan0");
		onboard.savedKeyMgmt = KEY_MGMT;
		return onboard;
	}

	afterEach(() => {
		clearWifiInterfacesForTest();
		delete getWifiIdToMacAddress()[0];
		mock.restore();
	});

	test("Connect gets the bound profile back once the active one disconnects", () => {
		const onboard = onboardRow(UNBOUND);
		expect(wifiBuildMsg()["0"]).toMatchObject({
			conn: UNBOUND,
			saved: { [NETWORK]: UNBOUND },
			saved_key_mgmt: { [UNBOUND]: "wpa-psk" },
		});

		// A connection change alone does not rebuild the saved list.
		onboard.conn = null;
		expect(wifiBuildMsg()["0"]).toMatchObject({
			saved: { [NETWORK]: FOR_ONBOARD },
			saved_key_mgmt: { [FOR_ONBOARD]: "sae" },
		});
		expect(wifiConnectRadio(FOR_ONBOARD)?.ifname).toBe("wlan0");
	});

	test("a profile activated after the list was built can be disconnected and forgotten", async () => {
		const onboard = onboardRow(null);
		expect(wifiBuildMsg()["0"]?.saved).toEqual({ [NETWORK]: FOR_ONBOARD });

		onboard.conn = UNBOUND;
		expect(wifiBuildMsg()["0"]?.saved).toEqual({ [NETWORK]: UNBOUND });
		expect(wifiConnectRadio(UNBOUND)?.ifname).toBe("wlan0");
		expect(wifiSiblingConnections(UNBOUND).sort()).toEqual(
			[FOR_ONBOARD, UNBOUND].sort(),
		);

		spyOn(activity, "observeHotspotActivation").mockResolvedValue(undefined);
		const down = spyOn(activity, "nmDisconnectActivation").mockResolvedValue(
			false,
		);
		await wifiDisconnect(UNBOUND);
		expect(down.mock.calls.map(([uuid]) => uuid)).toEqual([UNBOUND]);
	});
});
