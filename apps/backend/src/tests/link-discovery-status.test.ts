/*
  "Still looking" as the clients receive it. Every status snapshot carries both
  flags as explicit booleans: the post-login snapshot, the reconnect pull and
  the legacy status frame. The frame that lists the first radio or the first
  modem row is followed by one that lowers the flag, for local clients.
*/

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import { call } from "@orpc/server";
import type WebSocket from "ws";

import { broadcastModems } from "../modules/modems/modem-status.ts";
import type { Modem } from "../modules/modems/modems-state.ts";
import {
	getModemIds,
	getModems,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	type LinkLookingStatus,
	resetLinkDiscoveryForTest,
	settleLinkDiscoveryForTest,
} from "../modules/network/link-discovery.ts";
import * as ssh from "../modules/system/ssh.ts";
import * as tailscale from "../modules/system/tailscale.ts";
import { sendStatus } from "../modules/ui/status.ts";
import { broadcastWifiState } from "../modules/wifi/wifi.ts";
import { resetWifiCapabilitiesForTest } from "../modules/wifi/wifi-capabilities.ts";
import { addWifiInterface } from "../modules/wifi/wifi-connections.ts";
import type { WifiInterfaceWithHotspot } from "../modules/wifi/wifi-hotspot-types.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import {
	buildInitialStatus,
	getStatusProcedure,
} from "../rpc/procedures/status.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";
import { statusClient } from "./helpers/status-client.ts";
import {
	isolateWifiRegistry,
	type RegistrySnapshot,
	restoreWifiRegistry,
} from "./helpers/wifi-registry.ts";

const EARLY = { kernelUptimeS: () => 12, processAgeMs: () => 2_000 };
const LOOKING = { wifi_looking: true, modems_looking: true };
const SETTLED = { wifi_looking: false, modems_looking: false };

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now(), senderId: "test" },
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

function flags(status: Partial<LinkLookingStatus>): Partial<LinkLookingStatus> {
	return {
		wifi_looking: status.wifi_looking,
		modems_looking: status.modems_looking,
	};
}

function statusFrame(): Partial<LinkLookingStatus> {
	const sent: string[] = [];
	sendStatus({ send: (f: string) => sent.push(f) } as unknown as WebSocket);
	return flags(JSON.parse(sent[0] as string).status);
}

async function snapshots(): Promise<Partial<LinkLookingStatus>[]> {
	const pulled = await call(getStatusProcedure, undefined, {
		context: makeContext(),
	});
	return [flags(buildInitialStatus().status), flags(pulled), statusFrame()];
}

function radio(): WifiInterfaceWithHotspot {
	return {
		id: 0,
		ifname: "wlan0",
		conn: null,
		hw: "Wi-Fi adapter",
		available: new Map(),
		saved: {},
		savedAll: {},
		hotspot: { availableChannels: ["auto"], warnings: {} },
	};
}

function modem(): Modem {
	return {
		ifname: "wwan0",
		name: "First modem",
		sim_network: "00101",
		network_type: { supported: {}, active: null },
		// A modem with no status yet is not a row.
		status: {
			connection: "registered",
			network: "Test network",
			network_type: "4G",
			signal: 50,
			roaming: false,
		},
	};
}

/** The status frames a local client receives, as parsed `status` payloads. */
function localClient(): {
	frames: Record<string, unknown>[];
	close: () => void;
} {
	const frames: Record<string, unknown>[] = [];
	const client = statusClient((frame) => {
		const parsed = JSON.parse(frame) as { status?: Record<string, unknown> };
		if (parsed.status) frames.push(parsed.status);
	});
	addClient(client);
	return { frames, close: () => removeClient(client) };
}

/** Publishes the modem rows as the modem loop does, and notes that it did. */
function publishModems(): void {
	modemsPublished = true;
	broadcastModems();
}

// The snapshot builders refresh the SSH and Tailscale status in the background.
// Left alone that reads the host's services and account file, and can send a
// status frame of its own into a later case. A Wi-Fi capability set left
// cached by a sibling file would do the same with a background `iw` read once
// it is stale, so each case starts with none.
let hostProbes: Mock<(...args: never[]) => unknown>[];
let registry: RegistrySnapshot;
let inheritedModems: [number, Modem][];
let modemsPublished: boolean;
let clients: Array<() => void>;
beforeEach(() => {
	hostProbes = [
		spyOn(ssh, "getSshStatus").mockResolvedValue(undefined),
		spyOn(tailscale, "getTailscaleStatus").mockResolvedValue({ state: "off" }),
	];
	resetWifiCapabilitiesForTest();
	registry = isolateWifiRegistry();
	inheritedModems = Object.entries(getModems()).map(([id, modem]) => [
		Number(id),
		modem,
	]);
	for (const id of getModemIds()) removeModem(id);
	modemsPublished = false;
	clients = [];
});
afterEach(() => {
	for (const close of clients) close();
	restoreWifiRegistry(registry);
	settleLinkDiscoveryForTest();
	// The modems a sibling file left behind come back. A case that published
	// its own row has replaced the committed wire and radio rosters, so those
	// are made again from the restored modems; every other case leaves them as
	// it found them.
	for (const id of getModemIds()) removeModem(id);
	for (const [id, modem] of inheritedModems) setModem(id, modem);
	if (modemsPublished) broadcastModems();
	for (const probe of hostProbes) probe.mockRestore();
});

