/*
  Regression lock for per-adapter hotspot identity.

  A test device accumulated SIX NetworkManager AP profiles (`Hotspot`,
  `Hotspot-1` … `Hotspot-5`), each with a DIFFERENT SSID and password, because
  every hotspot start took the "no hotspot connection yet" branch and generated a
  fresh pair. Two independent causes, both reproduced below:

    1. Adapters were keyed on the OPERATIONAL MAC address, which NetworkManager
       randomizes while scanning. A backend restart (or a scan) re-keyed the
       registry, so the adopted profile was lost and a new one was minted; the
       SSID was also derived from whatever randomized value happened to be live.
    2. `802-11-wireless.mac-address` was pinned to that same randomized value.
       NetworkManager matches that property against the adapter's PERMANENT
       address, so the profile could never be activated again — the board's
       journal recorded `result="fail" reason="… device MAC address does not
       match the profile"` on every start.
*/

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as runner from "../helpers/run.ts";
import * as nmSecrets from "../modules/network/network-manager-secret.ts";
import {
	getHotspotCredentials,
	hotspotCredentialsStore,
	initHotspotCredentials,
	PREVIOUS_CONNS_LIMIT,
	rememberHotspotCredentials,
	rememberHotspotCredentialsChecked,
	resetHotspotCredentialsForTest,
} from "../modules/wifi/hotspot-credentials.ts";
import {
	onWifiChange,
	setWifiState,
} from "../modules/wifi/state/wifi-state.ts";
import {
	addWifiInterface,
	removeWifiInterface,
} from "../modules/wifi/wifi-connections.ts";
import {
	prepareHotspotForInterface,
	startHotspotForInterface,
} from "../modules/wifi/wifi-hotspot-activation.ts";
import { autoSelectionForProfile } from "../modules/wifi/wifi-hotspot-auto-channel.ts";
import {
	findHotspotConnForAdapter,
	type HotspotProfileDeps,
	handleHotspotConn,
	pruneDuplicateHotspotConns,
	shouldAdoptHotspotConn,
} from "../modules/wifi/wifi-hotspot-discovery.ts";
import { settlePending } from "../modules/wifi/wifi-hotspot-monitor.ts";
import type {
	HotspotActivationDeps,
	WifiInterfaceWithHotspot,
} from "../modules/wifi/wifi-hotspot-types.ts";
import {
	normalizeMacAddress,
	resolveWifiPermanentMac,
	setPermanentMacReaderForTest,
} from "../modules/wifi/wifi-permanent-mac.ts";
import { nmcliFieldOutput } from "./helpers/nmcli-field-output.ts";
import {
	MAC as FIRST_AP_MAC,
	firstAp,
} from "./helpers/wifi-first-ap-fixture.ts";

/** The reference board's real permanent address (D-Bus `PermHwAddress`). */
const PERM_MAC = "58:02:05:e1:79:1c";
/** One of the scan-time randomized addresses observed on that same board. */
const RANDOM_MAC = "26:c3:93:b6:9c:a7";
const SECOND_PERM_MAC = "dc:a6:32:aa:bb:cc";
const PASSWORD_PROOF_MACS = [
	PERM_MAC,
	SECOND_PERM_MAC,
	"dc:a6:32:11:22:33",
	"58:02:05:ff:ee:dd",
	"02:00:00:00:00:01",
] as const;
const fixtureIfnames = new Set<string>();

function makeHotspotIface(
	over: { ifname?: string; hotspotConn?: string } = {},
): WifiInterfaceWithHotspot {
	const ifname = over.ifname ?? "wlan0";
	fixtureIfnames.add(ifname);
	return {
		id: 0,
		ifname,
		conn: null,
		hw: "Realtek RTL8852BE",
		available: new Map(),
		saved: {},
		savedAll: {},
		hotspot: {
			...(over.hotspotConn ? { conn: over.hotspotConn } : {}),
			availableChannels: ["auto"],
			warnings: {},
		},
	};
}

type Recorder = {
	deps: HotspotActivationDeps;
	created: Array<{ ssid: string; password: string }>;
	activated: string[];
	setFields: Array<[string, Record<string, string>]>;
	pruned: Array<[string, string]>;
	store: Map<string, { ssid: string; password: string; conn?: string }>;
};

function makeRecorder(over: Partial<HotspotActivationDeps> = {}): Recorder {
	const created: Recorder["created"] = [];
	const activated: string[] = [];
	const setFields: Recorder["setFields"] = [];
	const pruned: Recorder["pruned"] = [];
	const store: Recorder["store"] = new Map();

	let generated = 0;
	const deps: HotspotActivationDeps = {
		readProfileInstance: async () => undefined,
		releaseConcurrentInterface: async () => true,
		nmConnect: async (uuid) => {
			activated.push(uuid);
			return true;
		},
		nmConnSetFields: async (uuid, fields) => {
			setFields.push([uuid, fields]);
			return true;
		},
		nmApConnAdd: async (_device, { name: ssid, password }) => {
			created.push({ ssid, password });
			generated += 1;
			return `generated-uuid-${generated}`;
		},
		nmConnDelete: async () => true,
		nmDisconnect: async () => true,
		wifiUpdateSavedConns: async () => {},
		broadcastState: () => {},
		setDupIpSuppression: () => {},
		credentials: {
			get: (mac) => store.get(mac),
			remember: (mac, creds) => {
				store.set(mac, { ...creds });
			},
			rememberChecked: (mac, creds) => {
				store.set(mac, { ...creds });
				return true;
			},
		},
		findHotspotConn: async () => undefined,
		pruneHotspotConns: async (mac, keep) => {
			pruned.push([mac, keep]);
		},
		...over,
	};
	const profilePasswords = new Map<string, string>();
	const findProfile = deps.findHotspotConn;
	deps.findHotspotConn = async (...args) => {
		const profile = await findProfile(...args);
		if (profile) profilePasswords.set(profile.uuid, profile.password);
		return profile;
	};
	spyOn(nmSecrets, "readVerifiedNmWifiSecret").mockImplementation(
		async (uuid) => profilePasswords.get(uuid),
	);

	return { deps, created, activated, setFields, pruned, store };
}

beforeEach(() => {
	setWifiState({});
	onWifiChange(() => {});
	resetHotspotCredentialsForTest();
});

afterEach(async () => {
	for (const ifname of fixtureIfnames) await settlePending(ifname, false);
	fixtureIfnames.clear();
	setPermanentMacReaderForTest(null);
	resetHotspotCredentialsForTest();
});

// ─── 1. adapter identity is the PERMANENT address ────────────────────────────

describe("permanent MAC resolution", () => {
	test("prefers the kernel permanent address over the current one", async () => {
		setPermanentMacReaderForTest(async () => `${PERM_MAC.toUpperCase()}\n`);

		expect(await resolveWifiPermanentMac("wlan0", RANDOM_MAC)).toBe(PERM_MAC);
	});

	test("a randomized address never re-keys the adapter across polls", async () => {
		setPermanentMacReaderForTest(async () => PERM_MAC);

		const first = await resolveWifiPermanentMac("wlan0", PERM_MAC);
		const duringScan = await resolveWifiPermanentMac("wlan0", RANDOM_MAC);

		expect(duringScan).toBe(first);
	});

	test("a failed sysfs read cannot reuse an ifname-only identity", async () => {
		setPermanentMacReaderForTest(async () => PERM_MAC);
		await resolveWifiPermanentMac("wlan0", PERM_MAC);

		setPermanentMacReaderForTest(async () => undefined);
		expect(await resolveWifiPermanentMac("wlan0", RANDOM_MAC)).toBeUndefined();
	});

	test("a renamed interface cannot reuse an operational-address identity", async () => {
		setPermanentMacReaderForTest(async (ifname) =>
			ifname === "wlan0" ? PERM_MAC : undefined,
		);
		await resolveWifiPermanentMac("wlan0", RANDOM_MAC);

		expect(await resolveWifiPermanentMac("wlp1s0", RANDOM_MAC)).toBeUndefined();
	});

	test("an unreadable permanent address cannot fall back to the operational address", async () => {
		setPermanentMacReaderForTest(async () => undefined);

		expect(await resolveWifiPermanentMac("wlan0", RANDOM_MAC)).toBeUndefined();
	});

	test("rejects malformed and all-zero addresses", () => {
		expect(normalizeMacAddress("00:00:00:00:00:00")).toBeUndefined();
		expect(normalizeMacAddress("not-a-mac")).toBeUndefined();
		expect(normalizeMacAddress(" 58:02:05:E1:79:1C\n")).toBe(PERM_MAC);
	});
});

// ─── 2. a restart reuses the identity instead of minting a new one ───────────

