/*
  Every Wi-Fi command, and every automated actor at the step where it acts,
  holds a Wi-Fi mutation token until its NetworkManager work has settled.

  The tokens change nothing a command does. They exist so that code which
  must not act on a radio while Wi-Fi is being changed can see that work is
  open, when the last piece ended, and whether any began since it last looked.
  A command answered before its work ends (a join, a Forget, a hotspot
  reconfiguration) keeps its token until that work ends, not until the reply.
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
import { logger } from "../helpers/logger.ts";
import type { MacAddress } from "../modules/network/network-manager.ts";
import * as networkManager from "../modules/network/network-manager.ts";
import { withDeviceLock } from "../modules/network/state/device-lock.ts";
import * as boardCapabilities from "../modules/system/board-capabilities.ts";
import {
	getWifiState,
	onWifiChange,
	setWifiState,
} from "../modules/wifi/state/wifi-state.ts";
import { setWifiJoinNmcliRunner } from "../modules/wifi/wifi.ts";
import * as modeTransition from "../modules/wifi/wifi-adapter-mode-transition.ts";
import {
	cancelWifiAdapterReconciliation,
	reconcileWifiAdapterTeardownLocked,
	registerWifiAdapterTeardownLocked,
} from "../modules/wifi/wifi-adapter-reconcile-retry.ts";
import * as wifiBinding from "../modules/wifi/wifi-binding.ts";
import * as wifiConnections from "../modules/wifi/wifi-connections.ts";
import { addWifiInterface } from "../modules/wifi/wifi-connections.ts";
import * as wifiCountry from "../modules/wifi/wifi-country.ts";
import * as hotspotActivation from "../modules/wifi/wifi-hotspot-activation.ts";
import * as hotspotActivity from "../modules/wifi/wifi-hotspot-activity.ts";
import * as hotspotConfig from "../modules/wifi/wifi-hotspot-config.ts";
import {
	registerPendingConfirmation,
	settlePending,
} from "../modules/wifi/wifi-hotspot-monitor.ts";
import type { WifiInterfaceWithHotspot } from "../modules/wifi/wifi-hotspot-types.ts";
import { stampWifiRowIncarnation } from "../modules/wifi/wifi-interface-creation.ts";
import {
	clearWifiDiscoveryRetry,
	getWifiIdToMacAddress,
} from "../modules/wifi/wifi-interfaces.ts";
import {
	resetWifiMutationTokensForTests,
	type WifiMutationSource,
	WifiMutationTokens,
	wifiMutationSnapshot,
} from "../modules/wifi/wifi-mutation-tokens.ts";
import * as diversity from "../modules/wifi/wifi-network-diversity.ts";
import * as stationSecurity from "../modules/wifi/wifi-station-security.ts";
import {
	hotspotConfigureProcedure,
	hotspotPrepareProcedure,
	hotspotStartProcedure,
	hotspotStopProcedure,
	setWifiAdapterModeProcedure,
	setWifiCountryProcedure,
	wifiConnectNewProcedure,
	wifiConnectProcedure,
	wifiDisconnectProcedure,
	wifiForgetProcedure,
} from "../rpc/procedures/wifi.procedure.ts";
import { createTurnOffWifiRoamingProcedure } from "../rpc/procedures/wifi-roaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";
import { MAC as AP_MAC, firstAp } from "./helpers/wifi-first-ap-fixture.ts";
import {
	isolateWifiRegistry,
	restoreWifiRegistry,
} from "./helpers/wifi-registry.ts";
import { wifiRequestBinding } from "./helpers/wifi-request-binding.ts";

const MAC = "dc:a6:32:5e:21:02";
const IFNAME = "wlan0";
const DEVICE_ID = "0";
const SSID = "TokenNet";
const UUID = "6c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";
const ACTIVE_PATH = "/org/freedesktop/NetworkManager/ActiveConnection/9";

function gate<T>() {
	return Promise.withResolvers<T>();
}

/** Gates a test opened; teardown releases them so no test leaves work open. */
let openGates: (() => void)[] = [];
function held<T>(value: T) {
	const g = gate<T>();
	openGates.push(() => g.resolve(value));
	return g;
}

