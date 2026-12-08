/**
 * A modem whose link id comes from its USB port stays out of the bond until
 * the modem list names it, when it could be a modem that is switched off:
 * through the real USB scan, the real modem identity tag, the real config
 * file and the real bond list.
 *
 * The two modems here have the factory placeholder as their USB serial. Their
 * port keys carry a number the kernel hands out at boot, so a boot can give
 * both of them new port keys.
 */

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { logger } from "../helpers/logger.ts";
import {
	getConfig,
	loadConfig,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import {
	carryPortSettingsToModems,
	initModemUpdateLoop,
	setModemPresenceDepsForTest,
	stopModemUpdateLoop,
	whenModemUpdatesSettled,
} from "../modules/modems/modem-update-loop.ts";
import { resetPhysicalIdentityRegistry } from "../modules/modems/physical-identity.ts";
import { resolveModemPhysicalIdentity } from "../modules/modems/physical-identity-source.ts";
import {
	resetSessionBondOptOutForTest,
	setPersistentBondOptOut,
} from "../modules/network/bond-preference.ts";
import {
	MODEM_LIST_REREAD_MS,
	MODEM_LISTING_HOLD_MS,
	modemListingHoldsEnd,
	noteModemListRead,
	resetModemListingHolds,
	setModemListReader,
} from "../modules/network/modem-listing-hold.ts";
import { resetNetdevLifetimesForTest } from "../modules/network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	handleNetif,
	netIfBuildMsg,
	onNetworkInterfacesChange,
	processIfconfigOutput,
	resetNetifSnapshotForTest,
	setBondDisableGuardContext,
} from "../modules/network/network-interfaces.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	genSrtlaBondEntries,
	getLastPublishedBond,
	resetPublishedBond,
} from "../modules/streaming/srtla.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import {
	AUTOSTART_MAX_LINK_ATTEMPTS,
	autoStartStream,
} from "../modules/streaming/streamloop/autostart.ts";
import {
	prepareSrtlaIpAddresses,
	type SrtlaIpPreparationDeps,
} from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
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
const WIRED = "eth0";
const RECEIVER = "203.0.113.5";
const BOUND_LINE =
	"A modem was not listed in time; its link is no longer kept out of the bond";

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

