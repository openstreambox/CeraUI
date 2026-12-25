/**
 * Registration writes a new SIM's profile with its home network's APN when the
 * provider database lists one, a profile still on NetworkManager's lookup gets it
 * once its modem is on another network, and the wire then says where the APN came
 * from. Driven through `registerModemSafe` with scripted mmcli/nmcli answers, so
 * the NetworkManager write itself is asserted.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import * as runner from "../helpers/run.ts";
import {
	readApnProvenance,
	resolveApnOrigin,
} from "../modules/modems/apn-provenance.ts";
import {
	effectiveCarrierAutomatic,
	newCarrierIntent,
	readCarrierIntent,
	writeCarrierIntent,
} from "../modules/modems/automatic-carrier-intent.ts";
import { runAutomaticCarrierProfiles } from "../modules/modems/automatic-carrier-profile.ts";
import {
	defaultCellularPreparationDeps,
	preparationKey,
} from "../modules/modems/cellular-preparation.ts";
import {
	recordGsmAutoconfigProbe,
	resetGsmAutoconfigProbe,
} from "../modules/modems/gsm-autoconfig.ts";
import {
	getGsmConnections,
	resetGsmConnections,
} from "../modules/modems/gsm-connections.ts";
import {
	oweModemDial,
	runModemReadyActivations,
	setModemReadyActivationDepsForTest,
} from "../modules/modems/modem-ready-activation.ts";
import { registerModemSafe } from "../modules/modems/modem-registration.ts";
import {
	fromDbusView,
	fromMmcliModem,
} from "../modules/modems/modem-wire-adapters.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
	withConnectionConfig,
} from "../modules/modems/modem-wire-producer.ts";
import { resolveWireConfig } from "../modules/modems/modem-wire-projection.ts";
import {
	applyModemConfig,
	defaultModemApplyDeps,
	type ModemApplyDeps,
} from "../modules/modems/modems.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	resetMutationBlockDeps,
	setMutationBlockDeps,
} from "../modules/modems/mutation-blocks.ts";
import {
	defaultMutationJournalFs,
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import {
	resetMutationCaptureDeps,
	setMutationCaptureDeps,
} from "../modules/modems/mutation-rollback.ts";
import { resetProviderDatabaseCache } from "../modules/modems/provider-apn.ts";
import { setup } from "../modules/setup.ts";
import {
	resetLifecycleInterlock,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import {
	seedStreamLifecycleState,
	updateStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";

const PROVIDERS = `<?xml version="1.0"?>
<serviceproviders format="2.0">
<country code="at">
	<provider>
		<name>Example AT</name>
		<gsm>
			<network-id mcc="232" mnc="17"/>
			<apn value="web"><usage type="internet"/></apn>
		</gsm>
	</provider>
</country>
<country code="de">
	<provider>
		<name>Example DE</name>
		<gsm>
			<network-id mcc="262" mnc="02"/>
			<apn value="web.example.de"><usage type="internet"/></apn>
		</gsm>
	</provider>
</country>
<country code="gb">
	<provider>
		<name>Example UK</name>
		<gsm>
			<network-id mcc="234" mnc="15"/>
			<apn value="web.example.uk">
				<usage type="internet"/>
				<username>web</username>
				<password>secret</password>
			</apn>
		</gsm>
	</provider>
</country>
<country code="us">
	<provider>
		<name>Example US</name>
		<gsm>
			<network-id mcc="310" mnc="380"/>
			<apn value="phone.example.us"><usage type="mms-internet-hipri"/></apn>
		</gsm>
	</provider>
</country>
</serviceproviders>`;

const DEVICE_ID = "synthetic-home-apn-device";
const TEMPLATE_UUID = "00000000-0000-4000-8000-0000000000a1";
const NEW_UUID = "00000000-0000-4000-8000-0000000000a2";

let dir = "";
let previousPath: string | undefined;
const STORES = [
	"CERALIVE_AUTOMATIC_CARRIER_STATE_DIR",
	"CERALIVE_APN_PROVENANCE_STATE_DIR",
	"CERALIVE_CELLULAR_PREPARATION_STATE_DIR",
] as const;
const previousStores = new Map<string, string | undefined>();

beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "home-apn-"));
	await writeFile(path.join(dir, "serviceproviders.xml"), PROVIDERS);
	previousPath = process.env.CERALIVE_PROVIDER_DATABASE_PATH;
	process.env.CERALIVE_PROVIDER_DATABASE_PATH = path.join(
		dir,
		"serviceproviders.xml",
	);
	for (const name of STORES) {
		previousStores.set(name, process.env[name]);
		process.env[name] = path.join(dir, name.toLowerCase());
	}
	resetProviderDatabaseCache();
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
	if (previousPath === undefined)
		delete process.env.CERALIVE_PROVIDER_DATABASE_PATH;
	else process.env.CERALIVE_PROVIDER_DATABASE_PATH = previousPath;
	resetProviderDatabaseCache();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	for (const id of getModemIds()) removeModem(id);
	await rm(dir, { recursive: true, force: true });
});

type ScriptedModem = {
	simHome: string;
	serving: string;
	model?: string;
	firmware?: string;
	deviceId?: string;
	iccid?: string;
	/** `sim.properties.operator-name`, the SPN. */
	spn?: string;
};

/** Every profile the scripted NetworkManager holds, by uuid. */
let saved: Record<string, Record<string, string>> = {};
/** The records CeraUI held for a planned uuid when nmcli was asked to add it. */
let atAdd: Array<{ intent: unknown; provenance: unknown }> = [];

/**
 * Script mmcli and nmcli for modems 0, 1, ... (one SIM each); returns the
 * fields of each `connection add`. `connection add` honours `connection.uuid`
 * as nmcli does, unless `ignoreUuid` makes it pick its own.
 */
function scriptBoard(
	opts: ScriptedModem & {
		profiles?: Record<string, Record<string, string>>;
		more?: ScriptedModem[];
		ignoreUuid?: boolean;
		/** nmcli's reply is lost, after committing the profile or before. */
		lostReply?: "committed" | "not-committed" | undefined;
		nmVersion?: string;
		nmcliVersion?: string;
	},
): Array<Record<string, string>> {
	saved = { ...(opts.profiles ?? {}) };
	atAdd = [];
	const modems = [opts, ...(opts.more ?? [])];
	const added: Array<Record<string, string>> = [];
	spyOn(runner, "run").mockImplementation(async (binary, args, options) => {
		const modem = modems[Number(args[2])];
		if (binary === "mmcli" && args[0] === "-K" && modem) {
			const index = args[2];
			if (args[1] === "-i")
				return `sim.properties.iccid : ${modem.iccid ?? "sim-new"}
sim.properties.operator-code : ${modem.simHome}${
					modem.spn ? `\nsim.properties.operator-name : ${modem.spn}` : ""
				}`;
			if (args[1] === "-m")
				return `modem.generic.model : ${modem.model ?? "Example modem"}
modem.generic.revision : ${modem.firmware ?? "1.0"}
modem.generic.state : registered
modem.generic.device-identifier : ${modem.deviceId ?? DEVICE_ID}
modem.generic.sim : /org/freedesktop/ModemManager1/SIM/${index}
modem.3gpp.operator-code : ${modem.serving}
modem.generic.ports.length : 1
modem.generic.ports.value[1] : wwan${index} (net)`;
		}
		if (binary === "nmcli") {
			if (args.join(" ") === "--get-values VERSION general status") {
				expect(options?.timeout).toBe(2_000);
				if (opts.nmVersion === "error")
					throw new Error("NetworkManager unavailable");
				if (opts.nmVersion === "timeout")
					throw new runner.RunTimeoutError("nmcli", "1.54.3\n", "");
				return `${opts.nmVersion ?? "1.54.3"}\n`;
			}
			if (args.join(" ") === "--version")
				return `${opts.nmcliVersion ?? "nmcli tool, version 1.54.3"}\n`;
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
				if (
					(opts.nmVersion === "1.20.8" ||
						opts.nmcliVersion === "nmcli tool, version 1.20.8") &&
					"gsm.auto-config" in fields
				)
					throw new Error("invalid property: auto-config");
				if (opts.lostReply === "not-committed")
					throw new Error("nmcli timed out");
				const planned = fields["connection.uuid"];
				if (planned)
					atAdd.push(
						await records(
							planned,
							fields["gsm.device-id"],
							fields["gsm.sim-id"],
						),
					);
				const uuid =
					(!opts.ignoreUuid && fields["connection.uuid"]) ||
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
				if (opts.lostReply === "committed") throw new Error("nmcli timed out");
				return `Connection 'gsm' (${uuid}) successfully added.`;
			}
			if (args[0] === "con" && args[1] === "modify") {
				const profile = args[2] === undefined ? undefined : saved[args[2]];
				if (profile) {
					// NetworkManager checks the new settings with the stored password
					// still in them, and a login turns its own lookup off.
					const storedPassword = profile["gsm.password"];
					for (let i = 3; i < args.length; i += 2) {
						const field = args[i];
						const value = args[i + 1];
						if (field !== undefined && value !== undefined)
							profile[field] =
								field === "gsm.auto-config" && storedPassword ? "no" : value;
					}
					// NetworkManager keeps no password flagged as not required.
					if (profile["gsm.password-flags"] === "4")
						profile["gsm.password"] = "";
					return "";
				}
			}
			const uuid = args.at(-1);
			const profile = uuid === undefined ? undefined : saved[uuid];
			// nmcli prints a secret only with --show-secrets.
			const read = args.filter((arg) => arg !== "--show-secrets");
			const shown = read.length < args.length;
			if (
				profile &&
				read.slice(0, 4).join(" ") === "--terse --escape no --get-values"
			) {
				const fields = read[4]?.split(",");
				if (fields?.every((field) => field in profile))
					return fields
						.map((field) =>
							field === "gsm.password" && !shown ? "<hidden>" : profile[field],
						)
						.join("\n");
			}
		}
		throw new Error(`Unexpected command: ${binary} ${args.join(" ")}`);
	});
	return added;
}

