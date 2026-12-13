/**
 * "Use for bonding: off" stays with a modem whose link id comes from its USB
 * port, through the real USB scan, the real modem identity tag and the real
 * config file.
 *
 * The two modems here have the factory placeholder as their USB serial, so the
 * port is all the USB scan has to tell them apart. Their port keys carry a
 * number the kernel hands out at boot ("xhci-hcd.<n>.auto"), which can differ
 * from one boot to the next.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import { z } from "zod";

import { configLogView } from "../helpers/config-log-view.ts";
import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import {
	getConfig,
	loadConfig,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as bootList from "../modules/device-logs/boots.ts";
import { collectBundleData } from "../modules/device-logs/bundle-data.ts";
import { modemIdentityTagForId } from "../modules/modems/mode-choice-identity.ts";
import {
	modeChoiceKeyId,
	setModeChoiceKeyWriter,
} from "../modules/modems/mode-choice-key.ts";
import {
	carryPortSettingsToModems,
	initModemUpdateLoop,
	stopModemUpdateLoop,
	whenModemUpdatesSettled,
} from "../modules/modems/modem-update-loop.ts";
import {
	buildProjectedModemsMessage,
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import { resolveModemPhysicalIdentity } from "../modules/modems/physical-identity-source.ts";
import {
	readUsagePolicy,
	refreshUsagePolicies,
	resetUsagePolicyState,
	writeModemUsagePolicy,
} from "../modules/modems/usage-policy.ts";
import {
	isBondOptedOut,
	mayBeOptedOutModemNotYetListed,
	resetSessionBondOptOutForTest,
	setPersistentBondOptOut,
} from "../modules/network/bond-preference.ts";
import { resetModemListingHolds } from "../modules/network/modem-listing-hold.ts";
import { netIfBuildMsg } from "../modules/network/network-interfaces.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import {
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import { peekBondKeys } from "../modules/streaming/bond-entry.ts";
import { buildMsg } from "../rpc/compat.ts";
import { broadcastConfig } from "../rpc/config-broadcast.ts";
import {
	addClient,
	buildMessage,
	removeClient,
	sendToClient,
} from "../rpc/events.ts";
import type { AppWebSocket } from "../rpc/types.ts";
import {
	attachHuaweiTwins,
	clearBondNetworkFixture,
	resetBondFixture,
} from "./helpers/bond-toggle-fixture.ts";
import {
	constructedTwinDeps,
	constructedTwins,
} from "./helpers/constructed-usb-twins.ts";
import {
	deleteDeviceKey,
	deviceKeyFile,
	dropDeviceKey,
	EQUIPMENT,
	listModem,
	loseDeviceKey,
	loseModem,
	replaceDeviceKey,
	restoreDeviceKey,
	unlistModems,
	useDeviceKey,
} from "./helpers/modem-unit-fixture.ts";

const [upperSocket, lowerSocket] = constructedTwins;
if (upperSocket === undefined || lowerSocket === undefined)
	throw new Error("missing fixtures");

type Device = (typeof constructedTwins)[number];
const UPPER = upperSocket.ifname;
const LOWER = lowerSocket.ifname;

/** A socket with the number the kernel gave its controller in this boot. */
function socket(template: Device, controller: number, serial?: string): Device {
	return {
		...template,
		...(serial === undefined ? {} : { serial }),
		udevadm: {
			...template.udevadm,
			ID_PATH: `platform-xhci-hcd.${controller}.auto-usb-0:1:1.0`,
		},
	};
}

/** The rule `bond_opt_out` has in the released backends a box can roll back to. */
const releasedBondOptOutRule = z
	.record(z.string().min(1), z.literal(true))
	.optional();

/** The released toggle: one exact key on a copy of the map. */
function releasedToggle(ifname: string, optOut: boolean): void {
	const { linkId } = resolveModemPhysicalIdentity(ifname);
	const next = { ...getConfig().bond_opt_out };
	if (optOut) next[linkId] = true;
	else delete next[linkId];
	getConfig().bond_opt_out = Object.keys(next).length === 0 ? undefined : next;
	saveConfig();
}