function sources(): WifiMutationSource[] {
	return wifiMutationSnapshot().outstanding.map((token) => token.source);
}

/** Wait for `ready` on real time, failing after 2 s. */
async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!(await ready())) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const settled = () => wifiMutationSnapshot().outstanding.length === 0;

/*
  Settle on microtasks only. The first-AP fixture keeps work spinning on
  microtasks after a confirmation, so a wait on a timer would never return.
*/
async function settledSoon(): Promise<boolean> {
	for (let i = 0; i < 50 && !settled(); i++) await Promise.resolve();
	return settled();
}

/** The radio's adapter lock is free (taken and dropped at once). */
const radioFree = async () =>
	(await withDeviceLock(MAC, async () => true)).success;

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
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

function makeInterface(): WifiInterfaceWithHotspot {
	return {
		id: 0,
		ifname: IFNAME,
		conn: null,
		hw: "Test Adapter",
		available: new Map(),
		saved: { [SSID]: UUID },
		savedAll: { [SSID]: [UUID] },
		hotspot: { availableChannels: ["auto"], warnings: {} },
	};
}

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

describe("the token registry", () => {
	test("counts open work, advances on every token and stamps the last release", () => {
		let now = 1_000;
		const tokens = new WifiMutationTokens(() => now);
		expect(tokens.snapshot()).toEqual({
			outstanding: [],
			generation: 0,
			lastReleaseMs: undefined,
		});

		const connect = tokens.note("wifi-connect");
		now = 1_500;
		const country = tokens.note("wifi-country");
		expect(tokens.snapshot()).toEqual({
			outstanding: [
				{ source: "wifi-connect", sinceMs: 1_000 },
				{ source: "wifi-country", sinceMs: 1_500 },
			],
			generation: 2,
			lastReleaseMs: undefined,
		});

		now = 2_000;
		connect();
		now = 9_000;
		// A second release of the same token changes nothing.
		connect();
		expect(tokens.snapshot()).toEqual({
			outstanding: [{ source: "wifi-country", sinceMs: 1_500 }],
			generation: 2,
			lastReleaseMs: 2_000,
		});
		country();
		expect(tokens.snapshot().outstanding).toEqual([]);
		expect(tokens.snapshot().lastReleaseMs).toBe(9_000);
	});

	test("a token taken and released between two looks still advances the generation", () => {
		const tokens = new WifiMutationTokens(() => 0);
		const seen = tokens.snapshot().generation;
		tokens.note("hotspot-stop")();
		expect(tokens.snapshot().outstanding).toEqual([]);
		expect(tokens.snapshot().generation).toBeGreaterThan(seen);
	});

	test("work held until it settles, either way; no work releases at once", async () => {
		const tokens = new WifiMutationTokens(() => 0);
		const ok = gate<void>();
		const failed = gate<void>();
		tokens.until("wifi-forget", ok.promise);
		tokens.until("hotspot-configure", failed.promise);
		tokens.until("wifi-connect", undefined);
		expect(tokens.snapshot().outstanding.map((t) => t.source)).toEqual([
			"wifi-forget",
			"hotspot-configure",
		]);
		expect(tokens.snapshot().generation).toBe(3);

		ok.resolve();
		failed.reject(new Error("nmcli failed"));
		await Promise.allSettled([ok.promise, failed.promise]);
		await Promise.resolve();
		expect(tokens.snapshot().outstanding).toEqual([]);
	});
});

const PROCEDURES = await Bun.file(
	new URL("../rpc/procedures/wifi.procedure.ts", import.meta.url),
).text();