describe("hotspot start — identity reuse", () => {
	test("first-ever start generates from the permanent MAC and persists it", async () => {
		const rec = makeRecorder();
		const iface = makeHotspotIface();

		const result = await startHotspotForInterface(PERM_MAC, iface, rec.deps);

		expect(result.success).toBe(true);
		expect(rec.created).toHaveLength(1);
		// SSID suffix is the PERMANENT address's last two octets, never a scan value.
		expect(rec.created[0]?.ssid).toBe("CERALIVE_791c");
		expect(rec.store.get(PERM_MAC)?.ssid).toBe("CERALIVE_791c");
		expect(rec.store.get(PERM_MAC)?.password).toBe(rec.created[0]?.password);
	});

	test("a backend restart reuses the SAME ssid/password and creates NO new profile", async () => {
		const first = makeRecorder();
		await startHotspotForInterface(PERM_MAC, makeHotspotIface(), first.deps);

		const persisted = first.store.get(PERM_MAC);
		expect(persisted).toBeDefined();

		// Simulate the restart: fresh in-memory interface (no hotspot.conn), the
		// durable store survives, and NetworkManager still holds the profile.
		const second = makeRecorder({
			findHotspotConn: async (mac, stored) => {
				expect(mac).toBe(PERM_MAC);
				expect(stored?.ssid).toBe(persisted?.ssid);
				return {
					uuid: "generated-uuid-1",
					ssid: stored?.ssid ?? "",
					password: stored?.password ?? "",
					channel: "auto",
				};
			},
		});
		second.store.set(PERM_MAC, {
			...(persisted as { ssid: string; password: string }),
		});

		const restarted = makeHotspotIface();
		const result = await startHotspotForInterface(
			PERM_MAC,
			restarted,
			second.deps,
		);

		expect(result.success).toBe(true);
		// The decisive assertion: NO new NetworkManager profile was created.
		expect(second.created).toHaveLength(0);
		expect(second.activated).toEqual(["generated-uuid-1"]);
		expect(restarted.hotspot.name).toBe(persisted?.ssid);
		expect(restarted.hotspot.password).toBe(persisted?.password);
	});

	test("an externally deleted profile is recreated with the SAME credentials", async () => {
		const rec = makeRecorder();
		rec.store.set(PERM_MAC, {
			ssid: "CERALIVE_791c",
			password: "persisted-secret",
			conn: "deleted-uuid",
		});

		const result = await startHotspotForInterface(
			PERM_MAC,
			makeHotspotIface(),
			rec.deps,
		);

		expect(result.success).toBe(true);
		expect(rec.created).toEqual([
			{ ssid: "CERALIVE_791c", password: "persisted-secret" },
		]);
	});

	test("the profile is pinned to the permanent MAC, and repaired BEFORE activation", async () => {
		const order: string[] = [];
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "orphan-uuid",
				ssid: "CERALIVE_9ca7",
				password: "old-secret",
				channel: "auto",
			}),
			nmConnSetFields: async (uuid, fields) => {
				const mac = fields["802-11-wireless.mac-address"];
				order.push(mac ? `bind:${uuid}:${mac}` : `autoconnect:${uuid}`);
				return true;
			},
			nmConnect: async (uuid) => {
				order.push(`up:${uuid}`);
				return true;
			},
		});

		rec.store.set(PERM_MAC, {
			conn: "orphan-uuid",
			ssid: "CERALIVE_9ca7",
			password: "old-secret",
		});
		await startHotspotForInterface(PERM_MAC, makeHotspotIface(), rec.deps);

		// NetworkManager matches mac-address against the PERMANENT address, so the
		// repair has to land before the activation it would otherwise reject —
		// while autoconnect must wait until the hotspot is proven to come up, or
		// NetworkManager races its own auto-activation against the explicit up.
		expect(order).toEqual([
			`bind:orphan-uuid:${PERM_MAC}`,
			"up:orphan-uuid",
			"autoconnect:orphan-uuid",
		]);
	});

	test("a saved Auto profile comes up on the scanned 2.4 GHz channel and returns to Auto", async () => {
		const order: string[] = [];
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "auto-uuid",
				ssid: "CERALIVE_9ca7",
				password: "old-secret",
				channel: "auto",
			}),
			readChannelScan: async () => [
				{ chan: 1, signal: 90 },
				{ chan: 6, signal: 85 },
			],
			nmConnSetFields: async (uuid, fields) => {
				const band = fields["802-11-wireless.band"];
				if (band !== undefined)
					order.push(
						`channel:${uuid}:${band}/${fields["802-11-wireless.channel"]}`,
					);
				return true;
			},
			nmConnect: async (uuid) => {
				order.push(`up:${uuid}`);
				return true;
			},
		});
		rec.store.set(PERM_MAC, {
			conn: "auto-uuid",
			ssid: "CERALIVE_9ca7",
			password: "old-secret",
		});
		const iface = makeHotspotIface();
		iface.hotspot.derivedChannels = [1, 6, 11].map((channel) => ({
			channel,
			freqMhz: 2407 + channel * 5,
			band: "bg" as const,
		}));
		iface.hotspot.availableChannels = [
			"auto",
			"auto_24",
			"ch_1",
			"ch_6",
			"ch_11",
		];
		await startHotspotForInterface(PERM_MAC, iface, rec.deps);

		expect(order).toEqual([
			"channel:auto-uuid:bg/11",
			"up:auto-uuid",
			"channel:auto-uuid:/",
		]);
		expect(iface.hotspot.channel).toBe("auto");
		expect(rec.store.get(PERM_MAC)).toMatchObject({ channel: "auto" });
	});

	describe("a saved Auto profile on the real store", () => {
		const AUTO_SSID = "CERALIVE_9ca7";
		const AUTO_PSK = "auto-secret-1";
		const derived24 = [1, 6, 11].map((channel) => ({
			channel,
			freqMhz: 2407 + channel * 5,
			band: "bg" as const,
		}));

		/** A start against `auto-uuid` whose writes and Up follow `over`. */
		function autoStart(
			over: {
				up?: boolean;
				restore?: boolean;
				bind?: boolean;
				scan?: { chan: number; signal: number }[];
				onRefresh?: (iface: WifiInterfaceWithHotspot) => void;
				onScan?: (iface: WifiInterfaceWithHotspot) => void;
				/** Runs inside the binding write, before it answers. */
				onBind?: () => void;
			} = {},
		) {
			const order: string[] = [];
			const iface = makeHotspotIface();
			iface.hotspot.channel = "auto";
			iface.hotspot.derivedChannels = derived24;
			iface.hotspot.availableChannels = [
				"auto",
				"auto_24",
				"ch_1",
				"ch_6",
				"ch_11",
			];
			rememberHotspotCredentials(PERM_MAC, {
				conn: "auto-uuid",
				ssid: AUTO_SSID,
				password: AUTO_PSK,
				channel: "auto",
			});
			const rec = makeRecorder({
				credentials: hotspotCredentialsStore,
				findHotspotConn: async () => ({
					uuid: "auto-uuid",
					ssid: AUTO_SSID,
					password: AUTO_PSK,
					channel: "auto",
				}),
				wifiUpdateSavedConns: async () => over.onRefresh?.(iface),
				readChannelScan: async () => {
					order.push("scan");
					over.onScan?.(iface);
					return (
						over.scan ?? [
							{ chan: 1, signal: 90 },
							{ chan: 6, signal: 85 },
						]
					);
				},
				nmConnSetFields: async (uuid, fields) => {
					const band = fields["802-11-wireless.band"];
					if (band === undefined) return true;
					order.push(
						`channel:${uuid}:${band}/${fields["802-11-wireless.channel"]}`,
					);
					if (band !== "") over.onBind?.();
					return band === "" ? over.restore !== false : over.bind !== false;
				},
				nmConnect: async (uuid) => {
					order.push(`up:${uuid}`);
					return over.up !== false;
				},
			});
			return { order, iface, rec };
		}

		/** Discovery reading `auto-uuid` back from NetworkManager as `band`/`channel`. */
		async function rediscover(band: string, channel: string) {
			const read = spyOn(runner, "run").mockImplementation(
				async (_bin, args) => {
					const fields: Record<string, string> = {
						"connection.autoconnect-priority": "999",
						"802-11-wireless.ssid": AUTO_SSID,
						"802-11-wireless-security.psk": AUTO_PSK,
						"802-11-wireless.band": band,
						"802-11-wireless.channel": channel,
						"802-11-wireless.hidden": "no",
						"802-11-wireless-security.key-mgmt": "wpa-psk",
						"802-11-wireless-security.pairwise": "ccmp",
						"802-11-wireless-security.group": "ccmp",
						"802-11-wireless-security.proto": "rsn",
						"802-11-wireless-security.pmf": "1",
						"connection.interface-name": "",
						"802-11-wireless.mac-address": PERM_MAC,
						"connection.id": "Hotspot",
						"802-11-wireless.mode": "ap",
					};
					return nmcliFieldOutput(args, (field) => fields[field] ?? "");
				},
			);
			try {
				await handleHotspotConn(PERM_MAC, "auto-uuid", { active: true });
			} finally {
				read.mockRestore();
			}
		}

		test("a failed Up puts the profile back on Auto before the start answers", async () => {
			const { order, iface, rec } = autoStart({ up: false });
			addWifiInterface(PERM_MAC, iface);
			expect(
				(await startHotspotForInterface(PERM_MAC, iface, rec.deps)).success,
			).toBe(false);
			expect(order.filter((o) => o.startsWith("channel:"))).toEqual([
				"channel:auto-uuid:bg/11",
				"channel:auto-uuid:/",
			]);
			expect(getHotspotCredentials(PERM_MAC)?.autoChannel).toBeUndefined();
		});

		test("a failed Up whose restore also fails keeps Auto through rediscovery", async () => {
			const { iface, rec } = autoStart({ up: false, restore: false });
			addWifiInterface(PERM_MAC, iface);
			await startHotspotForInterface(PERM_MAC, iface, rec.deps);
			expect(getHotspotCredentials(PERM_MAC)?.autoChannel).toEqual({
				conn: "auto-uuid",
				channel: "11",
			});
			await rediscover("bg", "11");
			expect(iface.hotspot.channel).toBe("auto");
			expect(getHotspotCredentials(PERM_MAC)?.channel).toBe("auto");
		});

		describe("a later start whose binding write is refused", () => {
			/** Leaves `auto-uuid` on 11 with its marker, then starts again toward 6. */
			async function retry(restore: boolean, onBind?: () => void) {
				const first = autoStart({ up: false, restore: false });
				addWifiInterface(PERM_MAC, first.iface);
				await startHotspotForInterface(PERM_MAC, first.iface, first.rec.deps);
				const again = autoStart({
					bind: false,
					restore,
					onBind,
					scan: [
						{ chan: 1, signal: 90 },
						{ chan: 11, signal: 85 },
					],
				});
				addWifiInterface(PERM_MAC, again.iface);
				expect(
					(
						await startHotspotForInterface(
							PERM_MAC,
							again.iface,
							again.rec.deps,
						)
					).success,
				).toBe(false);
				return again;
			}

			test("keeps the earlier marker, so rediscovery still keeps Auto", async () => {
				const { iface } = await retry(false);
				expect(getHotspotCredentials(PERM_MAC)?.autoChannel).toEqual({
					conn: "auto-uuid",
					channel: "11",
				});
				await rediscover("bg", "11");
				expect(iface.hotspot.channel).toBe("auto");
			});

			test("a crash during that write still keeps Auto on the next discovery", async () => {
				// The store as a restart would find it if the box died mid-write.
				let atWrite: ReturnType<typeof getHotspotCredentials>;
				await retry(false, () => {
					atWrite = structuredClone(getHotspotCredentials(PERM_MAC));
				});
				expect(atWrite?.autoChannel).toMatchObject({
					conn: "auto-uuid",
					channel: "6",
					pending: true,
					previous: "11",
				});
				// Profile still on 11 (write not applied) or already on 6 (applied).
				for (const channel of ["11", "6"])
					expect(
						autoSelectionForProfile(atWrite, "auto-uuid", "bg", channel),
					).toBe("auto");
			});

			test("still puts the profile back on Auto before the start answers", async () => {
				const { order } = await retry(true);
				expect(order.filter((o) => o.startsWith("channel:"))).toEqual([
					"channel:auto-uuid:bg/6",
					"channel:auto-uuid:/",
				]);
				expect(getHotspotCredentials(PERM_MAC)?.autoChannel).toBeUndefined();
			});
		});

		test("a refused restore after a good Up keeps Auto through rediscovery", async () => {
			const { order, iface, rec } = autoStart({ restore: false });
			addWifiInterface(PERM_MAC, iface);
			expect(await startHotspotForInterface(PERM_MAC, iface, rec.deps)).toEqual(
				{ success: true },
			);
			expect(order).toContain("up:auto-uuid");
			await rediscover("bg", "11");
			expect(iface.hotspot.channel).toBe("auto");
			expect(getHotspotCredentials(PERM_MAC)?.channel).toBe("auto");
			// An edit to another channel is the operator's, and it is adopted.
			await rediscover("bg", "1");
			expect(iface.hotspot.channel).toBe("ch_1");
			expect(getHotspotCredentials(PERM_MAC)?.autoChannel).toBeUndefined();
		});

		test("an external edit read by the saved-profile refresh is not overwritten", async () => {
			const { order, iface, rec } = autoStart({
				onRefresh: (row) => {
					row.hotspot.channel = "ch_1";
				},
			});
			await startHotspotForInterface(PERM_MAC, iface, rec.deps);
			expect(order).not.toContain("scan");
			// Only the operator's channel is written, never Auto or a scanned one.
			expect(order.filter((o) => o.startsWith("channel:"))).toEqual([
				"channel:auto-uuid:bg/1",
			]);
			expect(iface.hotspot.channel).toBe("ch_1");
		});

		test("a selection changed during the scan read refuses the stale binding", async () => {
			const { order, iface, rec } = autoStart({
				onScan: (row) => {
					row.hotspot.channel = "ch_1";
				},
			});
			await startHotspotForInterface(PERM_MAC, iface, rec.deps);
			expect(order.filter((o) => o.startsWith("channel:"))).toEqual([]);
			expect(order).not.toContain("up:auto-uuid");
			expect(iface.hotspot.channel).toBe("ch_1");
		});
	});

	test("a 5 GHz-only adapter's Auto never inherits another radio's 2.4 GHz channels", async () => {
		const bands: string[] = [];
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "auto-uuid",
				ssid: "CERALIVE_9ca7",
				password: "old-secret",
				channel: "auto",
			}),
			readChannelScan: async () => [],
			nmConnSetFields: async (_uuid, fields) => {
				const band = fields["802-11-wireless.band"];
				if (band !== undefined) bands.push(band);
				return true;
			},
		});
		rec.store.set(PERM_MAC, {
			conn: "auto-uuid",
			ssid: "CERALIVE_9ca7",
			password: "old-secret",
		});
		const iface = makeHotspotIface();
		iface.hotspot.channel = "auto";
		iface.hotspot.bandCapability = ["auto", "auto_50"];
		iface.hotspot.availableChannels = ["auto", "auto_50", "ch_36", "ch_40"];
		iface.hotspot.derivedChannels = [
			{ channel: 6, freqMhz: 2437, band: "bg" },
			{ channel: 36, freqMhz: 5180, band: "a" },
			{ channel: 40, freqMhz: 5200, band: "a" },
		];
		await startHotspotForInterface(PERM_MAC, iface, rec.deps);
		expect(bands).not.toContain("bg");
		expect(rec.activated).toEqual(["auto-uuid"]);
	});

	test("autoconnect is never armed on a profile that failed to come up", async () => {
		const armed: string[] = [];
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "orphan-uuid",
				ssid: "CERALIVE_9ca7",
				password: "old-secret",
				channel: "auto",
			}),
			nmConnSetFields: async (uuid, fields) => {
				if (fields["connection.autoconnect"] === "yes") armed.push(uuid);
				return true;
			},
			nmConnect: async () => false,
		});

		rec.store.set(PERM_MAC, {
			conn: "orphan-uuid",
			ssid: "CERALIVE_9ca7",
			password: "old-secret",
		});
		await startHotspotForInterface(PERM_MAC, makeHotspotIface(), rec.deps);

		expect(armed).toEqual([]);
	});

	test("a failed activation of an existing profile still rolls back", async () => {
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "orphan-uuid",
				ssid: "CERALIVE_9ca7",
				password: "old-secret",
				channel: "auto",
			}),
			nmConnect: async () => false,
		});

		rec.store.set(PERM_MAC, {
			conn: "orphan-uuid",
			ssid: "CERALIVE_9ca7",
			password: "old-secret",
		});
		const result = await startHotspotForInterface(
			PERM_MAC,
			makeHotspotIface(),
			rec.deps,
		);

		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toBe("activation-failed");
		expect(rec.created).toHaveLength(0);
	});
});

