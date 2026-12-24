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
 * caught up is refused instead of writing the other modem's profile. A restart
 * while a save is under way, with two FM350-GL in the box, puts no attach APN
 * into the other one.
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

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import * as runner from "../helpers/run.ts";
import * as mockService from "../mocks/mock-service.ts";
import type { Modem, ModemId } from "../modules/modems/mmcli.ts";
import {
	type ModemInfo,
	mmcliBinary,
	mmcliParseSep,
	mmGetModem,
} from "../modules/modems/mmcli.ts";
import {
	runModemReadyActivations,
	setModemReadyActivationDepsForTest,
} from "../modules/modems/modem-ready-activation.ts";
import { refreshModemStatus } from "../modules/modems/modem-registration.ts";
import { buildModemsWireMessage } from "../modules/modems/modem-status.ts";
import {
	runModemStatusPoll,
	setModemPresenceDepsForTest,
} from "../modules/modems/modem-update-loop.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import * as modemsModule from "../modules/modems/modems.ts";
import {
	applyModemConfig,
	defaultModemApplyDeps,
	type ModemApplyDeps,
} from "../modules/modems/modems.ts";
import * as modemsState from "../modules/modems/modems-state.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import * as mutationJournal from "../modules/modems/mutation-journal.ts";
import * as mutationLease from "../modules/modems/mutation-lease.ts";
import {
	onModemsChange,
	setModemsState,
} from "../modules/modems/state/modems-state-cache.ts";
import * as usagePolicy from "../modules/modems/usage-policy.ts";
import {
	getCachedUsagePolicy,
	resetUsagePolicyState,
	usagePolicySlotKey,
} from "../modules/modems/usage-policy.ts";
import * as deviceLock from "../modules/network/state/device-lock.ts";
import { resetLifecycleInterlock } from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import { configureModemProcedure } from "../rpc/procedures/modems.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

