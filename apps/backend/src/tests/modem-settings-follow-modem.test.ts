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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import {
	getConfig,
	loadConfig,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { modemIdentityTagForId } from "../modules/modems/mode-choice-identity.ts";
import { carryPortSettingsToModems } from "../modules/modems/modem-update-loop.ts";
import { resolveModemPhysicalIdentity } from "../modules/modems/physical-identity-source.ts";
import {
	isBondOptedOut,
	resetSessionBondOptOutForTest,
	setPersistentBondOptOut,
} from "../modules/network/bond-preference.ts";
import { netIfBuildMsg } from "../modules/network/network-interfaces.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import { peekBondKeys } from "../modules/streaming/bond-entry.ts";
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
	dropDeviceKey,
	EQUIPMENT,
	listModem,
	loseDeviceKey,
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
	});

	afterEach(() => {
		resetBondFixture();
		resetUsbNetMarkers();
		dropDeviceKey();
		setConfigFilePath("config.json");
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

	test("neither the equipment identifier nor the modem's key is logged or sent, and the stored key cannot be traced to the identifier", async () => {
		const lines: unknown[] = [];
		const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
			spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				lines.push(args);
				return logger;
			}),
		);
		try {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			await modemsListed([
				[0, UPPER, EQUIPMENT.a],
				[1, LOWER, EQUIPMENT.b],
			]);
			setOff(UPPER);
			const wire = JSON.stringify(netIfBuildMsg());
			await boot([socket(upperSocket, 10), socket(lowerSocket, 9)]);
			await modemsListed([
				[0, UPPER, EQUIPMENT.a],
				[1, LOWER, EQUIPMENT.a],
			]);
			setOn(UPPER);

			const key = (() => {
				unlistModems();
				listModem(0, UPPER, EQUIPMENT.a);
				return peekBondKeys(UPPER)?.deviceLinkId ?? "";
			})();
			const tag = modemIdentityTagForId(0) ?? "";
			expect(key).toMatch(/^lnk_[0-9a-f]{16}$/);
			expect(tag).toMatch(/^[0-9a-f]{64}$/);

			const said = JSON.stringify(lines);
			for (const secret of [EQUIPMENT.a, EQUIPMENT.b, tag, key]) {
				expect(said).not.toContain(secret);
				expect(wire).not.toContain(secret);
			}
			// The file holds the key, in the form of the other link ids, and
			// neither the identifier nor the tag it was made from.
			setOff(UPPER);
			const onDisk = readFileSync(configPath, "utf8");
			expect(onDisk).toContain(`${key}@`);
			expect(onDisk).not.toContain(EQUIPMENT.a);
			expect(onDisk).not.toContain(tag);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});
