/**
 * Automatic APN on a SIM the carrier table knows dials the table's APN, never
 * NetworkManager's provider-database lookup (`vzwims` for Verizon, another
 * MVNO's `NXTGENPHONE` on AT&T's 310410), on a new profile and on a dialog
 * save. Driven through `registerModemSafe` and `applyModemConfig` with scripted
 * mmcli/nmcli answers, so the NetworkManager writes themselves are asserted.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import * as runner from "../helpers/run.ts";
import {
	newCarrierIntent,
	readCarrierIntent,
	writeCarrierIntent,
} from "../modules/modems/automatic-carrier-intent.ts";
import { resetGsmAutoconfigProbe } from "../modules/modems/gsm-autoconfig.ts";
import { resetGsmConnections } from "../modules/modems/gsm-connections.ts";
import { registerModemSafe } from "../modules/modems/modem-registration.ts";
import {
	applyModemConfig,
	defaultModemApplyDeps,
} from "../modules/modems/modems.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";

const DEVICE_ID = "synthetic-carrier-apn-device";
const PROFILE_UUID = "00000000-0000-4000-8000-0000000000b1";
const NEW_UUID = "00000000-0000-4000-8000-0000000000b2";
const STORES = [
	"CERALIVE_AUTOMATIC_CARRIER_STATE_DIR",
	"CERALIVE_CELLULAR_PREPARATION_STATE_DIR",
] as const;

let dir = "";
const previousStores = new Map<string, string | undefined>();
let saved: Record<string, Record<string, string>> = {};

beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "carrier-apn-"));
	for (const name of STORES) {
		previousStores.set(name, process.env[name]);
		process.env[name] = path.join(dir, name.toLowerCase());
	}
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	for (const id of getModemIds()) removeModem(id);
});

afterEach(async () => {
	for (const name of STORES) {
		const previous = previousStores.get(name);
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
	spyOn(runner, "run").mockRestore();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	for (const id of getModemIds()) removeModem(id);
	await rm(dir, { recursive: true, force: true });
});

type Board = {
	simHome: string;
	serving: string;
	spn?: string;
	model?: string;
	firmware?: string;
	iccid?: string;
	profiles?: Record<string, Record<string, string>>;
	/** nmcli's reply is lost after it committed the profile. */
	lostReply?: boolean;
	/** nmcli picks its own uuid instead of honouring `connection.uuid`. */
	ignoreUuid?: boolean;
};

/** Script mmcli and nmcli for modem 0; returns the fields of each add. */
function scriptBoard(board: Board): Array<Record<string, string>> {
	saved = { ...(board.profiles ?? {}) };
	const added: Array<Record<string, string>> = [];
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		if (binary === "mmcli" && args[0] === "-K" && args[2] === "0") {
			if (args[1] === "-i")
				return `sim.properties.iccid : ${board.iccid ?? "sim-new"}
sim.properties.operator-code : ${board.simHome}${
					board.spn ? `\nsim.properties.operator-name : ${board.spn}` : ""
				}`;
			if (args[1] === "-m")
				return `modem.generic.model : ${board.model ?? "Example modem"}
modem.generic.revision : ${board.firmware ?? "1.0"}
modem.generic.state : registered
modem.generic.device-identifier : ${DEVICE_ID}
modem.generic.sim : /org/freedesktop/ModemManager1/SIM/0
modem.3gpp.operator-code : ${board.serving}
modem.generic.ports.length : 1
modem.generic.ports.value[1] : wwan0 (net)`;
		}
		if (binary === "nmcli") {
			if (args.join(" ") === "--terse --fields uuid,type,state connection show")
				return Object.keys(saved)
					.map((uuid) => `${uuid}:gsm:`)
					.join("\n");
			if (args.join(" ") === "--terse --fields uuid connection show")
				return Object.keys(saved).join("\n");
			if (args[0] === "connection" && args[1] === "add") {
				const fields: Record<string, string> = {};
				for (let i = 2; i < args.length; i += 2) {
					const field = args[i];
					const value = args[i + 1];
					if (field !== undefined && value !== undefined) fields[field] = value;
				}
				added.push(fields);
				const uuid =
					(!board.ignoreUuid && fields["connection.uuid"]) ||
					(added.length === 1 ? NEW_UUID : `${NEW_UUID}-${added.length}`);
				saved[uuid] = {
					"gsm.sim-operator-id": "",
					"gsm.username": "",
					"gsm.password": "",
					"gsm.home-only": "no",
					"gsm.network-id": "",
					"gsm.auto-config": "no",
					"connection.autoconnect": "yes",
					"connection.timestamp": "0",
					...fields,
				};
				if (board.lostReply) throw new Error("nmcli timed out");
				return `Connection 'gsm' (${uuid}) successfully added.`;
			}
			if (args[0] === "con" && args[1] === "modify") {
				const profile = args[2] === undefined ? undefined : saved[args[2]];
				if (profile) {
					for (let i = 3; i < args.length; i += 2) {
						const field = args[i];
						const value = args[i + 1];
						if (field !== undefined && value !== undefined)
							profile[field] = value;
					}
					return "";
				}
			}
			const uuid = args.at(-1);
			const profile = uuid === undefined ? undefined : saved[uuid];
			if (
				profile &&
				args.slice(0, 5).join(" ") ===
					"--terse --escape no --show-secrets --get-values"
			) {
				const fields = args[5]?.split(",");
				if (fields?.every((field) => field in profile))
					return fields.map((field) => profile[field]).join("\n");
			}
		}
		throw new Error(`Unexpected command: ${binary} ${args.join(" ")}`);
	});
	return added;
}