describe("every Wi-Fi command procedure takes a token at entry", () => {
	const chains = new Map(
		[
			...PROCEDURES.matchAll(
				/export const (\w+Procedure) = authedProcedure([\s\S]*?)\.handler\(/g,
			),
		].map((m) => [m[1] as string, m[2] as string]),
	);
	const mutations: Record<string, WifiMutationSource> = {
		wifiConnectProcedure: "wifi-connect",
		wifiConnectNewProcedure: "wifi-connect-new",
		wifiDisconnectProcedure: "wifi-disconnect",
		wifiForgetProcedure: "wifi-forget",
		hotspotStartProcedure: "hotspot-start",
		hotspotPrepareProcedure: "hotspot-prepare",
		hotspotStopProcedure: "hotspot-stop",
		hotspotConfigureProcedure: "hotspot-configure",
		setWifiAdapterModeProcedure: "adapter-mode",
		setWifiCountryProcedure: "wifi-country",
	};
	const readers = [
		"getWifiStatusProcedure",
		"wifiScanProcedure",
		"getWifiAdapterModesProcedure",
	];

	test("the procedure list is complete", () => {
		expect([...chains.keys()].sort()).toEqual(
			[...Object.keys(mutations), ...readers].sort(),
		);
	});

	for (const [name, expected] of Object.entries(mutations)) {
		test(`${name}: the token comes before any other middleware`, () => {
			const chain = chains.get(name) ?? "";
			const first = chain.indexOf(".use(");
			const token = `.use(wifiMutation("${expected}"))`;
			expect(first).toBeGreaterThanOrEqual(0);
			expect(chain.slice(first, first + token.length)).toBe(token);
		});
	}

	for (const name of readers) {
		test(`${name} reads only and takes no token`, () => {
			expect(chains.get(name)).not.toContain("wifiMutation(");
		});
	}
});

/** Commands that change Wi-Fi from a file of their own. */
const ROAMING = await Bun.file(
	new URL("../rpc/procedures/wifi-roaming.procedure.ts", import.meta.url),
).text();

describe("switching Wi-Fi roaming off", () => {
	beforeEach(() => resetWifiMutationTokensForTests());
	afterEach(() => resetWifiMutationTokensForTests());

	test("the token is the first middleware after the login check, the only command in the file", () => {
		expect(ROAMING.match(/\.handler\(/g)).toHaveLength(1);
		expect([...ROAMING.matchAll(/\.use\((.*)\)$/gm)].map((m) => m[1])).toEqual([
			"authMiddleware",
			'wifiMutation("roaming-off")',
		]);
	});

	for (const fails of [false, true])
		test(`holds a token from the request until the locks are off${fails ? ", also when that fails" : ""}`, async () => {
			const settings = gate<void>();
			const cleanup = gate<void>();
			const config = { wifi_roaming: { level: "steer" as "steer" | "off" } };
			const reply = call(
				createTurnOffWifiRoamingProcedure({
					settings: async () => {
						await settings.promise;
						return { getConfig: () => config, saveConfig: () => undefined };
					},
					turnOff: () => cleanup.promise,
				}),
				undefined,
				{ context: makeContext() },
			);
			await until(() => sources().length > 0);
			expect(sources()).toEqual(["roaming-off"]);
			expect(config.wifi_roaming.level).toBe("steer");

			settings.resolve();
			expect(await reply).toEqual({ success: true });
			// Answered, with the cleanup still running.
			expect(sources()).toEqual(["roaming-off"]);
			expect(wifiMutationSnapshot("roaming-off")).toEqual({
				outstanding: [],
				generation: 0,
				lastReleaseMs: undefined,
			});

			if (fails) cleanup.reject(new Error("bus"));
			else cleanup.resolve();
			await until(() => sources().length === 0);
			expect(wifiMutationSnapshot().lastReleaseMs).toBeDefined();
		});
});

describe("command procedures", () => {
	let inherited: ReturnType<typeof isolateWifiRegistry> = [];
	let idMap: [string, MacAddress][] = [];
	let state: ReturnType<typeof getWifiState> = {};

	beforeEach(() => {
		resetWifiMutationTokensForTests();
		inherited = isolateWifiRegistry();
		idMap = Object.entries(getWifiIdToMacAddress()) as [string, MacAddress][];
		state = getWifiState();
		const iface = makeInterface();
		addWifiInterface(MAC, iface);
		getWifiIdToMacAddress()[0] = MAC;
		setWifiState({ [MAC]: { ...iface, mode: "station" } });
		onWifiChange(() => {});
		spies = [];
		openGates = [];
		spy(wifiConnections, "wifiUpdateScanResult", async () => true);
		spy(wifiConnections, "wifiScheduleScanRefresh", () => {});
		spy(networkManager, "nmConnsGet", async () => []);
		spy(networkManager, "readNmDeviceActivation", async () => ({
			uuid: "",
			connected: false,
		}));
	});

	afterEach(async () => {
		try {
			for (const release of openGates) release();
			await until(radioFree);
			await until(settled);
		} finally {
			for (const s of spies) s.mockRestore();
			setWifiJoinNmcliRunner(null);
			const ids = getWifiIdToMacAddress();
			for (const id of Object.keys(ids)) delete ids[Number(id)];
			for (const [id, mac] of idMap) ids[Number(id)] = mac;
			setWifiState(state);
			restoreWifiRegistry(inherited);
			resetWifiMutationTokensForTests();
		}
	});

	test("guard G24: a command that arrives after a decision is visible before it answers", async () => {
		// What a coordinator saw when it decided (its O0).
		const decided = wifiMutationSnapshot();
		spy(boardCapabilities, "hasCapability", async () => true);
		const applied = held({ success: true, applied: "DE" } as const);
		spy(wifiCountry, "setWifiCountry", () => applied.promise);

		const reply = call(
			setWifiCountryProcedure,
			{ country: "DE" },
			{ context: makeContext() },
		);
		// At its send step (O3), while the command is still running, it sees a
		// newer generation and open work.
		await until(() => wifiMutationSnapshot().generation > decided.generation);
		expect(sources()).toEqual(["wifi-country"]);

		applied.resolve({ success: true, applied: "DE" });
		await reply;
	});

	test("guard G24: a request is visible while its admission is still running", async () => {
		const decided = wifiMutationSnapshot();
		const admitted = held({ success: false, error: "DEVICE_BUSY" } as const);
		const bind = spy(wifiBinding, "resolveWifiBinding", () => admitted.promise);

		const reply = call(
			hotspotStartProcedure,
			{ device: DEVICE_ID },
			{ context: makeContext() },
		);
		await until(() => bind.mock.calls.length > 0);
		expect(wifiMutationSnapshot().generation).toBeGreaterThan(
			decided.generation,
		);
		expect(sources()).toEqual(["hotspot-start"]);

		admitted.resolve({ success: false, error: "DEVICE_BUSY" });
		expect((await reply).success).toBe(false);
		expect(settled()).toBe(true);
	});

	test("guard G24: a Connect answered at once is still open when a coordinator looks", async () => {
		const decided = wifiMutationSnapshot();
		const up = held(true);
		spy(networkManager, "nmConnect", () => up.promise);

		await call(
			wifiConnectProcedure,
			{ uuid: UUID },
			{ context: makeContext() },
		);

		const now = wifiMutationSnapshot();
		expect(now.generation).toBeGreaterThan(decided.generation);
		expect(now.outstanding.map((t) => t.source)).toContain("wifi-connect");
	});

	test("a saved Connect keeps its token after the reply, until the choice is recorded", async () => {
		const up = held(true);
		const refreshed = held(true);
		spy(networkManager, "nmConnect", () => up.promise);
		// The scan refresh before the terminal frame runs after the lock.
		spy(wifiConnections, "wifiUpdateScanResult", () => refreshed.promise);

		const reply = await call(
			wifiConnectProcedure,
			{ uuid: UUID },
			{ context: makeContext() },
		);
		expect(reply).toEqual({ success: true });
		expect(sources()).toContain("wifi-connect");

		up.resolve(true);
		await until(radioFree);
		// The radio is free, but the operator's choice is not recorded yet.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(sources()).toContain("wifi-connect");

		refreshed.resolve(true);
		await until(settled);
		expect(wifiMutationSnapshot().lastReleaseMs).toBeDefined();
	});

	test("a saved Connect on a tracked radio holds its token until the choice is written", async () => {
		const written = held(undefined);
		let recording = false;
		spy(networkManager, "nmConnect", async () => true);
		spy(diversity, "beginWifiOperatorChoice", () => ({
			release: () => {},
			record: () => {
				recording = true;
				return written.promise;
			},
		}));

		await call(
			wifiConnectProcedure,
			{ uuid: UUID },
			{ context: makeContext() },
		);
		await until(() => recording);
		await until(radioFree);
		// The lock is gone and the frame may be out; the priority write is not.
		expect(sources()).toEqual(["wifi-connect"]);

		written.resolve(undefined);
		await until(settled);
	});

	test("a verified open join holds its token until its choice is written", async () => {
		const row = wifiConnections.getWifiInterfacesByMacAddress()[MAC];
		if (!row) throw new Error("missing fixture row");
		stampWifiRowIncarnation(row);
		const JOINED = "8091a2b3-c4d5-4e6f-8071-8293a4b5c6d7";
		const BSSID = "02:00:00:00:0a:01";
		spy(stationSecurity, "planOpenWifiJoin", async () => ({
			mode: "open",
			addArgs: ["connection", "add", "type", "wifi", "ifname", IFNAME],
			ifname: IFNAME,
			bssid: BSSID,
		}));
		setWifiJoinNmcliRunner(async (args) =>
			args.includes("add")
				? {
						stdout: `Connection 'OpenNet' (${JOINED}) successfully added.`,
						stderr: "",
						exitCode: 0,
					}
				: {
						stdout:
							"Connection successfully activated (D-Bus active path: /org/freedesktop/NetworkManager/ActiveConnection/11)",
						stderr: "",
						exitCode: 0,
					},
		);
		spy(networkManager, "nmConnGetFields", async () => undefined);
		spy(networkManager, "nmConnSetWifiMacAddress", async () => true);
		const written = held(undefined);
		let recorded: string | undefined;
		spy(diversity, "beginWifiOperatorChoice", () => ({
			release: () => {},
			record: (uuid: string) => {
				recorded = uuid;
				return written.promise;
			},
		}));

		const reply = await call(
			wifiConnectNewProcedure,
			{
				device: DEVICE_ID,
				ssid: "OpenNet",
				password: "",
				security: "",
				bssid: BSSID,
			},
			{ context: makeContext() },
		);
		expect(reply).toEqual({ success: true });
		await until(() => recorded !== undefined);
		expect(recorded).toBe(JOINED);
		await until(radioFree);
		expect(sources()).toEqual(["wifi-connect-new"]);

		written.resolve(undefined);
		await until(settled);
	});

	test("a password join keeps its token after the reply, until nmcli has answered", async () => {
		const joined = held(undefined);
		setWifiJoinNmcliRunner(async () => {
			await joined.promise;
			return { stdout: "", stderr: "Error: no network", exitCode: 10 };
		});
		spy(networkManager, "nmConnGetFields", async () => undefined);

		const reply = await call(
			wifiConnectNewProcedure,
			{ device: DEVICE_ID, ssid: "OtherNet", password: "supersecret" },
			{ context: makeContext() },
		);
		expect(reply).toEqual({ success: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(sources()).toContain("wifi-connect-new");

		joined.resolve(undefined);
		await until(settled);
	});

	test("Forget keeps its token after the reply, until the profiles are deleted", async () => {
		const deleted = held(true);
		spy(networkManager, "nmConnGetFields", async () => undefined);
		spy(networkManager, "nmConnDelete", () => deleted.promise);

		const reply = await call(
			wifiForgetProcedure,
			{ uuid: UUID },
			{ context: makeContext() },
		);
		expect(reply).toEqual({ success: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(sources()).toEqual(["wifi-forget"]);

		deleted.resolve(true);
		await until(settled);
	});

	test("Disconnect holds its token while NetworkManager takes the link down", async () => {
		const row = wifiConnections.getWifiInterfacesByMacAddress()[MAC];
		if (!row) throw new Error("missing fixture row");
		row.conn = UUID;
		const down = held(true);
		spy(hotspotActivity, "observeHotspotActivation", async () => ({
			path: ACTIVE_PATH,
			runId: "bus/:1.9",
			ifname: IFNAME,
			connected: true,
		}));
		spy(hotspotActivity, "nmDisconnectActivation", () => down.promise);

		const reply = call(
			wifiDisconnectProcedure,
			{ uuid: UUID },
			{ context: makeContext() },
		);
		await until(() => sources().includes("wifi-disconnect"));

		down.resolve(true);
		expect(await reply).toEqual({ success: true });
		expect(settled()).toBe(true);
	});

	test("hotspot Stop holds its token while the transaction runs", async () => {
		const stopped = held({ success: true } as const);
		spy(hotspotConfig, "wifiHotspotStop", () => stopped.promise);

		const reply = call(
			hotspotStopProcedure,
			{ device: DEVICE_ID },
			{ context: makeContext() },
		);
		await until(() => sources().includes("hotspot-stop"));

		stopped.resolve({ success: true });
		expect(await reply).toEqual({ success: true });
		expect(settled()).toBe(true);
	});

	test("a request refused at admission was still counted: the token comes first", async () => {
		const before = wifiMutationSnapshot().generation;
		const reply = await call(
			hotspotStartProcedure,
			{ device: "7" },
			{ context: makeContext() },
		);
		expect(reply.success).toBe(false);
		expect(wifiMutationSnapshot().generation).toBe(before + 1);
		expect(settled()).toBe(true);
	});

	test("a hotspot reconfiguration keeps its token after the reply, until its transaction ends", async () => {
		const configured = held(undefined);
		spy(hotspotConfig, "wifiHotspotConfig", () => configured.promise);
		const row = wifiConnections.getWifiInterfacesByMacAddress()[MAC];
		if (!row) throw new Error("missing fixture row");
		const binding = await wifiRequestBinding(MAC, row);
		try {
			const reply = await call(
				hotspotConfigureProcedure,
				{
					device: DEVICE_ID,
					name: "TOKEN_TEST",
					password: "supersecret",
					channel: "auto",
					incarnation: binding.incarnation,
				},
				{ context: makeContext() },
			);
			expect(reply.success).toBe(true);
			expect(sources()).toEqual(["hotspot-configure"]);

			configured.resolve(undefined);
			await until(settled);
		} finally {
			await binding.restore();
		}
	});

	test("a successful hotspot start holds its token while the transaction runs", async () => {
		const started = held({ success: true } as const);
		const start = spy(
			hotspotActivation,
			"wifiHotspotStart",
			() => started.promise,
		);
		const row = wifiConnections.getWifiInterfacesByMacAddress()[MAC];
		if (!row) throw new Error("missing fixture row");
		const binding = await wifiRequestBinding(MAC, row);
		try {
			const reply = call(
				hotspotStartProcedure,
				{ device: DEVICE_ID, incarnation: binding.incarnation },
				{ context: makeContext() },
			);
			await until(() => start.mock.calls.length > 0);
			expect(sources()).toEqual(["hotspot-start"]);

			started.resolve({ success: true });
			expect(await reply).toEqual({ success: true, accepted: true });
			expect(settled()).toBe(true);
		} finally {
			await binding.restore();
		}
	});

	test("hotspot Prepare holds its token while the credentials are prepared", async () => {
		const prepared = held({
			success: true,
			name: "TOKEN_AP",
			password: "supersecret",
		} as const);
		const prepare = spy(
			hotspotActivation,
			"wifiHotspotPrepare",
			() => prepared.promise,
		);
		const row = wifiConnections.getWifiInterfacesByMacAddress()[MAC];
		if (!row) throw new Error("missing fixture row");
		const binding = await wifiRequestBinding(MAC, row);
		try {
			const reply = call(
				hotspotPrepareProcedure,
				{ device: DEVICE_ID, incarnation: binding.incarnation },
				{ context: makeContext() },
			);
			await until(() => prepare.mock.calls.length > 0);
			expect(sources()).toEqual(["hotspot-prepare"]);

			prepared.resolve({
				success: true,
				name: "TOKEN_AP",
				password: "supersecret",
			});
			expect((await reply).success).toBe(true);
			expect(settled()).toBe(true);
		} finally {
			await binding.restore();
		}
	});

	test("an adapter mode change holds its token while the transition runs", async () => {
		const switched = held({ success: true, applied: "station" } as const);
		const transition = spy(
			modeTransition,
			"setWifiAdapterMode",
			() => switched.promise,
		);

		const reply = call(
			setWifiAdapterModeProcedure,
			{ device: DEVICE_ID, mode: "station" },
			{ context: makeContext() },
		);
		await until(() => transition.mock.calls.length > 0);
		expect(sources()).toEqual(["adapter-mode"]);

		switched.resolve({ success: true, applied: "station" });
		expect(await reply).toEqual({ success: true, applied: "station" });
		expect(settled()).toBe(true);
	});

	test("a country change holds its token while the regulatory domain is applied", async () => {
		spy(boardCapabilities, "hasCapability", async () => true);
		const applied = held({ success: true, applied: "DE" } as const);
		spy(wifiCountry, "setWifiCountry", () => applied.promise);

		const reply = call(
			setWifiCountryProcedure,
			{ country: "DE" },
			{ context: makeContext() },
		);
		await until(() => sources().includes("wifi-country"));

		applied.resolve({ success: true, applied: "DE" });
		expect(await reply).toEqual({ success: true, applied: "DE" });
		expect(settled()).toBe(true);
	});
});

describe("automated actors", () => {
	beforeEach(() => resetWifiMutationTokensForTests());
	afterEach(() => resetWifiMutationTokensForTests());

	test("a start's profile cleanup after the reply keeps a token until it ends", async () => {
		const f = await firstAp();
		const pruned = Promise.withResolvers<void>();
		let pruning = false;
		f.deps.pruneHotspotConns = () => {
			pruning = true;
			return pruned.promise;
		};
		f.deps.publishOutcome = () => {};
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(pruning).toBe(true);
			expect(sources()).toContain("hotspot-start");
			pruned.resolve();
			if (f.row.hotspot.transition) settlePending(f.row.ifname, true);
			expect(await settledSoon()).toBe(true);
		} finally {
			pruned.resolve();
			await f.restore();
		}
	});

	test("a pending hotspot teardown holds a token until it has finished", async () => {
		const owner = "dc:a6:32:5e:21:0a";
		const torndown = gate<{ complete: boolean; stopped: boolean }>();
		// Registering an obligation reports it as pending cleanup.
		const reported = spyOn(logger, "error").mockImplementation(() => {});
		registerWifiAdapterTeardownLocked(owner, () => torndown.promise);
		reported.mockRestore();

		const pass = reconcileWifiAdapterTeardownLocked(owner);
		try {
			expect(sources()).toEqual(["hotspot-reconcile"]);
			torndown.resolve({ complete: true, stopped: true });
			expect(await pass).toEqual({ complete: true, stopped: true });
			expect(settled()).toBe(true);
		} finally {
			// A completed teardown clears its retry; drain it even on failure.
			torndown.resolve({ complete: true, stopped: true });
			await pass.catch(() => undefined);
			cancelWifiAdapterReconciliation();
			clearWifiDiscoveryRetry();
		}
	});

	test("a reconcile pass with no pending teardown takes no token", async () => {
		const before = wifiMutationSnapshot().generation;
		expect(
			await reconcileWifiAdapterTeardownLocked("dc:a6:32:5e:21:0b"),
		).toEqual({ complete: true, stopped: true });
		expect(wifiMutationSnapshot().generation).toBe(before);
	});

	test.each(["confirmed", "given up"] as const)(
		"a hotspot start awaiting confirmation holds a token until it is %s",
		async (outcome) => {
			const f = await firstAp();
			f.deps.pollHotspotActive = undefined;
			f.deps.publishOutcome = () => {};
			f.faults.confirmationPending = true;
			try {
				expect(await f.start()).toEqual({ success: true });
				// The transaction has returned; NetworkManager's AP is not confirmed.
				expect(sources()).toEqual(["hotspot-activation"]);

				if (outcome === "confirmed") settlePending(f.row.ifname, true);
				else await settlePending(f.row.ifname, false);
				expect(await settledSoon()).toBe(true);
			} finally {
				await f.restore();
			}
		},
	);

	test("a confirmation that throws still gives up its token", async () => {
		const f = await firstAp();
		f.deps.pollHotspotActive = undefined;
		f.deps.publishOutcome = () => {};
		f.faults.confirmationPending = true;
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(sources()).toEqual(["hotspot-activation"]);
			f.deps.credentials = {
				...f.deps.credentials,
				clearCreation: () => {
					throw new Error("credential store failed");
				},
			};
			expect(() => settlePending(f.row.ifname, true)).toThrow(
				"credential store failed",
			);
			expect(settled()).toBe(true);
		} finally {
			await f.restore();
		}
	});

	test("a pending confirmation superseded by a new start gives up its token", async () => {
		const f = await firstAp();
		f.deps.pollHotspotActive = undefined;
		f.deps.publishOutcome = () => {};
		f.faults.confirmationPending = true;
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(sources()).toEqual(["hotspot-activation"]);
			const first = wifiMutationSnapshot().generation;
			await f.start();
			// The second start ran its own transaction and left at most its own
			// confirmation open; the superseded one holds nothing.
			expect(wifiMutationSnapshot().generation).toBeGreaterThan(first);
			expect(sources().length).toBeLessThanOrEqual(1);
			await settlePending(f.row.ifname, false);
			expect(await settledSoon()).toBe(true);
		} finally {
			await f.restore();
		}
	});

	test("a pending confirmation replaced by a newer one gives up its token", async () => {
		const f = await firstAp();
		f.deps.pollHotspotActive = undefined;
		f.deps.publishOutcome = () => {};
		f.faults.confirmationPending = true;
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(sources()).toEqual(["hotspot-activation"]);
			const before = wifiMutationSnapshot().generation;
			f.row.hotspot.conn = "next-ap";
			registerPendingConfirmation(
				{ macAddress: AP_MAC, uuid: "next-ap", ifname: f.row.ifname },
				f.row,
				f.deps,
			);
			// The older entry can never settle itself now: only the newer holds.
			expect(wifiMutationSnapshot().generation).toBe(before + 1);
			expect(sources()).toEqual(["hotspot-activation"]);
			await settlePending(f.row.ifname, false);
			expect(await settledSoon()).toBe(true);
		} finally {
			await f.restore();
		}
	});
});