/** The carrier intent and provenance CeraUI holds for a profile. */
async function records(uuid: string, deviceId = DEVICE_ID, simId = "sim-new") {
	const identity = { uuid, deviceId, simId };
	const intent = await readCarrierIntent(identity);
	const provenance = await readApnProvenance(identity);
	return { intent, provenance };
}

const RM520 = { model: "RM520N-GL", firmware: "RM520NGLAAR01A08M4G" };

/**
 * Runs a profile write with a `beforeWrite` callback. The save reads the
 * profile's hold in that callback, so it has to run after every command the
 * writer runs first and right before the profile is modified.
 */
async function writeWithCallback(
	write: (beforeWrite: () => Promise<void>) => Promise<boolean>,
) {
	const log = () => spyOn(runner, "run").mock.calls;
	const isModify = (call: unknown[]) =>
		call[0] === "nmcli" &&
		Array.isArray(call[1]) &&
		call[1][0] === "con" &&
		call[1][1] === "modify";
	let atCallback = -1;
	let callbacks = 0;
	const written = await write(async () => {
		callbacks += 1;
		atCallback = log().length;
	});
	const calls = log();
	return {
		written,
		callbacks,
		modifiedBefore: calls.slice(0, atCallback).some(isModify),
		nextIsModify: isModify(calls[atCallback] ?? []),
	};
}

test("a roaming SIM's new profile gets its home APN, recorded as the database's", async () => {
	const added = scriptBoard({ simHome: "23217", serving: "26202" });

	await registerModemSafe(0);

	expect(added).toHaveLength(1);
	expect(added[0]).toMatchObject({
		"gsm.apn": "web",
		"gsm.auto-config": "no",
		"gsm.sim-operator-id": "23217",
	});
	const modem = getModem(0);
	// Automatic to CeraUI, with the APN CeraUI applied.
	expect(modem?.config).toMatchObject({ autoconfig: true, apn: "web" });
	const uuid = modem?.config?.conn ?? "";
	expect(added[0]?.["connection.uuid"]).toBe(uuid);
	const { intent, provenance } = await records(uuid);
	// Automatic, nothing applied by a carrier row, NetworkManager holding "web".
	expect(intent).toMatchObject({
		mode: "automatic",
		phase: "pending",
		pendingApn: "web",
	});
	expect(provenance).toMatchObject({
		origin: "provider-database",
		apn: "web",
		network: "23217",
	});
	// Both were on disk before NetworkManager had the profile.
	expect(atAdd).toEqual([{ intent, provenance }]);
	expect(effectiveCarrierAutomatic(intent, false, "web")).toBe(true);
	const source = modem && fromMmcliModem(0, modem).config;
	expect(source && resolveWireConfig(source, true)).toMatchObject({
		autoconfig: true,
		apn_source: "provider-database",
	});
	// A restart reads the same story back from the records.
	resetGsmConnections();
	removeModem(0);
	await registerModemSafe(0);
	expect(added).toHaveLength(1);
	const again = getModem(0);
	expect(again?.config).toMatchObject({ conn: uuid, autoconfig: true });
	const reread = again && fromMmcliModem(0, again).config;
	expect(reread && resolveWireConfig(reread, true).apn_source).toBe(
		"provider-database",
	);
});

test.each(["nmcli tool, version 1.54.3", "herramienta nmcli, versión 1.54.3"])(
	"the first profile gets its home APN at home too, automatic to CeraUI (%s)",
	async (nmcliVersion) => {
		const added = scriptBoard({
			simHome: "26202",
			serving: "26202",
			nmcliVersion,
		});

		await registerModemSafe(0);

		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({
			"gsm.apn": "web.example.de",
			"gsm.auto-config": "no",
		});
		expect(getModem(0)?.config?.autoconfig).toBe(true);
		const modem = getModem(0);
		const source = modem && fromMmcliModem(0, modem).config;
		expect(source && resolveWireConfig(source, true).apn_source).toBe(
			"provider-database",
		);
	},
);

test.each([
	{ nmVersion: "1.20.8" },
	{ nmcliVersion: "nmcli tool, version 1.20.8" },
	{ nmVersion: "error" },
	{ nmVersion: "timeout" },
	{ nmVersion: "version unknown" },
])(
	"the first profile gets its home APN without the lookup field on an unsupported or unreadable version (%j)",
	async (versions) => {
		const added = scriptBoard({
			simHome: "26202",
			serving: "26202",
			...versions,
		});

		await registerModemSafe(0);

		expect(added).toHaveLength(1);
		expect(added[0]?.["gsm.apn"]).toBe("web.example.de");
		expect(added[0]?.["gsm.auto-config"]).toBeUndefined();
		expect(getModem(0)?.config).toMatchObject({
			conn: added[0]?.["connection.uuid"],
			autoconfig: true,
		});
	},
);

test("the first profile keeps internet when the SIM's network is not listed", async () => {
	const added = scriptBoard({ simHome: "26221", serving: "26202" });

	await registerModemSafe(0);

	expect(added).toHaveLength(1);
	expect(added[0]).toMatchObject({
		"gsm.apn": "internet",
		"gsm.auto-config": "no",
	});
	expect(getModem(0)?.config?.autoconfig).toBe(false);
});

test.each(["", "--"])(
	"the first profile of a modem still registering gets its home APN (%j)",
	async (serving) => {
		const added = scriptBoard({ simHome: "26202", serving });

		await registerModemSafe(0);

		// Nothing to look up yet, and "internet" would stay for good.
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({
			"gsm.apn": "web.example.de",
			"gsm.auto-config": "no",
		});
		const config = getModem(0)?.config;
		expect(config).toMatchObject({ autoconfig: true, apn: "web.example.de" });
		expect((await records(config?.conn ?? "")).provenance).toBeDefined();
	},
);