/** Image 6's first-boot profile: `internet`, lookup off, no CeraUI record. */
function imageSixProfile(iccid: string, home: string) {
	return {
		"gsm.device-id": DEVICE_ID,
		"gsm.sim-id": iccid,
		"gsm.sim-operator-id": home,
		"gsm.apn": "internet",
		"gsm.username": "",
		"gsm.password": "",
		"gsm.home-only": "no",
		"gsm.network-id": "",
		"gsm.auto-config": "no",
		"connection.autoconnect": "yes",
		"connection.timestamp": "0",
	};
}

async function saveAutomatic() {
	const modem = getModem(0);
	if (!modem) throw new Error("modem not registered");
	setModem(0, {
		...modem,
		network_type: {
			supported: { auto: { allowed: "4g", preferred: "none" } },
			active: "auto",
		},
	});
	return applyModemConfig(
		{
			device: 0,
			network_type: "auto",
			roaming: true,
			network: "",
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
		},
		{
			...defaultModemApplyDeps,
			readConnectionHold: async () => "held",
			enforceAcrossProfiles: async () => 0,
			disconnect: async () => true,
			setNetworkTypes: async () => true,
		},
	);
}

describe("turning Automatic APN on for a SIM the carrier table knows", () => {
	const cases = [
		{
			name: "Verizon on a DW5821e no adapter admits",
			board: {
				simHome: "311480",
				serving: "311480",
				spn: "US  Mobile",
				model: "DW5821e Snapdragon X20 LTE",
				firmware: "T77W968.F1.0.0.5.2.GC.013",
				iccid: "sim-vzw",
			},
			apn: "vzwinternet",
		},
		{
			name: "Dark Star on an FM350",
			board: {
				simHome: "310280",
				serving: "310410",
				spn: "Dark Star",
				model: "FM350-GL",
				firmware: "81600.0000.00.29.18.01",
				iccid: "sim-darkstar",
			},
			apn: "ereseller",
		},
	];

	for (const c of cases)
		test(`${c.name} dials ${c.apn}, not NetworkManager's lookup`, async () => {
			scriptBoard({
				...c.board,
				profiles: {
					[PROFILE_UUID]: imageSixProfile(c.board.iccid, c.board.simHome),
				},
			});
			await registerModemSafe(0);
			expect(getModem(0)?.config).toMatchObject({
				conn: PROFILE_UUID,
				autoconfig: false,
				apn: "internet",
			});

			expect(await saveAutomatic()).toEqual({ ok: true, reconnected: true });

			expect(saved[PROFILE_UUID]).toMatchObject({
				"gsm.apn": c.apn,
				"gsm.auto-config": "no",
			});
			const identity = {
				uuid: PROFILE_UUID,
				deviceId: DEVICE_ID,
				simId: c.board.iccid,
			};
			expect(await readCarrierIntent(identity)).toEqual(
				newCarrierIntent(identity, "automatic", c.apn),
			);
			expect(getModem(0)?.config).toMatchObject({
				autoconfig: true,
				apn: c.apn,
			});
			resetGsmConnections();
			removeModem(0);
			await registerModemSafe(0);
			expect(getModem(0)?.config).toMatchObject({
				conn: PROFILE_UUID,
				autoconfig: true,
				apn: c.apn,
			});
		});

	test("a SIM no row knows keeps NetworkManager's lookup", async () => {
		scriptBoard({
			simHome: "26202",
			serving: "26202",
			iccid: "sim-de",
			profiles: { [PROFILE_UUID]: imageSixProfile("sim-de", "26202") },
		});
		await registerModemSafe(0);
		expect(await saveAutomatic()).toEqual({ ok: true, reconnected: true });
		expect(saved[PROFILE_UUID]).toMatchObject({
			"gsm.apn": "",
			"gsm.auto-config": "yes",
		});
	});
});

const DELL = {
	model: "DW5821e Snapdragon X20 LTE",
	firmware: "T77W968.F1.0.0.5.2.GC.013",
};