describe("the looking flags in every status snapshot", () => {
	test("a client connecting early in a boot, with both lists empty, reads both as true", async () => {
		resetLinkDiscoveryForTest({ ...EARLY, publish: () => {} });
		expect(await snapshots()).toEqual([LOOKING, LOOKING, LOOKING]);
		// The refreshes the builders start went to the stubs, not to the host.
		for (const probe of hostProbes) expect(probe).toHaveBeenCalled();
	});

	test("are explicit false on a device that is long up, never an omission", async () => {
		settleLinkDiscoveryForTest();
		expect(await snapshots()).toEqual([SETTLED, SETTLED, SETTLED]);
	});

	test("a snapshot that lists a radio and a modem row is not looking for them, however early", async () => {
		resetLinkDiscoveryForTest({ ...EARLY, publish: () => {} });
		addWifiInterface("aa:bb:cc:dd:ee:ff", radio());
		setModem(7, modem());
		expect(await snapshots()).toEqual([SETTLED, SETTLED, SETTLED]);
	});
});

describe("the frame that lists the first one", () => {
	test("the first Wi-Fi radio is followed by a frame that lowers wifi_looking", () => {
		resetLinkDiscoveryForTest(EARLY);
		expect(statusFrame()).toEqual(LOOKING);
		const client = localClient();
		clients.push(client.close);

		addWifiInterface("aa:bb:cc:dd:ee:ff", radio());
		broadcastWifiState();

		expect(client.frames.map((status) => Object.keys(status))).toEqual([
			["wifi"],
			["wifi_looking"],
		]);
		expect(client.frames[1]).toEqual({ wifi_looking: false });
		expect(statusFrame()).toEqual({
			wifi_looking: false,
			modems_looking: true,
		});

		// Once: the next Wi-Fi frame is a Wi-Fi frame only.
		broadcastWifiState();
		expect(client.frames).toHaveLength(3);
		expect(Object.keys(client.frames[2] ?? {})).toEqual(["wifi"]);
	});

	test("a second client's snapshot with the radio known sends the first client nothing ahead of the Wi-Fi frame", () => {
		resetLinkDiscoveryForTest(EARLY);
		expect(statusFrame()).toEqual(LOOKING);
		const client = localClient();
		clients.push(client.close);

		addWifiInterface("aa:bb:cc:dd:ee:ff", radio());
		// Built for another client before the Wi-Fi frame has gone out.
		expect(statusFrame()).toEqual({
			wifi_looking: false,
			modems_looking: true,
		});
		expect(client.frames).toEqual([]);

		broadcastWifiState();
		expect(client.frames.map((status) => Object.keys(status))).toEqual([
			["wifi"],
			["wifi_looking"],
		]);
	});

	test("the first modem row is followed by a frame that lowers modems_looking", () => {
		resetLinkDiscoveryForTest(EARLY);
		expect(statusFrame()).toEqual(LOOKING);
		const client = localClient();
		clients.push(client.close);

		setModem(7, modem());
		publishModems();

		const lowered = client.frames.filter(
			(status) => "modems_looking" in status,
		);
		expect(lowered).toEqual([{ modems_looking: false }]);
		const listed = client.frames.findIndex((status) => "modems" in status);
		expect(listed).toBeGreaterThanOrEqual(0);
		expect(client.frames.indexOf(lowered[0] ?? {})).toBeGreaterThan(listed);
		expect(statusFrame()).toEqual({
			wifi_looking: true,
			modems_looking: false,
		});
	});

	test("an empty Wi-Fi or modem frame lowers nothing", () => {
		resetLinkDiscoveryForTest(EARLY);
		expect(statusFrame()).toEqual(LOOKING);
		const client = localClient();
		clients.push(client.close);

		broadcastWifiState();
		publishModems();

		expect(
			client.frames.filter(
				(status) => "wifi_looking" in status || "modems_looking" in status,
			),
		).toEqual([]);
		expect(statusFrame()).toEqual(LOOKING);
	});
});
