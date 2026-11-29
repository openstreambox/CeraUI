/**
 * Automatic APN on a SIM the carrier table knows dials the table's APN, never
 * NetworkManager's provider-database lookup (`vzwims` for Verizon, another
 * MVNO's `NXTGENPHONE` on AT&T's 310410). And the first profile on a fresh
 * image is not written as a manual profile with the "internet" placeholder.
 * Driven through `registerModemSafe` and `applyModemConfig` with scripted
 * mmcli/nmcli answers, so the NetworkManager writes themselves are asserted.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import * as runner from "../helpers/run.ts";
import {
	newCarrierIntent,
	readCarrierIntent,
} from "../modules/modems/automatic-carrier-intent.ts";
import {
	getProbedGsmAutoconfigSupport,
	resetGsmAutoconfigProbe,
} from "../modules/modems/gsm-autoconfig.ts";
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
	/** nmcli refuses an add that turns Automatic APN on. */
	refuseAutoConfig?: boolean;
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
				if (board.refuseAutoConfig && fields["gsm.auto-config"] === "yes")
					throw new Error(
						"Error: invalid <setting>.<property> 'gsm.auto-config'.",
					);
				const uuid =
					added.length === 1 ? NEW_UUID : `${NEW_UUID}-${added.length}`;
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

describe("the first profile on a fresh image", () => {
	test("is created with Automatic APN, not the manual placeholder", async () => {
		const added = scriptBoard({ simHome: "26202", serving: "26202" });
		await registerModemSafe(0);
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({
			"gsm.apn": "",
			"gsm.auto-config": "yes",
		});
		expect(getProbedGsmAutoconfigSupport()).toBe(true);
		expect(getModem(0)?.config).toMatchObject({ autoconfig: true, apn: "" });
	});

	test("after a refused add, the next pass writes the manual profile", async () => {
		const added = scriptBoard({
			simHome: "26202",
			serving: "26202",
			refuseAutoConfig: true,
		});
		await registerModemSafe(0);
		expect(added).toHaveLength(1);
		expect(getModem(0)?.config?.conn).toBeUndefined();
		expect(getProbedGsmAutoconfigSupport()).toBe(false);

		resetGsmConnections();
		removeModem(0);
		await registerModemSafe(0);
		expect(added).toHaveLength(2);
		expect(added[1]).toMatchObject({
			"gsm.apn": "internet",
			"gsm.auto-config": "no",
		});
		expect(getModem(0)?.config?.conn).toBe(`${NEW_UUID}-2`);
	});
});