/** Each link with an address of its own, as the interface poll reports it. */
function attach(names: readonly string[]): void {
	processIfconfigOutput(
		names
			.map((name) => {
				const net = 100 + [UPPER, LOWER, WIRED].indexOf(name);
				return [
					`${name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
					`        inet 198.51.${net}.2  netmask 255.255.255.0  broadcast 198.51.${net}.255`,
					`        ether 02:00:00:00:00:${net - 90}  txqueuelen 1000  (Ethernet)`,
					"        RX packets 200  bytes 20000 (20.0 KB)",
					"        TX packets 100  bytes 1000 (1.0 KB)",
				].join("\n");
			})
			.join("\n\n"),
	);
	netIfBuildMsg();
}

/** Nothing is known about any link, as in a process that has just started. */
function forgetLinks(): void {
	clearBondNetworkFixture();
	resetNetifSnapshotForTest();
	resetNetdevLifetimesForTest();
	resetUsbNetMarkers();
	resetPhysicalIdentityRegistry();
}

const bonded = () =>
	genSrtlaBondEntries()
		.map((entry) => entry.iface)
		.sort();
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Every module file a module loads when it is imported, itself included. */
function loadedWith(file: string, seen = new Set<string>()): Set<string> {
	if (seen.has(file) || !existsSync(file)) return seen;
	seen.add(file);
	const imports = readFileSync(file, "utf8").matchAll(
		/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"(\.[^"]+)"/gms,
	);
	for (const [, specifier] of imports)
		if (specifier !== undefined)
			loadedWith(resolve(dirname(file), specifier), seen);
	return seen;
}

test("the wait's own module loads nothing that reads links or settings, so those can subscribe to it while they load", () => {
	const network = resolve(import.meta.dir, "../modules/network");
	const loaded = loadedWith(join(network, "modem-listing-hold.ts"));
	expect(loaded.size).toBeGreaterThan(3);
	expect(loaded).not.toContain(join(network, "network-interfaces.ts"));
	expect(loaded).not.toContain(join(network, "bond-preference.ts"));
});

describe("a modem's link waits for the modem list when it could be one that is switched off", () => {
	let configPath = "";

	/**
	 * A boot, or a restart of the backend: nothing is left but the files, the
	 * USB scan runs again and the links have their addresses. `wired` adds the
	 * Ethernet uplink.
	 */
	async function boot(devices: readonly Device[], wired = true): Promise<void> {
		unlistModems();
		resetModemListingHolds();
		resetSessionBondOptOutForTest();
		forgetLinks();
		restoreDeviceKey();
		await loadConfig();
		await refreshUsbNetMarkers(
			devices.map((device) => device.ifname),
			constructedTwinDeps([...devices]),
		);
		attach([
			...devices.map((device) => device.ifname),
			...(wired ? [WIRED] : []),
		]);
	}

	/** ModemManager has listed these modems, and the backend has read the list. */
	async function modemsListed(
		modems: ReadonlyArray<readonly [number, string, string | undefined]>,
	): Promise<void> {
		for (const [id, ifname, equipmentId] of modems)
			listModem(id, ifname, equipmentId);
		await carryPortSettingsToModems();
		noteModemListRead();
	}

	const setOff = (ifname: string) => {
		setPersistentBondOptOut(ifname, true);
		resetSessionBondOptOutForTest();
	};

	/** Two modems, the one in the upper socket switched off, then a new boot. */
	async function upperModemSwitchedOff(): Promise<void> {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		await modemsListed([
			[0, UPPER, EQUIPMENT.a],
			[1, LOWER, EQUIPMENT.b],
		]);
		setOff(UPPER);
	}

	/** A Start's link list, written to `written` instead of the sender's files. */
	function launch(written: string[][]): Promise<BindMapPublication> {
		const deps: SrtlaIpPreparationDeps = {
			isLocal: () => false,
			localList: () => [],
			bondedList: genSrtlaBondEntries,
			writeList: async (entries) => {
				written.push(entries.map((entry) => entry.iface).sort());
				return {} as BindMapPublication;
			},
		};
		return prepareSrtlaIpAddresses(RECEIVER, deps);
	}

	beforeEach(async () => {
		resetBondFixture();
		forgetLinks();
		resetModemListingHolds();
		useDeviceKey();
		configPath = join(
			mkdtempSync(join(tmpdir(), "listing-hold-")),
			"config.json",
		);
		writeFileSync(configPath, "{}");
		setConfigFilePath(configPath);
		await loadConfig();
	});

	afterEach(() => {
		jest.useRealTimers();
		setModemListReader(undefined);
		resetModemListingHolds();
		resetBondFixture();
		forgetLinks();
		unlistModems();
		dropDeviceKey();
		setConfigFilePath("config.json");
		rmSync(dirname(configPath), { recursive: true, force: true });
	});

	test("a modem that is switched off and comes up under another port key is in no link list: not before the list is read, not after", async () => {
		await upperModemSwitchedOff();

		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		expect(bonded()).toEqual([WIRED]);
		expect(netIfBuildMsg()[UPPER]?.enabled).toBe(false);

		await modemsListed([
			[4, UPPER, EQUIPMENT.a],
			[5, LOWER, EQUIPMENT.b],
		]);
		expect(bonded()).toEqual([WIRED, LOWER].sort());
		expect(netIfBuildMsg()[UPPER]?.enabled).toBe(false);
	});

	test("the other modem waits those seconds too, and the bond is published again when the list names it", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		expect(bonded()).not.toContain(LOWER);
		let published = 0;
		const stop = onNetworkInterfacesChange(() => {
			published += 1;
		});
		try {
			// A read that does not name the modem yet changes nothing.
			noteModemListRead();
			expect(published).toBe(0);
			expect(bonded()).not.toContain(LOWER);

			await modemsListed([[5, LOWER, EQUIPMENT.b]]);
			expect(published).toBe(1);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
			// The modem in the upper socket is still not named, so it still waits.
			expect(bonded()).not.toContain(UPPER);
		} finally {
			stop();
		}
	});

	test("the wait asks for the modem list at once, and again every few seconds while a link waits", async () => {
		await upperModemSwitchedOff();
		jest.useFakeTimers();
		let reads = 0;
		setModemListReader(() => {
			reads += 1;
		});
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		expect(bonded()).toEqual([WIRED]);

		jest.advanceTimersByTime(1);
		expect(reads).toBe(1);
		jest.advanceTimersByTime(MODEM_LIST_REREAD_MS);
		expect(reads).toBe(2);

		await modemsListed([
			[4, UPPER, EQUIPMENT.a],
			[5, LOWER, EQUIPMENT.b],
		]);
		jest.advanceTimersByTime(MODEM_LIST_REREAD_MS * 3);
		expect(reads).toBe(2);
	});

	test("at the bound the wait ends with one log line per link, and the link is used as it was before this wait existed", async () => {
		await upperModemSwitchedOff();
		jest.useFakeTimers();
		const warn = spyOn(logger, "warn");
		try {
			await boot([socket(upperSocket, 11)]);
			expect(bonded()).toEqual([WIRED]);

			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1);
			expect(bonded()).toEqual([WIRED]);
			jest.advanceTimersByTime(1);
			// Never listed, so nothing says this is the modem that is switched off.
			expect(bonded()).toEqual([WIRED, UPPER].sort());
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS);
			expect(
				warn.mock.calls.filter(([message]) => message === BOUND_LINE),
			).toHaveLength(1);
			expect(modemListingHoldsEnd()).toBeUndefined();
		} finally {
			warn.mockRestore();
		}
	});

	test("no wait without an opt-out filed for a modem", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemListingHoldsEnd()).toBeUndefined();
	});

	test("no wait for an opt-out a release without these keys filed: it is for the port, not for a modem", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		const { linkId } = resolveModemPhysicalIdentity(UPPER);
		getConfig().bond_opt_out = { [linkId]: true };
		saveConfig();

		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemListingHoldsEnd()).toBeUndefined();
	});

	test("no wait once the modem that is switched off is in the list", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11)]);
		await modemsListed([[4, UPPER, EQUIPMENT.a]]);

		// The other modem is plugged in now, into a socket it was never in.
		await refreshUsbNetMarkers(
			[UPPER, LOWER],
			constructedTwinDeps([socket(upperSocket, 11), socket(lowerSocket, 12)]),
		);
		attach([UPPER, LOWER, WIRED]);
		expect(bonded()).toEqual([WIRED, LOWER].sort());
		expect(modemListingHoldsEnd()).toBeUndefined();
	});

	test("no wait for a modem with a usable serial", async () => {
		await upperModemSwitchedOff();
		await boot([
			socket(upperSocket, 11, "A1B2C3D4E5"),
			socket(lowerSocket, 12, "F6G7H8J9K0"),
		]);
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemListingHoldsEnd()).toBeUndefined();
	});

	test("no wait in a boot without a usable device key: the port decides alone", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		resetModemListingHolds();
		loseDeviceKey();
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemListingHoldsEnd()).toBeUndefined();
	});

	test("a link that was let in is never held later: ModemManager losing every modem mid-stream takes none out", async () => {
		await upperModemSwitchedOff();
		expect(bonded()).toEqual([WIRED, LOWER].sort());

		unlistModems();
		// The same port keys: the port entry still says off for the upper socket.
		expect(bonded()).toEqual([WIRED, LOWER].sort());
		expect(modemListingHoldsEnd()).toBeUndefined();
	});

	test("after a backend restart the first admission pass writes no link list: only a launch or a session of this process writes one", async () => {
		await upperModemSwitchedOff();
		resetPublishedBond();

		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		netIfBuildMsg();
		await modemsListed([
			[4, UPPER, EQUIPMENT.a],
			[5, LOWER, EQUIPMENT.b],
		]);
		await tick();
		expect(getLastPublishedBond()).toBeUndefined();
	});

	test("the modem loop answers the wait with a read of the modem list, so the link joins without waiting for the next status poll", async () => {
		await upperModemSwitchedOff();
		const listed = new Map([
			[4, [UPPER, EQUIPMENT.a]],
			[5, [LOWER, EQUIPMENT.b]],
		] as const);
		let reads = 0;
		setModemPresenceDepsForTest({
			listModems: async () => {
				reads += 1;
				return [...listed.keys()];
			},
			registerModem: async (id) => {
				const modem = listed.get(id as 4 | 5);
				if (modem !== undefined) listModem(id, modem[0], modem[1]);
			},
			refreshStatus: async () => {},
			refreshIdPaths: async () => {},
		});
		await initModemUpdateLoop({
			monitor: { on() {}, off() {}, start() {}, stop() {} },
			autoDiscover: false,
			autoUnlock: false,
			startPoll: false,
		});
		try {
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			expect(bonded()).toEqual([WIRED]);

			await modemListingHoldsEnd();
			expect(reads).toBe(1);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
		} finally {
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
		}
	});

	test("a Start at boot does not count a link that waits as no link: it checks again when the wait ends", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
		expect(bonded()).toEqual([]);
		const failed = spyOn(events, "emitEvent").mockImplementation(() => {});
		const live = spyOn(streaming, "getIsStreaming").mockReturnValue(false);
		// Whatever the list says after the wait, this Start ends at its last check.
		const links = spyOn(srtla, "genSrtlaIpList").mockReturnValue([]);
		try {
			const started = autoStartStream(AUTOSTART_MAX_LINK_ATTEMPTS);
			await tick();
			await tick();
			expect(links).toHaveBeenCalledTimes(1);
			expect(failed).not.toHaveBeenCalled();

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			await started;
			expect(links).toHaveBeenCalledTimes(2);
			expect(failed.mock.calls).toEqual([
				["stream_autostart_failed", { reason: "network_links_unavailable" }],
			]);
		} finally {
			failed.mockRestore();
			live.mockRestore();
			links.mockRestore();
		}
	});

	describe("a Start while links wait", () => {
		test("with another link it does not wait: it starts on that link and the modem joins when it is listed", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			const written: string[][] = [];

			await launch(written);
			expect(written).toEqual([[WIRED]]);

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
		});

		test("on modem links only it is not refused: it goes ahead when the list is read, without the modem that is switched off", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			const written: string[][] = [];

			const started = launch(written);
			await tick();
			expect(written).toEqual([]);

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			await started;
			expect(written).toEqual([[LOWER]]);
		});

		test("on modem links only and with no list by the bound, it goes ahead on the links as it did before this wait existed", async () => {
			await upperModemSwitchedOff();
			jest.useFakeTimers();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			const written: string[][] = [];

			const started = launch(written);
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS);
			await started;
			expect(written).toEqual([[UPPER, LOWER].sort()]);
		});

		test("with no link at all and none waiting it is refused as before", async () => {
			await boot([], false);
			expect(launch([])).rejects.toThrow("no_available_network_connections");
		});
	});

	test("switching off the only link in the bond is refused while the modems' links still wait, and goes through once one of them has joined", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		const priorEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "production";
		setBondDisableGuardContext(
			{ isStillReal: () => true, refresh: () => undefined } as never,
			true,
		);
		const conn = { send: () => undefined } as never;
		const off = {
			name: WIRED,
			ip: getNetworkInterfaces()[WIRED]?.ip,
			enabled: false,
		} as never;
		try {
			expect(bonded()).toEqual([WIRED]);
			expect(handleNetif(conn, off)).toMatchObject({
				ok: false,
				reason: "disable_all_refused",
			});

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			expect(handleNetif(conn, off)).toMatchObject({ ok: true });
			expect(bonded()).toEqual([LOWER]);
		} finally {
			setBondDisableGuardContext(undefined, false);
			process.env.NODE_ENV = priorEnv;
		}
	});
});