// ─── 3. multi-adapter isolation ──────────────────────────────────────────────

// #413: the credentials an operator is shown BEFORE activation are the ones the
// AP broadcasts, so enabling a hotspot can never strand them.
describe("hotspot prepare — credentials before activation", () => {
	test("first-ever prepare generates and persists, and the start broadcasts exactly that", async () => {
		const rec = makeRecorder();
		const iface = makeHotspotIface();

		const shown = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{},
			rec.deps,
		);

		expect(shown.success).toBe(true);
		if (!shown.success) return;
		expect(shown.name).toBe("CERALIVE_791c");
		expect(shown.firstTime).toBe(true);
		// Nothing was activated or created by merely looking.
		expect(rec.created).toHaveLength(0);
		expect(rec.activated).toHaveLength(0);
		expect(rec.store.get(PERM_MAC)?.password).toBe(shown.password);

		await startHotspotForInterface(PERM_MAC, iface, rec.deps);
		expect(rec.created).toEqual([
			{ ssid: shown.name, password: shown.password },
		]);

		// Once it has hosted, the saved pair is offered as-is, not as a first setup.
		const again = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{},
			rec.deps,
		);
		expect(again).toEqual({
			success: true,
			name: shown.name,
			password: shown.password,
		});
	});

	test("an existing profile is shown as-is, never a freshly generated pair", async () => {
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "profile-uuid",
				ssid: "MyRig",
				password: "profile-secret",
				channel: "auto",
			}),
		});
		rec.store.set(PERM_MAC, {
			conn: "profile-uuid",
			ssid: "MyRig",
			password: "profile-secret",
		});
		const shown = await prepareHotspotForInterface(
			PERM_MAC,
			makeHotspotIface(),
			{},
			rec.deps,
		);
		expect(shown).toEqual({
			success: true,
			name: "MyRig",
			password: "profile-secret",
		});
		expect(rec.setFields).toHaveLength(0);
	});

	test("an operator-chosen pair is written to the profile and is what the start activates", async () => {
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "profile-uuid",
				ssid: "CERALIVE_791c",
				password: "old-secret",
				channel: "auto",
			}),
		});
		rec.store.set(PERM_MAC, {
			conn: "profile-uuid",
			ssid: "CERALIVE_791c",
			password: "old-secret",
		});
		const iface = makeHotspotIface();
		const shown = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(shown).toEqual({
			success: true,
			name: "Rig Cam",
			password: "my own pass",
		});
		expect(rec.setFields).toEqual([
			[
				"profile-uuid",
				{
					"802-11-wireless.ssid": "Rig Cam",
					"802-11-wireless-security.psk": "my own pass",
				},
			],
		]);
		expect(rec.store.get(PERM_MAC)).toMatchObject({
			ssid: "Rig Cam",
			password: "my own pass",
			conn: "profile-uuid",
		});

		await startHotspotForInterface(PERM_MAC, iface, rec.deps);
		expect(rec.created).toHaveLength(0);
		expect(rec.activated).toEqual(["profile-uuid"]);
		expect(iface.hotspot.password).toBe("my own pass");
	});

	test("a refused profile write keeps the old credentials everywhere", async () => {
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "profile-uuid",
				ssid: "CERALIVE_791c",
				password: "old-secret",
				channel: "auto",
			}),
			nmConnSetFields: async () => false,
		});
		rec.store.set(PERM_MAC, {
			conn: "profile-uuid",
			ssid: "CERALIVE_791c",
			password: "old-secret",
		});
		const iface = makeHotspotIface();
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result).toEqual({ success: false, error: "activation-failed" });
		expect(iface.hotspot.password).toBe("old-secret");
		expect(rec.store.get(PERM_MAC)?.password).not.toBe("my own pass");
	});

	test("a chosen pair for a never-hosted adapter is used to CREATE the profile", async () => {
		const rec = makeRecorder();
		const iface = makeHotspotIface();
		await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);
		await startHotspotForInterface(PERM_MAC, iface, rec.deps);
		expect(rec.created).toEqual([{ ssid: "Rig Cam", password: "my own pass" }]);
	});

	test("a chosen pair with no profile is stored durably and starts nothing", async () => {
		const rec = makeRecorder();
		const checked: string[] = [];
		const remember = rec.deps.credentials.rememberChecked;
		rec.deps.credentials = {
			...rec.deps.credentials,
			rememberChecked: (mac, creds) => {
				checked.push(creds.ssid);
				return remember?.(mac, creds) ?? false;
			},
		};
		const iface = makeHotspotIface();
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result).toEqual({
			success: true,
			name: "Rig Cam",
			password: "my own pass",
			firstTime: true,
		});
		expect(checked).toEqual(["Rig Cam"]);
		expect(rec.store.get(PERM_MAC)).toMatchObject({
			ssid: "Rig Cam",
			password: "my own pass",
		});
		expect(rec.created).toHaveLength(0);
		expect(rec.activated).toHaveLength(0);
		expect(rec.setFields).toHaveLength(0);
	});

	test("a chosen pair with no profile fails when the store write fails", async () => {
		const rec = makeRecorder();
		rec.deps.credentials = {
			...rec.deps.credentials,
			rememberChecked: () => false,
		};
		const iface = makeHotspotIface();
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result).toEqual({
			success: false,
			error: "activation-failed",
			reason: "credential-store-unwritten",
		});
		expect(iface.hotspot.name).not.toBe("Rig Cam");
		expect(iface.hotspot.password).not.toBe("my own pass");
		expect(rec.store.get(PERM_MAC)?.ssid).not.toBe("Rig Cam");
		expect(rec.created).toHaveLength(0);
		expect(rec.activated).toHaveLength(0);
	});

	test("a store without a checked write refuses a store-only save", async () => {
		const rec = makeRecorder();
		const { rememberChecked: _unused, ...bestEffort } = rec.deps.credentials;
		rec.deps.credentials = bestEffort;
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			makeHotspotIface(),
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result.success).toBe(false);
	});

	test("an existing profile is modified, and the reply waits for the durable store write", async () => {
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "profile-uuid",
				ssid: "CERALIVE_791c",
				password: "old-secret",
				channel: "auto",
			}),
		});
		// Upstream adopts only a profile the store records as this radio's.
		rec.store.set(PERM_MAC, {
			ssid: "CERALIVE_791c",
			password: "old-secret",
			conn: "profile-uuid",
		});
		const checked: Array<string | undefined> = [];
		const remember = rec.deps.credentials.rememberChecked;
		rec.deps.credentials = {
			...rec.deps.credentials,
			rememberChecked: (mac, creds) => {
				checked.push(creds.conn);
				return remember?.(mac, creds) ?? false;
			},
		};
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			makeHotspotIface(),
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result).toEqual({
			success: true,
			name: "Rig Cam",
			password: "my own pass",
		});
		expect(rec.setFields.map(([uuid]) => uuid)).toEqual(["profile-uuid"]);
		expect(checked).toEqual(["profile-uuid"]);
		expect(rec.activated).toHaveLength(0);
	});

	test("a modified profile whose store write fails is reported, and memory follows the profile", async () => {
		const rec = makeRecorder({
			findHotspotConn: async () => ({
				uuid: "profile-uuid",
				ssid: "CERALIVE_791c",
				password: "old-secret",
				channel: "auto",
			}),
		});
		// Upstream adopts only a profile the store records as this radio's.
		rec.store.set(PERM_MAC, {
			ssid: "CERALIVE_791c",
			password: "old-secret",
			conn: "profile-uuid",
		});
		rec.deps.credentials = {
			...rec.deps.credentials,
			rememberChecked: () => false,
		};
		const iface = makeHotspotIface();
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result).toEqual({
			success: false,
			error: "activation-failed",
			reason: "credential-store-unwritten",
		});
		expect(rec.setFields.map(([uuid]) => uuid)).toEqual(["profile-uuid"]);
		expect(iface.hotspot.name).toBe("Rig Cam");
	});

	test("an unchanged explicit pair is acknowledged only after a durable write", async () => {
		const rec = makeRecorder();
		const iface = makeHotspotIface();
		const shown = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{},
			rec.deps,
		);
		if (!shown.success) throw new Error("prepare failed");
		let durable = false;
		rec.deps.credentials = {
			...rec.deps.credentials,
			rememberChecked: () => durable,
		};
		const pair = { name: shown.name, password: shown.password };

		expect(
			await prepareHotspotForInterface(PERM_MAC, iface, pair, rec.deps),
		).toEqual({
			success: false,
			error: "activation-failed",
			reason: "credential-store-unwritten",
		});
		durable = true;
		expect(
			await prepareHotspotForInterface(PERM_MAC, iface, pair, rec.deps),
		).toMatchObject({ success: true, ...pair });
		expect(rec.setFields).toHaveLength(0);
	});

	test("an explicit pair is refused while the real store is not initialized", async () => {
		const rec = makeRecorder();
		rec.deps.credentials = {
			...rec.deps.credentials,
			rememberChecked: rememberHotspotCredentialsChecked,
		};
		const result = await prepareHotspotForInterface(
			PERM_MAC,
			makeHotspotIface(),
			{ name: "Rig Cam", password: "my own pass" },
			rec.deps,
		);

		expect(result).toEqual({
			success: false,
			error: "activation-failed",
			reason: "credential-store-unwritten",
		});
	});

	test("a live AP answers with its credentials and accepts no change here", async () => {
		const rec = makeRecorder();
		rec.store.set(PERM_MAC, {
			conn: "live-uuid",
			ssid: "Live",
			password: "live-secret",
		});
		const iface = makeHotspotIface({ hotspotConn: "live-uuid" });
		iface.conn = "live-uuid";
		iface.hotspot.name = "Live";
		iface.hotspot.password = "live-secret";

		const result = await prepareHotspotForInterface(
			PERM_MAC,
			iface,
			{ name: "Other", password: "other-pass" },
			rec.deps,
		);

		expect(result).toEqual({
			success: true,
			name: "Live",
			password: "live-secret",
		});
		expect(rec.setFields).toHaveLength(0);
	});

	test("two concurrent first prepares settle on ONE identity", async () => {
		const rec = makeRecorder();
		const iface = makeHotspotIface();
		const [a, b] = await Promise.all([
			prepareHotspotForInterface(PERM_MAC, iface, {}, rec.deps),
			prepareHotspotForInterface(PERM_MAC, iface, {}, rec.deps),
		]);
		// The adapter lock refuses the overlap rather than minting two passwords.
		const ok = [a, b].filter((r) => r.success);
		expect(ok.length).toBeGreaterThanOrEqual(1);
		for (const r of ok) {
			if (r.success) expect(rec.store.get(PERM_MAC)?.password).toBe(r.password);
		}
	});
});

