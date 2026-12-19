/**
 * A modem's settings land on that modem's profile after ModemManager numbers
 * its modems again.
 *
 * Bench, ROCK 5B+ with two modems: CeraUI's no-data recovery restarted
 * ModemManager. Before it, Modem/0 was a Dell (Foxconn) modem and Modem/1 the
 * FM350-GL; after it, the FM350-GL was Modem/0 and the Dell Modem/1. Both
 * indexes were still listed, so the status poll only refreshed the two rows,
 * and each row kept the NetworkManager profile it had resolved at registration.
 * The next save from the page aimed at the Dell (index 1) modified the
 * FM350-GL's profile and emptied its APN.
 *
 * Pinned here: the poll notices that an index names another modem, publishes
 * the row as gone and registers the index again, so the row holds the profile
 * of the modem now at that index; and a save that runs before the poll has
 * caught up is refused instead of writing the other modem's profile.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";

import * as runner from "../helpers/run.ts";
import type { Modem, ModemId } from "../modules/modems/mmcli.ts";
import {
	type ModemInfo,
	mmcliBinary,
	mmcliParseSep,
	mmGetModem,
} from "../modules/modems/mmcli.ts";
import { setModemReadyActivationDepsForTest } from "../modules/modems/modem-ready-activation.ts";
import {
	modemReadNamesAnotherModem,
	refreshModemStatus,
} from "../modules/modems/modem-registration.ts";
import {
	runModemStatusPoll,
	setModemPresenceDepsForTest,
} from "../modules/modems/modem-update-loop.ts";
import {
	applyModemConfig,
	type ModemApplyDeps,
} from "../modules/modems/modems.ts";
import * as modemsState from "../modules/modems/modems-state.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	onModemsChange,
	setModemsState,
} from "../modules/modems/state/modems-state-cache.ts";

type Physical = "dell" | "fm350";

interface Hardware {
	readonly deviceId: string;
	readonly ifname: string;
	readonly model: string;
	/** The NetworkManager profile bound to this modem's device identifier. */
	readonly profile: string;
}

const HARDWARE: Readonly<Record<Physical, Hardware>> = {
	dell: {
		deviceId: "1f0c55a9e1d1d0f1b0e2dd1e1a5c9b8e7f6a0001",
		ifname: "wwan0",
		model: "DW5931e",
		profile: "0d3e4c1a-dell-profile",
	},
	fm350: {
		deviceId: "9a7b5c3d1e0f2a4b6c8d0e1f3a5b7c9d1e3f0002",
		ifname: "enx001122334455",
		model: "FM350-GL",
		profile: "6b2f1d9e-fm350-profile",
	},
};

const BEFORE_RESTART: Readonly<Record<ModemId, Physical>> = {
	0: "dell",
	1: "fm350",
};
const AFTER_RESTART: Readonly<Record<ModemId, Physical>> = {
	0: "fm350",
	1: "dell",
};

/** Which physical modem ModemManager has at each index right now. */
let numbering: Readonly<Record<ModemId, Physical>> = BEFORE_RESTART;
let registrations: ModemId[] = [];

function modemText(id: ModemId): string {
	const hw = HARDWARE[numbering[id] as Physical];
	return [
		`modem.dbus-path                                 : /org/freedesktop/ModemManager1/Modem/${id}`,
		`modem.generic.device-identifier                 : ${hw.deviceId}`,
		`modem.generic.model                             : ${hw.model}`,
		`modem.generic.sim                               : /org/freedesktop/ModemManager1/SIM/${id}`,
		"modem.generic.state                             : registered",
		"modem.generic.ports.length                      : 2",
		`modem.generic.ports.value[1]                    : cdc-wdm${id} (mbim)`,
		`modem.generic.ports.value[2]                    : ${hw.ifname} (net)`,
		"modem.generic.supported-modes.length            : 1",
		"modem.generic.supported-modes.value[1]          : allowed: 3g, 4g; preferred: 4g",
		"modem.generic.current-modes                     : allowed: 3g, 4g; preferred: 4g",
		"modem.generic.access-technologies.length        : 1",
		"modem.generic.access-technologies.value[1]      : lte",
		"modem.generic.signal-quality.value              : 60",
		"modem.3gpp.operator-name                        : Test Carrier",
		"modem.3gpp.registration-state                   : home",
	].join("\n");
}