describe("a new profile for a SIM the carrier table knows", () => {
	test("is created with the row's APN and its record", async () => {
		const added = scriptBoard({
			simHome: "310280",
			serving: "310410",
			spn: "Dark Star",
			model: "FM350-GL",
			firmware: "81600.0000.00.29.18.01",
		});
		await registerModemSafe(0);
		expect(added).toHaveLength(1);
		// The first activation dials ereseller, never the lookup's NXTGENPHONE.
		expect(added[0]).toMatchObject({
			"gsm.apn": "ereseller",
			"gsm.auto-config": "no",
		});
		const uuid = added[0]?.["connection.uuid"] ?? "";
		expect(uuid).not.toBe("");
		const identity = { uuid, deviceId: DEVICE_ID, simId: "sim-new" };
		expect(await readCarrierIntent(identity)).toEqual(
			newCarrierIntent(identity, "automatic", "ereseller"),
		);
		expect(getModem(0)?.config).toMatchObject({
			conn: uuid,
			autoconfig: true,
			apn: "ereseller",
		});
	});

	test("Verizon gets vzwinternet on a modem no adapter admits", async () => {
		const added = scriptBoard({
			simHome: "311480",
			serving: "311480",
			...DELL,
		});
		await registerModemSafe(0);
		expect(added[0]).toMatchObject({
			"gsm.apn": "vzwinternet",
			"gsm.auto-config": "no",
		});
	});

	test("a lost nmcli reply adopts the committed profile with its record", async () => {
		const added = scriptBoard({
			simHome: "311480",
			serving: "311480",
			...DELL,
			lostReply: true,
		});
		await registerModemSafe(0);
		const uuid = added[0]?.["connection.uuid"] ?? "";
		expect(getModem(0)?.config).toMatchObject({
			conn: uuid,
			autoconfig: true,
			apn: "vzwinternet",
		});
	});

	test("without its record the profile still dials the row's APN, as a manual one", async () => {
		// The intent store cannot be written: a file where its directory goes.
		await writeFile(
			process.env.CERALIVE_AUTOMATIC_CARRIER_STATE_DIR ?? "",
			"not a directory",
		);
		const added = scriptBoard({
			simHome: "311480",
			serving: "311480",
			...DELL,
		});
		await registerModemSafe(0);
		expect(added[0]).toMatchObject({
			"gsm.apn": "vzwinternet",
			"gsm.auto-config": "no",
		});
		expect(added[0]?.["connection.uuid"]).toBeUndefined();
		expect(getModem(0)?.config).toMatchObject({
			autoconfig: false,
			apn: "vzwinternet",
		});
	});

	test("a profile nmcli files under another uuid keeps its carrier record", async () => {
		const added = scriptBoard({
			simHome: "311480",
			serving: "311480",
			...DELL,
			ignoreUuid: true,
		});
		await registerModemSafe(0);
		const planned = added[0]?.["connection.uuid"] ?? "";
		expect(planned).not.toBe("");
		expect(getModem(0)?.config?.conn).toBe(NEW_UUID);
		const at = (uuid: string) =>
			readCarrierIntent({ uuid, deviceId: DEVICE_ID, simId: "sim-new" });
		expect(await at(NEW_UUID)).toEqual(
			newCarrierIntent(
				{ uuid: NEW_UUID, deviceId: DEVICE_ID, simId: "sim-new" },
				"automatic",
				"vzwinternet",
			),
		);
		expect(await at(planned)).toBeUndefined();
	});

	test("a generic AT&T SIM on a modem no adapter admits keeps the lookup", async () => {
		const added = scriptBoard({
			simHome: "310410",
			serving: "310410",
			...DELL,
		});
		await registerModemSafe(0);
		expect(added[0]?.["gsm.apn"]).not.toBe("broadband");
		expect(added[0]?.["connection.uuid"]).toBeUndefined();
	});
});