describe("hotspot identity — multiple adapters", () => {
	test("two adapters keep two independent, non-colliding identities", async () => {
		const rec = makeRecorder();

		await startHotspotForInterface(PERM_MAC, makeHotspotIface(), rec.deps);
		await startHotspotForInterface(
			SECOND_PERM_MAC,
			makeHotspotIface({ ifname: "wlan1" }),
			rec.deps,
		);

		const a = rec.store.get(PERM_MAC);
		const b = rec.store.get(SECOND_PERM_MAC);

		expect(a?.ssid).toBe("CERALIVE_791c");
		expect(b?.ssid).toBe("CERALIVE_bbcc");
		expect(a?.password).not.toBe(b?.password);
		expect(a?.conn).not.toBe(b?.conn);
	});

	/*
	  The SSID is DERIVED from the permanent address (its last two octets), so it
	  is deterministic by design and two adapters can legitimately collide on it.
	  The password must not share that property: if it were a function of the
	  address, every CeraLive device would carry a guessable pre-shared key and a
	  collided pair would be joinable with one another's credentials.

	  Collision-avoidance is asserted here against the REAL CSPRNG; the
	  non-derivation half is asserted separately, against a PINNED one, because
	  it is not observable in random output — see the test below.
	*/
	test("distinct adapters never share a generated password", async () => {
		const rec = makeRecorder();

		for (const [index, mac] of PASSWORD_PROOF_MACS.entries()) {
			await startHotspotForInterface(
				mac,
				makeHotspotIface({ ifname: `wlan${index}` }),
				rec.deps,
			);
		}

		const passwords = PASSWORD_PROOF_MACS.map(
			(mac) => rec.store.get(mac)?.password,
		);
		for (const password of passwords) {
			expect(typeof password).toBe("string");
			// `randomBase64(9)` — 12 base64 characters, no padding.
			expect(password).toMatch(/^[A-Za-z0-9+/]{12}$/);
		}
		expect(new Set(passwords).size).toBe(PASSWORD_PROOF_MACS.length);
	});

	/*
	  The non-derivation property the retired per-octet containment check was
	  reaching for, asserted so it can actually hold.

	  That check searched genuinely-random output for a two-character substring —
	  30 lookups (6 octets × 5 addresses) against a 12-character base64 string —
	  which a 200k-run simulation puts at a 13.6% failure rate PER RUN. CI duly
	  caught `"aa8kybjku22s"` containing the `22` of `dc:a6:32:11:22:33`, and the
	  hit proved nothing: `randomBase64` (helpers/crypto.ts) is `getRandomValues`
	  with no input at all, so the substring was noise, not a leak.

	  PINNING the entropy makes the real property observable: with every call
	  handed identical bytes, a generator that mixed ANY address material would
	  still produce five different passwords. Five identical ones prove the
	  address is not an input.
	*/
	test("a generated password is entropy alone, never a function of the address", async () => {
		const realGetRandomValues = crypto.getRandomValues;
		crypto.getRandomValues = <T extends ArrayBufferView | null>(buf: T): T => {
			if (buf) {
				const bytes = new Uint8Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength,
				);
				for (let i = 0; i < bytes.length; i++) bytes[i] = i;
			}
			return buf;
		};

		const rec = makeRecorder();
		try {
			for (const [index, mac] of PASSWORD_PROOF_MACS.entries()) {
				await startHotspotForInterface(
					mac,
					makeHotspotIface({ ifname: `wlan${index}` }),
					rec.deps,
				);
			}
		} finally {
			crypto.getRandomValues = realGetRandomValues;
		}

		// base64 of the pinned bytes 0x00..0x08 — reviewed once, pinned forever.
		const expected = "AAECAwQFBgcI";
		for (const mac of PASSWORD_PROOF_MACS) {
			expect(rec.store.get(mac)?.password).toBe(expected);
		}
	});

	test("two adapters colliding on SSID still get distinct passwords", async () => {
		const rec = makeRecorder();
		// Same last two octets ⇒ the SAME derived SSID.
		const first = "dc:a6:32:00:79:1c";
		const second = "58:02:05:11:79:1c";

		await startHotspotForInterface(first, makeHotspotIface(), rec.deps);
		await startHotspotForInterface(
			second,
			makeHotspotIface({ ifname: "wlan1" }),
			rec.deps,
		);

		expect(rec.store.get(first)?.ssid).toBe("CERALIVE_791c");
		expect(rec.store.get(second)?.ssid).toBe("CERALIVE_791c");
		expect(rec.store.get(first)?.password).not.toBe(
			rec.store.get(second)?.password,
		);
	});

	test("both identities survive a restart, each adapter keeping its own", async () => {
		const rec = makeRecorder();
		await startHotspotForInterface(PERM_MAC, makeHotspotIface(), rec.deps);
		await startHotspotForInterface(
			SECOND_PERM_MAC,
			makeHotspotIface({ ifname: "wlan1" }),
			rec.deps,
		);
		const before = new Map(rec.store);

		const after = makeRecorder({
			findHotspotConn: async (_mac, stored) =>
				stored?.conn
					? {
							uuid: stored.conn,
							ssid: stored.ssid,
							password: stored.password,
							channel: "auto",
						}
					: undefined,
		});
		for (const [mac, creds] of before) after.store.set(mac, { ...creds });

		const ifaceA = makeHotspotIface();
		const ifaceB = makeHotspotIface({ ifname: "wlan1" });
		await startHotspotForInterface(PERM_MAC, ifaceA, after.deps);
		await startHotspotForInterface(SECOND_PERM_MAC, ifaceB, after.deps);

		expect(after.created).toHaveLength(0);
		expect(ifaceA.hotspot.name).toBe(before.get(PERM_MAC)?.ssid);
		expect(ifaceB.hotspot.name).toBe(before.get(SECOND_PERM_MAC)?.ssid);
		expect(ifaceA.hotspot.password).not.toBe(ifaceB.hotspot.password);
	});
});