function listText(): string {
	const ids = Object.keys(numbering).map(Number);
	return [
		`modem-list.length : ${ids.length}`,
		...ids.map(
			(id, n) =>
				`modem-list.value[${n + 1}] : /org/freedesktop/ModemManager1/Modem/${id}`,
		),
	].join("\n");
}

/**
 * What registration keeps of a modem: its interface, and the profile looked up
 * by its device identifier (`gsmConnections.byDevice`). The real registration
 * also notes the device identifier the row registered with.
 */
async function fakeRegister(id: ModemId): Promise<void> {
	registrations.push(id);
	const info = await mmGetModem(id);
	if (!info) return;
	const deviceId = info["modem.generic.device-identifier"];
	const hw = Object.values(HARDWARE).find((h) => h.deviceId === deviceId);
	if (!hw) return;
	setModem(id, row(hw));
	// Absent on code that never noted it; the row then holds only its interface.
	const remember = (modemsState as Record<string, unknown>)
		.rememberModemDeviceId as
		| ((id: ModemId, deviceId: string) => void)
		| undefined;
	remember?.(id, deviceId);
}

function row(hw: Hardware): Modem {
	return {
		ifname: hw.ifname,
		name: hw.model,
		model: hw.model,
		sim_network: "Test Carrier",
		network_type: {
			supported: { "4g3g": { allowed: "3g|4g", preferred: "4g" } },
			active: "4g3g",
		},
		config: {
			conn: hw.profile,
			autoconfig: false,
			apn: hw === HARDWARE.dell ? "dell.apn" : "fm350.apn",
			username: "",
			password: "",
			roaming: false,
			network: "",
		},
	} as unknown as Modem;
}

async function registerBoth(): Promise<void> {
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	await fakeRegister(0);
	await fakeRegister(1);
	const snapshot: Record<number, Modem> = {};
	for (const id of getModemIds()) snapshot[id] = getModem(id) as Modem;
	setModemsState(snapshot);
	registrations = [];
}

describe("ModemManager numbers its modems again (restart swap)", () => {
	const readSim = mock(async (_id: ModemId) => undefined);

	beforeEach(async () => {
		numbering = BEFORE_RESTART;
		registrations = [];
		readSim.mockClear();
		setModemReadyActivationDepsForTest({ readSim });
		setModemPresenceDepsForTest({
			listModems: async () => Object.keys(numbering).map(Number),
			registerModem: fakeRegister,
			refreshStatus: refreshModemStatus,
			refreshIdPaths: async () => {},
		});
		spyOn(runner, "run").mockImplementation(async (binary, args) => {
			if (binary !== mmcliBinary) return "";
			if (args.includes("-L")) return listText();
			const m = args.indexOf("-m");
			if (m >= 0) return modemText(Number(args[m + 1]));
			return "";
		});
		await registerBoth();
	});

	afterEach(() => {
		setModemPresenceDepsForTest(null);
		setModemReadyActivationDepsForTest(null);
		spyOn(runner, "run").mockRestore();
	});

	afterAll(() => {
		for (const id of getModemIds()) removeModem(id);
		setModemsState({});
	});

	test("before the restart each row holds its own modem's profile", () => {
		expect(getModem(0)?.config?.conn).toBe(HARDWARE.dell.profile);
		expect(getModem(1)?.config?.conn).toBe(HARDWARE.fm350.profile);
	});

	test("the status poll re-registers both indexes with the profile of the modem now there", async () => {
		numbering = AFTER_RESTART;

		const seen: Array<{ added: number[]; removed: number[] }> = [];
		const unsub = onModemsChange((diff) => {
			seen.push({
				added: diff.added.map((e) => e.id).sort(),
				removed: diff.removed.map((e) => e.id).sort(),
			});
		});
		await runModemStatusPoll();
		unsub();

		// The page's id 1 is the Dell now: its save must reach the Dell's profile.
		expect(getModem(1)?.config?.conn).toBe(HARDWARE.dell.profile);
		expect(getModem(1)?.ifname).toBe(HARDWARE.dell.ifname);
		expect(getModem(0)?.config?.conn).toBe(HARDWARE.fm350.profile);
		expect(getModem(0)?.ifname).toBe(HARDWARE.fm350.ifname);
		expect(registrations.sort()).toEqual([0, 1]);
		// Clients take a full descriptor only for an added id, so the old rows
		// are published as gone and the new ones as added.
		expect(seen.flatMap((d) => d.removed).sort()).toEqual([0, 1]);
		expect(seen.flatMap((d) => d.added).sort()).toEqual([0, 1]);
	});

	test("a poll with the same numbering keeps both rows", async () => {
		await runModemStatusPoll();

		expect(registrations).toEqual([]);
		expect(getModem(0)?.config?.conn).toBe(HARDWARE.dell.profile);
		expect(getModem(1)?.config?.conn).toBe(HARDWARE.fm350.profile);
	});
});