type Physical = "dell" | "fm350" | "fm350b" | "fm350twin";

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
	fm350b: {
		deviceId: "4c2d6e8f0a1b3c5d7e9f1a2b4c6d8e0f2a4b0003",
		ifname: "enx001122334466",
		model: "FM350-GL",
		profile: "8d4a3c2b-fm350b-profile",
	},
	/** A second FM350-GL whose device identifier is the first one's. */
	fm350twin: {
		deviceId: "9a7b5c3d1e0f2a4b6c8d0e1f3a5b7c9d1e3f0002",
		ifname: "enx001122334477",
		model: "FM350-GL",
		profile: "5e1c7a3f-fm350twin-profile",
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
	const ports = info["modem.generic.ports"] ?? [];
	const hw = Object.values(HARDWARE).find(
		(h) => h.deviceId === deviceId && ports.includes(`${h.ifname} (net)`),
	);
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
			supported: {
				"4g3g": { allowed: "3g|4g", preferred: "4g" },
				"4g": { allowed: "4g", preferred: "none" },
			},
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
		status: {
			connection: "connected",
			network: "Test Carrier",
			network_type: "4G",
			signal: 60,
			roaming: false,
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

	test("a modem that cannot be read refuses the save and writes nothing", async () => {
		numbering = AFTER_RESTART;

		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(async () => undefined),
		);

		expect(outcome).toEqual({ ok: false, reason: "unconfigured_modem" });
		expect(writes).toEqual([]);
	});

	test("a network type change goes to the saved modem when the numbering holds", async () => {
		const modeWrites: number[] = [];
		const outcome = await applyModemConfig(
			{ ...SAVE_FOR_INDEX_1, network_type: "4g" },
			{
				...deps(async (id) => (await mmGetModem(id)) ?? undefined),
				setNetworkTypes: async (device) => {
					modeWrites.push(device);
					return true;
				},
			},
		);

		expect(outcome.ok).toBe(true);
		expect(modeWrites).toEqual([1]);
	});

	test("a swap after the profile write puts the network type on neither modem", async () => {
		const modeWrites: number[] = [];
		const dialled: string[] = [];
		const outcome = await applyModemConfig(
			{ ...SAVE_FOR_INDEX_1, network_type: "4g" },
			{
				...deps(async (id) => (await mmGetModem(id)) ?? undefined),
				writeConnection: async (uuid, _config, _carrier, beforeWrite) => {
					await beforeWrite?.();
					writes.push(uuid);
					// ModemManager restarts while NetworkManager writes the profile.
					numbering = AFTER_RESTART;
					return true;
				},
				setNetworkTypes: async (device) => {
					modeWrites.push(device);
					return true;
				},
				connect: async (uuid) => {
					dialled.push(uuid);
					return true;
				},
				readActivation: async () => "idle",
				readRegistered: async () => true,
			},
		);

		expect(writes).toEqual([HARDWARE.fm350.profile]);
		expect(modeWrites).toEqual([]);
		expect(dialled).toEqual([]);
		expect(outcome).toEqual({ ok: false, reason: "write_failed" });
	});

	test("a modem that cannot be read after the profile write gets no network type write", async () => {
		const modeWrites: number[] = [];
		let reads = 0;
		const outcome = await applyModemConfig(
			{ ...SAVE_FOR_INDEX_1, network_type: "4g" },
			{
				...deps(async (id) => {
					reads++;
					return reads === 1
						? ((await mmGetModem(id)) ?? undefined)
						: undefined;
				}),
				setNetworkTypes: async (device) => {
					modeWrites.push(device);
					return true;
				},
			},
		);

		expect(modeWrites).toEqual([]);
		expect(outcome).toEqual({ ok: false, reason: "write_failed" });
	});

	describe("and took the modem down before it could no longer be confirmed", () => {
		/** The profiles the redial dialled after the save. */
		const dialled: string[] = [];

		beforeEach(async () => {
			dialled.length = 0;
			setModemIdPathReader(
				async () =>
					new Map([
						[HARDWARE.dell.ifname, "platform-usb-0:1:1.0"],
						[HARDWARE.fm350.ifname, "platform-usb-0:2:1.0"],
					]),
			);
			await refreshModemIdPaths();
			setModemReadyActivationDepsForTest({
				now: () => 0,
				readRegistration: async () => "registered",
				resolveDevice: async (uuid) =>
					Object.values(HARDWARE).find((hw) => hw.profile === uuid)?.ifname,
				readDevice: async () => ["30 (disconnected)"],
				readAutoconnect: async () => "yes",
				automaticReady: async () => false,
				backgroundMutate: async (_key, run) => ({
					ok: true,
					value: await run(),
				}),
				connect: async (uuid) => {
					dialled.push(uuid);
					return true;
				},
			});
		});

		afterEach(() => {
			setModemReadyActivationDepsForTest(null);
			setModemIdPathReader(null);
			resetModemWireProducer();
		});

		test("a modem that cannot be read is dialled by the next poll", async () => {
			let reads = 0;
			await applyModemConfig(
				{ ...SAVE_FOR_INDEX_1, network_type: "4g" },
				deps(async (id) => {
					reads++;
					return reads === 1
						? ((await mmGetModem(id)) ?? undefined)
						: undefined;
				}),
			);

			await runModemReadyActivations();
			expect(dialled).toEqual([HARDWARE.fm350.profile]);
		});

		test("a modem registered at another index meanwhile keeps that dial, the one now at its index gets none", async () => {
			await applyModemConfig(
				{ ...SAVE_FOR_INDEX_1, network_type: "4g" },
				{
					...deps(async (id) => (await mmGetModem(id)) ?? undefined),
					writeConnection: async (_uuid, _config, _carrier, beforeWrite) => {
						await beforeWrite?.();
						numbering = AFTER_RESTART;
						await registerBoth();
						await refreshModemIdPaths();
						return true;
					},
				},
			);

			await runModemReadyActivations();
			expect(dialled).toEqual([HARDWARE.fm350.profile]);
		});
	});

	test("a read that names neither identifier refuses the save and writes nothing", async () => {
		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(
				async () =>
					mmcliParseSep(
						"modem.generic.state : registered",
					) as unknown as ModemInfo,
			),
		);

		expect(outcome).toEqual({ ok: false, reason: "unconfigured_modem" });
		expect(writes).toEqual([]);
	});
});