// ─── 4. durable store round-trip ─────────────────────────────────────────────

describe("hotspot credentials store", () => {
	test("keys are normalized so a case difference is the same adapter", () => {
		rememberHotspotCredentials(PERM_MAC.toUpperCase(), {
			ssid: "CERALIVE_791c",
			password: "secret",
		});

		expect(getHotspotCredentials(PERM_MAC)?.ssid).toBe("CERALIVE_791c");
	});

	test("an incomplete credential pair is never recorded", () => {
		rememberHotspotCredentials(PERM_MAC, {
			ssid: "CERALIVE_791c",
			password: "",
		});

		expect(getHotspotCredentials(PERM_MAC)).toBeUndefined();
	});

	test("adapters do not overwrite each other", () => {
		rememberHotspotCredentials(PERM_MAC, { ssid: "a", password: "pa" });
		rememberHotspotCredentials(SECOND_PERM_MAC, { ssid: "b", password: "pb" });

		expect(getHotspotCredentials(PERM_MAC)?.ssid).toBe("a");
		expect(getHotspotCredentials(SECOND_PERM_MAC)?.ssid).toBe("b");
	});
});

describe("hotspot credentials store — checked write", () => {
	let dir: string;
	let file: string;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotspot-checked-"));
		file = path.join(dir, "hotspot_credentials.json");
		await initHotspotCredentials(file);
	});

	afterEach(() => {
		resetHotspotCredentialsForTest();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("reports success only once the entry is on disk, owner-only", () => {
		expect(
			rememberHotspotCredentialsChecked(PERM_MAC, {
				ssid: "Rig Cam",
				password: "my own pass",
			}),
		).toBe(true);
		const key = normalizeMacAddress(PERM_MAC) ?? PERM_MAC;
		const written = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(written.adapters[key]).toMatchObject({
			ssid: "Rig Cam",
			password: "my own pass",
		});
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	});

	test("rewrites an unchanged entry an earlier best-effort write lost", () => {
		fs.mkdirSync(file);
		rememberHotspotCredentials(PERM_MAC, { ssid: "a", password: "pa" });
		expect(getHotspotCredentials(PERM_MAC)?.ssid).toBe("a");
		fs.rmdirSync(file);

		expect(
			rememberHotspotCredentialsChecked(PERM_MAC, {
				ssid: "a",
				password: "pa",
			}),
		).toBe(true);
		const key = normalizeMacAddress(PERM_MAC) ?? PERM_MAC;
		expect(JSON.parse(fs.readFileSync(file, "utf8")).adapters[key].ssid).toBe(
			"a",
		);
	});

	test("refuses before the store is initialized and leaves memory unchanged", () => {
		resetHotspotCredentialsForTest();
		expect(
			rememberHotspotCredentialsChecked(PERM_MAC, {
				ssid: "Rig Cam",
				password: "my own pass",
			}),
		).toBe(false);
		expect(getHotspotCredentials(PERM_MAC)).toBeUndefined();
	});

	test("a failed write returns false and leaves memory unchanged", () => {
		rememberHotspotCredentials(PERM_MAC, { ssid: "old", password: "old-pass" });
		fs.rmSync(file);
		fs.mkdirSync(file);

		expect(
			rememberHotspotCredentialsChecked(PERM_MAC, {
				ssid: "Rig Cam",
				password: "my own pass",
			}),
		).toBe(false);
		expect(getHotspotCredentials(PERM_MAC)?.ssid).toBe("old");
	});

	test("ordinary remembering still logs and continues on a failed write", () => {
		fs.mkdirSync(file);
		expect(() =>
			rememberHotspotCredentials(PERM_MAC, { ssid: "a", password: "pa" }),
		).not.toThrow();
		expect(getHotspotCredentials(PERM_MAC)?.ssid).toBe("a");
	});
});

// ─── 5. deterministic profile lookup + duplicate consolidation ───────────────

type FakeProfile = {
	uuid: string;
	name: string;
	mode: string;
	ssid: string;
	psk: string;
	mac: string;
};

function makeProfileDeps(profiles: FakeProfile[]): {
	deps: HotspotProfileDeps;
	deleted: string[];
} {
	const deleted: string[] = [];
	const deps: HotspotProfileDeps = {
		getApProfileFields: async (uuid) => {
			const p = profiles.find((entry) => entry.uuid === uuid);
			if (!p) return undefined;
			return [p.mode, p.ssid, p.psk, "", "", p.mac] as const;
		},
		listConnections: async (fields) =>
			profiles.map((p) =>
				fields.includes("name")
					? `${p.uuid}:802-11-wireless:${p.name}`
					: `${p.uuid}:802-11-wireless`,
			),
		readProfileInstance: async (uuid, submitted) => {
			const profile = profiles.find((entry) => entry.uuid === uuid);
			if (!profile) return null;
			if (
				profile.mode !== "ap" ||
				(submitted && submitted["connection.id"] !== profile.name)
			)
				return undefined;
			return {
				path: `/fixture/${uuid}`,
				fingerprint: uuid,
				mac: profile.mac,
				port: "",
				file: { filename: uuid, device: "1", inode: uuid, ctime: "0" },
			};
		},
		deleteConnection: async (uuid) => {
			deleted.push(uuid);
			return true;
		},
	};
	return { deps, deleted };
}

describe("findHotspotConnForAdapter", () => {
	test("matches on the adapter's permanent MAC, not on profile order or name", async () => {
		for (const conn of ["orphan", "ours", "not-in-nm"])
			rememberHotspotCredentials(PERM_MAC, {
				ssid: "My AP",
				password: "recorded-secret",
				conn,
			});
		const { deps } = makeProfileDeps([
			{
				uuid: "orphan",
				name: "Hotspot-1",
				mode: "ap",
				ssid: "CERALIVE_ce62",
				psk: "x",
				mac: RANDOM_MAC,
			},
			{
				uuid: "ours",
				name: "Hotspot-5",
				mode: "ap",
				ssid: "CERALIVE_791c",
				psk: "y",
				mac: PERM_MAC.toUpperCase(),
			},
		]);

		const found = await findHotspotConnForAdapter(PERM_MAC, undefined, deps);

		expect(found?.uuid).toBe("ours");
		expect(found?.password).toBe("y");
	});

	test("a station profile is never adopted as a hotspot", async () => {
		const { deps } = makeProfileDeps([
			{
				uuid: "home",
				name: "HomeWifi",
				mode: "infrastructure",
				ssid: "Home",
				psk: "z",
				mac: PERM_MAC,
			},
		]);

		expect(
			await findHotspotConnForAdapter(PERM_MAC, undefined, deps),
		).toBeUndefined();
	});

	test("falls back to the persisted SSID for a profile with a stale binding", async () => {
		for (const conn of ["legacy", "not-in-nm"])
			rememberHotspotCredentials(PERM_MAC, {
				ssid: "CERALIVE_eeca",
				password: "legacy-secret",
				conn,
			});
		const { deps } = makeProfileDeps([
			{
				uuid: "legacy",
				name: "Hotspot",
				mode: "ap",
				ssid: "CERALIVE_eeca",
				psk: "legacy-secret",
				mac: RANDOM_MAC,
			},
		]);

		const found = await findHotspotConnForAdapter(
			PERM_MAC,
			{ ssid: "CERALIVE_eeca", password: "legacy-secret" },
			deps,
		);

		expect(found?.uuid).toBe("legacy");
	});
});