test("the version probe is shared across fresh registrations that still have no profile", async () => {
	const home = { simHome: "26202", serving: "26202" };
	const added = scriptBoard({
		...home,
		lostReply: "not-committed",
		more: [{ ...home, deviceId: "another-device", iccid: "another-sim" }],
	});

	await registerModemSafe(0);
	resetGsmConnections();
	await registerModemSafe(1);

	expect(added.map((fields) => fields["gsm.auto-config"])).toEqual([
		"no",
		"no",
	]);
	const calls = spyOn(runner, "run").mock.calls;
	expect(
		calls.filter(
			([binary, argv]) => binary === "nmcli" && argv.includes("VERSION"),
		),
	).toHaveLength(1);
});

test("a later registration retries if the version query timed out and no profile was created", async () => {
	const home = { simHome: "26202", serving: "26202" };
	const board = {
		...home,
		nmVersion: "timeout",
		lostReply: "not-committed" as "not-committed" | undefined,
		more: [{ ...home, deviceId: "another-device", iccid: "another-sim" }],
	};
	const added = scriptBoard(board);

	await registerModemSafe(0);
	expect(added[0]?.["gsm.apn"]).toBe("web.example.de");
	expect(added[0]?.["gsm.auto-config"]).toBeUndefined();
	expect(getModem(0)?.config?.conn).toBeUndefined();

	board.nmVersion = "1.54.3";
	board.lostReply = undefined;
	resetGsmConnections();
	await registerModemSafe(1);

	expect(added).toHaveLength(2);
	expect(added[1]).toMatchObject({
		"gsm.apn": "web.example.de",
		"gsm.auto-config": "no",
	});
	expect(getModem(1)?.config?.conn).toBeDefined();
});

test.each([true, false])(
	"an explicit setup choice bypasses the version check (%s)",
	async (supported) => {
		const previous = setup.has_gsm_autoconfig;
		setup.has_gsm_autoconfig = supported;
		try {
			const added = scriptBoard({ simHome: "26221", serving: "26202" });

			await registerModemSafe(0);

			expect(added[0]?.["gsm.apn"]).toBe(supported ? "" : "internet");
			expect(getModem(0)?.config?.autoconfig).toBe(supported);
			expect(
				spyOn(runner, "run").mock.calls.some(
					([binary, argv]) => binary === "nmcli" && argv.includes("VERSION"),
				),
			).toBe(false);
		} finally {
			if (previous === undefined) delete setup.has_gsm_autoconfig;
			else setup.has_gsm_autoconfig = previous;
		}
	},
);

test("a second SIM gets its own home APN without rewriting the first profile", async () => {
	const home = { simHome: "26202", serving: "26202" };
	const added = scriptBoard({
		...home,
		more: [{ ...home, iccid: "second-sim" }],
	});

	await registerModemSafe(0);
	const uuid = getModem(0)?.config?.conn ?? "";
	const first = { ...saved[uuid] };
	const homeApn = { "gsm.apn": "web.example.de", "gsm.auto-config": "no" };
	expect(first).toMatchObject(homeApn);
	resetGsmConnections();
	await registerModemSafe(1);

	expect(added).toHaveLength(2);
	expect(added[1]).toMatchObject(homeApn);
	expect(saved[uuid]).toEqual(first);
});

test("support proven with a real profile still applies after that profile is deleted", async () => {
	const added = scriptBoard({
		simHome: "26202",
		serving: "26202",
		more: [{ simHome: "26221", serving: "26202", iccid: "second-sim" }],
	});

	await registerModemSafe(0);
	const uuid = getModem(0)?.config?.conn ?? "";
	resetGsmConnections();
	expect((await getGsmConnections())?.byUuid[uuid]?.autoconfig).toBe(true);
	delete saved[uuid];
	resetGsmConnections();
	await registerModemSafe(1);

	expect(added).toHaveLength(2);
	expect(added[1]).toMatchObject({ "gsm.apn": "", "gsm.auto-config": "yes" });
});

test("registration after an update preserves the existing manual internet profile", async () => {
	const manualProfile = {
		"gsm.device-id": DEVICE_ID,
		"gsm.sim-id": "sim-new",
		"gsm.sim-operator-id": "26202",
		"gsm.apn": "internet",
		"gsm.auto-config": "no",
		"gsm.username": "",
		"gsm.password": "",
		"gsm.home-only": "no",
		"gsm.network-id": "",
	};
	const added = scriptBoard({
		simHome: "26202",
		serving: "26202",
		profiles: { [TEMPLATE_UUID]: { ...manualProfile } },
	});

	await registerModemSafe(0);

	expect(added).toHaveLength(0);
	expect(getModem(0)?.config).toMatchObject({
		conn: TEMPLATE_UUID,
		apn: "internet",
		autoconfig: false,
	});
	expect(saved[TEMPLATE_UUID]).toEqual(manualProfile);
	expect(
		spyOn(runner, "run").mock.calls.some(
			([binary, argv]) =>
				binary === "nmcli" &&
				(argv[1] === "modify" || argv.includes("VERSION")),
		),
	).toBe(false);
});

test("an automatic template for the same operator does not hand over the wrong choice", async () => {
	const added = scriptBoard({
		simHome: "23217",
		serving: "26202",
		profiles: {
			[TEMPLATE_UUID]: {
				"gsm.device-id": "another-device",
				"gsm.sim-id": "sim-old",
				"gsm.sim-operator-id": "23217",
				"gsm.apn": "",
				"gsm.username": "",
				"gsm.password": "",
				"gsm.home-only": "no",
				"gsm.network-id": "",
				"gsm.auto-config": "yes",
				"connection.autoconnect": "yes",
				"connection.timestamp": "0",
			},
		},
	});

	await registerModemSafe(0);

	expect(added).toHaveLength(1);
	expect(added[0]).toMatchObject({
		"gsm.apn": "web",
		"gsm.auto-config": "no",
	});
});

test("a manual template for the same operator is still copied", async () => {
	const added = scriptBoard({
		simHome: "23217",
		serving: "26202",
		profiles: {
			[TEMPLATE_UUID]: {
				"gsm.device-id": "another-device",
				"gsm.sim-id": "sim-old",
				"gsm.sim-operator-id": "23217",
				"gsm.apn": "typed.by.someone",
				"gsm.username": "",
				"gsm.password": "",
				"gsm.home-only": "no",
				"gsm.network-id": "",
				"gsm.auto-config": "no",
				"connection.autoconnect": "yes",
				"connection.timestamp": "0",
			},
		},
	});

	await registerModemSafe(0);

	expect(added).toHaveLength(1);
	expect(added[0]).toMatchObject({ "gsm.apn": "typed.by.someone" });
});

test("the D-Bus row picks the hint up from the registered modem", async () => {
	const added = scriptBoard({ simHome: "23217", serving: "26202" });
	await registerModemSafe(0);
	expect(added).toHaveLength(1);

	// The live D-Bus row arrives without a config; the producer joins the
	// mmcli-side profile by runtime id, hint included.
	const joined = withConnectionConfig({
		runtimeId: 0,
		ifname: "wwan0",
		mmState: "registered",
		registration: { status: "roaming", activeRats: new Set<string>() },
		signal: 70,
		supportedNetworkTypes: ["4g"],
		activeNetworkType: "4g",
	});
	const source = fromDbusView(joined);
	expect(
		source.config && resolveWireConfig(source.config, true).apn_source,
	).toBe("provider-database");
});

test("a template pinned to another network is judged by that network", async () => {
	// Registered on its home network, but the template pins 26202: NetworkManager
	// would look up 26202 and send its APN, so the home APN is written.
	const added = scriptBoard({
		simHome: "23217",
		serving: "23217",
		profiles: {
			[TEMPLATE_UUID]: {
				"gsm.device-id": "another-device",
				"gsm.sim-id": "sim-old",
				"gsm.sim-operator-id": "23217",
				"gsm.apn": "",
				"gsm.username": "",
				"gsm.password": "",
				"gsm.home-only": "no",
				"gsm.network-id": "26202",
				"gsm.auto-config": "yes",
				"connection.autoconnect": "yes",
				"connection.timestamp": "0",
			},
		},
	});

	await registerModemSafe(0);

	expect(added[0]).toMatchObject({ "gsm.apn": "web", "gsm.auto-config": "no" });
});

