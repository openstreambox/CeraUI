/*
    A saved network whose profile is bound to a radio that is not in the box: the
    Wi-Fi stick was replaced or left at home, or the system disk moved to another
    board. The saved list shows it on every radio, but NetworkManager refuses it
    on all of them ("device MAC address does not match the profile"). Without the
    binding below, Connect fails on it for ever and the page asks the operator to
    check a password that is right.

    The network goes to the radio the operator connects on, never to one that runs
    the hotspot, and it stays with its own radio when that join fails.
*/

import {
	afterEach,
	beforeEach,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";

import { call } from "@orpc/server";

import type { MacAddress } from "../modules/network/network-manager.ts";
import * as networkManager from "../modules/network/network-manager.ts";
import {
	getWifiState,
	onWifiChange,
	setWifiState,
} from "../modules/wifi/state/wifi-state.ts";
import { setWifiJoinNmcliRunner } from "../modules/wifi/wifi.ts";
import * as wifiConnections from "../modules/wifi/wifi-connections.ts";
import {
	addWifiInterface,
	getWifiInterfaceByMacAddress,
} from "../modules/wifi/wifi-connections.ts";
import {
	getWifiIdToMacAddress,
	type WifiAdapterDegradedReason,
	type WifiInterface,
} from "../modules/wifi/wifi-interfaces.ts";
import {
	wifiConnectNewProcedure,
	wifiConnectProcedure,
	wifiForgetProcedure,
} from "../rpc/procedures/wifi.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";
import {
	isolateWifiRegistry,
	restoreWifiRegistry,
} from "./helpers/wifi-registry.ts";

const MAC = "dc:a6:32:5e:11:02";
const MAC_B = "dc:a6:32:5e:11:03";
const ABSENT = "00:C0:CA:AA:BB:CC";
const ABSENT_NAME = "wlx00c0caaabbcc";
const SSID = "CeraNet";
const UUID = "4b1c2f0e-8d7a-4e43-9f11-2a6c5d8e9b01";
const HOTSPOT_UUID = "9d0f4a52-1c1b-4f0e-8a57-7f3f0c6f2d11";

let frames: Record<string, unknown>[] = [];
let steps: string[] = [];
let inherited: ReturnType<typeof isolateWifiRegistry> = [];
let idMap: [string, MacAddress][] = [];
let state: ReturnType<typeof getWifiState> = {};
let spies: Mock<(...args: never[]) => unknown>[] = [];

function spy<T extends object, K extends keyof T>(
	target: T,
	key: K,
	// biome-ignore lint/suspicious/noExplicitAny: test doubles for module functions
	impl: (...args: any[]) => any,
) {
	// biome-ignore lint/suspicious/noExplicitAny: test doubles for module functions
	const s = spyOn(target, key as any).mockImplementation(impl as any);
	spies.push(s as unknown as Mock<(...args: never[]) => unknown>);
	return s;
}

function makeContext(): RPCContext {
	const ws = {
		send: (raw: string) => {
			const message = JSON.parse(raw) as { wifi?: Record<string, unknown> };
			if (message.wifi) frames.push(message.wifi);
		},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

function addRadio(
	id: number,
	ifname: string,
	mac: MacAddress,
	degradedReason?: WifiAdapterDegradedReason,
): void {
	const iface: WifiInterface = {
		id,
		ifname,
		conn: null,
		hw: "Test Adapter",
		available: new Map(),
		saved: { [SSID]: UUID },
		savedAll: { [SSID]: [UUID] },
		...(degradedReason ? { degradedReason } : {}),
	};
	addWifiInterface(mac, iface);
	getWifiIdToMacAddress()[id] = mac;
}

/** The radio runs the hotspot, as discovery publishes it. */
function runHotspot(mac: MacAddress): void {
	const iface = getWifiInterfaceByMacAddress(mac);
	if (!iface) throw new Error("no such radio");
	Object.assign(iface, {
		conn: HOTSPOT_UUID,
		activeConn: HOTSPOT_UUID,
		activeMode: "ap",
		hotspot: {
			conn: HOTSPOT_UUID,
			forceHotspotStatus: 0,
			warnings: {},
			availableChannels: ["auto"],
		},
	});
}

/** The profile as NetworkManager stores it; Connect works once it fits the radio. */
function storedProfile(
	boundMac: string,
	radioMac: MacAddress = MAC,
	inRange = true,
) {
	let bound = boundMac;
	let name = boundMac === ABSENT ? ABSENT_NAME : "";
	spy(
		networkManager,
		"nmConnGetFields",
		async (_uuid: string, fields: readonly string[]) =>
			fields.map((field) => {
				if (field === "802-11-wireless.mac-address") return bound;
				if (field === "connection.interface-name") return name;
				if (field === "802-11-wireless-security.key-mgmt") return "wpa-psk";
				if (field === "802-11-wireless.mode") return "infrastructure";
				return "";
			}),
	);
	spy(
		networkManager,
		"nmConnSetWifiMacAddress",
		async (uuid: string, mac: string) => {
			steps.push(`bind ${uuid} ${mac}`);
			bound = mac;
			name = "";
			return true;
		},
	);
	spy(
		networkManager,
		"nmConnSetFields",
		async (uuid: string, fields: Record<string, string>) => {
			bound = fields["802-11-wireless.mac-address"] ?? bound;
			name = fields["connection.interface-name"] ?? name;
			steps.push(`return ${uuid} ${bound} ${name}`);
			return true;
		},
	);
	const accepts = () =>
		inRange && (bound === "" || bound.toLowerCase() === radioMac.toLowerCase());
	spy(
		networkManager,
		"nmConnect",
		async (
			uuid: string,
			_timeout?: number,
			_onActivated?: unknown,
			_onTimeout?: unknown,
			ifname?: string,
		) => {
			steps.push(`up ${uuid} ${ifname}`);
			return accepts();
		},
	);
	return accepts;
}

async function connectSaved(device?: string): Promise<Record<string, unknown>> {
	const reply = await call(
		wifiConnectProcedure,
		{ uuid: UUID, ...(device === undefined ? {} : { device }) },
		{ context: makeContext() },
	);
	expect(reply).toEqual({ success: true });
	return terminal((frame) => "connect" in frame);
}

const returned = `return ${UUID} ${ABSENT.toLowerCase()} ${ABSENT_NAME}`;

async function terminal(
	matches: (frame: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + 2000;
	for (;;) {
		const frame = frames.find(matches);
		if (frame) return frame;
		if (Date.now() > deadline) throw new Error("no terminal frame");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

beforeEach(() => {
	inherited = isolateWifiRegistry();
	idMap = Object.entries(getWifiIdToMacAddress()) as [string, MacAddress][];
	state = getWifiState();
	setWifiState({});
	onWifiChange(() => {});
	frames = [];
	steps = [];
	spies = [];
	addRadio(0, "wlan0", MAC);
	spy(wifiConnections, "wifiUpdateScanResult", async () => true);
	spy(networkManager, "nmConnsGet", async () => []);
	spy(networkManager, "readNmDeviceActivation", async () => ({
		uuid: "",
		connected: false,
	}));
});

afterEach(() => {
	for (const s of spies) s.mockRestore();
	setWifiJoinNmcliRunner(null);
	const ids = getWifiIdToMacAddress();
	for (const id of Object.keys(ids)) delete ids[Number(id)];
	for (const [id, mac] of idMap) ids[Number(id)] = mac;
	setWifiState(state);
	restoreWifiRegistry(inherited);
});

test("Connect binds the saved network of an absent radio to the radio it runs on", async () => {
	storedProfile(ABSENT);

	expect(await connectSaved()).toEqual({ connect: true, device: "0" });
	expect(steps).toEqual([`bind ${UUID} ${MAC}`, `up ${UUID} wlan0`]);
});

test("a changed password for the network of an absent radio reaches the radio it is typed for", async () => {
	const accepts = storedProfile(ABSENT);
	setWifiJoinNmcliRunner(async (args) => {
		steps.push(args.includes("up") ? "up" : "password");
		return args.includes("up") && !accepts()
			? {
					stdout: "",
					stderr:
						"Error: Connection activation failed: device MAC address does not match the profile.",
					exitCode: 4,
				}
			: { stdout: "", stderr: "", exitCode: 0 };
	});

	await call(
		wifiConnectNewProcedure,
		{ device: "0", ssid: SSID, password: "a new password", security: "WPA2" },
		{ context: makeContext() },
	);
	expect(await terminal((frame) => "new" in frame)).toEqual({
		new: { success: true, device: 0 },
	});
	expect(steps[0]).toBe(`bind ${UUID} ${MAC}`);
});

test.each([
	["this radio", MAC.toUpperCase()],
	["no radio", ""],
])("a profile bound to %s is activated as it is", async (_name, bound) => {
	storedProfile(bound);

	expect(await connectSaved()).toEqual({ connect: true, device: "0" });
	expect(steps).toEqual([`up ${UUID} wlan0`]);
});

test("a profile of another radio in the box is never taken from it", async () => {
	addRadio(1, "wlan1", MAC_B);
	storedProfile(MAC_B);

	await connectSaved();
	expect(steps).toEqual([`up ${UUID} wlan0`]);
});

test("a radio whose own address is unknown may be the missing one", async () => {
	addRadio(1, "wlan1", MAC_B, "permanent-mac-unresolved");
	storedProfile(ABSENT);

	await connectSaved();
	expect(steps).toEqual([`up ${UUID} wlan0`]);
});

test("Connect binds the network to the adapter the operator picked", async () => {
	addRadio(1, "wlan1", MAC_B);
	storedProfile(ABSENT, MAC_B);

	expect(await connectSaved("1")).toEqual({ connect: true, device: "1" });
	expect(steps).toEqual([`bind ${UUID} ${MAC_B}`, `up ${UUID} wlan1`]);
});

test("Connect on the second radio leaves the first one's hotspot alone", async () => {
	addRadio(1, "wlan1", MAC_B);
	runHotspot(MAC);
	storedProfile(ABSENT, MAC_B);

	expect(await connectSaved("1")).toEqual({ connect: true, device: "1" });
	expect(steps).toEqual([`bind ${UUID} ${MAC_B}`, `up ${UUID} wlan1`]);
});

test("a Connect that names no adapter passes over the hotspot's radio", async () => {
	addRadio(1, "wlan1", MAC_B);
	runHotspot(MAC);
	storedProfile(ABSENT, MAC_B);

	expect(await connectSaved()).toEqual({ connect: true, device: "1" });
	expect(steps).toEqual([`bind ${UUID} ${MAC_B}`, `up ${UUID} wlan1`]);
});

test("a hotspot's radio is never taken for a saved network", async () => {
	runHotspot(MAC);
	storedProfile(ABSENT);
	const connect = (input: { uuid: string; device?: string }) =>
		call(wifiConnectProcedure, input, { context: makeContext() });

	expect(await connect({ uuid: UUID, device: "0" })).toEqual({
		success: false,
		error: "generic",
	});
	await connect({ uuid: UUID });
	expect(steps).toEqual([]);
});

test("Forget still removes a network only the hotspot's radio lists", async () => {
	runHotspot(MAC);
	storedProfile(ABSENT);
	const deleted: string[] = [];
	spy(networkManager, "nmConnDelete", async (uuid: string) => {
		deleted.push(uuid);
		return true;
	});

	await call(wifiForgetProcedure, { uuid: UUID }, { context: makeContext() });
	const deadline = Date.now() + 2000;
	while (deleted.length === 0 && Date.now() < deadline)
		await new Promise((resolve) => setTimeout(resolve, 5));
	expect(deleted).toEqual([UUID]);
});

test("a radio that cannot join the network does not keep it", async () => {
	storedProfile(ABSENT, MAC, false);

	expect(await connectSaved("0")).toEqual({ connect: false, device: "0" });
	// The unplugged radio joins it on its own again when it comes back.
	expect(steps).toEqual([`bind ${UUID} ${MAC}`, `up ${UUID} wlan0`, returned]);
});

test("a wrong password does not take the network from its absent radio", async () => {
	storedProfile(ABSENT);
	setWifiJoinNmcliRunner(async (args) => {
		steps.push(args.includes("up") ? "up" : "password");
		return args.includes("up")
			? {
					stdout: "",
					stderr: "Error: Secrets were required, but not provided",
					exitCode: 4,
				}
			: { stdout: "", stderr: "", exitCode: 0 };
	});

	await call(
		wifiConnectNewProcedure,
		{ device: "0", ssid: SSID, password: "a wrong password", security: "WPA2" },
		{ context: makeContext() },
	);
	expect(await terminal((frame) => "new" in frame)).toEqual({
		new: { error: "auth", device: 0 },
	});
	expect(steps).toEqual([`bind ${UUID} ${MAC}`, "password", "up", returned]);
});

test("a radio NetworkManager still joins the network on keeps it", async () => {
	storedProfile(ABSENT, MAC, false);
	spy(networkManager, "readNmDeviceActivation", async () => ({
		uuid: UUID,
		connected: false,
	}));

	expect(await connectSaved("0")).toEqual({ connect: false, device: "0" });
	expect(steps).toEqual([`bind ${UUID} ${MAC}`, `up ${UUID} wlan0`]);
});