describe("shouldAdoptHotspotConn", () => {
	test("the persisted identity arbitrates between duplicate profiles", () => {
		const stored = { ssid: "CERALIVE_791c", password: "p", conn: "ours" };

		expect(shouldAdoptHotspotConn("ours", stored)).toBe(true);
		// The exact regression: a sweep over duplicates must not let whichever
		// profile nmcli enumerated first change the adapter's SSID.
		expect(shouldAdoptHotspotConn("duplicate", stored)).toBe(false);
	});

	test("the connection NetworkManager is actually running always wins", () => {
		const stored = { ssid: "CERALIVE_791c", password: "p", conn: "ours" };

		expect(shouldAdoptHotspotConn("running", stored, { active: true })).toBe(
			true,
		);
	});

	test("with no persisted identity any AP profile may claim the adapter", () => {
		expect(shouldAdoptHotspotConn("anything", undefined)).toBe(true);
		expect(
			shouldAdoptHotspotConn("anything", { ssid: "s", password: "p" }),
		).toBe(true);
	});
});

describe("pruneDuplicateHotspotConns", () => {
	test("the real first-add label remains eligible for owned historical pruning", async () => {
		const f = await firstAp();
		try {
			expect(await f.start()).toEqual({ success: true });
			settlePending("wlan0", true);
			const uuid = f.created();
			const name = f.fields()["connection.id"];
			if (!uuid || typeof name !== "string")
				throw new Error("Missing first-add identity");
			for (const conn of [uuid, "keep"])
				rememberHotspotCredentials(FIRST_AP_MAC, {
					ssid: "First AP",
					password: f.secret,
					conn,
				});
			f.row.hotspot.conn = "keep";
			f.row.conn = f.row.activeConn = null;
			f.observe(undefined, "ap");
			const { deps, deleted } = makeProfileDeps([
				{
					uuid,
					name,
					mode: "ap",
					ssid: "First AP",
					psk: f.secret,
					mac: FIRST_AP_MAC,
				},
			]);
			expect(
				await pruneDuplicateHotspotConns(FIRST_AP_MAC, "keep", deps),
			).toEqual([uuid]);
			expect(deleted).toEqual([uuid]);
		} finally {
			await f.restore();
		}
	});

	afterEach(() => {
		removeWifiInterface(PERM_MAC);
		removeWifiInterface(SECOND_PERM_MAC);
	});

	test("removes superseded generated profiles and keeps the active one", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		// Both orphans are profiles this adapter itself carried and replaced, so
		// the store holds POSITIVE ownership evidence for each — the only thing
		// that makes a profile deletable.
		for (const conn of ["orphan-a", "orphan-b", "keep"]) {
			rememberHotspotCredentials(PERM_MAC, {
				ssid: "CERALIVE_791c",
				password: "y",
				conn,
			});
		}
		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot-5",
				mode: "ap",
				ssid: "CERALIVE_791c",
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "orphan-a",
				name: "Hotspot-1",
				mode: "ap",
				ssid: "CERALIVE_ce62",
				psk: "x",
				mac: "",
			},
			{
				uuid: "orphan-b",
				name: "Hotspot",
				mode: "ap",
				ssid: "CERALIVE_eeca",
				psk: "x",
				mac: PERM_MAC,
			},
			{
				uuid: "home",
				name: "HomeWifi",
				mode: "infrastructure",
				ssid: "Home",
				psk: "z",
				mac: PERM_MAC,
			},
		]);

		const removed = await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(removed.sort()).toEqual(["orphan-a", "orphan-b"]);
		expect(deleted).not.toContain("keep");
		expect(deleted).not.toContain("home");
	});

	test("never removes another present adapter's hotspot profile", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		addWifiInterface(SECOND_PERM_MAC, makeHotspotIface({ ifname: "wlan1" }));
		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot",
				mode: "ap",
				ssid: "CERALIVE_791c",
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "other-adapter",
				name: "Hotspot-1",
				mode: "ap",
				ssid: "CERALIVE_bbcc",
				psk: "y",
				mac: SECOND_PERM_MAC,
			},
		]);

		const removed = await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(removed).toEqual([]);
		expect(deleted).toEqual([]);
	});

	test("a hand-made AP profile is left alone", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot",
				mode: "ap",
				ssid: "CERALIVE_791c",
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "manual",
				name: "My Field AP",
				mode: "ap",
				ssid: "FieldAP",
				psk: "y",
				mac: PERM_MAC,
			},
		]);

		await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(deleted).toEqual([]);
	});
});

// ─── 6. deletion requires POSITIVE ownership evidence (Item D2) ──────────────

/*
  The rule this section locks: a profile is deletable ONLY when some adapter's
  persisted identity has positively CLAIMED its uuid — as its current `conn` or
  in its bounded `previousConns` history — and no adapter currently carries it.

  Absence is never evidence. The retired rule deleted any generated-name AP
  profile "bound to an address no currently-present adapter owns", which is
  precisely what a temporarily-unplugged adapter's profile looks like: the
  cleanup destroyed the SSID/password an operator's phone already knew.
*/

const OWNED_SSID = "CERALIVE_791c";

function rememberConn(macAddress: string, conn: string) {
	rememberHotspotCredentials(macAddress, {
		ssid: OWNED_SSID,
		password: "y",
		conn,
	});
}