test("a modem admitted for transport preparation gets the home APN and stays automatic", async () => {
	const added = scriptBoard({ simHome: "23217", serving: "26202", ...RM520 });

	await registerModemSafe(0);

	expect(added).toHaveLength(1);
	expect(added[0]).toMatchObject({ "gsm.apn": "web", "gsm.auto-config": "no" });
	const uuid = getModem(0)?.config?.conn ?? "";
	// Preparation runs for profiles automatic to CeraUI (`cellular-preparation.ts`
	// reads exactly these two records), so this one keeps it.
	expect(getModem(0)?.config?.autoconfig).toBe(true);
	const { intent, provenance } = await records(uuid);
	expect(effectiveCarrierAutomatic(intent, false, "web")).toBe(true);
	expect(resolveApnOrigin(intent, provenance, false, "web")).toEqual({
		origin: "provider-database",
		network: "23217",
	});
});

describe("a second SIM of the same operator", () => {
	const first = { simHome: "23217", serving: "26202", iccid: "sim-first" };
	const second = {
		simHome: "23217",
		deviceId: "synthetic-second-device",
		iccid: "sim-second",
		...RM520,
	};

	test("roaming on an admitted modem gets its own lookup, not a copy", async () => {
		// Sol r4 P1: the first SIM's database APN on a generic modem, then a
		// second SIM of the same operator on an RM520N-GL in QMI mode.
		const added = scriptBoard({
			...first,
			more: [{ ...second, serving: "26202" }],
		});
		await registerModemSafe(0);
		resetGsmConnections();
		await registerModemSafe(1);

		expect(added).toHaveLength(2);
		// The base and r4 copied a manual profile here, which preparation skips.
		const config = getModem(1)?.config;
		expect(config?.autoconfig).toBe(true);
		const secondUuid = config?.conn ?? "";
		expect(secondUuid).not.toBe(getModem(0)?.config?.conn);
		expect(added[1]).toMatchObject({
			"gsm.apn": "web",
			"gsm.auto-config": "no",
		});
		const own = await records(secondUuid, second.deviceId, second.iccid);
		expect(own.intent).toMatchObject({ mode: "automatic", pendingApn: "web" });
		expect(resolveApnOrigin(own.intent, own.provenance, false, "web")).toEqual({
			origin: "provider-database",
			network: "23217",
		});
	});

	test("on its home network gets its own lookup too, with its own record", async () => {
		const added = scriptBoard({
			...first,
			more: [{ ...second, serving: "23217" }],
		});
		await registerModemSafe(0);
		resetGsmConnections();
		await registerModemSafe(1);

		expect(added).toHaveLength(2);
		expect(added[1]).toMatchObject({
			"gsm.auto-config": "no",
			"gsm.apn": "web",
		});
		expect(getModem(1)?.config?.autoconfig).toBe(true);
		const own = await records(
			getModem(1)?.config?.conn ?? "",
			second.deviceId,
			second.iccid,
		);
		expect(resolveApnOrigin(own.intent, own.provenance, false, "web")).toEqual({
			origin: "provider-database",
			network: "23217",
		});
	});

	test("copies an APN the operator saved, even one equal to the database's", async () => {
		const added = scriptBoard({
			...first,
			more: [{ ...second, serving: "23217" }],
		});
		await registerModemSafe(0);
		const uuid = getModem(0)?.config?.conn ?? "";
		resetGsmConnections();
		// The operator turns Automatic APN off and keeps "web".
		expect(
			await defaultModemApplyDeps.writeConnection(uuid, {
				autoconfig: false,
				apn: "web",
				username: "",
				password: "",
				roaming: true,
				network: "",
			}),
		).toBe(true);
		const mine = await records(uuid, DEVICE_ID, first.iccid);
		expect(mine.intent?.mode).toBe("manual");
		expect(mine.provenance).toBeUndefined();
		// No cache reset here: the save itself must drop the stale origin.
		await registerModemSafe(1);

		expect(added[1]).toMatchObject({
			"gsm.apn": "web",
			"gsm.auto-config": "no",
		});
		expect(getModem(1)?.config?.autoconfig).toBe(false);
		const modem = getModem(1);
		const source = modem && fromMmcliModem(1, modem).config;
		// Typed by someone: no claim that the database chose it.
		expect(source && "apn_source" in resolveWireConfig(source, true)).toBe(
			false,
		);
	});

	test("does not copy an APN the carrier table applied, and stays automatic", async () => {
		const template = {
			"gsm.device-id": "another-device",
			"gsm.sim-id": "sim-old",
			"gsm.sim-operator-id": "23217",
			"gsm.apn": "carrier.example",
			"gsm.username": "",
			"gsm.password": "",
			"gsm.home-only": "no",
			"gsm.network-id": "",
			"gsm.auto-config": "no",
			"connection.autoconnect": "yes",
			"connection.timestamp": "0",
		};
		const identity = {
			uuid: TEMPLATE_UUID,
			deviceId: "another-device",
			simId: "sim-old",
		};
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", "carrier.example"),
		);
		const added = scriptBoard({
			...second,
			serving: "23217",
			profiles: { [TEMPLATE_UUID]: template },
		});
		await registerModemSafe(0);

		// Its own APN, automatic, so the carrier table can apply a row again.
		expect(added[0]).toMatchObject({
			"gsm.auto-config": "no",
			"gsm.apn": "web",
		});
		expect(getModem(0)?.config?.autoconfig).toBe(true);
	});
});

describe("saving the dialog", () => {
	test("with Automatic APN on keeps the database APN and its record", async () => {
		scriptBoard({ simHome: "23217", serving: "26202" });
		await registerModemSafe(0);
		const uuid = getModem(0)?.config?.conn ?? "";
		const before = await records(uuid);
		resetGsmConnections();
		const config = {
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
			roaming: false,
			network: "",
		};
		expect(await defaultModemApplyDeps.writeConnection(uuid, config)).toBe(
			true,
		);

		expect(saved[uuid]).toMatchObject({
			"gsm.apn": "web",
			"gsm.auto-config": "no",
			"gsm.home-only": "yes",
		});
		expect(await records(uuid)).toEqual(before);
		// What the caller keeps in memory is the APN in effect, with its note.
		expect(config).toMatchObject({
			apn: "web",
			apn_hint: { source: "provider-database", homeNetwork: "23217" },
		});
	});

	test("with Automatic APN off records the operator's APN as theirs", async () => {
		scriptBoard({ simHome: "23217", serving: "26202" });
		await registerModemSafe(0);
		const uuid = getModem(0)?.config?.conn ?? "";
		resetGsmConnections();
		expect(
			await defaultModemApplyDeps.writeConnection(uuid, {
				autoconfig: false,
				apn: "web",
				username: "",
				password: "",
				roaming: true,
				network: "",
			}),
		).toBe(true);
		const after = await records(uuid);
		expect(
			resolveApnOrigin(after.intent, after.provenance, false, "web"),
		).toEqual({ origin: "user" });
		expect(after.provenance).toBeUndefined();
	});

	test("the callback runs right before the write, after the lookups and records", async () => {
		scriptBoard({ simHome: "23217", serving: "26202" });
		await registerModemSafe(0);
		const uuid = getModem(0)?.config?.conn ?? "";
		resetGsmConnections();
		const base = {
			username: "",
			password: "",
			roaming: false,
			network: "",
		};

		// The database's APN kept on Automatic APN.
		expect(
			await writeWithCallback((beforeWrite) =>
				defaultModemApplyDeps.writeConnection(
					uuid,
					{ ...base, autoconfig: true, apn: "" },
					undefined,
					beforeWrite,
				),
			),
		).toEqual({
			written: true,
			callbacks: 1,
			modifiedBefore: false,
			nextIsModify: true,
		});

		// The operator's own APN, whose intent is recorded before the write.
		let intentAtCallback: unknown;
		expect(
			await writeWithCallback((beforeWrite) =>
				defaultModemApplyDeps.writeConnection(
					uuid,
					{ ...base, autoconfig: false, apn: "web" },
					undefined,
					async () => {
						intentAtCallback = (await records(uuid)).intent;
						await beforeWrite();
					},
				),
			),
		).toMatchObject({ written: true, callbacks: 1, nextIsModify: true });
		expect(intentAtCallback).toMatchObject({ mode: "manual" });
	});
});

