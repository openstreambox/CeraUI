/**
 * The APN a new SIM's first profile dials, for three modems on US carriers.
 *
 * NetworkManager's transport adapter admits one of the firmware versions, not
 * the others. The carriers are told apart by home network, GID1 and SPN, and the
 * provider database is an excerpt of the shipped one in its file order. What
 * matters is the APN that reaches the network: written into the profile, or
 * looked up by NetworkManager from the same database.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import * as runner from "../helpers/run.ts";
import { resetGsmAutoconfigProbe } from "../modules/modems/gsm-autoconfig.ts";
import { resetGsmConnections } from "../modules/modems/gsm-connections.ts";
import { registerModemSafe } from "../modules/modems/modem-registration.ts";
import {
	getModem,
	getModemIds,
	removeModem,
} from "../modules/modems/modems-state.ts";
import {
	networkManagerPick,
	parseProviderDatabase,
	resetProviderDatabaseCache,
} from "../modules/modems/provider-apn.ts";

const networks = (...codes: string[]) =>
	codes
		.map((c) => `<network-id mcc="${c.slice(0, 3)}" mnc="${c.slice(3)}"/>`)
		.join("");
const apnXml = (value: string, usage = "internet") =>
	`<apn value="${value}"><usage type="${usage}"/></apn>`;
const provider = (name: string, body: string) =>
	`<provider><name>${name}</name><gsm>${body}</gsm></provider>`;

const PROVIDERS = `<?xml version="1.0"?>
<serviceproviders format="2.0"><country code="us">
${provider("AT&amp;T", networks("310280", "310410") + apnXml("NXTGENPHONE", "mms-internet-hipri") + apnXml("broadband", "mms-internet-hipri-fota") + apnXml("RESELLER", "mms-internet-hipri"))}
${provider("T-Mobile", networks("310240", "310260") + apnXml("fast.t-mobile.com") + apnXml("epc.tmobile.com"))}
${provider("Verizon", networks("311480") + apnXml("vzwims") + apnXml("vzwinternet") + apnXml("vzwapp", "wap"))}
${provider("AweSIM", networks("310410") + apnXml("NXTGENPHONE") + apnXml("NXTGENPHONE", "mms"))}
${provider("Straight Talk", networks("310410") + apnXml("att.mvno"))}
${provider("Mint Mobile", networks("310260") + apnXml("wholesale"))}
</country></serviceproviders>`;

type Modem = { model: string; firmware: string; port: string; id?: string };
const MODEMS = {
	"DW5821e 5.2": {
		model: "DW5821e Snapdragon X20 LTE",
		firmware: "T77W968.F1.0.0.5.2.GC.013",
		port: "cdc-wdm0 (mbim)",
	},
	"RM520N-GL admitted": {
		model: "RM520N-GL",
		firmware: "RM520NGLAAR01A08M4G",
		port: "cdc-wdm0 (qmi)",
	},
	"RM520N-GL other firmware": {
		model: "RM520N-GL",
		firmware: "RM520NGLAAR03A03M4G",
		port: "cdc-wdm0 (qmi)",
	},
	"FM350-GL": {
		model: "FM350-GL",
		firmware: "81600.0000.00.29.18.01",
		port: "ttyUSB0 (at)",
	},
} as const satisfies Record<string, Modem>;

type Sim = {
	home: string;
	serving?: string;
	gid1?: string;
	spn?: string;
	iccid?: string;
};

const STORES = [
	"CERALIVE_AUTOMATIC_CARRIER_STATE_DIR",
	"CERALIVE_APN_PROVENANCE_STATE_DIR",
	"CERALIVE_CELLULAR_PREPARATION_STATE_DIR",
	"CERALIVE_PROVIDER_DATABASE_PATH",
] as const;
const previous = new Map<string, string | undefined>();
let dir = "";

function forget() {
	resetProviderDatabaseCache();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	for (const id of getModemIds()) removeModem(id);
}

beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "us-carriers-"));
	for (const name of STORES) {
		previous.set(name, process.env[name]);
		process.env[name] = path.join(dir, name.toLowerCase());
	}
	await writeFile(process.env.CERALIVE_PROVIDER_DATABASE_PATH ?? "", PROVIDERS);
	forget();
});

afterEach(async () => {
	spyOn(runner, "run").mockRestore();
	for (const name of STORES) {
		const value = previous.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	forget();
	await rm(dir, { recursive: true, force: true });
});

/**
 * A box whose mobile profiles are in `saved` (none by default); returns the
 * fields of each profile added.
 */