describe("hotspot deletion reservation", () => {
	afterEach(() => {
		removeWifiInterface(PERM_MAC);
		removeWifiInterface(SECOND_PERM_MAC);
	});

	function deletingProfile() {
		rememberConn(PERM_MAC, "superseded");
		rememberConn(PERM_MAC, "keep");
		const profiles: FakeProfile[] = [
			{
				uuid: "superseded",
				name: "Hotspot-1",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
		];
		const { deps, deleted } = makeProfileDeps(profiles);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		deps.deleteConnection = async (uuid) => {
			deleted.push(uuid);
			entered.resolve();
			await resume.promise;
			const index = profiles.findIndex((p) => p.uuid === uuid);
			if (index !== -1) profiles.splice(index, 1);
			return true;
		};
		return { profiles, deps, deleted, entered, resume };
	}

	for (const mode of ["selection", "adoption"] as const) {
		for (const outcome of ["false", "throw"] as const) {
			test(`${mode} reads once across 48 unrelated ${outcome} deletions`, async () => {
				rememberConn(PERM_MAC, "failed-duplicate");
				rememberConn(PERM_MAC, "keep");
				rememberConn(SECOND_PERM_MAC, "reader");
				const { deps } = makeProfileDeps([
					{
						uuid: "failed-duplicate",
						name: "Hotspot-1",
						mode: "ap",
						ssid: OWNED_SSID,
						psk: "y",
						mac: PERM_MAC,
					},
				]);
				const failure = new Error("Deletion failed");
				let attempts = 0;
				deps.deleteConnection = async () => {
					attempts++;
					if (outcome === "throw") throw failure;
					return false;
				};
				const entered = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				let reads = 0;
				const pauseRead = async () => {
					reads++;
					entered.resolve();
					await resume.promise;
				};
				const iface = makeHotspotIface({ ifname: "wlan1" });
				addWifiInterface(SECOND_PERM_MAC, iface);
				const fields: Record<string, string> = {
					"connection.autoconnect-priority": "999",
					"802-11-wireless.ssid": OWNED_SSID,
					"802-11-wireless-security.psk": "y",
					"802-11-wireless.band": "",
					"802-11-wireless.channel": "0",
					"802-11-wireless.hidden": "no",
					"802-11-wireless-security.key-mgmt": "wpa-psk",
					"802-11-wireless-security.pairwise": "ccmp",
					"802-11-wireless-security.group": "ccmp",
					"802-11-wireless-security.proto": "rsn",
					"802-11-wireless-security.pmf": "1",
					"connection.interface-name": "",
					"802-11-wireless.mac-address": SECOND_PERM_MAC,
					// Read in the same call to recognise the device image's setup AP.
					"connection.id": "Hotspot",
					"802-11-wireless.mode": "ap",
				};
				const read = spyOn(runner, "run").mockImplementation(
					async (bin, args) => {
						expect(bin).toBe("nmcli");
						expect(args[6]).toBe("--fields");
						expect(args.at(-1)).toBe("reader");
						await pauseRead();
						return nmcliFieldOutput(args, (field) => {
							if (!(field in fields))
								throw new Error(`Unexpected field ${field}`);
							return fields[field];
						});
					},
				);
				const reader =
					mode === "selection"
						? findHotspotConnForAdapter(
								SECOND_PERM_MAC,
								getHotspotCredentials(SECOND_PERM_MAC),
								{
									...deps,
									getApProfileFields: async (uuid) => {
										expect(uuid).toBe("reader");
										await pauseRead();
										return ["ap", OWNED_SSID, "y", "", "0", SECOND_PERM_MAC];
									},
								},
							)
						: handleHotspotConn(SECOND_PERM_MAC, "reader", { active: true });
				try {
					await entered.promise;
					for (let i = 0; i < 48; i++) {
						const result = await pruneDuplicateHotspotConns(
							PERM_MAC,
							"keep",
							deps,
						).then(
							(removed) => removed,
							(error: unknown) => error,
						);
						expect(result).toEqual(outcome === "throw" ? failure : []);
					}
					resume.resolve();
					const selected = await reader;
					expect(attempts).toBe(48);
					expect(reads).toBe(1);
					if (mode === "selection")
						expect(selected).toMatchObject({ uuid: "reader" });
					else {
						expect(iface.hotspot.conn).toBe("reader");
						expect(getHotspotCredentials(SECOND_PERM_MAC)?.conn).toBe("reader");
					}
				} finally {
					resume.resolve();
					await reader;
					read.mockRestore();
				}
			});
		}
	}

	test("selection discards a response held across a completed deletion", async () => {
		const { profiles, deps, entered, resume } = deletingProfile();
		const readEntered = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const readProfile = deps.getApProfileFields;
		const classify = deps.readProfileInstance;
		const observed: boolean[] = [];
		deps.getApProfileFields = async (uuid) => {
			const snapshot = await readProfile(uuid);
			observed.push(snapshot !== undefined);
			if (observed.length === 1) {
				readEntered.resolve();
				await releaseRead.promise;
			}
			return snapshot;
		};
		deps.readProfileInstance = async (...args) => {
			const snapshot = await classify(...args);
			observed.push(Boolean(snapshot));
			return snapshot;
		};
		const selection = findHotspotConnForAdapter(
			PERM_MAC,
			{ ssid: OWNED_SSID, password: "y", conn: "superseded" },
			deps,
		);
		await readEntered.promise;
		try {
			const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
			await entered.promise;
			resume.resolve();
			expect(await pruning).toEqual(["superseded"]);
			expect(profiles).toEqual([]);
		} finally {
			releaseRead.resolve();
			await selection;
		}
		expect(await selection).toBeUndefined();
		expect(observed).toEqual([true, true]);
	});

	test("adoption discards a response held across a completed deletion", async () => {
		const { profiles, deps, entered, resume } = deletingProfile();
		const iface = makeHotspotIface();
		addWifiInterface(PERM_MAC, iface);
		const readEntered = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const observed: boolean[] = [];
		const read = spyOn(runner, "run").mockImplementation(async (bin, args) => {
			expect(bin).toBe("nmcli");
			expect(args[6]).toBe("--fields");
			expect(args.at(-1)).toBe("superseded");
			const p = profiles.find((entry) => entry.uuid === "superseded");
			observed.push(p !== undefined);
			if (!p) throw new Error("Connection no longer exists");
			const fields: Record<string, string> = {
				"connection.autoconnect-priority": "999",
				"802-11-wireless.ssid": p.ssid,
				"802-11-wireless-security.psk": p.psk,
				"802-11-wireless.band": "",
				"802-11-wireless.channel": "0",
				"802-11-wireless.hidden": "no",
				"802-11-wireless-security.key-mgmt": "wpa-psk",
				"802-11-wireless-security.pairwise": "ccmp",
				"802-11-wireless-security.group": "ccmp",
				"802-11-wireless-security.proto": "rsn",
				"802-11-wireless-security.pmf": "1",
				"connection.interface-name": "",
				"802-11-wireless.mac-address": p.mac,
				"connection.id": "Hotspot",
				"802-11-wireless.mode": "ap",
			};
			const snapshot = nmcliFieldOutput(args, (field) => {
				if (!(field in fields)) throw new Error(`Unexpected field ${field}`);
				return fields[field];
			});
			if (observed.length === 1) {
				readEntered.resolve();
				await releaseRead.promise;
			}
			return snapshot;
		});
		const adoption = handleHotspotConn(PERM_MAC, "superseded", {
			active: true,
		});
		try {
			await readEntered.promise;
			const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
			await entered.promise;
			resume.resolve();
			expect(await pruning).toEqual(["superseded"]);
			expect(profiles).toEqual([]);
			releaseRead.resolve();
			await adoption;
			expect(iface.hotspot.conn).toBeUndefined();
			expect(getHotspotCredentials(PERM_MAC)?.conn).toBe("keep");
			expect(observed).toEqual([true]);
		} finally {
			resume.resolve();
			releaseRead.resolve();
			await adoption;
			read.mockRestore();
		}
	});

	test("selection skips a successfully deleted UUID and keeps another candidate", async () => {
		const { profiles, deps, entered, resume } = deletingProfile();
		for (const conn of ["survivor", "keep"])
			rememberHotspotCredentials(PERM_MAC, {
				ssid: OWNED_SSID,
				password: "y",
				conn,
			});
		profiles.push({
			uuid: "survivor",
			name: "Operator AP",
			mode: "ap",
			ssid: "Survivor",
			psk: "survivor-secret",
			mac: PERM_MAC,
		});
		const readEntered = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const readProfile = deps.getApProfileFields;
		const classify = deps.readProfileInstance;
		const reads: string[] = [];
		deps.getApProfileFields = async (uuid) => {
			const snapshot = await readProfile(uuid);
			reads.push(uuid);
			if (reads.length === 1) {
				readEntered.resolve();
				await releaseRead.promise;
			}
			return snapshot;
		};
		deps.readProfileInstance = async (...args) => {
			reads.push(args[0]);
			return classify(...args);
		};
		const selection = findHotspotConnForAdapter(
			PERM_MAC,
			{ ssid: OWNED_SSID, password: "y", conn: "superseded" },
			deps,
		);
		try {
			await readEntered.promise;
			const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
			await entered.promise;
			resume.resolve();
			expect(await pruning).toEqual(["superseded"]);
			releaseRead.resolve();
			expect((await selection)?.uuid).toBe("survivor");
			expect(reads).toEqual(["superseded", "superseded", "survivor"]);
		} finally {
			resume.resolve();
			releaseRead.resolve();
			await selection;
		}
	});

	test("adoption during an in-flight deletion cannot persist the deleted profile", async () => {
		const { profiles, deps, entered, resume } = deletingProfile();
		const iface = makeHotspotIface();
		addWifiInterface(PERM_MAC, iface);
		const reads: string[] = [];
		const read = spyOn(runner, "run").mockImplementation(async (bin, args) => {
			expect(bin).toBe("nmcli");
			expect(args.slice(0, 7)).toEqual([
				"--mode",
				"multiline",
				"--terse",
				"--escape",
				"no",
				"--show-secrets",
				"--fields",
			]);
			const uuid = args.at(-1) ?? "";
			reads.push(uuid);
			const p = profiles.find((entry) => entry.uuid === uuid);
			if (!p) throw new Error("Connection no longer exists");
			const fields: Record<string, string> = {
				"connection.autoconnect-priority": "999",
				"802-11-wireless.ssid": p.ssid,
				"802-11-wireless-security.psk": p.psk,
				"802-11-wireless.band": "",
				"802-11-wireless.channel": "0",
				"802-11-wireless.hidden": "no",
				"802-11-wireless-security.key-mgmt": "wpa-psk",
				"802-11-wireless-security.pairwise": "ccmp",
				"802-11-wireless-security.group": "ccmp",
				"802-11-wireless-security.proto": "rsn",
				"802-11-wireless-security.pmf": "1",
				"connection.interface-name": "",
				"802-11-wireless.mac-address": p.mac,
				"connection.id": "Hotspot",
				"802-11-wireless.mode": "ap",
			};
			return nmcliFieldOutput(args, (field) => {
				if (!(field in fields)) throw new Error(`Unexpected field ${field}`);
				return fields[field];
			});
		});
		const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
		await entered.promise;
		try {
			try {
				await handleHotspotConn(PERM_MAC, "superseded", { active: true });
				expect(iface.hotspot.conn).toBeUndefined();
				expect(getHotspotCredentials(PERM_MAC)?.conn).toBe("keep");
				expect(
					shouldAdoptHotspotConn(
						"superseded",
						getHotspotCredentials(PERM_MAC),
						{ active: true },
					),
				).toBe(false);
			} finally {
				resume.resolve();
				await pruning;
			}
			const readsBefore = reads.length;
			await handleHotspotConn(PERM_MAC, "superseded", { active: true });
			expect(reads.slice(readsBefore)).toEqual(["superseded"]);
			expect(iface.hotspot.conn).toBeUndefined();
			expect(getHotspotCredentials(PERM_MAC)?.conn).toBe("keep");
		} finally {
			read.mockRestore();
		}
	});

	test("selection skips a reserved UUID and re-reads after deletion settles", async () => {
		const { deps, entered, resume } = deletingProfile();
		const readProfile = deps.getApProfileFields;
		const reads: string[] = [];
		deps.getApProfileFields = async (uuid) => {
			reads.push(uuid);
			return readProfile(uuid);
		};
		const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
		await entered.promise;
		try {
			expect(
				await findHotspotConnForAdapter(PERM_MAC, undefined, deps),
			).toBeUndefined();
		} finally {
			resume.resolve();
			await pruning;
		}
		const readsBefore = reads.length;
		expect(
			await findHotspotConnForAdapter(
				PERM_MAC,
				{ ssid: OWNED_SSID, password: "y", conn: "superseded" },
				deps,
			),
		).toBeUndefined();
		expect(reads.slice(readsBefore)).toEqual(["superseded"]);
	});

	test("two concurrent prunes delete a reserved profile once", async () => {
		const { deps, deleted, entered, resume } = deletingProfile();
		const deleteProfile = deps.deleteConnection;
		deps.deleteConnection = async (uuid, classified, stillSuperseded) => {
			if (deleted.includes(uuid)) {
				deleted.push(uuid);
				return false;
			}
			return deleteProfile(uuid, classified, stillSuperseded);
		};
		const first = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
		await entered.promise;
		const second = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
		try {
			// The second prune must settle while the first deletion is still pending.
			expect(await second).toEqual([]);
			expect(deleted).toEqual(["superseded"]);
		} finally {
			resume.resolve();
			await Promise.all([first, second]);
		}
		expect(await first).toEqual(["superseded"]);
	});

	test("an unreserved profile remains selectable during another deletion", async () => {
		const { profiles, deps, entered, resume } = deletingProfile();
		rememberHotspotCredentials(SECOND_PERM_MAC, {
			ssid: "Other-AP",
			password: "other-secret",
			conn: "unrelated",
		});
		profiles.push({
			uuid: "unrelated",
			name: "Operator AP",
			mode: "ap",
			ssid: "Other-AP",
			psk: "other-secret",
			mac: SECOND_PERM_MAC,
		});
		const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
		await entered.promise;
		try {
			expect(
				(await findHotspotConnForAdapter(SECOND_PERM_MAC, undefined, deps))
					?.uuid,
			).toBe("unrelated");
			expect(shouldAdoptHotspotConn("unrelated", undefined)).toBe(true);
		} finally {
			resume.resolve();
			await pruning;
		}
	});

	for (const outcome of ["false", "throw"] as const) {
		test(`a deletion returning ${outcome} releases its reservation`, async () => {
			const { deps, entered, resume } = deletingProfile();
			const failure = new Error("Deletion failed");
			deps.deleteConnection = async () => {
				entered.resolve();
				await resume.promise;
				if (outcome === "throw") throw failure;
				return false;
			};
			const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps).then(
				(removed) => removed,
				(error: unknown) => error,
			);
			await entered.promise;
			try {
				expect(shouldAdoptHotspotConn("superseded", undefined)).toBe(false);
			} finally {
				resume.resolve();
				await pruning;
			}
			expect(await pruning).toEqual(outcome === "throw" ? failure : []);
			expect(
				(await findHotspotConnForAdapter(PERM_MAC, undefined, deps))?.uuid,
			).toBe("superseded");
			expect(shouldAdoptHotspotConn("superseded", undefined)).toBe(true);
		});
	}
});