test("a profile nmcli files under another uuid keeps its record", async () => {
	const added = scriptBoard({
		simHome: "23217",
		serving: "26202",
		ignoreUuid: true,
	});
	await registerModemSafe(0);
	const planned = added[0]?.["connection.uuid"] ?? "";
	expect(getModem(0)?.config?.conn).toBe(NEW_UUID);
	expect(await records(NEW_UUID)).toMatchObject({
		intent: { pendingApn: "web" },
		provenance: { origin: "provider-database" },
	});
	expect(await records(planned)).toEqual({
		intent: undefined,
		provenance: undefined,
	});
});

test("a lost nmcli reply adopts the profile it committed", async () => {
	const added = scriptBoard({
		simHome: "23217",
		serving: "26202",
		lostReply: "committed",
	});
	await registerModemSafe(0);
	const planned = added[0]?.["connection.uuid"] ?? "";
	expect(saved[planned]).toBeDefined();
	const modem = getModem(0);
	expect(modem?.config).toMatchObject({ conn: planned, autoconfig: true });
	expect(await records(planned)).toMatchObject({
		intent: { pendingApn: "web" },
		provenance: { origin: "provider-database" },
	});
	const source = modem && fromMmcliModem(0, modem).config;
	expect(source && resolveWireConfig(source, true).apn_source).toBe(
		"provider-database",
	);
});

test("an add that never committed is retried under the same uuid and records", async () => {
	const added = scriptBoard({
		simHome: "23217",
		serving: "26202",
		lostReply: "not-committed",
	});
	await registerModemSafe(0);
	expect(getModem(0)?.config?.conn).toBeUndefined();
	resetGsmConnections();
	removeModem(0);
	await registerModemSafe(0);
	expect(added).toHaveLength(2);
	const planned = added[0]?.["connection.uuid"] ?? "";
	expect(added[1]?.["connection.uuid"]).toBe(planned);
	expect(await records(planned)).toMatchObject({
		intent: { pendingApn: "web" },
		provenance: { origin: "provider-database" },
	});
});

describe("turning Automatic APN on", () => {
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

	async function saveAutomatic(deps: Partial<ModemApplyDeps> = {}) {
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
				// The FM350's attach APN write has tests of its own
				// (fm350-attach-apn-save.test.ts); these are about the APN the
				// profile gets.
				attachApn: undefined,
				readConnectionHold: async () => "held",
				enforceAcrossProfiles: async () => 0,
				disconnect: async () => true,
				connect: async () => true,
				setNetworkTypes: async () => true,
				...deps,
			},
		);
	}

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
			// NetworkManager's lookup would dial Verizon's IMS APN.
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
			// NetworkManager's lookup would dial another MVNO's NXTGENPHONE.
			apn: "ereseller",
		},
	];

	for (const c of cases)
		test(`${c.name} dials ${c.apn}, not NetworkManager's lookup`, async () => {
			scriptBoard({
				...c.board,
				profiles: {
					[TEMPLATE_UUID]: imageSixProfile(c.board.iccid, c.board.simHome),
				},
			});
			await registerModemSafe(0);
			expect(getModem(0)?.config).toMatchObject({
				conn: TEMPLATE_UUID,
				autoconfig: false,
				apn: "internet",
			});

			expect(await saveAutomatic()).toEqual({ ok: true, reconnected: true });

			expect(saved[TEMPLATE_UUID]).toMatchObject({
				"gsm.apn": c.apn,
				"gsm.auto-config": "no",
			});
			const identity = {
				uuid: TEMPLATE_UUID,
				deviceId: DEVICE_ID,
				simId: c.board.iccid,
			};
			const intent = await readCarrierIntent(identity);
			expect(intent).toEqual(newCarrierIntent(identity, "automatic", c.apn));
			// Still Automatic APN to the operator, and after a restart too.
			expect(getModem(0)?.config).toMatchObject({
				autoconfig: true,
				apn: c.apn,
			});
			resetGsmConnections();
			removeModem(0);
			await registerModemSafe(0);
			expect(getModem(0)?.config).toMatchObject({
				conn: TEMPLATE_UUID,
				autoconfig: true,
				apn: c.apn,
			});
		});

	test("a SIM no row knows keeps NetworkManager's lookup", async () => {
		scriptBoard({
			simHome: "26202",
			serving: "26202",
			iccid: "sim-de",
			profiles: { [TEMPLATE_UUID]: imageSixProfile("sim-de", "26202") },
		});
		await registerModemSafe(0);
		expect(await saveAutomatic()).toEqual({ ok: true, reconnected: true });
		expect(saved[TEMPLATE_UUID]).toMatchObject({
			"gsm.apn": "",
			"gsm.auto-config": "yes",
		});
	});

	describe("over an entered APN with a password", () => {
		const identity = {
			uuid: TEMPLATE_UUID,
			deviceId: DEVICE_ID,
			simId: "sim-de",
		};
		const entered = () => ({
			...imageSixProfile("sim-de", "26202"),
			"gsm.apn": "own.example",
			"gsm.username": "user",
			"gsm.password": "secret",
			"gsm.password-flags": "0",
		});

		beforeEach(async () => {
			scriptBoard({
				simHome: "26202",
				serving: "26202",
				iccid: "sim-de",
				profiles: { [TEMPLATE_UUID]: entered() },
			});
			await writeCarrierIntent(identity, newCarrierIntent(identity, "manual"));
			await registerModemSafe(0);
		});

		test("leaves NetworkManager's lookup on", async () => {
			let passwordAtHold: string | undefined;
			expect(
				await saveAutomatic({
					readConnectionHold: async () => {
						passwordAtHold = saved[TEMPLATE_UUID]?.["gsm.password"];
						return "held";
					},
				}),
			).toEqual({ ok: true, reconnected: true });
			expect(saved[TEMPLATE_UUID]).toMatchObject({
				"gsm.apn": "",
				"gsm.username": "",
				"gsm.password": "",
				"gsm.password-flags": "4",
				"gsm.auto-config": "yes",
			});
			// A dial that started without the password is seen, and taken down.
			expect(passwordAtHold).toBe("");
		});

		for (const [write, fields, reply, takenOver] of [
			["first", / gsm\.password-flags 4$/, "refused", false],
			["first", / gsm\.password-flags 4$/, "lost", false],
			["second", / gsm\.auto-config yes/, "refused", false],
			["second", / gsm\.auto-config yes/, "lost", false],
			["second", / gsm\.auto-config yes/, "lost", true],
		] as const)
			test(`puts the APN and its password back when the ${write} write is ${reply}${takenOver ? ", and lets NetworkManager dial it again" : ""}`, async () => {
				// On an admitted modem CeraUI dials an automatic profile itself, so
				// the write that failed also told NetworkManager not to.
				if (takenOver)
					await defaultCellularPreparationDeps.write({
						version: 1,
						kind: "profile",
						key: preparationKey(
							"profile",
							identity.uuid,
							identity.deviceId,
							identity.simId,
						),
						original: "yes",
						birth: false,
						originalAuto: "no",
						originalApn: "own.example",
					});
				const scripted = spyOn(runner, "run");
				const inner = scripted.getMockImplementation();
				scripted.mockImplementation(async (binary, args) => {
					if (!inner) throw new Error("not scripted");
					if (!fields.test(args.join(" "))) return inner(binary, args);
					if (reply === "lost") await inner(binary, args);
					throw new Error(`nmcli ${reply}`);
				});
				expect(await saveAutomatic()).toEqual({
					ok: false,
					reason: "write_failed",
				});
				expect(saved[TEMPLATE_UUID]).toEqual(entered());
				expect(await readCarrierIntent(identity)).toEqual(
					newCarrierIntent(identity, "manual"),
				);
			});

		test("a save that keeps both is still one write", async () => {
			expect(
				await defaultModemApplyDeps.writeConnection(TEMPLATE_UUID, {
					autoconfig: false,
					apn: "own.example",
					username: "user",
					password: "secret",
					roaming: false,
					network: "",
				}),
			).toBe(true);
			expect(
				spyOn(runner, "run")
					.mock.calls.map(([, args]) => args)
					.filter((args) => args[0] === "con" && args[1] === "modify"),
			).toEqual([
				[
					...["con", "modify", TEMPLATE_UUID],
					...["gsm.apn", "own.example"],
					...["gsm.username", "user"],
					...["gsm.password", "secret"],
					...["gsm.password-flags", "0"],
					...["gsm.home-only", "yes"],
					...["gsm.network-id", ""],
					...["gsm.auto-config", "no"],
				],
			]);
		});

		describe("that an earlier profile of the SIM holds too", () => {
			// Sorts first, so it wins a tie that only the uuid decides.
			const EARLIER_UUID = "00000000-0000-4000-8000-0000000000a0";
			const earlier = { ...identity, uuid: EARLIER_UUID };
			const automatic = {
				"gsm.apn": "",
				"gsm.username": "",
				"gsm.password": "",
				"gsm.password-flags": "4",
				"gsm.auto-config": "yes",
			};
			const { enforceAcrossProfiles } = defaultModemApplyDeps;

			beforeEach(() => {
				saved[EARLIER_UUID] = {
					...entered(),
					"connection.autoconnect": "no",
					"connection.timestamp": "1",
				};
			});

			test("leaves NetworkManager's lookup on in both", async () => {
				expect(await saveAutomatic({ enforceAcrossProfiles })).toEqual({
					ok: true,
					reconnected: true,
				});
				expect(saved[TEMPLATE_UUID]).toMatchObject(automatic);
				expect(saved[EARLIER_UUID]).toMatchObject(automatic);
			});

			for (const savedBefore of [false, true])
				test(`keeps the saved one after a replug${savedBefore ? ", also over one that was saved itself" : ""}`, async () => {
					if (savedBefore)
						await writeCarrierIntent(
							earlier,
							newCarrierIntent(earlier, "manual"),
						);
					await saveAutomatic({ enforceAcrossProfiles });
					// The save itself leaves no stale choice behind.
					const index = await getGsmConnections();
					expect(
						index?.byDevice[identity.deviceId]?.[identity.simId]?.uuid,
					).toBe(TEMPLATE_UUID);

					removeModem(0);
					resetGsmConnections();
					await registerModemSafe(0);

					expect(getModem(0)?.config).toMatchObject({
						conn: TEMPLATE_UUID,
						autoconfig: true,
						apn: "",
					});
					expect(saved[TEMPLATE_UUID]).toMatchObject({
						...automatic,
						"connection.autoconnect": "yes",
					});
				});

			for (const [key, field] of [
				["deviceId", "gsm.device-id"],
				["simId", "gsm.sim-id"],
			] as const)
				test(`leaves a profile with another ${field} and its record alone`, async () => {
					const other = {
						...identity,
						uuid: "00000000-0000-4000-8000-0000000000b0",
						[key]: "other",
					};
					const record = newCarrierIntent(other, "manual");
					saved[other.uuid] = { ...entered(), [field]: "other" };
					await writeCarrierIntent(other, record);

					await saveAutomatic({ enforceAcrossProfiles });

					expect(saved[other.uuid]).toEqual({
						...entered(),
						[field]: "other",
					});
					expect(await readCarrierIntent(other)).toEqual(record);
				});

			test("an entered APN still reaches it in one write", async () => {
				await enforceAcrossProfiles(TEMPLATE_UUID, {
					autoconfig: false,
					apn: "other.example",
					username: "user",
					password: "other",
					roaming: true,
					network: "",
				});
				expect(saved[EARLIER_UUID]).toMatchObject({
					"gsm.apn": "other.example",
					"gsm.password": "other",
					"gsm.password-flags": "0",
					"gsm.auto-config": "no",
				});
				expect(
					spyOn(runner, "run")
						.mock.calls.map(([, args]) => args)
						.filter((args) => args[1] === "modify"),
				).toHaveLength(1);
			});
		});
	});

	test("a newly created manual fallback keeps the hint for an explicit switch to Automatic APN", async () => {
		scriptBoard({ simHome: "26221", serving: "26202" });
		await registerModemSafe(0);
		const modem = getModem(0);
		const before = modem && fromMmcliModem(0, modem).config;
		expect(before && resolveWireConfig(before, true)).not.toHaveProperty(
			"apn_source",
		);

		resetGsmConnections();
		expect(await saveAutomatic()).toEqual({ ok: true, reconnected: true });

		const savedModem = getModem(0);
		const after = savedModem && fromMmcliModem(0, savedModem).config;
		expect(after && resolveWireConfig(after, true)).toMatchObject({
			autoconfig: true,
			apn_source: "not-listed",
		});
	});
});