describe("ModemManager restarts while a save on one of two FM350-GL is under way", () => {
	const PROFILE_SET = "--3gpp-profile-manager-set=";
	const commands: string[] = [];
	const dialled: string[] = [];
	/** What a read of a modem answers; a test can take the identity out. */
	let answer: (text: string) => string = (text) => text;

	/** The save's real ModemManager reads and write; `onWrite` runs at its profile write. */
	function deps(onWrite: () => void): ModemApplyDeps {
		const attachApn = defaultModemApplyDeps.attachApn;
		if (attachApn === undefined) throw new Error("no attach APN write");
		return {
			writeConnection: async (_uuid, _config, _carrier, beforeWrite) => {
				await beforeWrite?.();
				onWrite();
				return true;
			},
			readConnectionHold: async () => "idle",
			enforceAcrossProfiles: async () => 0,
			disconnect: async () => true,
			connect: async (uuid) => {
				dialled.push(uuid);
				return true;
			},
			readActivation: async () => "idle",
			readRegistered: async () => true,
			setNetworkTypes: async () => true,
			autoconfigSupported: () => true,
			readModemInfo: mmGetModem,
			attachApn: { ...attachApn, profileApn: async () => "changed.apn" },
		};
	}

	const SAVE_FOR_INDEX_1 = {
		device: 1,
		network_type: "4g3g",
		roaming: false,
		network: "",
		autoconfig: false,
		apn: "changed.apn",
		username: "",
		password: "",
	};

	beforeEach(async () => {
		commands.length = 0;
		dialled.length = 0;
		answer = (text) => text;
		numbering = { 0: "fm350b", 1: "fm350" };
		spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
		spyOn(runner, "run").mockImplementation(async (binary, args) => {
			if (binary !== mmcliBinary) return "";
			commands.push(args.join(" "));
			const m = args.indexOf("-m");
			if (args[0] === "-K" && m >= 0)
				return answer(modemText(Number(args[m + 1])));
			return "";
		});
		setModemPresenceDepsForTest(null);
		await registerBoth();
	});

	afterEach(() => {
		mock.restore();
	});

	afterAll(() => {
		for (const id of getModemIds()) removeModem(id);
		setModemsState({});
	});

	const attachWrites = () => commands.filter((c) => c.includes(PROFILE_SET));

	test("with the numbering unchanged the APN goes into the saved modem", async () => {
		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(() => undefined),
		);

		expect(outcome).toEqual({
			ok: true,
			reconnected: true,
			attachApn: "applied",
		});
		expect(attachWrites()).toHaveLength(1);
		expect(attachWrites()[0]).toStartWith("-m 1 ");
	});

	test("a swap before the attach write writes neither FM350-GL, dials nothing and reports the APN as not applied", async () => {
		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(() => {
				numbering = { 0: "fm350", 1: "fm350b" };
			}),
		);

		expect(attachWrites()).toEqual([]);
		expect(dialled).toEqual([]);
		expect(outcome).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
	});

	test("a twin with the same device identifier and no net port in its read gets neither the mode nor the attach write", async () => {
		numbering = { 0: "fm350twin", 1: "fm350" };
		await registerBoth();
		const modeWrites: number[] = [];
		const withModes: ModemApplyDeps = {
			...deps(() => {
				// The twin takes index 1; its read lists its control port and the
				// shared identifier, but no net port yet.
				numbering = { 0: "fm350", 1: "fm350twin" };
				answer = (text) =>
					text
						.split("\n")
						.filter((line) => !/ \(net\)$/.test(line))
						.join("\n");
			}),
			setNetworkTypes: async (id) => {
				modeWrites.push(Number(id));
				return true;
			},
		};

		const outcome = await applyModemConfig(
			{ ...SAVE_FOR_INDEX_1, network_type: "4g" },
			withModes,
		);

		expect(modeWrites).toEqual([]);
		expect(attachWrites()).toEqual([]);
		expect(dialled).toEqual([]);
		expect(outcome).toMatchObject({ ok: false });
	});

	test("a modem that no longer says which one it is gets no attach write either", async () => {
		const outcome = await applyModemConfig(
			SAVE_FOR_INDEX_1,
			deps(() => {
				answer = (text) =>
					text
						.split("\n")
						.filter((line) => !/device-identifier|\.ports\./.test(line))
						.join("\n");
			}),
		);

		expect(attachWrites()).toEqual([]);
		expect(dialled).toEqual([]);
		expect(outcome).toEqual({
			ok: true,
			reconnected: false,
			attachApn: "failed",
		});
	});
});