describe("a save that runs before the poll caught up", () => {
	const writes: string[] = [];

	function deps(read: ModemApplyDeps["readModemInfo"]): ModemApplyDeps {
		return {
			writeConnection: async (uuid, _config, _carrier, beforeWrite) => {
				await beforeWrite?.();
				writes.push(uuid);
				return true;
			},
			readConnectionHold: async () => "held",
			enforceAcrossProfiles: async () => 0,
			disconnect: async () => true,
			connect: async () => true,
			setNetworkTypes: async () => true,
			autoconfigSupported: () => true,
			readModemInfo: read,
		};
	}

	const SAVE_FOR_INDEX_1 = {
		device: 1,
		network_type: "4g3g",
		roaming: false,
		network: "",
		autoconfig: false,
		apn: "dell.apn",
		username: "",
		password: "",
	};

	beforeEach(async () => {
		writes.length = 0;
		numbering = BEFORE_RESTART;
		spyOn(runner, "run").mockImplementation(async (binary, args) => {
			if (binary !== mmcliBinary) return "";
			const m = args.indexOf("-m");
			if (m >= 0) return modemText(Number(args[m + 1]));
			return "";
		});
		setModemPresenceDepsForTest(null);
		await registerBoth();
	});

	afterEach(() => {
		spyOn(runner, "run").mockRestore();
	});

	afterAll(() => {
		for (const id of getModemIds()) removeModem(id);
		setModemsState({});
	});

	test("a read that names another modem refuses the save and writes nothing", async () => {
		numbering = AFTER_RESTART;

		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(async (id) => (await mmGetModem(id)) ?? undefined),
		);

		expect(outcome).toEqual({ ok: false, reason: "unconfigured_modem" });
		expect(writes).toEqual([]);
	});

	test("a read that names the same modem saves to its profile", async () => {
		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(async (id) => (await mmGetModem(id)) ?? undefined),
		);

		expect(outcome.ok).toBe(true);
		expect(writes).toEqual([HARDWARE.fm350.profile]);
	});

	test("an unreadable modem saves as before", async () => {
		numbering = AFTER_RESTART;

		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(async () => undefined),
		);

		expect(outcome.ok).toBe(true);
		expect(writes).toEqual([HARDWARE.fm350.profile]);
	});
});

describe("which read names another modem", () => {
	const ID: ModemId = 7;
	const ROW = { ifname: "wwan0" };

	function read(deviceId: string, ifname: string | undefined): ModemInfo {
		const ports = ifname
			? ["cdc-wdm0 (mbim)", `${ifname} (net)`]
			: ["cdc-wdm0 (mbim)"];
		return mmcliParseSep(
			[
				`modem.generic.device-identifier : ${deviceId}`,
				`modem.generic.ports.length : ${ports.length}`,
				...ports.map((p, n) => `modem.generic.ports.value[${n + 1}] : ${p}`),
			].join("\n"),
		) as unknown as ModemInfo;
	}

	afterEach(() => modemsState.rememberModemDeviceId(ID, undefined));

	test("the same identifier and interface name the same modem", () => {
		modemsState.rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("aaaa", "wwan0"))).toBe(
			false,
		);
	});

	test("another identifier names another modem, on the same interface name", () => {
		modemsState.rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("bbbb", "wwan0"))).toBe(
			true,
		);
	});

	test("another interface names another modem of the same build", () => {
		modemsState.rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("aaaa", "wwan1"))).toBe(
			true,
		);
	});

	test("a row without a noted identifier goes by the interface", () => {
		expect(modemReadNamesAnotherModem(ID, ROW, read("bbbb", "wwan0"))).toBe(
			false,
		);
		expect(modemReadNamesAnotherModem(ID, ROW, read("bbbb", "wwan1"))).toBe(
			true,
		);
	});

	test("a read without a network port says nothing about the interface", () => {
		modemsState.rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("aaaa", undefined))).toBe(
			false,
		);
	});
});