describe("a new profile for a SIM the carrier table knows", () => {
	const DELL = {
		model: "DW5821e Snapdragon X20 LTE",
		firmware: "T77W968.F1.0.0.5.2.GC.013",
	};

	test("is created with the row's APN, its record on disk before the add", async () => {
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
		const identity = { uuid, deviceId: DEVICE_ID, simId: "sim-new" };
		expect(atAdd).toEqual([
			{
				intent: newCarrierIntent(identity, "automatic", "ereseller"),
				provenance: undefined,
			},
		]);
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
			spn: "US  Mobile",
			...DELL,
		});
		await registerModemSafe(0);
		expect(added[0]).toMatchObject({
			"gsm.apn": "vzwinternet",
			"gsm.auto-config": "no",
		});
		expect(getModem(0)?.config).toMatchObject({
			autoconfig: true,
			apn: "vzwinternet",
		});
	});

	test("a lost nmcli reply adopts the committed profile with its record", async () => {
		const added = scriptBoard({
			simHome: "311480",
			serving: "311480",
			...DELL,
			lostReply: "committed",
		});
		await registerModemSafe(0);
		const uuid = added[0]?.["connection.uuid"] ?? "";
		expect(getModem(0)?.config).toMatchObject({
			conn: uuid,
			autoconfig: true,
			apn: "vzwinternet",
		});
		expect((await records(uuid)).intent).toEqual(
			newCarrierIntent(
				{ uuid, deviceId: DEVICE_ID, simId: "sim-new" },
				"automatic",
				"vzwinternet",
			),
		);
	});

	test("without its record the profile still dials the row's APN, as a manual one", async () => {
		// A board that knows Automatic APN, so the lookup could be armed.
		recordGsmAutoconfigProbe(true);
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

	test("a Verizon database APN without its record falls back to the row, not the lookup", async () => {
		// A board that knows Automatic APN, so the lookup could be armed.
		recordGsmAutoconfigProbe(true);
		// The shipped database lists vzwims first for 311480, so the provider
		// database path is taken; its record can't be written either.
		await writeFile(
			process.env.CERALIVE_PROVIDER_DATABASE_PATH ?? "",
			`<?xml version="1.0"?>
<serviceproviders format="2.0"><country code="us"><provider><name>Verizon</name>
<gsm><network-id mcc="311" mnc="480"/>
<apn value="vzwims"><usage type="internet"/></apn>
<apn value="vzwinternet"><usage type="internet"/></apn>
</gsm></provider></country></serviceproviders>`,
		);
		resetProviderDatabaseCache();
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
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({
			"gsm.apn": "vzwinternet",
			"gsm.auto-config": "no",
		});
	});

	test("a generic AT&T SIM without an admitted transport keeps the first profile manual", async () => {
		// The generic row matches other MVNOs' SIMs on the network code alone.
		const added = scriptBoard({
			simHome: "310410",
			serving: "310410",
			...DELL,
		});
		await registerModemSafe(0);
		expect(added[0]).toMatchObject({
			"gsm.apn": "internet",
			"gsm.auto-config": "no",
		});
		expect(added[0]?.["connection.uuid"]).toBeUndefined();
	});
});