describe("a save queued behind the poll that renumbered its index", () => {
	const commands: string[] = [];
	const originalJournal = process.env.CERALIVE_MODEM_MUTATION_DIR;
	let scratch: string;

	beforeEach(async () => {
		scratch = await mkdtemp(join(tmpdir(), "modem-index-swap-"));
		process.env.CERALIVE_MODEM_MUTATION_DIR = scratch;
		commands.length = 0;
		numbering = BEFORE_RESTART;
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		setModemPresenceDepsForTest(null);
		spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
		spyOn(runner, "run").mockImplementation(async (binary, args) => {
			commands.push(`${binary} ${args.join(" ")}`);
			if (binary !== mmcliBinary) return "";
			const m = args.indexOf("-m");
			if (m >= 0) return modemText(Number(args[m + 1]));
			return "";
		});
		setModemIdPathReader(
			async () =>
				new Map([
					[HARDWARE.dell.ifname, "platform-usb-0:1:1.0"],
					[HARDWARE.fm350.ifname, "platform-usb-0:2:1.0"],
				]),
		);
		await registerBoth();
		await refreshModemIdPaths();
	});

	afterEach(async () => {
		mock.restore();
		setModemIdPathReader(null);
		resetModemWireProducer();
		for (const id of getModemIds()) removeModem(id);
		setModemsState({});
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		if (originalJournal === undefined)
			delete process.env.CERALIVE_MODEM_MUTATION_DIR;
		else process.env.CERALIVE_MODEM_MUTATION_DIR = originalJournal;
		await rm(scratch, { recursive: true, force: true });
	});

	test("a save's cycle day stays with its modem when a poll renumbers the index before the save is answered", async () => {
		spyOn(modemsModule, "applyModemConfig").mockResolvedValue({
			ok: true,
			reconnected: false,
		});
		const owners: usagePolicy.UsagePolicyOwner[] = [];
		spyOn(usagePolicy, "writeModemUsagePolicy").mockImplementation(
			async (owner, change) => {
				owners.push(owner);
				return {
					ok: true,
					policy: { cycleDay: change.cycleDay ?? undefined },
				} as never;
			},
		);
		// A poll that was queued behind the save runs once the save's radio
		// part is done, while its journal entry is being retired: ModemManager
		// restarted and the Dell is index 1 now.
		const remove = mutationJournal.removeMutationEntry;
		spyOn(mutationJournal, "removeMutationEntry").mockImplementation(
			async (key) => {
				numbering = AFTER_RESTART;
				removeModem(1);
				await fakeRegister(1);
				await refreshModemIdPaths();
				return remove(key);
			},
		);

		const result = await call(
			configureModemProcedure,
			{
				device: "1",
				network_type: "4g3g",
				roaming: false,
				network: "",
				autoconfig: false,
				apn: "fm350.apn",
				username: "",
				password: "",
				data_usage_cycle_day: 15,
			},
			{ context: makeRpcContext() },
		);

		expect(getModem(1)?.ifname).toBe(HARDWARE.dell.ifname);
		expect(result).toMatchObject({ success: true });
		expect(owners).toHaveLength(1);
		expect(owners[0]?.stableKey).toBe(
			deriveModemStableKey("platform-usb-0:2:1.0"),
		);
		expect(owners[0]?.stableKey).not.toBe(
			deriveModemStableKey("platform-usb-0:1:1.0"),
		);
	});

	test("a delayed save valid on both modems keeps to its modem while a fresh save after the swap changes the other", async () => {
		// The profile each save's radio part writes: the one its index names
		// while it holds the lock.
		const applied: { profile: string | undefined; apn: string }[] = [];
		spyOn(modemsModule, "applyModemConfig").mockImplementation(async (msg) => {
			applied.push({
				profile: getModem(Number(msg.device))?.config?.conn,
				apn: msg.apn,
			});
			return { ok: true, reconnected: false };
		});
		const owners: { stableKey: string; cycleDay: number | null | undefined }[] =
			[];
		spyOn(usagePolicy, "writeModemUsagePolicy").mockImplementation(
			async (owner, change) => {
				owners.push({ stableKey: owner.stableKey, cycleDay: change.cycleDay });
				return {
					ok: true,
					policy: { cycleDay: change.cycleDay ?? undefined },
				} as never;
			},
		);
		// The poll queued behind the delayed save renumbers the modems once,
		// while that save's journal entry is being retired.
		const remove = mutationJournal.removeMutationEntry;
		let swapped = false;
		spyOn(mutationJournal, "removeMutationEntry").mockImplementation(
			async (key) => {
				if (!swapped) {
					swapped = true;
					numbering = AFTER_RESTART;
					removeModem(1);
					await fakeRegister(1);
					await refreshModemIdPaths();
				}
				return remove(key);
			},
		);
		// One payload that either modem would take.
		const payload = {
			device: "1",
			network_type: "4g3g",
			roaming: false,
			network: "",
			autoconfig: false,
			username: "",
			password: "",
		} as const;

		const delayed = await call(
			configureModemProcedure,
			{ ...payload, apn: "shared.apn", data_usage_cycle_day: 15 },
			{ context: makeRpcContext() },
		);
		// The control: a fresh save made after the swap, for the Dell now at 1.
		const fresh = await call(
			configureModemProcedure,
			{ ...payload, apn: "control.apn", data_usage_cycle_day: 20 },
			{ context: makeRpcContext() },
		);

		const fm350Key = deriveModemStableKey("platform-usb-0:2:1.0");
		const dellKey = deriveModemStableKey("platform-usb-0:1:1.0");
		expect(swapped).toBe(true);
		expect(delayed).toMatchObject({ success: true });
		expect(fresh).toMatchObject({ success: true });
		// Each save changed its own modem's profile and cycle day, and the
		// delayed one left the Dell alone.
		expect(applied).toEqual([
			{ profile: HARDWARE.fm350.profile, apn: "shared.apn" },
			{ profile: HARDWARE.dell.profile, apn: "control.apn" },
		]);
		expect(owners).toEqual([
			{ stableKey: fm350Key, cycleDay: 15 },
			{ stableKey: dellKey, cycleDay: 20 },
		]);
	});

	test("a save admitted for the FM350 at index 1 does not write the Dell registered there meanwhile", async () => {
		// The save waits for the modem update lock behind a poll; the poll finds
		// the index renumbered and registers the Dell there. A read now confirms
		// the Dell, so only what the save was admitted for can stop it.
		const withLock = deviceLock.withModemUpdateLock;
		let queued: () => void = () => undefined;
		const saveQueued = new Promise<void>((resolve) => {
			queued = resolve;
		});
		spyOn(deviceLock, "withModemUpdateLock").mockImplementation(
			(fn, onDropped) => {
				const run = withLock(fn, onDropped);
				if (onDropped) queued();
				return run;
			},
		);
		let release: () => void = () => undefined;
		const pollMayGoOn = new Promise<void>((resolve) => {
			release = resolve;
		});
		let pollRunning: () => void = () => undefined;
		const pollStarted = new Promise<void>((resolve) => {
			pollRunning = resolve;
		});
		const poll = withLock(async () => {
			pollRunning();
			await pollMayGoOn;
			numbering = AFTER_RESTART;
			removeModem(1);
			await fakeRegister(1);
			await refreshModemIdPaths();
		});
		await pollStarted;

		const save = call(
			configureModemProcedure,
			{
				device: "1",
				network_type: "4g3g",
				roaming: false,
				network: "",
				autoconfig: false,
				apn: "changed.apn",
				username: "",
				password: "",
			},
			{ context: makeRpcContext() },
		);
		await saveQueued;
		release();
		const result = await save;
		await poll;

		expect(getModem(1)?.config?.conn).toBe(HARDWARE.dell.profile);
		expect(result).toMatchObject({
			success: false,
			error: "unconfigured_modem",
		});
		expect(commands.filter((c) => /^nmcli .*\bmodify\b/.test(c))).toEqual([]);
	});

	/** What the dialog opened for index 1 holds of that modem. */
	function openedFor(id: ModemId): {
		registration_id?: string;
		stable_key?: string;
	} {
		const wire = buildModemsWireMessage() as Record<
			string,
			{ registration_id?: string; stable_key?: string }
		>;
		const opened = wire[String(id)];
		return {
			registration_id: opened?.registration_id,
			stable_key: opened?.stable_key,
		};
	}

	const SAVE = {
		device: "1",
		network_type: "4g3g",
		roaming: false,
		network: "",
		autoconfig: false,
		apn: "changed.apn",
		username: "",
		password: "",
	};

	function modifies(): string[] {
		return commands.filter((c) => /^nmcli .*\bmodify\b/.test(c));
	}

	test("Given the same modem registered again on its port, When a save from before arrives, Then it is refused as replaced", async () => {
		const opened = openedFor(1);
		expect(opened.registration_id).toEqual(expect.any(String));

		removeModem(1);
		await fakeRegister(1);
		await refreshModemIdPaths();
		expect(openedFor(1).stable_key).toBe(opened.stable_key);

		const result = await call(
			configureModemProcedure,
			{ ...SAVE, ...opened },
			{ context: makeRpcContext() },
		);

		expect(result).toEqual({ success: false, error: "modem_replaced" });
		expect(modifies()).toEqual([]);
	});

	test("Given another modem at the index, When a save names the earlier port, Then it is refused as replaced", async () => {
		const opened = openedFor(1);
		expect(opened.stable_key).toEqual(expect.any(String));

		numbering = AFTER_RESTART;
		removeModem(1);
		await fakeRegister(1);
		await refreshModemIdPaths();

		const result = await call(
			configureModemProcedure,
			{ ...SAVE, stable_key: opened.stable_key },
			{ context: makeRpcContext() },
		);

		expect(result).toEqual({ success: false, error: "modem_replaced" });
		expect(modifies()).toEqual([]);
	});

	test("Given a dialog opened before the modem was registered, When its save arrives after, Then it is refused with nothing written", async () => {
		const { stable_key } = openedFor(1);
		expect(stable_key).toEqual(expect.any(String));

		const result = await call(
			configureModemProcedure,
			{ ...SAVE, stable_key },
			{ context: makeRpcContext() },
		);

		expect(result).toEqual({ success: false, error: "unconfigured_modem" });
		expect(modifies()).toEqual([]);
	});

	test("Given a save admitted for its modem, When another modem registers before it runs, Then it is refused as replaced", async () => {
		const opened = openedFor(1);
		const withLock = deviceLock.withModemUpdateLock;
		let queued: () => void = () => undefined;
		const saveQueued = new Promise<void>((resolve) => {
			queued = resolve;
		});
		spyOn(deviceLock, "withModemUpdateLock").mockImplementation(
			(fn, onDropped) => {
				const run = withLock(fn, onDropped);
				if (onDropped) queued();
				return run;
			},
		);
		let release: () => void = () => undefined;
		const pollMayGoOn = new Promise<void>((resolve) => {
			release = resolve;
		});
		let pollRunning: () => void = () => undefined;
		const pollStarted = new Promise<void>((resolve) => {
			pollRunning = resolve;
		});
		const poll = withLock(async () => {
			pollRunning();
			await pollMayGoOn;
			removeModem(1);
			await fakeRegister(1);
			await refreshModemIdPaths();
		});
		await pollStarted;

		const save = call(
			configureModemProcedure,
			{ ...SAVE, ...opened },
			{ context: makeRpcContext() },
		);
		await saveQueued;
		release();
		const result = await save;
		await poll;

		expect(result).toEqual({ success: false, error: "modem_replaced" });
		expect(modifies()).toEqual([]);
	});

	test("Given a save whose radio write landed, When another modem registers before its usage policy is filed, Then the policy stays with the modem it was admitted for", async () => {
		const originalPolicyPath = process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
		process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = join(scratch, "policy.json");
		resetUsagePolicyState();
		try {
			const opened = openedFor(1);
			// The radio write lands: this test is about what comes after it.
			spyOn(modemsModule, "applyModemConfig").mockResolvedValue({
				ok: true,
				reconnected: false,
			});
			const withJournal = mutationLease.withJournaledModemMutation;
			// The radio write has run and released the modem lock; the journal
			// completion is still settling on disk when a poll registers the
			// other modem at the index.
			spyOn(mutationLease, "withJournaledModemMutation").mockImplementation(
				async (...args: Parameters<typeof withJournal>) => {
					const settled = await withJournal(...args);
					numbering = AFTER_RESTART;
					removeModem(1);
					await fakeRegister(1);
					await refreshModemIdPaths();
					return settled;
				},
			);

			const result = await call(
				configureModemProcedure,
				{ ...SAVE, ...opened, data_usage_cycle_day: 7 },
				{ context: makeRpcContext() },
			);

			const replacement = openedFor(1).stable_key;
			expect(replacement).toEqual(expect.any(String));
			expect(replacement).not.toBe(opened.stable_key);
			expect(result).toMatchObject({ success: true });
			expect(
				getCachedUsagePolicy(usagePolicySlotKey("1", replacement)),
			).toBeUndefined();
			expect(
				getCachedUsagePolicy(usagePolicySlotKey("1", opened.stable_key)),
			).toMatchObject({ cycleDay: 7 });
		} finally {
			resetUsagePolicyState();
			if (originalPolicyPath === undefined)
				delete process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
			else process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = originalPolicyPath;
		}
	});

	test("Given the modem the dialog opened for, When its save arrives, Then identity does not refuse it", async () => {
		const opened = openedFor(1);

		const result = await call(
			configureModemProcedure,
			{ ...SAVE, ...opened },
			{ context: makeRpcContext() },
		);

		expect(result).not.toMatchObject({ error: "modem_replaced" });
		expect(result).not.toMatchObject({ error: "unconfigured_modem" });
	});
});