describe("saving Automatic APN on a profile the carrier table set", () => {
	const board = {
		simHome: "311480",
		serving: "311480",
		...DELL,
		iccid: "sim-vzw",
	};
	const identity = {
		uuid: PROFILE_UUID,
		deviceId: DEVICE_ID,
		simId: "sim-vzw",
	};
	const applied = () => ({
		...imageSixProfile("sim-vzw", "311480"),
		"gsm.apn": "vzwinternet",
	});

	test("keeps its APN when the SIM can't be read for the save", async () => {
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
		scriptBoard({ ...board, profiles: { [PROFILE_UUID]: applied() } });
		await registerModemSafe(0);
		expect(getModem(0)?.config).toMatchObject({
			autoconfig: true,
			apn: "vzwinternet",
		});
		const config = {
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
			roaming: false,
			network: "",
		};
		expect(
			await defaultModemApplyDeps.writeConnection(PROFILE_UUID, config),
		).toBe(true);
		expect(saved[PROFILE_UUID]).toMatchObject({
			"gsm.apn": "vzwinternet",
			"gsm.auto-config": "no",
			"gsm.home-only": "yes",
		});
	});

	test("an applied intent for another APN than the profile's is not kept", async () => {
		// Someone changed the APN outside CeraUI after the table applied one.
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
		scriptBoard({
			...board,
			profiles: {
				[PROFILE_UUID]: { ...applied(), "gsm.apn": "custom.example" },
			},
		});
		await registerModemSafe(0);
		expect(
			await defaultModemApplyDeps.writeConnection(PROFILE_UUID, {
				autoconfig: true,
				apn: "",
				username: "",
				password: "",
				roaming: true,
				network: "",
			}),
		).toBe(true);
		// No carrier answer and no matching record: the ordinary save.
		expect(saved[PROFILE_UUID]).toMatchObject({
			"gsm.apn": "",
			"gsm.auto-config": "yes",
		});
	});

	test("a lost reply after the write committed keeps the applied intent", async () => {
		await writeCarrierIntent(identity, newCarrierIntent(identity, "manual"));
		scriptBoard({
			...board,
			profiles: {
				[PROFILE_UUID]: { ...applied(), "gsm.apn": "internet" },
			},
		});
		await registerModemSafe(0);
		const scripted = spyOn(runner, "run");
		const inner = scripted.getMockImplementation();
		scripted.mockImplementation(async (binary, args) => {
			if (!inner) throw new Error("not scripted");
			const out = await inner(binary, args);
			if (binary === "nmcli" && args[0] === "con" && args[1] === "modify")
				throw new Error("nmcli timed out");
			return out;
		});
		expect(
			await defaultModemApplyDeps.writeConnection(
				PROFILE_UUID,
				{
					autoconfig: true,
					apn: "",
					username: "",
					password: "",
					roaming: true,
					network: "",
				},
				{ apn: "vzwinternet", simId: "sim-vzw" },
			),
		).toBe(false);
		expect(saved[PROFILE_UUID]?.["gsm.apn"]).toBe("vzwinternet");
		expect(await readCarrierIntent(identity)).toEqual(
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
	});

	test("a held bearer on the lookup's APN is reconnected onto the row's", async () => {
		// Automatic APN already on, NetworkManager's lookup in charge.
		scriptBoard({
			...board,
			profiles: {
				[PROFILE_UUID]: {
					...applied(),
					"gsm.apn": "",
					"gsm.auto-config": "yes",
				},
			},
		});
		await registerModemSafe(0);
		expect(getModem(0)?.config).toMatchObject({ autoconfig: true, apn: "" });
		const modem = getModem(0);
		if (!modem) throw new Error("modem not registered");
		setModem(0, {
			...modem,
			network_type: {
				supported: { auto: { allowed: "4g", preferred: "none" } },
				active: "auto",
			},
		});
		const disconnected: string[] = [];
		expect(
			await applyModemConfig(
				{
					device: 0,
					network_type: "auto",
					roaming: true,
					network: "",
					autoconfig: true,
					apn: "",
					username: "",
					password: "",
				},
				{
					...defaultModemApplyDeps,
					readConnectionHold: async () => "held",
					enforceAcrossProfiles: async () => 0,
					disconnect: async (uuid) => {
						disconnected.push(uuid);
						return true;
					},
					setNetworkTypes: async () => true,
				},
			),
		).toEqual({ ok: true, reconnected: true });
		expect(disconnected).toEqual([PROFILE_UUID]);
		expect(saved[PROFILE_UUID]?.["gsm.apn"]).toBe("vzwinternet");
	});

	test("a refused write puts the previous intent back", async () => {
		const before = newCarrierIntent(identity, "manual");
		await writeCarrierIntent(identity, before);
		scriptBoard({
			...board,
			profiles: { [PROFILE_UUID]: imageSixProfile("sim-vzw", "311480") },
		});
		await registerModemSafe(0);
		const scripted = spyOn(runner, "run");
		const inner = scripted.getMockImplementation();
		scripted.mockImplementation(async (binary, args) => {
			if (binary === "nmcli" && args[0] === "con" && args[1] === "modify")
				throw new Error("nmcli refused");
			if (!inner) throw new Error("not scripted");
			return inner(binary, args);
		});
		expect(
			await defaultModemApplyDeps.writeConnection(
				PROFILE_UUID,
				{
					autoconfig: true,
					apn: "",
					username: "",
					password: "",
					roaming: true,
					network: "",
				},
				{ apn: "vzwinternet", simId: "sim-vzw" },
			),
		).toBe(false);
		expect(await readCarrierIntent(identity)).toEqual(before);
		expect(saved[PROFILE_UUID]?.["gsm.apn"]).toBe("internet");
	});
});