describe("saving Automatic APN on a profile the carrier table set", () => {
	const board = {
		simHome: "311480",
		serving: "311480",
		model: "DW5821e Snapdragon X20 LTE",
		firmware: "T77W968.F1.0.0.5.2.GC.013",
		iccid: "sim-vzw",
	};
	const identity = {
		uuid: TEMPLATE_UUID,
		deviceId: DEVICE_ID,
		simId: "sim-vzw",
	};
	function applied() {
		return {
			"gsm.device-id": DEVICE_ID,
			"gsm.sim-id": "sim-vzw",
			"gsm.sim-operator-id": "311480",
			"gsm.apn": "vzwinternet",
			"gsm.username": "",
			"gsm.password": "",
			"gsm.home-only": "no",
			"gsm.network-id": "",
			"gsm.auto-config": "no",
			"connection.autoconnect": "yes",
			"connection.timestamp": "0",
		};
	}

	test("keeps its APN when the SIM can't be read for the save", async () => {
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
		scriptBoard({ ...board, profiles: { [TEMPLATE_UUID]: applied() } });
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
		// No carrier answer: the save only turns roaming off.
		expect(
			await defaultModemApplyDeps.writeConnection(TEMPLATE_UUID, config),
		).toBe(true);
		expect(saved[TEMPLATE_UUID]).toMatchObject({
			"gsm.apn": "vzwinternet",
			"gsm.auto-config": "no",
			"gsm.home-only": "yes",
		});
		expect(await readCarrierIntent(identity)).toEqual(
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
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
				[TEMPLATE_UUID]: { ...applied(), "gsm.apn": "custom.example" },
			},
		});
		await registerModemSafe(0);
		expect(
			await defaultModemApplyDeps.writeConnection(TEMPLATE_UUID, {
				autoconfig: true,
				apn: "",
				username: "",
				password: "",
				roaming: true,
				network: "",
			}),
		).toBe(true);
		// No carrier answer and no matching record: the ordinary save.
		expect(saved[TEMPLATE_UUID]).toMatchObject({
			"gsm.apn": "",
			"gsm.auto-config": "yes",
		});
	});

	test("a lost reply after the write committed keeps the applied intent", async () => {
		await writeCarrierIntent(identity, newCarrierIntent(identity, "manual"));
		scriptBoard({
			...board,
			profiles: {
				[TEMPLATE_UUID]: { ...applied(), "gsm.apn": "internet" },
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
				TEMPLATE_UUID,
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
		).toBe(true);
		expect(saved[TEMPLATE_UUID]?.["gsm.apn"]).toBe("vzwinternet");
		expect(await readCarrierIntent(identity)).toEqual(
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
	});

	test("a refused roaming change on a fixed profile is not taken as saved", async () => {
		// Already on the row's APN; the save only turns roaming off, and nmcli
		// refuses it before committing anything.
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
		scriptBoard({ ...board, profiles: { [TEMPLATE_UUID]: applied() } });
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
				TEMPLATE_UUID,
				{
					autoconfig: true,
					apn: "",
					username: "",
					password: "",
					roaming: false,
					network: "",
				},
				{ apn: "vzwinternet", simId: "sim-vzw" },
			),
		).toBe(false);
		expect(saved[TEMPLATE_UUID]?.["gsm.home-only"]).toBe("no");
	});

	test("a refused write puts the previous intent back", async () => {
		const before = newCarrierIntent(identity, "manual");
		await writeCarrierIntent(identity, before);
		scriptBoard({
			...board,
			profiles: {
				[TEMPLATE_UUID]: { ...applied(), "gsm.apn": "internet" },
			},
		});
		await registerModemSafe(0);
		const run = runner.run;
		const scripted = spyOn(runner, "run");
		const inner = scripted.getMockImplementation();
		scripted.mockImplementation(async (binary, args) => {
			if (binary === "nmcli" && args[0] === "con" && args[1] === "modify")
				throw new Error("nmcli refused");
			return inner ? inner(binary, args) : run(binary, args);
		});
		const config = {
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
			roaming: true,
			network: "",
		};
		expect(
			await defaultModemApplyDeps.writeConnection(TEMPLATE_UUID, config, {
				apn: "vzwinternet",
				simId: "sim-vzw",
			}),
		).toBe(false);
		expect(await readCarrierIntent(identity)).toEqual(before);
		expect(saved[TEMPLATE_UUID]?.["gsm.apn"]).toBe("internet");
	});

	test("the callback runs right before the write of the table's APN", async () => {
		await writeCarrierIntent(identity, newCarrierIntent(identity, "manual"));
		scriptBoard({
			...board,
			profiles: {
				[TEMPLATE_UUID]: { ...applied(), "gsm.apn": "internet" },
			},
		});
		await registerModemSafe(0);
		let intentAtCallback: unknown;
		expect(
			await writeWithCallback((beforeWrite) =>
				defaultModemApplyDeps.writeConnection(
					TEMPLATE_UUID,
					{
						autoconfig: true,
						apn: "",
						username: "",
						password: "",
						roaming: true,
						network: "",
					},
					{ apn: "vzwinternet", simId: "sim-vzw" },
					async () => {
						intentAtCallback = await readCarrierIntent(identity);
						await beforeWrite();
					},
				),
			),
		).toEqual({
			written: true,
			callbacks: 1,
			modifiedBefore: false,
			nextIsModify: true,
		});
		expect(intentAtCallback).toEqual(
			newCarrierIntent(identity, "automatic", "vzwinternet"),
		);
	});
});

