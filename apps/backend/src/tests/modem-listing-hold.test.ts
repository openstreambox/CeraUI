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
import fs, {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { logger } from "../helpers/logger.ts";
import * as runner from "../helpers/run.ts";
import { RunTimeoutError } from "../helpers/run.ts";
import { getms } from "../helpers/time.ts";
import { AUTOSTART_RETRY_DELAY } from "../helpers/timing-constants.ts";
import {
	getConfig,
	loadConfig,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import { mmcliBinary } from "../modules/modems/mmcli.ts";
import { rememberModemIdentity } from "../modules/modems/mode-choice-identity.ts";
import { loadModeChoiceKey } from "../modules/modems/mode-choice-key.ts";
import { forgetModemStatusReads } from "../modules/modems/modem-registration.ts";
import {
	modemListReadStarts,
	modemUnitTagForIfname,
	nameModemLinks,
	RETIREMENTS_KEPT,
} from "../modules/modems/modem-unit-key.ts";
import {
	carryPortSettingsToModems,
	discoverModems,
	initModemUpdateLoop,
	setModemPresenceDepsForTest,
	stopModemUpdateLoop,
	whenModemUpdatesSettled,
} from "../modules/modems/modem-update-loop.ts";
import { getModem, setModem } from "../modules/modems/modems-state.ts";
import { resetPhysicalIdentityRegistry } from "../modules/modems/physical-identity.ts";
import { resolveModemPhysicalIdentity } from "../modules/modems/physical-identity-source.ts";
import {
	resetSessionBondOptOutForTest,
	setPersistentBondOptOut,
} from "../modules/network/bond-preference.ts";
import {
	isHeldForModemListing,
	MODEM_LIST_REREAD_MS,
	MODEM_LISTING_HOLD_MS,
	modemLinksWait,
	noteModemListRead,
	resetModemListingHolds,
	setModemListReader,
	whileModemLinksWait,
} from "../modules/network/modem-listing-hold.ts";
import {
	noteNetdevWitness,
	resetNetdevLifetimesForTest,
	retireNetdev,
} from "../modules/network/netdev-lifetime.ts";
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
import { withModemUpdateLock } from "../modules/network/state/device-lock.ts";
import type { ArmedStreamMarkerDeps } from "../modules/streaming/armed-stream-marker.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { genSrtlaBondEntries } from "../modules/streaming/srtla.ts";
import {
	runStreamRestoration,
	settleStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import {
	AUTOSTART_MAX_LINK_ATTEMPTS,
	autoStartStream,
} from "../modules/streaming/streamloop/autostart.ts";
import * as streamloop from "../modules/streaming/streamloop/session.ts";
import {
	prepareSrtlaIpAddresses,
	type SrtlaIpPreparationDeps,
} from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as launcher from "../modules/streaming/streamloop/start-stream.ts";
import { addClient, broadcast, removeClient } from "../rpc/events.ts";
import type { AppWebSocket } from "../rpc/types.ts";
import {
	clearBondNetworkFixture,
	resetBondFixture,
} from "./helpers/bond-toggle-fixture.ts";
import {
	constructedTwinDeps,
	constructedTwins,
} from "./helpers/constructed-usb-twins.ts";
import {
	deleteDeviceKey,
	dropDeviceKey,
	EQUIPMENT,
	listModem,
	loseDeviceKey,
	loseModem,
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

	const rowOf = (id: number) => {
		const modem = getModem(id);
		if (modem === undefined) throw new Error("no such row");
		return modem;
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

	test("when the modem loop stops, nothing asks for the modem list any more; the links that wait still end at their bound", async () => {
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

		setModemListReader(undefined);
		jest.advanceTimersByTime(MODEM_LIST_REREAD_MS * 2);
		expect(reads).toBe(1);
		expect(modemLinksWait()).toBe(true);

		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS);
		} finally {
			warn.mockRestore();
		}
		expect(modemLinksWait()).toBe(false);
	});

	const idleLoop = (reads: { count: number }) => {
		setModemPresenceDepsForTest({
			listModems: async () => {
				reads.count += 1;
				return [];
			},
			registerModem: async () => {},
			refreshStatus: async () => {},
			refreshIdPaths: async () => {},
		});
		return initModemUpdateLoop({
			monitor: { on() {}, off() {}, start() {}, stop() {} },
			autoDiscover: false,
			autoUnlock: false,
			startPoll: false,
		});
	};

	test("stopping the modem loop ends no wait and cancels none: the link is still released at its own bound, with its line, and joins the bond", async () => {
		await upperModemSwitchedOff();
		await idleLoop({ count: 0 });
		jest.useFakeTimers();
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			await boot([socket(lowerSocket, 12)]);
			expect(bonded()).toEqual([WIRED]);

			stopModemUpdateLoop();
			// Not let in at once: it may be the modem that is switched off.
			expect(modemLinksWait()).toBe(true);
			expect(bonded()).toEqual([WIRED]);
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1);
			expect(bonded()).toEqual([WIRED]);

			// And not kept out for good: nobody reads the list any more.
			jest.advanceTimersByTime(1);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
			expect(
				warn.mock.calls.filter(([message]) => message === BOUND_LINE),
			).toHaveLength(1);
		} finally {
			warn.mockRestore();
			jest.useRealTimers();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
		}
	});

	test("a modem loop that is stopped while it starts sets nothing up: a link that waits afterwards asks nobody for the modem list", async () => {
		await upperModemSwitchedOff();
		const reads = { count: 0 };
		try {
			// The start is still clearing what another device key left.
			const starting = idleLoop(reads);
			stopModemUpdateLoop();
			await starting;

			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			expect(modemLinksWait()).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 5));
			await whenModemUpdatesSettled();
			expect(reads.count).toBe(0);

			// A start after that one sets itself up, once.
			await idleLoop(reads);
			await new Promise((resolve) => setTimeout(resolve, 5));
			await whenModemUpdatesSettled();
			expect(reads.count).toBe(1);
		} finally {
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
		}
	});

	test("a modem loop that is stopped during its first read of the modem list does not take up reading for waiting links afterwards", async () => {
		await upperModemSwitchedOff();
		const reads = { count: 0 };
		let answer: (() => void) | undefined;
		setModemPresenceDepsForTest({
			listModems: async () => {
				reads.count += 1;
				if (reads.count === 1)
					await new Promise<void>((resolve) => {
						answer = resolve;
					});
				return [];
			},
			registerModem: async () => {},
			refreshStatus: async () => {},
			refreshIdPaths: async () => {},
		});
		try {
			const starting = initModemUpdateLoop({
				monitor: { on() {}, off() {}, start() {}, stop() {} },
				autoUnlock: false,
				startPoll: false,
			});
			while (answer === undefined)
				await new Promise((resolve) => setTimeout(resolve, 1));
			// The start's own read of the list is under way.
			stopModemUpdateLoop();
			answer();
			await starting;
			expect(reads.count).toBe(1);

			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			expect(modemLinksWait()).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 5));
			await whenModemUpdatesSettled();
			expect(reads.count).toBe(1);
		} finally {
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
		}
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
			expect(modemLinksWait()).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});

	test("no wait without an opt-out filed for a modem", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemLinksWait()).toBe(false);
	});

	test("no wait for an opt-out a release without these keys filed: it is for the port, not for a modem", async () => {
		await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
		const { linkId } = resolveModemPhysicalIdentity(UPPER);
		getConfig().bond_opt_out = { [linkId]: true };
		saveConfig();

		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemLinksWait()).toBe(false);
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
		expect(modemLinksWait()).toBe(false);
	});

	test("no wait for a modem with a usable serial", async () => {
		await upperModemSwitchedOff();
		await boot([
			socket(upperSocket, 11, "A1B2C3D4E5"),
			socket(lowerSocket, 12, "F6G7H8J9K0"),
		]);
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemLinksWait()).toBe(false);
	});

	test("no wait in a boot without a usable device key: the port decides alone", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		resetModemListingHolds();
		loseDeviceKey();
		expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
		expect(modemLinksWait()).toBe(false);
	});

	test("a link that was let in is never held later: ModemManager losing every modem mid-stream takes none out", async () => {
		await upperModemSwitchedOff();
		expect(bonded()).toEqual([WIRED, LOWER].sort());

		loseModem(0, 1);
		expect(bonded()).toEqual([WIRED, LOWER].sort());
		expect(modemLinksWait()).toBe(false);
	});

	test("a modem that is pulled and plugged in again while its link waits is a new link: nothing answered for the device that went away lets it in, and it waits to its own bound", async () => {
		await upperModemSwitchedOff();
		const devices = [socket(upperSocket, 11), socket(lowerSocket, 12)];
		jest.useFakeTimers();
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			await boot(devices);
			expect(bonded()).toEqual([WIRED]);
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1000);
			// Pulled: the interface is still in the table while its device goes.
			retireNetdev(UPPER, true, true);
			expect(bonded()).toEqual([WIRED]);
			// The lower link's bound passes.
			jest.advanceTimersByTime(1000);
			expect(bonded()).toEqual([WIRED, LOWER].sort());

			// Plugged in again: its bound runs from here, no earlier and no later.
			await refreshUsbNetMarkers(
				devices.map((device) => device.ifname),
				constructedTwinDeps(devices),
			);
			attach([UPPER, LOWER, WIRED]);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1000);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
			jest.advanceTimersByTime(1000);
			expect(bonded()).toEqual([WIRED, UPPER, LOWER].sort());
			expect(modemLinksWait()).toBe(false);
		} finally {
			warn.mockRestore();
			jest.useRealTimers();
		}
	});

	test("a wait is for a network device, not for an interface name: one that began before the device was known starts again for the device, asked about or not", () => {
		jest.useFakeTimers();
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		const info = spyOn(logger, "info").mockImplementation(() => logger);
		const asked = "made-up-asked";
		const quiet = "made-up-quiet";
		const waits = (ifname: string) => isHeldForModemListing(ifname, () => true);
		try {
			expect([waits(asked), waits(quiet)]).toEqual([true, true]);
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1000);
			noteNetdevWitness(asked, { ifindex: 41, present: true });
			noteNetdevWitness(quiet, { ifindex: 42, present: true });
			// Asked about again now: its bound runs from here.
			expect(waits(asked)).toBe(true);

			// The bound of the waits that began without a device lets none in.
			jest.advanceTimersByTime(1000);
			expect(warn).not.toHaveBeenCalled();
			expect(waits(quiet)).toBe(true);

			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 2000);
			expect(waits(asked)).toBe(true);
			jest.advanceTimersByTime(1000);
			expect(waits(asked)).toBe(false);
			expect(waits(quiet)).toBe(true);
			jest.advanceTimersByTime(1000);
			expect(waits(quiet)).toBe(false);
			expect(warn).toHaveBeenCalledTimes(2);
		} finally {
			warn.mockRestore();
			info.mockRestore();
			resetModemListingHolds();
			retireNetdev(asked);
			retireNetdev(quiet);
		}
	});

	describe("a link keeps the name the modem list gave it while its network device exists", () => {
		const LEFT_LINE =
			"A modem left the modem list while its link is up; the link keeps that modem's settings";

		/** The upper modem switched off, then both on other port keys and listed. */
		async function switchedOffOnAnotherPortKey(): Promise<void> {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
		}

		test("the modem list losing a modem that is switched off leaves it off: no wait, nothing stored changes, one log line", async () => {
			await switchedOffOnAnotherPortKey();
			const before = readFileSync(configPath, "utf8");
			const info = spyOn(logger, "info");
			try {
				loseModem(4);
				// Its port key in this boot has no entry: only its name says off.
				expect(bonded()).toEqual([WIRED, LOWER].sort());
				expect(netIfBuildMsg()[UPPER]?.enabled).toBe(false);
				expect(modemLinksWait()).toBe(false);

				// Later reads of the list do not have it either.
				await carryPortSettingsToModems();
				noteModemListRead();
				loseModem(4);
				expect(bonded()).toEqual([WIRED, LOWER].sort());
				expect(readFileSync(configPath, "utf8")).toBe(before);
				const said = info.mock.calls.filter(
					([message]) => message === LEFT_LINE,
				);
				expect(said).toEqual([
					[LEFT_LINE, { module: "modems", ifname: UPPER }],
				]);
			} finally {
				info.mockRestore();
			}
		});

		test("the list having it again changes nothing either", async () => {
			await switchedOffOnAnotherPortKey();
			loseModem(4);
			await modemsListed([[7, UPPER, EQUIPMENT.a]]);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
			expect(modemLinksWait()).toBe(false);
		});

		test("a name given before the backend had seen the network device is not taken for that device: the link waits for a read that names it", async () => {
			await upperModemSwitchedOff();
			// A restart in which the modem list is read before the links are seen.
			unlistModems();
			resetModemListingHolds();
			resetSessionBondOptOutForTest();
			forgetLinks();
			restoreDeviceKey();
			await loadConfig();
			listModem(4, LOWER, EQUIPMENT.a);
			listModem(5, UPPER, EQUIPMENT.b);

			await refreshUsbNetMarkers(
				[UPPER, LOWER],
				constructedTwinDeps([socket(upperSocket, 11), socket(lowerSocket, 12)]),
			);
			attach([UPPER, LOWER, WIRED]);
			expect(bonded()).toEqual([WIRED]);
			expect(modemLinksWait()).toBe(true);

			await modemsListed([
				[4, LOWER, EQUIPMENT.a],
				[5, UPPER, EQUIPMENT.b],
			]);
			expect(bonded()).toEqual([WIRED, UPPER].sort());
		});

		/** Both modems are pulled and each goes into the other's socket. */
		async function modemsSwapSockets(): Promise<void> {
			retireNetdev(UPPER, true, true);
			retireNetdev(LOWER, true, true);
			await refreshUsbNetMarkers(
				[UPPER, LOWER],
				constructedTwinDeps([socket(upperSocket, 11), socket(lowerSocket, 12)]),
			);
			attach([UPPER, LOWER, WIRED]);
		}

		test("another network device under the same interface name is a new link: a row that still says the name does not name it, and it waits", async () => {
			await switchedOffOnAnotherPortKey();
			// The modem list still has both rows, each with its old interface name.
			await modemsSwapSockets();
			expect(bonded()).toEqual([WIRED]);
			expect(modemLinksWait()).toBe(true);

			// The list names the modems behind the new devices: the one that is
			// switched off is now in the lower socket.
			loseModem(4, 5);
			await modemsListed([
				[8, LOWER, EQUIPMENT.a],
				[9, UPPER, EQUIPMENT.b],
			]);
			expect(bonded()).toEqual([WIRED, UPPER].sort());
		});

		test("a read of the modem list that began before the old devices went does not name the new ones", async () => {
			await switchedOffOnAnotherPortKey();
			const now = new Map<number, readonly [string, string]>();
			let reads = 0;
			const firstRead = Promise.withResolvers<number[]>();
			setModemPresenceDepsForTest({
				listModems: async () => {
					reads += 1;
					return reads === 1 ? firstRead.promise : [...now.keys()];
				},
				registerModem: async (id) => {
					const modem = now.get(id as number);
					if (modem !== undefined) listModem(id as number, modem[0], modem[1]);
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
				const reconciled = discoverModems();
				await tick();
				// While that read is out, the modems swap sockets.
				await modemsSwapSockets();
				firstRead.resolve([4, 5]);
				await reconciled;
				// The read still had each modem on its old interface name.
				expect(bonded()).toEqual([WIRED]);
				expect(modemLinksWait()).toBe(true);

				// A read that began afterwards names them.
				now.set(8, [LOWER, EQUIPMENT.a]);
				now.set(9, [UPPER, EQUIPMENT.b]);
				await discoverModems();
				expect(bonded()).toEqual([WIRED, UPPER].sort());
			} finally {
				stopModemUpdateLoop();
				await whenModemUpdatesSettled();
				setModemPresenceDepsForTest(null);
			}
		});
	});

	describe("only a read that answered for a modem names its link", () => {
		/** What a status read of each modem answers; one not in here gets none. */
		function modemManagerAnswers(answers: ReadonlyMap<number, string>) {
			return spyOn(runner, "run").mockImplementation(((
				cmd: string,
				args: ReadonlyArray<string> = [],
			) => {
				const flag = args.indexOf("-m");
				if (cmd !== mmcliBinary || flag < 0) return Promise.resolve("");
				const answer = answers.get(Number(args[flag + 1]));
				return answer === undefined
					? Promise.reject(new RunTimeoutError(`${cmd} -K -m`, "", ""))
					: Promise.resolve(answer);
			}) as typeof runner.run);
		}

		const answer = (id: number, ifname: string, equipmentId?: string) =>
			[
				`modem.dbus-path : /org/freedesktop/ModemManager1/Modem/${id}`,
				"modem.generic.model : Made-up",
				...(equipmentId === undefined
					? []
					: [`modem.generic.equipment-identifier : ${equipmentId}`]),
				"modem.generic.state : connected",
				"modem.generic.ports.length : 1",
				`modem.generic.ports.value[1] : ${ifname} (net)`,
				"modem.3gpp.registration-state : home",
			].join("\n");

		/** A row as a read of that modem leaves it, without naming any link. */
		function row(id: number, ifname: string, equipmentId?: string): void {
			setModem(id, {
				ifname,
				name: "Modem",
				sim_network: "",
				network_type: { supported: {}, active: null },
			});
			rememberModemIdentity(id, equipmentId);
		}

		/** The modem loop with its own status reads; `listed` is ModemManager's list. */
		async function loop(
			listed: () => number[],
			register: (id: number) => void = () => {},
		): Promise<void> {
			setModemPresenceDepsForTest({
				listModems: async () => listed(),
				registerModem: async (id) => register(id as number),
				refreshIdPaths: async () => {},
			});
			await initModemUpdateLoop({
				monitor: { on() {}, off() {}, start() {}, stop() {} },
				autoDiscover: false,
				autoUnlock: false,
				startPoll: false,
			});
		}

		let quiet: Array<{ mockRestore(): void }> = [];

		beforeEach(() => {
			quiet = [spyOn(logger, "error").mockImplementation(() => logger)];
		});

		afterEach(async () => {
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
			for (const spy of quiet) spy.mockRestore();
			for (const id of [0, 1, 4, 5, 8, 9]) forgetModemStatusReads(id);
		});

		test("a row whose modem did not answer says what an earlier read saw: it does not name the device that has its interface name now", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			// Both modems restart and come back in each other's place. ModemManager
			// still lists them, and neither answers a status read.
			retireNetdev(UPPER, true, true);
			retireNetdev(LOWER, true, true);
			await refreshUsbNetMarkers(
				[UPPER, LOWER],
				constructedTwinDeps([socket(upperSocket, 11), socket(lowerSocket, 12)]),
			);
			attach([UPPER, LOWER, WIRED]);
			quiet.push(modemManagerAnswers(new Map()));
			await loop(() => [4, 5]);

			// A read that began after the old devices went: only its rows are old.
			await discoverModems();
			expect(bonded()).toEqual([WIRED]);
			expect(modemLinksWait()).toBe(true);

			// Once they answer, the rows are this read's, and the modem that is
			// switched off is the one in the lower socket now.
			quiet.push(
				modemManagerAnswers(
					new Map([
						[4, answer(4, LOWER, EQUIPMENT.a)],
						[5, answer(5, UPPER, EQUIPMENT.b)],
					]),
				),
			);
			setModem(4, { ...rowOf(4), ifname: LOWER });
			setModem(5, { ...rowOf(5), ifname: UPPER });
			await discoverModems();
			expect(bonded()).toEqual([WIRED, UPPER].sort());
			expect(modemLinksWait()).toBe(false);
		});

		test("a modem that is listed before its own key can be made goes on waiting, and is not used when the next read shows it is the one switched off", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11)]);
			expect(bonded()).toEqual([WIRED]);

			// It registers at a moment the device key cannot be read: the read
			// had its equipment identifier, and no tag could be made of it.
			quiet.push(spyOn(logger, "warn").mockImplementation(() => logger));
			loseDeviceKey();
			row(4, UPPER, EQUIPMENT.a);
			restoreDeviceKey();
			nameModemLinks(modemListReadStarts());
			await carryPortSettingsToModems();
			noteModemListRead();
			expect(bonded()).toEqual([WIRED]);
			expect(modemLinksWait()).toBe(true);

			// The next read of the modem gives it its tag.
			quiet.push(
				modemManagerAnswers(new Map([[4, answer(4, UPPER, EQUIPMENT.a)]])),
			);
			await loop(() => [4]);
			await discoverModems();
			expect(modemLinksWait()).toBe(false);
			expect(bonded()).toEqual([WIRED]);
			expect(netIfBuildMsg()[UPPER]?.enabled).toBe(false);
		});

		test("a modem with a row that says nothing about who it is, and never does, is used at the bound, like one that is never listed", async () => {
			await upperModemSwitchedOff();
			jest.useFakeTimers();
			const warn = spyOn(logger, "warn").mockImplementation(() => logger);
			quiet.push(warn);
			await boot([socket(lowerSocket, 12)]);
			await modemsListed([[5, LOWER, undefined]]);
			expect(bonded()).toEqual([WIRED]);

			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1);
			expect(bonded()).toEqual([WIRED]);
			jest.advanceTimersByTime(1);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
			expect(
				warn.mock.calls.filter(([message]) => message === BOUND_LINE),
			).toHaveLength(1);
		});

		test.each([
			["as the status read gives it", ""],
			["ModemManager's own sign for none", "--"],
		])(
			"a modem that ModemManager says has no equipment identifier (%s) does not wait for one: its port decides at once",
			async (_how, reported) => {
				await upperModemSwitchedOff();
				await boot([socket(lowerSocket, 12)]);
				expect(bonded()).toEqual([WIRED]);
				expect(modemLinksWait()).toBe(true);

				await modemsListed([[5, LOWER, reported]]);
				expect(modemLinksWait()).toBe(false);
				expect(bonded()).toEqual([WIRED, LOWER].sort());
			},
		);

		test("a modem that registered while the device had no key gets its own key with the next read that answers, without registering again", async () => {
			await boot([socket(upperSocket, 9), socket(lowerSocket, 10)]);
			// The key file is gone, and the loop has not started yet: nothing may
			// make a new one.
			deleteDeviceKey();
			await loop(() => [0]);
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			loseDeviceKey();
			row(0, UPPER, EQUIPMENT.a);
			expect(nameModemLinks(modemListReadStarts())).toBe(false);
			expect(modemUnitTagForIfname(UPPER)).toBeUndefined();

			// The key can be made now. The row is there already, so the loop
			// refreshes it and does not register the modem a second time.
			restoreDeviceKey();
			let registered = 0;
			quiet.push(
				modemManagerAnswers(new Map([[0, answer(0, UPPER, EQUIPMENT.a)]])),
			);
			await loop(
				() => [0],
				() => {
					registered += 1;
				},
			);
			await discoverModems();
			expect(registered).toBe(0);
			expect(loadModeChoiceKey()).toBeDefined();
			expect(modemUnitTagForIfname(UPPER)).toBeDefined();
			setOff(UPPER);
			expect(
				Object.keys(getConfig().bond_opt_out ?? {}).filter((key) =>
					key.includes("@"),
				),
			).toHaveLength(1);
		});

		test("a link whose name changes has the bond published again, although no wait ended", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			expect(modemLinksWait()).toBe(false);
			quiet.push(
				spyOn(logger, "warn").mockImplementation(() => logger),
				modemManagerAnswers(
					new Map([
						[4, answer(4, UPPER, EQUIPMENT.a)],
						[6, answer(6, LOWER, EQUIPMENT.a)],
					]),
				),
			);
			let published = 0;
			const stop = onNetworkInterfacesChange(() => {
				published += 1;
			});
			try {
				// The modem in the lower socket comes back as another object, and
				// reports the identity the upper one has.
				await loop(
					() => [4, 6],
					(id) => row(id, LOWER, EQUIPMENT.a),
				);
				await discoverModems();
				expect(published).toBe(1);
				expect(modemUnitTagForIfname(UPPER)).toBeUndefined();
				expect(modemUnitTagForIfname(LOWER)).toBeUndefined();

				// A read that changes no name publishes nothing.
				await discoverModems();
				expect(published).toBe(1);
			} finally {
				stop();
			}
		});

		test("the record of devices that went away is bounded: a read that began before what it still holds names nothing, and the next read does", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			const began = modemListReadStarts();
			retireNetdev(UPPER, true, true);
			retireNetdev(LOWER, true, true);
			await refreshUsbNetMarkers(
				[UPPER, LOWER],
				constructedTwinDeps([socket(upperSocket, 11), socket(lowerSocket, 12)]),
			);
			attach([UPPER, LOWER, WIRED]);
			// More names lose their device than the record keeps: the two above
			// are no longer in it.
			for (let n = 0; n < RETIREMENTS_KEPT; n += 1)
				retireNetdev(`made-up${n}`, true, true);

			// The rows are as the read that began before all of that left them.
			expect(nameModemLinks(began)).toBe(false);
			expect(modemUnitTagForIfname(UPPER)).toBeUndefined();
			expect(modemUnitTagForIfname(LOWER)).toBeUndefined();
			expect(bonded()).toEqual([WIRED]);
			expect(modemLinksWait()).toBe(true);

			loseModem(4, 5);
			await modemsListed([
				[8, LOWER, EQUIPMENT.a],
				[9, UPPER, EQUIPMENT.b],
			]);
			expect(bonded()).toEqual([WIRED, UPPER].sort());
		});
	});

	describe("a stream that returns after the backend was restarted", () => {
		// The restart ended the sender with the backend. What is left is the
		// record that a stream was live, and the restoration launches it again.
		const BOOT_ID = "11111111-1111-4111-8111-111111111111";
		const markerPath = () => join(dirname(configPath), "stream.armed.json");
		const marker = (): ArmedStreamMarkerDeps => ({
			markerPath: markerPath(),
			readMarker: (path) =>
				existsSync(path) ? readFileSync(path, "utf8") : undefined,
			writeMarker: (path, contents) => writeFileSync(path, contents),
			removeMarker: (path) => rmSync(path, { force: true }),
			readBootId: () => BOOT_ID,
		});

		function streamWasLive(): void {
			fs.writeFileSync(
				markerPath(),
				JSON.stringify({
					armedAt: 1_000,
					bootId: BOOT_ID,
					config: {
						delay: 0,
						pipeline: "hdmi",
						acodec: "opus",
						asrc: "Auto",
						srtla_addr: "ingest.example.tv",
						srtla_port: 5000,
						srt_streamid: "abc",
						srt_latency: 2000,
						max_br: 6000,
						resolution: "1080p",
						framerate: 30,
						source: "/dev/video0",
					},
				}),
			);
		}

		/** The restoration as it runs; `written` gets each link list for the sender. */
		async function restore(written: string[][]) {
			const spies = [
				spyOn(streaming, "validateConfig").mockResolvedValue({
					pipeline: {} as never,
					srtlaAddr: RECEIVER,
					srtlaPort: 5000,
					streamid: "constructed",
				}),
				spyOn(srtla, "publishSrtlaBond").mockImplementation(async (entries) => {
					written.push(entries.map((entry) => entry.iface).sort());
					return {
						ok: true,
						generation: 1,
						changed: true,
						sidecarPath: join(dirname(configPath), "bind-map.json"),
					};
				}),
				spyOn(srtla, "resolveSrtla").mockResolvedValue(RECEIVER),
				spyOn(launcher, "startStream").mockResolvedValue({ success: true }),
				spyOn(streamloop, "followNetworkChanges").mockImplementation(() => {}),
				// The admitted launch runs: it publishes the links for the sender.
				spyOn(orchestrator, "startStreamSession").mockImplementation(
					async (request) => {
						await request.launch({ attemptId: "restore", generation: 1 });
						return { result: "started" } as never;
					},
				),
			];
			try {
				return await runStreamRestoration(
					{
						marker: marker(),
						runtimeState: async () => "idle",
						lifecycleState: () => "idle",
						awaitRecovery: async () => {},
						reconnect: async () => false,
						publish: () => {},
						now: () => 1_000,
					},
					"service_restart",
				);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		}

		afterEach(() => settleStreamRestoration());

		test("with another link up it returns at once on that link; the modems join when the list names them, and the one that is switched off is in no list", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			streamWasLive();
			const written: string[][] = [];

			// Nothing lists a modem while this runs: it does not wait for them.
			expect(await restore(written)).toMatchObject({ result: "recovered" });
			expect(written).toEqual([[WIRED]]);
			expect(bonded()).toEqual([WIRED]);

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
		});

		test("on modem links only it waits for the list, and returns without the modem that is switched off", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			streamWasLive();
			const written: string[][] = [];

			const restoring = restore(written);
			for (let turn = 0; turn < 20; turn += 1) await tick();
			expect(written).toEqual([]);

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			expect(await restoring).toMatchObject({ result: "recovered" });
			expect(written).toEqual([[LOWER]]);
		});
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

			await whileModemLinksWait(() => false);
			expect(reads).toBe(1);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
		} finally {
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
		}
	});

	test("a read for a waiting link does not take the place of modem work that already waits for its turn", async () => {
		await upperModemSwitchedOff();
		let reads = 0;
		setModemPresenceDepsForTest({
			listModems: async () => {
				reads += 1;
				return [];
			},
			registerModem: async () => {},
			refreshStatus: async () => {},
			refreshIdPaths: async () => {},
		});
		await initModemUpdateLoop({
			monitor: { on() {}, off() {}, start() {}, stop() {} },
			autoDiscover: false,
			autoUnlock: false,
			startPoll: false,
		});
		const running = Promise.withResolvers<void>();
		try {
			// Modem work runs, and a save waits behind it.
			const first = withModemUpdateLock(() => running.promise);
			let saved = false;
			const save = withModemUpdateLock(async () => {
				saved = true;
			});

			// Links begin to wait and ask for a read of the modem list.
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
			expect(modemLinksWait()).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 5));

			running.resolve();
			await first;
			await save;
			expect(saved).toBe(true);
			expect(reads).toBe(0);
		} finally {
			running.resolve();
			stopModemUpdateLoop();
			await whenModemUpdatesSettled();
			setModemPresenceDepsForTest(null);
		}
	});

	const lastNetif = (sent: readonly string[]) =>
		sent
			.map((message) => JSON.parse(message) as Record<string, unknown>)
			.filter((frame) => "netif" in frame)
			.at(-1)?.netif as Record<string, { enabled: boolean }> | undefined;

	test("an open page is told when a wait ends: the link it showed as not used for bonding shows as used", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)]);
		const sent: string[] = [];
		const page = {
			data: { isAuthenticated: true, lastActive: getms() },
			send: (message: string) => {
				sent.push(message);
			},
		} as unknown as AppWebSocket;
		addClient(page);
		try {
			// What the page was told last: the link waits and is not used.
			broadcast("netif", netIfBuildMsg());
			expect(lastNetif(sent)?.[LOWER]?.enabled).toBe(false);
			sent.length = 0;

			await modemsListed([[5, LOWER, EQUIPMENT.b]]);
			await tick();
			expect(lastNetif(sent)?.[LOWER]?.enabled).toBe(true);
			expect(lastNetif(sent)?.[UPPER]?.enabled).toBe(false);
		} finally {
			removeClient(page);
		}
	});

	test("a Start at boot does not count a link that waits as no link: it checks again when the wait ends", async () => {
		await upperModemSwitchedOff();
		await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
		expect(bonded()).toEqual([]);
		const failed = spyOn(events, "emitEvent").mockImplementation(() => {});
		const live = spyOn(streaming, "getIsStreaming").mockReturnValue(false);
		// Whatever the list says after the wait, this Start ends at its last check:
		// with automatic reconnect switched off nothing waits for a link after it.
		const links = spyOn(srtla, "genSrtlaIpList").mockReturnValue([]);
		getConfig().auto_reconnect = false;
		try {
			const started = autoStartStream(AUTOSTART_MAX_LINK_ATTEMPTS);
			await tick();
			await tick();
			expect(failed).not.toHaveBeenCalled();

			await modemsListed([
				[4, UPPER, EQUIPMENT.a],
				[5, LOWER, EQUIPMENT.b],
			]);
			await started;
			expect(links.mock.calls.length).toBeGreaterThan(1);
			expect(failed.mock.calls).toEqual([
				["stream_autostart_failed", { reason: "network_links_unavailable" }],
			]);
		} finally {
			delete getConfig().auto_reconnect;
			failed.mockRestore();
			live.mockRestore();
			links.mockRestore();
		}
	});

	describe("a Start at boot", () => {
		/**
		 * The Start at boot as it runs, up to its launch: `starts` gets the links
		 * in the bond each time it launches.
		 */
		async function atBoot(
			starts: string[][],
			run: () => Promise<unknown>,
		): Promise<void> {
			const spies = [
				spyOn(streaming, "getIsStreaming").mockReturnValue(false),
				spyOn(streaming, "validateConfig").mockResolvedValue({
					pipeline: {} as never,
					srtlaAddr: RECEIVER,
					srtlaPort: 5000,
					streamid: "constructed",
				}),
				spyOn(orchestrator, "startStreamSession").mockImplementation(
					async () => {
						starts.push(bonded());
						return { result: "started" } as never;
					},
				),
			];
			try {
				await run();
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		}

		test("with no modem present and no other link nothing waits: it sets its retry as before, and no other timer", async () => {
			await upperModemSwitchedOff();
			await boot([], false);
			expect(modemLinksWait()).toBe(false);
			const starts: string[][] = [];
			const timers = spyOn(globalThis, "setTimeout").mockImplementation(
				(() => 0) as never,
			);
			try {
				await atBoot(starts, () => autoStartStream(1));
				expect(timers.mock.calls.map((call) => call[1])).toEqual([
					AUTOSTART_RETRY_DELAY,
				]);
			} finally {
				timers.mockRestore();
			}
			expect(starts).toEqual([]);
		});

		test("with no modem present and another link it starts at once, also with an 'off' filed for a modem that is away", async () => {
			await upperModemSwitchedOff();
			await boot([]);
			const starts: string[][] = [];
			const timers = spyOn(globalThis, "setTimeout");
			try {
				await atBoot(starts, () => autoStartStream(1));
				expect(timers).not.toHaveBeenCalled();
			} finally {
				timers.mockRestore();
			}
			expect(starts).toEqual([[WIRED]]);
		});

		test.each([
			["the one that is switched off", upperSocket, 11],
			["another one", lowerSocket, 12],
		] as const)(
			"on one modem that the list never names (%s) it waits to the bound and then starts on it, as before this wait existed",
			async (_which, modem, portNumber) => {
				await upperModemSwitchedOff();
				jest.useFakeTimers();
				await boot([socket(modem, portNumber)], false);
				expect(modemLinksWait()).toBe(true);
				const starts: string[][] = [];

				const started = atBoot(starts, () => autoStartStream(1));
				jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 1);
				for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
				expect(starts).toEqual([]);

				jest.advanceTimersByTime(1);
				await started;
				expect(starts).toEqual([[modem.ifname]]);
			},
		);

		test("with another link, a modem that the list never names does not hold it up: it starts at once and the modem's link joins at the bound", async () => {
			await upperModemSwitchedOff();
			jest.useFakeTimers();
			await boot([socket(lowerSocket, 12)]);
			const starts: string[][] = [];

			await atBoot(starts, () => autoStartStream(1));
			expect(starts).toEqual([[WIRED]]);

			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS);
			expect(bonded()).toEqual([WIRED, LOWER].sort());
		});

		test("each of its five checks waits no longer than the bound from that check's start: with links that begin to wait one after another it gives up 79 s after its own start, and not before", async () => {
			await upperModemSwitchedOff();
			jest.useFakeTimers();
			const failed = spyOn(events, "emitEvent").mockImplementation(() => {});
			const quiet = [
				spyOn(logger, "error").mockImplementation(() => logger),
				spyOn(logger, "warn").mockImplementation(() => logger),
			];
			const sockets = new Map<string, Device>([
				[UPPER, socket(upperSocket, 11)],
				[LOWER, socket(lowerSocket, 12)],
			]);
			const up = new Set<string>();
			/** A modem is pulled and plugged in again: a new link, a new wait. */
			const replug = async (ifname: string): Promise<void> => {
				if (up.has(ifname)) retireNetdev(ifname, true, true);
				up.add(ifname);
				await refreshUsbNetMarkers(
					[...up],
					constructedTwinDeps(
						[...up].map((name) => sockets.get(name) as Device),
					),
				);
				attach([...up]);
			};
			const WORST_CASE_S = 79;
			expect(WORST_CASE_S * 1000).toBe(
				AUTOSTART_MAX_LINK_ATTEMPTS * MODEM_LISTING_HOLD_MS +
					(AUTOSTART_MAX_LINK_ATTEMPTS - 1) * AUTOSTART_RETRY_DELAY,
			);
			const starts: string[][] = [];
			const gaveUp = () =>
				failed.mock.calls.filter(
					([event]) => event === "stream_autostart_failed",
				);
			try {
				await boot([], false);
				// With automatic reconnect on, it goes on waiting after its last check.
				getConfig().auto_reconnect = false;
				await replug(UPPER);
				await atBoot(starts, async () => {
					// Its later checks run by themselves, each from its own timer.
					const firstCheck = autoStartStream(1);
					// Its own start: the first check's bound runs from here.
					for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
					// Each link waits 14 s and is pulled before its own bound, so at
					// every one of the Start's checks a link waits and none can be
					// used.
					for (let second = 1; second <= WORST_CASE_S; second += 1) {
						expect([second, gaveUp()]).toEqual([second, []]);
						jest.advanceTimersByTime(1000);
						for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
						if (second % 14 === 10) await replug(LOWER);
						if (second % 14 === 0) await replug(UPPER);
						for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
						// A link that waits is in no bond, at any second of this.
						expect([second, bonded()]).toEqual([second, []]);
					}
					await firstCheck;
				});
				expect(gaveUp()).toEqual([
					["stream_autostart_failed", { reason: "network_links_unavailable" }],
				]);
				expect(starts).toEqual([]);
			} finally {
				delete getConfig().auto_reconnect;
				failed.mockRestore();
				for (const spy of quiet) spy.mockRestore();
			}
		});

		test("a Start pressed while the Start at boot waits: the Start at boot does not start a second time", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			const starts: string[][] = [];
			const failed = spyOn(events, "emitEvent").mockImplementation(() => {});
			try {
				await atBoot(starts, async () => {
					const atBootStart = autoStartStream(1);
					await tick();
					// The pressed Start has the stream by the time the list is read.
					spyOn(streaming, "getIsStreaming").mockReturnValue(true);
					await modemsListed([
						[4, UPPER, EQUIPMENT.a],
						[5, LOWER, EQUIPMENT.b],
					]);
					await atBootStart;
				});
				expect(starts).toEqual([]);
				expect(failed).not.toHaveBeenCalled();
			} finally {
				failed.mockRestore();
			}
		});

		test("the Start at boot and a pressed Start that both wait go ahead with the same read of the list, each once", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			const starts: string[][] = [];
			const first: string[][] = [];
			const second: string[][] = [];

			await atBoot(starts, async () => {
				const waiting = [autoStartStream(1), launch(first), launch(second)];
				for (let turn = 0; turn < 5; turn += 1) await tick();
				expect([starts, first, second]).toEqual([[], [], []]);

				await modemsListed([
					[4, UPPER, EQUIPMENT.a],
					[5, LOWER, EQUIPMENT.b],
				]);
				await Promise.all(waiting);
			});
			expect([starts, first, second]).toEqual([
				[[LOWER]],
				[[LOWER]],
				[[LOWER]],
			]);
			expect(modemLinksWait()).toBe(false);
		});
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

		test("it goes ahead with the first link that joins, while another still waits", async () => {
			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			const written: string[][] = [];

			const started = launch(written);
			await tick();
			await modemsListed([[5, LOWER, EQUIPMENT.b]]);
			await started;
			expect(written).toEqual([[LOWER]]);
			expect(modemLinksWait()).toBe(true);
		});

		test("it goes ahead as soon as another link comes up, and does not wait behind the modems", async () => {
			await upperModemSwitchedOff();
			jest.useFakeTimers();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			const written: string[][] = [];

			const started = launch(written);
			jest.advanceTimersByTime(2_000);
			for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
			expect(written).toEqual([]);

			// Ethernet is plugged in; no modem has been named, and no wait ended.
			attach([UPPER, LOWER, WIRED]);
			await started;
			expect(written).toEqual([[WIRED]]);
			expect(modemLinksWait()).toBe(true);
		});

		test("it waits no longer than the bound from its own start, whatever began to wait since", async () => {
			await upperModemSwitchedOff();
			jest.useFakeTimers();
			await boot([socket(upperSocket, 11)], false);
			const started = launch([]);
			const outcome = started.then(
				() => "started",
				(error: Error) => error.message,
			);

			// Ten seconds in, the other modem comes up and begins its own wait,
			// and the list names the first: it is the one that is switched off.
			jest.advanceTimersByTime(10_000);
			await refreshUsbNetMarkers(
				[UPPER, LOWER],
				constructedTwinDeps([socket(upperSocket, 11), socket(lowerSocket, 12)]),
			);
			attach([UPPER, LOWER]);
			await modemsListed([[4, UPPER, EQUIPMENT.a]]);
			expect(modemLinksWait()).toBe(true);

			// At its own bound the Start gives its answer; the other link's wait
			// runs for ten more seconds.
			jest.advanceTimersByTime(MODEM_LISTING_HOLD_MS - 10_000);
			expect(await outcome).toBe("no_available_network_connections");
			expect(modemLinksWait()).toBe(true);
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

		test("it sets its bound only when it has to wait: not with no link waiting, and not when a link can carry the stream already", async () => {
			await boot([], false);
			const timers = spyOn(globalThis, "setTimeout");
			try {
				expect(modemLinksWait()).toBe(false);
				expect(await whileModemLinksWait(() => false)).toBe(false);
				expect(timers).not.toHaveBeenCalled();
			} finally {
				timers.mockRestore();
			}

			await upperModemSwitchedOff();
			await boot([socket(upperSocket, 11), socket(lowerSocket, 12)], false);
			expect(modemLinksWait()).toBe(true);
			const again = spyOn(globalThis, "setTimeout");
			try {
				expect(await whileModemLinksWait(() => true)).toBe(false);
				expect(again).not.toHaveBeenCalled();
			} finally {
				again.mockRestore();
			}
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