function emptyBox(
	modem: Modem,
	sim: Sim,
	saved = new Map<string, Record<string, string>>(),
): Array<Record<string, string>> {
	const added: Array<Record<string, string>> = [];
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		const line = args.join(" ");
		if (binary === "mmcli" && args[1] === "-i")
			return [
				`sim.properties.iccid : ${sim.iccid ?? "synthetic-sim"}`,
				`sim.properties.operator-code : ${sim.home}`,
				...(sim.gid1 ? [`sim.properties.gid1 : ${sim.gid1}`] : []),
				...(sim.spn ? [`sim.properties.operator-name : ${sim.spn}`] : []),
			].join("\n");
		if (binary === "mmcli" && args[1] === "-m")
			return `modem.generic.model : ${modem.model}
modem.generic.revision : ${modem.firmware}
modem.generic.state : registered
modem.generic.device-identifier : ${modem.id ?? "synthetic-device"}
modem.generic.sim : /org/freedesktop/ModemManager1/SIM/0
modem.3gpp.operator-code : ${sim.serving ?? sim.home}
modem.generic.ports.length : 2
modem.generic.ports.value[1] : ${modem.port}
modem.generic.ports.value[2] : wwan0 (net)`;
		if (line === "--get-values VERSION general status") return "1.52.1\n";
		if (line === "--version") return "nmcli tool, version 1.52.1\n";
		if (line === "--terse --fields uuid,type,state connection show")
			return [...saved.keys()].map((uuid) => `${uuid}:gsm:`).join("\n");
		if (line === "--terse --fields uuid connection show")
			return [...saved.keys()].join("\n");
		const read = args.filter((arg) => arg !== "--show-secrets");
		const profile = saved.get(read.at(-1) ?? "");
		if (
			profile &&
			read.slice(0, 4).join(" ") === "--terse --escape no --get-values"
		)
			return String(read[4])
				.split(",")
				.map((field) => profile[field] ?? "")
				.join("\n");
		if (args[0] === "connection" && args[1] === "add") {
			const fields: Record<string, string> = {};
			for (let i = 2; i + 1 < args.length; i += 2)
				fields[String(args[i])] = String(args[i + 1]);
			added.push(fields);
			const uuid =
				fields["connection.uuid"] ??
				`00000000-0000-4000-8000-0000000000${(0xb1 + saved.size).toString(16)}`;
			saved.set(uuid, { "connection.timestamp": "0", ...fields });
			return `Connection 'gsm' (${uuid}) successfully added.`;
		}
		throw new Error(`Unexpected command: ${binary} ${line}`);
	});
	return added;
}

/** The APN NetworkManager asks the network for with this profile. */
async function dialledApn(
	profile: Record<string, string> | undefined,
	serving: string,
): Promise<string> {
	if (profile?.["gsm.auto-config"] !== "yes") return profile?.["gsm.apn"] ?? "";
	const db = await parseProviderDatabase(PROVIDERS);
	return networkManagerPick(db, serving)?.apn ?? "(no APN found)";
}

/**
 * `apn` is the SIM's on every modem. A generic AT&T SIM can belong to a phone
 * plan, a data plan or a reseller, and nothing on it says which: `admitted` is
 * the carrier table's answer where it applies, `apn` the database's elsewhere.
 */