describe("an existing profile on NetworkManager's lookup", () => {
	const KEY = "platform-xhci-hcd.0.auto-usb-0:1.4.1";
	/** NetworkManager has the SIM's profile up. */
	let connected = false;
	/** Its reason for the device's state; undefined when the read fails. */
	let reason: string | undefined;
	let dialled: string[] = [];

	beforeEach(() => {
		connected = false;
		reason = "0 (No reason given)";
		dialled = [];
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		setModemIdPathReader(async () => new Map([["wwan0", KEY]]));
		setMutationJournalDeps({
			dir: path.join(dir, "journal"),
			fs: {
				...defaultMutationJournalFs,
				fsyncFile: async () => {},
				fsyncDir: async () => {},
			},
		});
		setMutationBlockDeps({ presentStableKeys: async () => new Set([KEY]) });
		setMutationCaptureDeps({
			enumerate: async () => [
				{
					vendorId: "2c7c",
					productId: "0801",
					physicalUid: KEY,
					model: "Example modem",
					firmwareRevision: "1.0",
					ifname: "wwan0",
					bDeviceClass: 0,
					interfaces: [],
					sysfsPath: "/sys/devices/example/usb1/1-4",
				},
			],
			readSerial: async () => undefined,
			readDevnum: async () => undefined,
		});
		setModemReadyActivationDepsForTest({
			resolveDevice: async () => "cdc-wdm0",
			readDevice: async (_device, prop) => {
				if (prop === "GENERAL.STATE")
					return [connected ? "100 (connected)" : "30 (disconnected)"];
				if (prop === "GENERAL.REASON")
					return reason === undefined ? undefined : [reason];
				return [connected ? TEMPLATE_UUID : ""];
			},
			connect: async (uuid) => {
				dialled.push(uuid);
				connected = true;
				return true;
			},
		});
	});
	afterEach(() => {
		seedStreamLifecycleState("idle");
		updateStatus(false);
		setModemReadyActivationDepsForTest(null);
		resetMutationCaptureDeps();
		resetMutationBlockDeps();
		resetMutationJournalDeps();
		setModemIdPathReader(null);
		resetModemWireProducer();
		resetLifecycleInterlock();
		resetRecoveryBarrier();
	});

	/** A modem and its SIM on their home network, with the SIM's profile. */
	async function atHome(simHome: string, fields: Record<string, string> = {}) {
		const board = {
			simHome,
			serving: simHome,
			profiles: {
				[TEMPLATE_UUID]: {
					"gsm.device-id": DEVICE_ID,
					"gsm.sim-id": "sim-new",
					"gsm.sim-operator-id": simHome,
					"gsm.auto-config": "yes",
					"gsm.apn": "",
					"gsm.username": "",
					"gsm.password": "",
					"gsm.password-flags": "4",
					"gsm.home-only": "no",
					"gsm.network-id": "",
					"connection.autoconnect": "yes",
					"connection.timestamp": "0",
					...fields,
				},
			},
		};
		scriptBoard(board);
		await registerModemSafe(0);
		await refreshModemIdPaths();
		return board;
	}
	/** The two steps of a status poll that change and dial profiles. */
	async function poll() {
		const changed = await runAutomaticCarrierProfiles();
		await runModemReadyActivations();
		return changed;
	}
	const typed = { "gsm.auto-config": "no", "gsm.apn": "typed.example" };
	const homeApn = {
		"gsm.auto-config": "no",
		"gsm.apn": "web.example.uk",
		"gsm.username": "web",
		"gsm.password": "secret",
		"gsm.password-flags": "0",
	};

	test.each([
		["another carrier's APN", "26202"],
		["none", "20801"],
	])(
		"gets its home APN and one dial abroad, where the lookup finds %s",
		async (_name, abroad) => {
			const board = await atHome("23415");
			const before = { ...saved[TEMPLATE_UUID] };
			expect(await poll()).toEqual([]);
			expect(saved[TEMPLATE_UUID]).toEqual(before);
			expect(dialled).toEqual([]);

			board.serving = abroad;
			expect(await poll()).toEqual([0]);
			expect(saved[TEMPLATE_UUID]).toEqual({ ...before, ...homeApn });
			expect(dialled).toEqual([TEMPLATE_UUID]);
			const own = await records(TEMPLATE_UUID);
			expect(
				resolveApnOrigin(own.intent, own.provenance, false, "web.example.uk"),
			).toEqual({ origin: "provider-database", network: "23415" });

			expect(await poll()).toEqual([]);
			expect(dialled).toHaveLength(1);
			// Automatic with its source named, now and after a restart.
			for (const restarted of [false, true]) {
				if (restarted) {
					resetGsmConnections();
					removeModem(0);
					await registerModemSafe(0);
				}
				const modem = getModem(0);
				const source = modem && fromMmcliModem(0, modem).config;
				expect(source && resolveWireConfig(source, true)).toMatchObject({
					autoconfig: true,
					apn: "web.example.uk",
					apn_source: "provider-database",
				});
			}
		},
	);

	test.each([
		["has no plain internet entry", "310380", "", "phone.example.us"],
		["is not the one it is pinned to", "23217", "26202", "web"],
	])(
		"gets its home APN at home where the SIM's network %s",
		async (_name, home, pinned, apn) => {
			await atHome(home, { "gsm.network-id": pinned });
			expect(await poll()).toEqual([0]);
			expect(saved[TEMPLATE_UUID]).toMatchObject({
				"gsm.auto-config": "no",
				"gsm.apn": apn,
				"gsm.password-flags": "4",
			});
			expect(dialled).toEqual([TEMPLATE_UUID]);
		},
	);

	test.each([
		["with an APN entered by hand", "23415", typed, {}],
		["whose APN was entered since the last read", "23415", {}, typed],
		["of a SIM whose own network is not listed", "26221", {}, {}],
	])("%s is left alone abroad", async (_name, home, fields, later) => {
		const board = await atHome(home, fields);
		const profile = { ...saved[TEMPLATE_UUID], ...later };
		saved[TEMPLATE_UUID] = { ...profile };
		board.serving = "26202";
		expect(await poll()).toEqual([]);
		expect(saved[TEMPLATE_UUID]).toEqual(profile);
		expect(dialled).toEqual([]);
	});

	/** `nmcli` commands on the profile that fail once, by what they do. */
	function failOnce(...failing: Array<"write reply" | "read">) {
		const scripted = spyOn(runner, "run");
		const inner = scripted.getMockImplementation();
		let written = false;
		scripted.mockImplementation(async (binary, args, options) => {
			if (!inner) throw new Error("not scripted");
			const out = await inner(binary, args, options);
			if (binary !== "nmcli" || !args.includes(TEMPLATE_UUID)) return out;
			const write = args[1] === "modify";
			if (write) written = true;
			const next = failing[0];
			if (written && next === (write ? "write reply" : "read")) {
				failing.shift();
				throw new Error("nmcli timed out");
			}
			return out;
		});
		return failing;
	}

	test.each([
		["the read after it", "read"],
		["its reply", "write reply"],
	] as const)(
		"takes over a write NetworkManager accepted when %s is lost",
		async (_name, lost) => {
			const board = await atHome("23415");
			const left = failOnce(lost);
			board.serving = "26202";
			for (let i = 0; i < 3; i++) await poll();
			expect(left).toEqual([]);
			expect(saved[TEMPLATE_UUID]).toMatchObject(homeApn);
			expect(getModem(0)?.config).toMatchObject({ apn: "web.example.uk" });
			expect(dialled).toEqual([TEMPLATE_UUID]);
		},
	);

	test.each([
		["stays down when someone took it down", false, []],
		["is brought back when CeraUI took it down", true, [TEMPLATE_UUID]],
	] as const)("a connection %s", async (_name, ours, dials) => {
		const board = await atHome("23415");
		connected = true;
		await poll();
		connected = false;
		reason = "39 (Device disconnected by user or client)";
		if (ours) oweModemDial(KEY, TEMPLATE_UUID);
		board.serving = "26202";
		expect(await poll()).toEqual([0]);
		expect(saved[TEMPLATE_UUID]).toMatchObject(homeApn);
		expect(dialled).toEqual([...dials]);
	});

	test.each([
		["someone took it down", "39 (Device disconnected by user or client)", []],
		["NetworkManager gave it up", "29 (Modem: APN failed)", [TEMPLATE_UUID]],
	] as const)(
		"a connection waits for the reason it is down: %s",
		async (_name, readLater, dials) => {
			const board = await atHome("23415");
			reason = undefined;
			board.serving = "26202";
			expect(await poll()).toEqual([0]);
			expect(await poll()).toEqual([]);
			expect(saved[TEMPLATE_UUID]).toMatchObject(homeApn);
			expect(dialled).toEqual([]);

			reason = readLater;
			for (let i = 0; i < 3; i++) await poll();
			expect(dialled).toEqual([...dials]);

			// Answered once: a reason that changes later brings no other dial.
			connected = false;
			reason = "0 (No reason given)";
			for (let i = 0; i < 3; i++) await poll();
			expect(dialled).toEqual([...dials]);
		},
	);

	test("keeps a running connection, and a later disconnect stays", async () => {
		const board = await atHome("23415");
		connected = true;
		board.serving = "26202";
		expect(await poll()).toEqual([0]);
		expect(saved[TEMPLATE_UUID]).toMatchObject(homeApn);
		connected = false;
		expect(await poll()).toEqual([]);
		expect(dialled).toEqual([]);
	});

	test.each([
		["dials a modem that is not connected", false],
		["keeps a running connection", true],
	])("waits while a stream starts, and during it %s", async (_name, up) => {
		const board = await atHome("23415");
		const before = { ...saved[TEMPLATE_UUID] };
		connected = up;
		board.serving = "26202";
		const start = tryAcquireLifecycle("streaming");
		if (!start.admitted) throw new Error("stream admission refused");
		expect(await poll()).toEqual([]);
		expect(saved[TEMPLATE_UUID]).toEqual(before);
		expect(dialled).toEqual([]);

		updateStatus(true);
		updateStreamLifecycleState("streaming");
		start.lease.release();
		expect(await poll()).toEqual([0]);
		expect(saved[TEMPLATE_UUID]).toMatchObject(homeApn);
		expect(dialled).toEqual(up ? [] : [TEMPLATE_UUID]);
	});
});