describe("use for bonding: off stays with a modem without a usable serial", () => {
	let configPath = "";

	/** A boot: nothing is left but the files, and the USB scan runs again. */
	async function boot(devices: readonly Device[]): Promise<void> {
		unlistModems();
		resetModemListingHolds();
		resetSessionBondOptOutForTest();
		resetUsbNetMarkers();
		clearBondNetworkFixture();
		restoreDeviceKey();
		await loadConfig();
		await refreshUsbNetMarkers(
			devices.map((device) => device.ifname),
			constructedTwinDeps([...devices]),
		);
		attachHuaweiTwins(UPPER, LOWER);
	}

	/** ModemManager has listed these modems, and the backend has read the list. */
	async function modemsListed(
		modems: ReadonlyArray<readonly [number, string, string | undefined]>,
		extra: Parameters<typeof listModem>[3] = {},
	): Promise<void> {
		for (const [id, ifname, equipmentId] of modems)
			listModem(id, ifname, equipmentId, extra);
		await carryPortSettingsToModems();
	}

	const setOff = (ifname: string) => {
		setPersistentBondOptOut(ifname, true);
		// The per-interface memory of a toggle ends with the boot anyway.
		resetSessionBondOptOutForTest();
	};
	const setOn = (ifname: string) => setPersistentBondOptOut(ifname, false);
	const stored = () => Object.keys(getConfig().bond_opt_out ?? {});
	/** The data usage policy file, in a directory of its own beside the config. */
	const policyPath = () => join(dirname(configPath), "usage", "policy.json");
	const portKey = (ifname: string) => {
		const keys = peekBondKeys(ifname);
		if (keys === undefined) throw new Error("no keys");
		return keys.linkId;
	};

	beforeEach(async () => {
		resetBondFixture();
		useDeviceKey();
		configPath = join(
			mkdtempSync(join(tmpdir(), "follow-modem-")),
			"config.json",
		);
		writeFileSync(configPath, "{}");
		setConfigFilePath(configPath);
		await loadConfig();
		process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = policyPath();
		resetUsagePolicyState();
	});

	afterEach(() => {
		resetModemListingHolds();
		resetBondFixture();
		resetUsbNetMarkers();
		dropDeviceKey();
		setConfigFilePath("config.json");
		resetUsagePolicyState();
		delete process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
		if (existsSync(dirname(policyPath())))
			chmodSync(dirname(policyPath()), 0o700);
		rmSync(dirname(configPath), { recursive: true, force: true });
	});

	test("the link id of such a modem comes from its port, and the modem gets a key of its own once it is listed", async () => {
		await boot([socket(upperSocket, 9)]);
		expect(peekBondKeys(UPPER)).toMatchObject({ anchor: "id-path" });
		expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();

		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		expect(peekBondKeys(UPPER)?.deviceLinkId).toMatch(/^lnk_[0-9a-f]{16}$/);
	});

	test("set off, then a boot in which the port key differs: still off, and not in the bond", async () => {
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		const before = portKey(UPPER);
		setOff(UPPER);

		await boot([socket(upperSocket, 10)]);
		await modemsListed([[3, UPPER, EQUIPMENT.a]]);

		expect(portKey(UPPER)).not.toBe(before);
		expect(isBondOptedOut(UPPER)).toBe(true);
		expect(netIfBuildMsg()[UPPER]?.enabled).toBe(false);
	});

	test("before ModemManager has listed the modem on its new port key, only the port can decide", async () => {
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		setOff(UPPER);

		await boot([socket(upperSocket, 10)]);
		// Not listed: the stored opt-out cannot be matched to this interface yet.
		expect(isBondOptedOut(UPPER)).toBe(false);

		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		expect(isBondOptedOut(UPPER)).toBe(true);
	});

	test("another modem that comes up on the old port key is not off, and takes nothing with it", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		setOff(UPPER);
		const map = stored();

		// The numbers come out the other way round: each modem now has the port
		// key the other had.
		await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
		// Until the modems are listed the port entry is all there is to go by.
		expect(isBondOptedOut(LOWER)).toBe(true);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);

		expect(isBondOptedOut(UPPER)).toBe(true);
		expect(isBondOptedOut(LOWER)).toBe(false);
		expect(stored()).toEqual(map);
	});

	test("two modems change sockets, one of them off: the same one is off afterwards", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		setOff(UPPER);

		// Same port keys, modems swapped by hand.
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		// What the owner sees for the first seconds: the port decides, so the
		// row on the upper socket reads off and the one on the lower reads on.
		expect([isBondOptedOut(UPPER), isBondOptedOut(LOWER)]).toEqual([
			true,
			false,
		]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.b],
			[1, LOWER, EQUIPMENT.a],
		]);

		// Once listed: the modem the owner set off is off, on its new socket.
		expect([isBondOptedOut(UPPER), isBondOptedOut(LOWER)]).toEqual([
			false,
			true,
		]);
	});

	test("a firmware update changes nothing: the modem's key does not depend on its firmware", async () => {
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]], {
			firmware: "1.0",
		});
		const key = peekBondKeys(UPPER)?.deviceLinkId;
		setOff(UPPER);

		// The updated modem comes back as a new ModemManager object, here also
		// on a new port key.
		await boot([socket(upperSocket, 10)]);
		await modemsListed([[5, UPPER, EQUIPMENT.a]], {
			firmware: "1.1",
		});

		expect(peekBondKeys(UPPER)?.deviceLinkId).toBe(key);
		expect(isBondOptedOut(UPPER)).toBe(true);
	});

	test("an entry from before these keys existed goes to the modem on that port, once", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		releasedToggle(UPPER, true);
		const fromBefore = stored();
		expect(fromBefore).toHaveLength(1);

		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		expect(stored()).toHaveLength(2);
		expect(stored()).toContain(fromBefore[0] ?? "");

		// The other modem later sits on that port key: the entry is not its own.
		await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		expect(stored()).toHaveLength(2);
		expect([isBondOptedOut(UPPER), isBondOptedOut(LOWER)]).toEqual([
			true,
			false,
		]);
	});

	test("on, set on a new port key, clears what was filed on the old one", async () => {
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		setOff(UPPER);
		expect(stored()).toHaveLength(2);

		await boot([socket(upperSocket, 10)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		setOn(UPPER);
		expect(getConfig().bond_opt_out).toBeUndefined();

		// The old port key comes back: the modem is still on.
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		expect(isBondOptedOut(UPPER)).toBe(false);
	});

	test("a modem with a usable serial is filed as before: one entry, no key of its own", async () => {
		await boot([socket(upperSocket, 9, "fixtureABC123")]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		expect(peekBondKeys(UPPER)).toMatchObject({ anchor: "usb-serial" });
		expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();

		setOff(UPPER);
		expect(stored()).toEqual([portKey(UPPER)]);

		// Its link id does not come from the port, so a new port key changes nothing.
		await boot([socket(upperSocket, 10, "fixtureABC123")]);
		expect(isBondOptedOut(UPPER)).toBe(true);
		setOn(UPPER);
		expect(getConfig().bond_opt_out).toBeUndefined();
	});

	test("two present modems that report the same identity never share an entry: the port decides for both, and the log says so once", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			await modemsListed([
				[0, UPPER, EQUIPMENT.a],
				[1, LOWER, EQUIPMENT.a],
			]);
			expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();
			expect(peekBondKeys(LOWER)?.deviceLinkId).toBeUndefined();

			setOff(UPPER);
			expect(stored()).toEqual([portKey(UPPER)]);
			expect([isBondOptedOut(UPPER), isBondOptedOut(LOWER)]).toEqual([
				true,
				false,
			]);
			netIfBuildMsg();
			netIfBuildMsg();

			const said = warn.mock.calls.filter(
				([message]) =>
					message ===
					"Two modems report the same identity; their settings follow the USB port",
			);
			expect(said).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});

	test("the same when the modem list has lost one of the two and its link is still up: the one listed now does not read the other's entry", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		const info = spyOn(logger, "info").mockImplementation(() => logger);
		try {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			await modemsListed([[0, UPPER, EQUIPMENT.a]]);
			setOff(UPPER);
			expect(stored()).toHaveLength(2);

			// ModemManager loses the upper modem; its link stays and keeps its name.
			loseModem(0);
			expect(isBondOptedOut(UPPER)).toBe(true);

			// The lower modem is listed, with the identity the upper one has.
			await modemsListed([[1, LOWER, EQUIPMENT.a]]);
			expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();
			expect(peekBondKeys(LOWER)?.deviceLinkId).toBeUndefined();
			expect([isBondOptedOut(UPPER), isBondOptedOut(LOWER)]).toEqual([
				true,
				false,
			]);
			// And nothing is filed for the lower one through the key they share.
			setOff(LOWER);
			setOn(LOWER);
			expect(isBondOptedOut(UPPER)).toBe(true);

			expect(
				warn.mock.calls.filter(
					([message]) =>
						message ===
						"Two modems report the same identity; their settings follow the USB port",
				),
			).toHaveLength(1);
		} finally {
			warn.mockRestore();
			info.mockRestore();
		}
	});

	test("without a usable device key nothing filed for a modem is read, written, cleared or carried", async () => {
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		setOff(UPPER);
		const filed = stored();
		expect(filed).toHaveLength(2);

		// A boot without the key, on another port key.
		await boot([socket(upperSocket, 10)]);
		loseDeviceKey();
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		warn.mockRestore();
		expect(modemIdentityTagForId(0)).toBeUndefined();
		expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();
		// Not read: the port decides, and this port key has no entry.
		expect(isBondOptedOut(UPPER)).toBe(false);
		// Not written, not carried: off files the port entry and nothing else.
		setOff(UPPER);
		expect(stored()).toEqual([...filed, portKey(UPPER)]);
		// Not cleared: on can clear only the port entry.
		setOn(UPPER);
		expect(stored()).toEqual(filed);

		// The key is back: the modem is off, as the owner left it.
		await boot([socket(upperSocket, 10)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		expect(isBondOptedOut(UPPER)).toBe(true);
	});

	test("a release that does not know these keys finds a settings file it accepts, and its 'on' holds afterwards", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		setOff(UPPER);
		setOff(LOWER);
		// Every key form: the lower modem's entry is taken by the upper modem,
		// which leaves the lower modem a key that counts by itself.
		await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		setOff(UPPER);
		expect(stored().filter((key) => key.endsWith("@"))).toHaveLength(1);
		expect(stored().filter((key) => /@lnk_/.test(key))).toHaveLength(1);

		const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
		expect(releasedBondOptOutRule.safeParse(onDisk.bond_opt_out).success).toBe(
			true,
		);
		expect(runtimeConfigSchema.safeParse(onDisk).success).toBe(true);

		// The older release runs: it sees the upper modem off through its port
		// entry, and the owner switches it on there.
		expect(getConfig().bond_opt_out?.[portKey(UPPER)]).toBe(true);
		releasedToggle(UPPER, false);

		// This release again, on yet another port key: on, as the owner set it.
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		expect([isBondOptedOut(UPPER), isBondOptedOut(LOWER)]).toEqual([
			false,
			true,
		]);
		// And the key that pointed at the cleared entry is gone.
		expect(stored()).toHaveLength(1);
	});

	test("a boot without a usable device key leaves the settings file as it is, also a key that points at nothing", async () => {
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		setOff(UPPER);
		// What an older release leaves when it switches the modem on.
		releasedToggle(UPPER, false);
		expect(stored()).toHaveLength(1);
		const before = readFileSync(configPath, "utf8");

		await boot([socket(upperSocket, 9)]);
		loseDeviceKey();
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		warn.mockRestore();
		expect(readFileSync(configPath, "utf8")).toBe(before);

		// With the key back, the same read of the modem list drops it.
		await boot([socket(upperSocket, 9)]);
		await modemsListed([[0, UPPER, EQUIPMENT.a]]);
		expect(stored()).toEqual([]);
	});

	test("a key with a separator that was not written here takes no part: nothing reads it, and no clear or cleanup removes it or what it names", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		setOff(LOWER);
		const upperKey = peekBondKeys(UPPER)?.deviceLinkId;
		getConfig().bond_opt_out = {
			...getConfig().bond_opt_out,
			// No modem's key in front of the separator.
			[`not-a-key@${portKey(LOWER)}`]: true,
			[`@${portKey(LOWER)}`]: true,
			// A modem's key, and behind it something that is no link id.
			[`${upperKey}@not-a-link-id`]: true,
		};
		saveConfig();
		const before = stored().sort();

		expect(isBondOptedOut(UPPER)).toBe(false);
		setOff(UPPER);
		setOn(UPPER);
		await carryPortSettingsToModems();
		expect(stored().sort()).toEqual(before);
		expect(isBondOptedOut(LOWER)).toBe(true);
	});

	describe("a device that comes up with another key, or has to make a new one", () => {
		const LINE =
			"Per-modem settings could not be kept and fall back to their ports";
		const PORT = "platform-made-up.usb-usb-0:1";
		const warning = () => ({
			legacyId: "0",
			stableKey: PORT,
			deviceKey: peekBondKeys(UPPER)?.deviceLinkId,
		});
		/** How many keys file something for a modem by itself, in both stores. */
		const ownKeysStored = () =>
			stored().filter((key) => key.includes("@")).length +
			(readFileSync(policyPath(), "utf8").match(/"device:/g) ?? []).length;
		const start = () =>
			initModemUpdateLoop({
				monitor: { on() {}, off() {}, start() {}, stop() {} },
				autoDiscover: false,
				autoUnlock: false,
				startPoll: false,
			});
		const bothListed = () =>
			modemsListed([
				[0, UPPER, EQUIPMENT.a],
				[1, LOWER, EQUIPMENT.b],
			]);
		let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;

		beforeEach(() => {
			warn = spyOn(logger, "warn").mockImplementation(() => logger);
		});

		afterEach(async () => {
			warn.mockRestore();
			setModeChoiceKeyWriter();
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
		});

		/** Off and a data usage warning for the upper modem, each with a key of its own. */
		async function settingsFiled(): Promise<void> {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			await bothListed();
			setOff(UPPER);
			await refreshUsagePolicies();
			await writeModemUsagePolicy(warning(), { cycleDay: 5 });
			expect(ownKeysStored()).toBe(2);
		}

		/** The next boot, on the same ports. */
		async function nextBoot(): Promise<void> {
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			resetUsagePolicyState();
			await refreshUsagePolicies();
		}

		test("what was filed for a modem by itself is dropped in both stores before the new key is written; the port entries stay and decide", async () => {
			await settingsFiled();
			deleteDeviceKey();
			await nextBoot();
			const storedAtWrite: number[] = [];
			setModeChoiceKeyWriter((fd, key) => {
				storedAtWrite.push(ownKeysStored());
				return writeSync(fd, key);
			});

			await start();
			expect(ownKeysStored()).toBe(0);
			// The key is made when the first modem is listed, not before.
			expect(existsSync(deviceKeyFile())).toBe(false);
			await bothListed();
			expect(storedAtWrite).toEqual([0]);
			expect(existsSync(deviceKeyFile())).toBe(true);

			// On their ports the settings are what they were.
			expect(isBondOptedOut(UPPER)).toBe(true);
			expect(isBondOptedOut(LOWER)).toBe(false);
			expect(readUsagePolicy(warning())).toEqual({ cycleDay: 5 });
			// One line, with a count and no key.
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([
				[LINE, { module: "modems", settings: 2 }],
			]);
		});

		test("a stop between the two steps leaves neither those settings nor a key, and the next start goes on from there", async () => {
			await settingsFiled();
			deleteDeviceKey();
			await nextBoot();
			setModeChoiceKeyWriter(() => {
				throw new Error("the backend stops here");
			});
			await start();
			await bothListed();
			expect(ownKeysStored()).toBe(0);
			expect(existsSync(deviceKeyFile())).toBe(false);
			expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();
			expect(isBondOptedOut(UPPER)).toBe(true);

			setModeChoiceKeyWriter();
			await nextBoot();
			await start();
			await bothListed();
			expect(existsSync(deviceKeyFile())).toBe(true);
			expect(isBondOptedOut(UPPER)).toBe(true);
			// Nothing was left to drop, so nothing is said a second time.
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toHaveLength(1);

			// And the setting stays with the modem again, under the new key.
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			await bothListed();
			expect(isBondOptedOut(UPPER)).toBe(true);
		});

		test("no key is made while a store could not be cleared", async () => {
			await settingsFiled();
			deleteDeviceKey();
			await nextBoot();
			// The data usage file cannot be written.
			chmodSync(dirname(policyPath()), 0o500);
			await start();
			await bothListed();
			expect(existsSync(deviceKeyFile())).toBe(false);
			expect(peekBondKeys(UPPER)?.deviceLinkId).toBeUndefined();
			expect(isBondOptedOut(UPPER)).toBe(true);
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([]);

			// It can be written again: the next read of the modem list clears it,
			// and a modem listed after that gets its key.
			chmodSync(dirname(policyPath()), 0o700);
			await bothListed();
			expect(ownKeysStored()).toBe(0);
			await bothListed();
			expect(existsSync(deviceKeyFile())).toBe(true);
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([
				[LINE, { module: "modems", settings: 2 }],
			]);
		});

		test("no key is made while the settings file could not be written: its keys are still there for the next try, which clears them first", async () => {
			await settingsFiled();
			deleteDeviceKey();
			await nextBoot();
			const inSettingsFile = () =>
				Object.keys(
					(
						JSON.parse(readFileSync(configPath, "utf8")) as {
							bond_opt_out?: Record<string, true>;
						}
					).bond_opt_out ?? {},
				).filter((key) => key.includes("@")).length;
			const atWrite: number[] = [];
			setModeChoiceKeyWriter((fd, key) => {
				atWrite.push(inSettingsFile());
				return writeSync(fd, key);
			});
			// The settings file cannot be replaced.
			chmodSync(dirname(configPath), 0o500);
			try {
				await start();
				await bothListed();
				await bothListed();
				expect(existsSync(deviceKeyFile())).toBe(false);
				expect(inSettingsFile()).toBe(1);
			} finally {
				chmodSync(dirname(configPath), 0o700);
			}

			// It can be written again: the next read of the modem list clears it,
			// and a modem listed after that gets its key.
			await bothListed();
			expect(inSettingsFile()).toBe(0);
			await bothListed();
			expect(existsSync(deviceKeyFile())).toBe(true);
			expect(atWrite).toEqual([0]);
			expect(isBondOptedOut(UPPER)).toBe(true);
		});

		/** The upper modem's "off" loses its port entry to the lower modem. */
		async function upperOffWithoutPortEntry(): Promise<void> {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			await bothListed();
			setOff(UPPER);
			await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
			await bothListed();
			setOff(LOWER);
			expect(stored().filter((key) => key.endsWith("@"))).toHaveLength(1);
			expect(isBondOptedOut(UPPER)).toBe(true);
			await refreshUsagePolicies();
		}

		test("a setting that had no port entry ends with the old key, and the line says how many did", async () => {
			await upperOffWithoutPortEntry();
			deleteDeviceKey();
			await nextBoot();
			await start();
			await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
			await bothListed();
			expect(isBondOptedOut(UPPER)).toBe(false);
			// The other modem's stays on its port.
			expect(isBondOptedOut(LOWER)).toBe(true);
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([
				[LINE, { module: "modems", settings: 2, without_port_entry: 1 }],
			]);
		});

		test("under another valid key, what was filed under the earlier one is not read: the ports decide, no link waits for those modems, and nothing is written", async () => {
			await settingsFiled();
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			// Not listed yet, and "off" is filed for a modem by itself: a link
			// waits for the modem list.
			expect(mayBeOptedOutModemNotYetListed(LOWER)).toBe(true);

			// The key file is another one now: replaced, or made anew by a
			// release that drops nothing first.
			replaceDeviceKey();
			const before = readFileSync(configPath, "utf8");
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			expect(mayBeOptedOutModemNotYetListed(LOWER)).toBe(false);
			expect(mayBeOptedOutModemNotYetListed(UPPER)).toBe(false);
			expect(isBondOptedOut(UPPER)).toBe(true);
			expect(isBondOptedOut(LOWER)).toBe(false);
			// The port entry is the port's again: the other modem has it there.
			await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
			listModem(0, UPPER, EQUIPMENT.a);
			listModem(1, LOWER, EQUIPMENT.b);
			expect(isBondOptedOut(UPPER)).toBe(false);
			expect(isBondOptedOut(LOWER)).toBe(true);
			expect(readFileSync(configPath, "utf8")).toBe(before);
		});

		test("at the next start under another valid key those settings are dropped in both stores, with the line, and the setting stays with the modem under the key in use", async () => {
			await settingsFiled();
			replaceDeviceKey();
			await nextBoot();
			await start();
			expect(ownKeysStored()).toBe(0);
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([
				[LINE, { module: "modems", settings: 2 }],
			]);
			await bothListed();
			// The entry on its port goes to the modem seen there, once.
			expect(
				stored().filter((key) => key.includes(`.${modeChoiceKeyId()}@`)),
			).toHaveLength(1);

			await nextBoot();
			await start();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			await bothListed();
			expect(isBondOptedOut(UPPER)).toBe(true);
			expect(isBondOptedOut(LOWER)).toBe(false);
			expect(readUsagePolicy(warning())).toEqual({ cycleDay: 5 });
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toHaveLength(1);
		});

		test("settings filed under the key in use are not dropped at a start", async () => {
			await settingsFiled();
			const filed = stored();
			await nextBoot();
			await start();
			await bothListed();
			expect(stored()).toEqual(filed);
			expect(ownKeysStored()).toBe(2);
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([]);
		});

		test("nothing is dropped while the key file cannot be used", async () => {
			await settingsFiled();
			const filed = stored();
			deleteDeviceKey();
			writeFileSync(deviceKeyFile(), "short", { mode: 0o600 });
			await nextBoot();
			await start();
			await bothListed();
			expect(stored()).toEqual(filed);
			expect(ownKeysStored()).toBe(2);
			expect(readFileSync(deviceKeyFile(), "utf8")).toBe("short");
			expect(warn.mock.calls.filter(([said]) => said === LINE)).toEqual([]);
		});
	});

	/*
	  WHERE A MODEM'S KEY COULD LEAVE THE DEVICE.

	  No single place sees every outgoing message: each feature writes to the
	  page's socket itself. So the outputs that read either store are listed
	  here by name, and each is checked below. A new reader of
	  `bond_opt_out` or of the usage policy store belongs in this list.

	  - `config`, the only message that carries the stored maps. Every path
	    goes through `publicEventData("config")`: the login snapshot
	    (`sendToClient`), a settings writer's broadcast (`broadcastConfig`),
	    the two message builders (`buildMsg`, `buildMessage`) and the relay to
	    the cloud remote.
	  - `netif` (`netIfBuildMsg`): a row says `enabled`, not where that is filed.
	  - `modems` (`buildProjectedModemsMessage`): a row carries the usage
	    policy's values, not the id of the slot they are filed under.
	  - the "config loaded" log record (`configLogView`): the map is masked.
	  - every log line. The log export and the support bundle carry log lines
	    and a state record of closed vocabularies
	    (`device-logs-bundle-state.test.ts`), nothing read from either store.
	*/
	describe("neither the equipment identifier nor the modem's key leaves the device", () => {
		const ID_PATH = "platform-xhci-hcd.10.auto-usb-0:1:1.0";
		const CONNECTED = {
			connection: "connected",
			network: "Made up",
			network_type: "5G",
			signal: 72,
			roaming: false,
		} as const;
		const lines: unknown[] = [];
		let spies: Array<{ mockRestore(): void }> = [];

		beforeEach(() => {
			lines.length = 0;
			spies = (["debug", "info", "warn", "error"] as const).map((level) =>
				spyOn(logger, level).mockImplementation((...args: unknown[]) => {
					lines.push(args);
					return logger;
				}),
			);
		});

		afterEach(() => {
			for (const spy of spies) spy.mockRestore();
			setControlChannel(null);
			resetStatusRelay();
			setModemIdPathReader(null);
			resetModemWireProducer();
		});

		/** Both settings filed for the upper modem, in every key form. */
		async function everyKeyFormStored(): Promise<{
			key: string;
			keyId: string;
			secrets: string[];
		}> {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			await modemsListed([
				[0, UPPER, EQUIPMENT.a],
				[1, LOWER, EQUIPMENT.b],
			]);
			setOff(UPPER);
			setOff(LOWER);
			await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
			await modemsListed(
				[
					[0, UPPER, EQUIPMENT.a],
					[1, LOWER, EQUIPMENT.b],
				],
				{ status: CONNECTED },
			);
			setOff(UPPER);
			// A data usage warning for the upper modem, as the page files it.
			setModemIdPathReader(async () => new Map([[UPPER, ID_PATH]]));
			await refreshModemIdPaths();
			await refreshUsagePolicies();
			await writeModemUsagePolicy(
				{
					legacyId: "0",
					stableKey: deriveModemStableKey(ID_PATH),
					deviceKey: peekBondKeys(UPPER)?.deviceLinkId,
				},
				{ cycleDay: 5 },
			);
			const keyId = modeChoiceKeyId() ?? "";
			expect(keyId).toMatch(/^[0-9a-f]{8}$/);
			expect(readFileSync(policyPath(), "utf8")).toContain(
				`device:${peekBondKeys(UPPER)?.deviceLinkId}.${keyId}@`,
			);

			const key = peekBondKeys(UPPER)?.deviceLinkId ?? "";
			const other = peekBondKeys(LOWER)?.deviceLinkId ?? "";
			const tag = modemIdentityTagForId(0) ?? "";
			expect(key).toMatch(/^lnk_[0-9a-f]{16}$/);
			expect(other).toMatch(/^lnk_[0-9a-f]{16}$/);
			expect(tag).toMatch(/^[0-9a-f]{64}$/);
			expect(stored().filter((entry) => entry.endsWith("@"))).toHaveLength(1);
			expect(stored().filter((entry) => /@lnk_/.test(entry))).toHaveLength(1);
			return {
				key,
				keyId,
				// The device key's id is part of every stored key of a modem.
				secrets: [EQUIPMENT.a, EQUIPMENT.b, tag, key, other, keyId],
			};
		}

		const configPaths: ReadonlyArray<readonly [string, () => string]> = [
			[
				"the login snapshot (sendToClient)",
				() => {
					const sent: string[] = [];
					sendToClient(
						{ send: (m: string) => sent.push(m) } as unknown as AppWebSocket,
						"config",
						getConfig(),
					);
					return sent.join("\n");
				},
			],
			[
				"a settings writer's broadcast (broadcastConfig)",
				() => {
					const sent: string[] = [];
					const page = {
						data: { isAuthenticated: true, lastActive: 0 },
						send: (m: string) => sent.push(m),
					} as unknown as AppWebSocket;
					addClient(page);
					try {
						broadcastConfig(getConfig());
					} finally {
						removeClient(page);
					}
					return sent.join("\n");
				},
			],
			["buildMsg", () => buildMsg("config", getConfig())],
			["buildMessage", () => buildMessage("config", getConfig(), "id-1")],
			[
				"the relay to the cloud remote",
				() => {
					const relayed: unknown[] = [];
					setControlChannel({
						isConnected: () => true,
						sendFrame: (frame) => relayed.push(frame),
					});
					broadcastConfig(getConfig());
					expect(relayed.length).toBeGreaterThan(0);
					return JSON.stringify(relayed);
				},
			],
		];

		for (const [name, send] of configPaths) {
			test(`config: ${name}`, async () => {
				const { secrets } = await everyKeyFormStored();
				// A setting that does not exist yet, filed the same way.
				Object.assign(getConfig(), {
					some_later_setting: Object.fromEntries(
						stored().map((entry) => [entry, { nested: { [entry]: 1 } }]),
					),
				});
				const before = JSON.stringify(getConfig());

				const wire = send();
				expect(wire.length).toBeGreaterThan(2);
				for (const secret of secrets) expect(wire).not.toContain(secret);
				expect(wire).not.toContain("@");
				// The live config is not edited to build a frame.
				expect(JSON.stringify(getConfig())).toBe(before);
			});
		}

		test("config: the entry by link id, which the page's rows carry anyway, still goes to the page", async () => {
			await everyKeyFormStored();
			const frame = JSON.parse(buildMsg("config", getConfig())) as {
				config: { bond_opt_out: Record<string, true> };
			};
			expect(Object.keys(frame.config.bond_opt_out)).toEqual(
				stored().filter((entry) => !entry.includes("@")),
			);
			expect(Object.keys(frame.config.bond_opt_out)).toHaveLength(1);
		});

		test("netif, modems, the config log record and every log line", async () => {
			const { key, keyId, secrets } = await everyKeyFormStored();
			const modems = buildProjectedModemsMessage();
			expect(
				Object.values(modems).map((row) => row.data_usage_policy?.cycle_day),
			).toContain(5);
			const outputs = {
				netif: JSON.stringify(netIfBuildMsg()),
				modems: JSON.stringify(modems),
				"config log record": JSON.stringify(configLogView(getConfig())),
			};

			// More of what writes log lines: the same identity twice, and an on.
			await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
			await modemsListed([
				[0, UPPER, EQUIPMENT.a],
				[1, LOWER, EQUIPMENT.a],
			]);
			setOn(UPPER);

			for (const secret of secrets) {
				for (const [name, output] of Object.entries(outputs))
					expect(`${name}: ${output}`).not.toContain(secret);
				expect(JSON.stringify(lines)).not.toContain(secret);
			}

			// The file holds the key, in the form of the other link ids and with
			// the id of the device key, and neither the identifier nor the tag it
			// was made from.
			const onDisk = readFileSync(configPath, "utf8");
			expect(onDisk).toContain(`${key}.${keyId}@`);
			for (const secret of secrets.slice(0, 3))
				expect(onDisk).not.toContain(secret);
		});

		test("what a support bundle is made of: its settings, its state record and the stored events", async () => {
			// A log export is log lines only, and the test above searches every
			// line. A bundle adds the parts below to them.
			const { secrets } = await everyKeyFormStored();
			const boots = spyOn(bootList, "listBoots").mockResolvedValue([]);
			try {
				const data = await collectBundleData();
				// The parts by name, so that an emptied bundle does not pass.
				expect(Object.keys(data).sort()).toEqual(
					[
						"bootRecords",
						"boots",
						"events",
						"exportedBy",
						"journalBoots",
						"secrets",
						"settings",
						"state",
					].sort(),
				);
				expect(data.state?.modems.length).toBeGreaterThan(0);
				expect(data.state?.interfaces.length).toBeGreaterThan(0);
				expect(data.events.length).toBeGreaterThan(0);
				const bundle = JSON.stringify(data);
				for (const secret of secrets) expect(bundle).not.toContain(secret);
				// Neither store is among the settings a bundle carries.
				expect(JSON.stringify(data.settings)).not.toContain("lnk_");
			} finally {
				boots.mockRestore();
			}
		});
	});
});