const SIMS: Record<string, { sim: Sim; apn: string; admitted?: string }> = {
	Verizon: { sim: { home: "311480" }, apn: "vzwinternet" },
	"T-Mobile 310260": { sim: { home: "310260" }, apn: "fast.t-mobile.com" },
	"T-Mobile 310240": {
		sim: { home: "310240", serving: "310260" },
		apn: "fast.t-mobile.com",
	},
	"T-Mobile reseller by GID1": {
		sim: { home: "310240", serving: "310260", gid1: "6910" },
		apn: "fast.t-mobile.com",
	},
	"AT&T reseller by GID1": {
		sim: { home: "310280", serving: "310410", gid1: "20FF" },
		apn: "ereseller",
	},
	"AT&T reseller by name": {
		sim: { home: "310280", serving: "310410", spn: "Dark Star" },
		apn: "ereseller",
		admitted: "broadband",
	},
	"AT&T 310410": {
		sim: { home: "310410" },
		apn: "NXTGENPHONE",
		admitted: "broadband",
	},
	"AT&T 310280": {
		sim: { home: "310280", serving: "310410" },
		apn: "NXTGENPHONE",
		admitted: "broadband",
	},
	"AT&T 310280 on its own code": {
		sim: { home: "310280" },
		apn: "NXTGENPHONE",
		admitted: "broadband",
	},
};

describe.each(Object.entries(MODEMS))(
	"%s, no mobile profile yet",
	(name, modem) => {
		test.each(
			Object.entries(SIMS).flatMap(([carrier, row]) => [
				{ carrier, ...row, when: "registered" },
				{ carrier, ...row, when: "still searching" },
			]),
		)("$carrier SIM, modem $when", async ({ sim, apn, admitted, when }) => {
			const serving = sim.serving ?? sim.home;
			const added = emptyBox(modem, {
				...sim,
				serving: when === "registered" ? serving : "--",
			});

			await registerModemSafe(0);

			expect(added).toHaveLength(1);
			expect(await dialledApn(added[0], serving)).toBe(
				name === "RM520N-GL admitted" ? (admitted ?? apn) : apn,
			);
			// Automatic, so the page says where the APN comes from and a carrier row
			// can still replace it.
			expect(getModem(0)?.config?.autoconfig).toBe(true);
		});
	},
);

describe("SIMs moved between the modems of one box", () => {
	const modems = Object.entries(MODEMS)
		.filter(([name]) => name !== "RM520N-GL other firmware")
		.map(([, modem], i) => ({ ...modem, id: `synthetic-device-${i}` }));
	const sims = ["Verizon", "AT&T reseller by GID1", "T-Mobile 310240"].map(
		(name, i) => {
			const row = SIMS[name];
			if (!row) throw new Error(`no SIM ${name}`);
			return { ...row, sim: { ...row.sim, iccid: `synthetic-sim-${i}` } };
		},
	);

	test("each SIM dials its own APN in every modem, and a return reuses the profile", async () => {
		const saved = new Map<string, Record<string, string>>();
		const visit = async (shift: number) => {
			let created = 0;
			for (const [i, modem] of modems.entries()) {
				const row = sims[(i + shift) % sims.length];
				if (!row) throw new Error("no SIM");
				removeModem(0);
				resetGsmConnections();
				const added = emptyBox(modem, row.sim, saved);
				await registerModemSafe(0);
				created += added.length;
				const uuid = getModem(0)?.config?.conn ?? "";
				const profile = saved.get(uuid);
				expect(profile?.["gsm.device-id"]).toBe(modem.id);
				expect(profile?.["gsm.sim-id"]).toBe(row.sim.iccid);
				expect(await dialledApn(profile, row.sim.serving ?? row.sim.home)).toBe(
					row.apn,
				);
			}
			return created;
		};

		expect(await visit(0)).toBe(3);
		expect(await visit(1)).toBe(3);
		expect(await visit(2)).toBe(3);
		expect(await visit(0)).toBe(0);
	});
});