describe("pruneDuplicateHotspotConns — ownership evidence", () => {
	afterEach(() => {
		removeWifiInterface(PERM_MAC);
		removeWifiInterface(SECOND_PERM_MAC);
	});

	test("a profile bound to a temporarily-ABSENT adapter is preserved", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		rememberConn(PERM_MAC, "keep");
		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "absent-adapter",
				name: "Hotspot-1",
				mode: "ap",
				ssid: "CERALIVE_bbcc",
				psk: "y",
				mac: SECOND_PERM_MAC,
			},
		]);

		const removed = await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(removed).toEqual([]);
		expect(deleted).toEqual([]);
	});

	test("a user-created profile that merely LOOKS like ours is preserved", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		rememberConn(PERM_MAC, "keep");
		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "operator-made",
				name: "Hotspot-2",
				mode: "ap",
				ssid: "CERALIVE_field",
				psk: "y",
				mac: PERM_MAC,
			},
		]);

		const removed = await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(removed).toEqual([]);
		expect(deleted).toEqual([]);
	});

	for (const pendingRead of ["list", "profile"] as const) {
		for (const adoptedAs of [
			"persisted",
			"conn",
			"activeConn",
			"hotspot",
			"concurrentHotspot",
			"unowned",
		] as const) {
			test(`preserves a candidate becoming ${adoptedAs} during the ${pendingRead} read`, async () => {
				rememberConn(PERM_MAC, "superseded");
				rememberConn(PERM_MAC, "keep");
				const { deps, deleted } = makeProfileDeps([
					{
						uuid: "superseded",
						name: "Hotspot-1",
						mode: "ap",
						ssid: OWNED_SSID,
						psk: "y",
						mac: PERM_MAC,
					},
				]);
				const entered = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				const waitForAdoption = async () => {
					entered.resolve();
					await resume.promise;
				};
				const originalList = deps.listConnections;
				const originalRead = deps.readProfileInstance;
				if (pendingRead === "list") {
					deps.listConnections = async (fields) => {
						await waitForAdoption();
						return originalList(fields);
					};
				} else {
					deps.readProfileInstance = async (...args) => {
						await waitForAdoption();
						return originalRead(...args);
					};
				}
				const pruning = pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);
				await entered.promise;
				try {
					if (adoptedAs === "persisted") {
						// The owning adapter can select its previous profile again.
						rememberConn(PERM_MAC, "superseded");
					} else if (adoptedAs === "unowned") {
						resetHotspotCredentialsForTest();
					} else {
						const iface = makeHotspotIface();
						if (adoptedAs === "hotspot") iface.hotspot.conn = "superseded";
						else if (adoptedAs === "concurrentHotspot") {
							iface.conn = "station";
							iface.activeConn = "station";
							iface.supportsApStaConcurrency = true;
							iface.concurrentHotspot = {
								ifname: "clap-wlan0",
								activeConn: "superseded",
							};
						} else iface[adoptedAs] = "superseded";
						addWifiInterface(SECOND_PERM_MAC, iface);
					}
				} finally {
					resume.resolve();
					await pruning;
				}
				expect(await pruning).toEqual([]);
				expect(deleted).toEqual([]);
			});
		}
	}

	test("preserves an already active concurrent AP while the parent uses a station profile", async () => {
		const iface = makeHotspotIface({ hotspotConn: "keep" });
		iface.conn = "station";
		iface.activeConn = "station";
		iface.supportsApStaConcurrency = true;
		iface.concurrentHotspot = {
			ifname: "clap-wlan0",
			activeConn: "superseded",
		};
		addWifiInterface(PERM_MAC, iface);
		rememberConn(PERM_MAC, "superseded");
		rememberConn(PERM_MAC, "keep");
		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "superseded",
				name: "Hotspot-1",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
		]);

		expect(await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps)).toEqual(
			[],
		);
		expect(deleted).toEqual([]);
	});

	test("a genuine superseded duplicate recorded in previousConns IS removed", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		rememberConn(PERM_MAC, "superseded");
		rememberConn(PERM_MAC, "keep");

		expect(getHotspotCredentials(PERM_MAC)?.previousConns).toEqual([
			"superseded",
		]);

		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "superseded",
				name: "Hotspot-1",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
		]);

		const removed = await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(removed).toEqual(["superseded"]);
		expect(deleted).toEqual(["superseded"]);
	});

	test("an ABSENT adapter's current profile outranks another adapter's history", async () => {
		addWifiInterface(PERM_MAC, makeHotspotIface({ hotspotConn: "keep" }));
		// Legacy collisions load unchanged; new writes cannot create one.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotspot-owners-"));
		const file = path.join(dir, "credentials.json");
		try {
			fs.writeFileSync(
				file,
				JSON.stringify({
					version: 2,
					adapters: {
						[PERM_MAC]: {
							ssid: OWNED_SSID,
							password: "secret",
							conn: "keep",
							previousConns: ["shared"],
						},
						[SECOND_PERM_MAC]: {
							ssid: OWNED_SSID,
							password: "secret",
							conn: "shared",
						},
					},
				}),
			);
			await initHotspotCredentials(file);
		} finally {
			fs.rmSync(dir, { recursive: true });
		}

		const { deps, deleted } = makeProfileDeps([
			{
				uuid: "keep",
				name: "Hotspot",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
			{
				uuid: "shared",
				name: "Hotspot-1",
				mode: "ap",
				ssid: OWNED_SSID,
				psk: "y",
				mac: PERM_MAC,
			},
		]);

		const removed = await pruneDuplicateHotspotConns(PERM_MAC, "keep", deps);

		expect(removed).toEqual([]);
		expect(deleted).toEqual([]);
	});
});

// ─── 7. the owned-UUID history is bounded and drops oldest ───────────────────

describe("previousConns history", () => {
	test("records only a genuine replacement, newest last", () => {
		rememberConn(PERM_MAC, "a");
		rememberConn(PERM_MAC, "a");
		rememberConn(PERM_MAC, "b");

		expect(getHotspotCredentials(PERM_MAC)?.previousConns).toEqual(["a"]);
	});

	test("is capped, dropping the oldest entry", () => {
		const total = PREVIOUS_CONNS_LIMIT + 3;
		for (let i = 0; i < total; i++) rememberConn(PERM_MAC, `conn-${i}`);

		const history = getHotspotCredentials(PERM_MAC)?.previousConns ?? [];
		expect(history).toHaveLength(PREVIOUS_CONNS_LIMIT);
		expect(history[0]).toBe(`conn-${total - 1 - PREVIOUS_CONNS_LIMIT}`);
		expect(history.at(-1)).toBe(`conn-${total - 2}`);
	});
});

// ─── 8. on-disk schema migration (version 1 → 2) ─────────────────────────────

describe("hotspot credentials store — version-1 migration", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotspot-creds-"));
	});

	afterEach(() => {
		resetHotspotCredentialsForTest();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("a version-1 file loads clean and gains previousConns", async () => {
		const file = path.join(dir, "hotspot_credentials.json");
		const key = normalizeMacAddress(PERM_MAC) ?? PERM_MAC;
		fs.writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				adapters: {
					[key]: {
						ssid: OWNED_SSID,
						password: "secret",
						conn: "old",
						channel: "auto",
						updatedAt: 1,
					},
				},
			}),
		);

		await initHotspotCredentials(file);

		const loaded = getHotspotCredentials(PERM_MAC);
		expect(loaded?.ssid).toBe(OWNED_SSID);
		expect(loaded?.password).toBe("secret");
		expect(loaded?.conn).toBe("old");
		expect(loaded?.channel).toBe("auto");
		expect(loaded?.previousConns).toEqual([]);

		rememberHotspotCredentials(PERM_MAC, {
			ssid: OWNED_SSID,
			password: "secret",
			conn: "new",
			channel: "auto",
		});

		const written = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(written.version).toBe(2);
		expect(written.adapters[key].conn).toBe("new");
		expect(written.adapters[key].previousConns).toEqual(["old"]);
	});
});
