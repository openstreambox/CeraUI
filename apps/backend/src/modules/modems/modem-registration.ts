/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
  Modem registration & status building — the "describe a single modem" concern,
  split out of modem-update-loop.ts.

  This module owns everything about turning raw `mmcli` output into a `Modem`
  record: resolving/creating the NetworkManager gsm connection profile, sanitizing
  config for NM, building the `ModemStatus` snapshot, and the bounded-retry
  wrappers around the flaky `mmcli` list / get calls. It is consumed by the
  event-driven presence loop (modem-update-loop.ts) which decides WHEN to
  register / refresh; this module decides HOW.

  Pure data-flow into the legacy `modemsState` record (modems-state.ts): the
  loop publishes snapshots and broadcasts — none of that lives here.
*/

import { randomUUID } from "node:crypto";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	deriveModemStableKey,
	type ModemRadioPower,
	type ModemRegistrationRejection,
	modemRadioPowerSchema,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { pollWithBackoff } from "../../helpers/retry.ts";
import {
	type NetworkManagerConnection,
	nmConnAdd,
	nmConnGetFields,
	nmConnSetFields,
	nmConnsGet,
} from "../network/network-manager.ts";
import { modemTac } from "../system/support-export.ts";
import {
	databaseApnIntent,
	newApnProvenance,
	type ResolvedApnOrigin,
	recordableApn,
	writeApnProvenance,
} from "./apn-provenance.ts";
import {
	type CarrierIntentIdentity,
	newCarrierIntent,
	writeCarrierIntent,
} from "./automatic-carrier-intent.ts";
import {
	type BearerIpFamilyDecision,
	bearerIpFamilyFields,
	convergeBearerIpFamily,
	resolveBearerIpFamily,
} from "./bearer-ip-family.ts";
import { selectCarrierProfile } from "./carrier-profile-scope.ts";
import { resolveGsmAutoconfigSupport } from "./gsm-autoconfig.ts";
import { getGsmConnections, resetGsmConnections } from "./gsm-connections.ts";
import {
	defaultGsmReconcileDeps,
	reconcileDuplicateGsmProfiles,
} from "./gsm-duplicate-reconcile.ts";
import {
	defaultGsmSimSwapDeps,
	settleSimSwapProfiles,
} from "./gsm-sim-swap.ts";
import {
	type ModemId,
	type ModemInfo,
	mmConvertAccessTech,
	mmConvertNetworkType,
	mmConvertNetworkTypes,
	mmGetModem,
	mmGetSim,
	mmList,
	mmReadModem,
	type NetworkType,
	parseMmcliModel,
	parseModemUnlockInfo,
	type SimInfo,
} from "./mmcli.ts";
import {
	modemIdentityTagForId,
	rememberModemIdentity,
} from "./mode-choice-identity.ts";
import { readModemIdPaths } from "./modem-id-path-source.ts";
import { isHimiUfiRouter, modemHardwareName } from "./modem-identity.ts";
import { sanitizeModemConfigForNetworkManager } from "./modem-nm-config.ts";
import {
	getModem,
	type Modem,
	type ModemConfig,
	modemDeviceIdForId,
	rememberModemDeviceId,
	type SimLock,
	setModem,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import { withJournaledModemMutation } from "./mutation-lease.ts";
import { captureModemState } from "./mutation-rollback.ts";
import {
	type ApnHint,
	describeHomeApn,
	loadProviderDatabase,
	plmn,
	shouldWriteHomeApn,
} from "./provider-apn.ts";
import { deriveSimPresence } from "./sim-presence.ts";
import {
	getRadioRegistrationObservation,
	recordRadioRegistration,
} from "./state/radio-registration.ts";

export type { ModemId } from "./mmcli.ts";
export { getRadioRegistrationObservation };

/** Keep raw modem transport reads in the registration owner. */
export async function readModemRegistrationState(
	id: ModemId,
): Promise<string | undefined> {
	return (await mmGetModem(id))?.["modem.generic.state"];
}

/**
 * Whether the modem has a network. Its generic state does not say so while a
 * data session is up: that stays "connected" while the modem searches.
 */
export async function readModemNetworkRegistration(
	id: ModemId,
): Promise<string | undefined> {
	return (await mmGetModem(id))?.["modem.3gpp.registration-state"];
}

export type ModemStatus = {
	connection: string;
	network?: string;
	network_type: string; // e.g. '3g4g'
	signal: number; // 0-100
	roaming: boolean;
	// Deliberately NOT part of the wire `status` block — `buildModemMessage` and
	// `fromMmcliModem` both copy that block field-by-field, so these ride here
	// only to inherit `buildModemStatus`'s wholesale rebuild: a modem that
	// registers stops reporting a rejection and the stale reason cannot survive.
	packet_service_state?: string;
	registration_rejection?: ModemRegistrationRejection;
	radio_power?: ModemRadioPower;
	himi_ufi_router?: true;
};

// Bounded retry for transient mmcli failures (mock mode never retries — the
// mock provider always returns data on the first call).
/** Retry configuration for transient mmcli failures. */
const MMCLI_RETRY = {
	/** Maximum number of retry attempts for mmcli commands. */
	maxAttempts: 3,
	/** Initial backoff delay (ms) for mmcli retry. */
	baseDelayMs: 200,
	/** Maximum backoff delay (ms) for mmcli retry. */
	maxDelayMs: 2000,
} as const;

async function getModemConfig(
	modemInfo: ModemInfo,
	simInfo: SimInfo,
): Promise<{ config: ModemConfig; allowLookup?: boolean } | undefined> {
	const modemId = modemInfo["modem.generic.device-identifier"];
	const simId = simInfo["sim.properties.iccid"];
	const operatorId = simInfo["sim.properties.operator-code"];

	const gsmConnections = await getGsmConnections();
	if (gsmConnections === undefined) return undefined;

	// What the provider database says about the SIM's own network, for a
	// profile created now and for the dialog's "not listed" note.
	const providerDb = await loadProviderDatabase();
	const apnHint = describeHomeApn(
		providerDb,
		operatorId,
		selectCarrierProfile({ modemInfo, simInfo }) !== undefined,
	);
	const notListed =
		apnHint?.source === "not-listed" ? { apn_hint: apnHint } : {};

	if (gsmConnections.byDevice[modemId]?.[simId]) {
		const ci = gsmConnections.byDevice[modemId][simId];
		logger.debug(`Found NM connection ${ci.uuid} for modem ${modemId}`);
		return {
			config: {
				conn: ci.uuid,
				autoconfig: ci.autoconfig === true,
				apn: ci.apn,
				username: ci.username,
				password: ci.password,
				roaming: ci.roaming,
				network: ci.network,
				...storedApnHint(ci, notListed),
			},
		};
	}

	if (operatorId && gsmConnections.byOperator[operatorId]) {
		// Copy the settings from an existing config for the same operator
		const ci = gsmConnections.byOperator[operatorId];
		// An automatic template's APN was chosen for the template's SIM, so this
		// SIM gets its own. Any other template carries an APN someone chose and is
		// copied as it always was.
		if (ci.autoconfig === true) {
			return {
				config: {
					...newProfileConfig(apnHint),
					roaming: ci.roaming,
					network: ci.network,
				},
			};
		}
		return {
			config: {
				autoconfig: false,
				apn: ci.apn,
				username: ci.username,
				password: ci.password,
				roaming: ci.roaming,
				network: ci.network,
			},
		};
	}

	const servingNetwork = plmn(modemInfo["modem.3gpp.operator-code"]);
	// With version evidence alone, require a lookup known to find the same APN on
	// the network the modem is on, which can be another code of the same carrier.
	// An override or earlier profile read already enabled lookup on the base. The
	// explicit carrier and database paths still choose first.
	const allowLookup =
		Object.keys(gsmConnections.byUuid).length > 0 ||
		resolveGsmAutoconfigSupport("profile") ||
		(apnHint?.source === "provider-database" &&
			servingNetwork !== undefined &&
			recordableApn(apnHint.apn) &&
			!shouldWriteHomeApn(providerDb, apnHint, servingNetwork));
	return { config: newProfileConfig(apnHint), allowLookup };
}

/**
 * The dialog's note for an existing profile, from CeraUI's own records: the
 * database note only while the provenance says the database chose the APN,
 * the "not listed" note only while NetworkManager picks the APN itself.
 */
function storedApnHint(
	ci: {
		readonly autoconfig?: boolean;
		readonly apn: string;
		readonly username: string;
		readonly password: string;
		readonly apnOrigin?: ResolvedApnOrigin;
	},
	notListed: { apn_hint?: ApnHint },
): { apn_hint?: ApnHint } {
	if (ci.apnOrigin?.origin === "provider-database")
		return {
			apn_hint: {
				source: "provider-database",
				homeNetwork: ci.apnOrigin.network,
				apn: ci.apn,
				username: ci.username,
				password: ci.password,
			},
		};
	return ci.autoconfig === true && ci.apnOrigin === undefined ? notListed : {};
}

/**
 * A new profile gets the APN listed for the SIM's own network, because
 * NetworkManager's automatic choice changes with the network the modem is on
 * (see `provider-apn.ts`). CeraUI applies it itself: the profile stays automatic
 * to CeraUI (`autoconfig`), NetworkManager gets the APN with its own lookup off,
 * and `addConnectionForModem` records the choice as the provider database's in
 * the carrier intent store. Without a listed APN the lookup stays.
 */
export function newProfileConfig(hint: ApnHint | undefined): ModemConfig {
	const base = { roaming: true, network: "" };
	if (hint?.source === "provider-database" && recordableApn(hint.apn)) {
		return {
			...base,
			autoconfig: true,
			apn: hint.apn,
			username: hint.username,
			password: hint.password,
			apn_hint: hint,
		};
	}
	return {
		...base,
		autoconfig: true,
		apn: "internet",
		username: "",
		password: "",
		...(hint?.source === "not-listed" ? { apn_hint: hint } : {}),
	};
}

function buildModemStatus(
	modemInfo: Readonly<ModemInfo>,
	modem: Readonly<Modem>,
): ModemStatus {
	// Some modems don't seem to always report the operator's name
	let network = modemInfo["modem.3gpp.operator-name"];
	if (!network && modemInfo["modem.3gpp.registration-state"] === "home") {
		network = modem.sim_network;
	}
	const network_type = mmConvertAccessTech(
		modemInfo["modem.generic.access-technologies"],
	);
	// mmcliParseSep emits every `-K` field as a string ("53") despite the typed
	// `number`, so coerce here to honor the `z.number()` contract — otherwise
	// `modemSignal()`'s `Number.isFinite` gate drops every modem's signal.
	const signal = Number(modemInfo["modem.generic.signal-quality.value"]);
	const roaming = modemInfo["modem.3gpp.registration-state"] === "roaming";
	const connection = modem.is_scanning
		? "scanning"
		: modemInfo["modem.generic.state"];
	const packetServiceState = modemInfo["modem.3gpp.packet-service-state"];
	const rejection = buildRegistrationRejection(modemInfo);
	const radioPower = deriveRadioPower(modemInfo);

	return {
		connection,
		...(isHimiUfiRouter({
			model: modemInfo["modem.generic.model"],
			firmwareRevision: modemInfo["modem.generic.revision"],
		})
			? { himi_ufi_router: true }
			: {}),
		...(network !== undefined ? { network } : {}),
		network_type,
		signal,
		roaming,
		...(packetServiceState !== undefined
			? { packet_service_state: packetServiceState }
			: {}),
		...(rejection !== undefined ? { registration_rejection: rejection } : {}),
		...(radioPower !== undefined ? { radio_power: radioPower } : {}),
	};
}

/**
 * mmcli's `modem.generic.power-state` token, admitted only when it names a value
 * the wire vocabulary already has.
 *
 * The token IS the wire vocabulary, so `modemRadioPowerSchema` is the whole
 * normalizer — a second lookup table here would be one spelling of the enum able
 * to drift from the other. A token this build does not recognize OMITS the
 * field: absence means "this backend did not report a power state", which is the
 * honest answer for a reading nobody could place, and is a different claim from
 * the `unknown` the modem itself states.
 */
export function deriveRadioPower(
	modemInfo: ModemInfo,
): ModemRadioPower | undefined {
	const parsed = modemRadioPowerSchema.safeParse(
		modemInfo["modem.generic.power-state"],
	);
	return parsed.success ? parsed.data : undefined;
}

/**
 * The network's own stated reason for refusing registration.
 *
 * `network-rejection-error` is the anchor: mmcli emits the operator-id /
 * access-technology fields alongside a rejection, and without the error token
 * they describe nothing an operator could act on. So no error ⇒ no rejection,
 * rather than a partial object that reads as a fault where none was reported.
 */
function buildRegistrationRejection(
	modemInfo: Readonly<ModemInfo>,
): ModemRegistrationRejection | undefined {
	const error = modemInfo["modem.3gpp.network-rejection-error"];
	if (error === undefined || error.trim() === "") {
		return undefined;
	}
	const accessTechnology =
		modemInfo["modem.3gpp.network-rejection-access-technology"];
	const operatorId = modemInfo["modem.3gpp.network-rejection-operator-id"];
	const operatorName = modemInfo["modem.3gpp.network-rejection-operator-name"];
	return {
		error,
		...(accessTechnology !== undefined
			? { access_technology: accessTechnology }
			: {}),
		...(operatorId !== undefined ? { operator_id: operatorId } : {}),
		...(operatorName !== undefined ? { operator_name: operatorName } : {}),
	};
}

type SimLockReading =
	| { readonly state: "present"; readonly lock: SimLock }
	| { readonly state: "absent" | "unknown" };

function buildSimLock(modemInfo: Readonly<ModemInfo>): SimLockReading {
	const info = parseModemUnlockInfo(
		modemInfo as unknown as Record<string, string | Array<string>>,
	);
	if (info.required === "none") {
		return { state: "absent" };
	}
	if (info.required === "unknown") return { state: "unknown" };
	const remainingAttempts = info.retries[info.required];
	return {
		state: "present",
		lock:
			remainingAttempts === undefined
				? { required: info.required }
				: { required: info.required, remainingAttempts },
	};
}

function decideBearerIpFamily(
	modemInfo: ModemInfo,
	simInfo: SimInfo,
): BearerIpFamilyDecision {
	return resolveBearerIpFamily({
		simOperatorCode: simInfo["sim.properties.operator-code"],
		networkOperatorCode: modemInfo["modem.3gpp.operator-code"],
		attachIpType: modemInfo["modem.3gpp.eps.initial-bearer.settings.ip-type"],
	});
}

async function addConnectionForModem(
	modemInfo: ModemInfo,
	simInfo: SimInfo,
	config: ModemConfig,
	allowLookup = true,
) {
	const modemId = modemInfo["modem.generic.device-identifier"];
	const simId = simInfo["sim.properties.iccid"];
	const operatorId = simInfo["sim.properties.operator-code"];

	// A database APN is applied by CeraUI, not looked up by NetworkManager, and
	// recorded before the profile exists so it is never seen without its record.
	const hint = config.apn_hint;
	const fromDatabase =
		config.autoconfig && hint?.source === "provider-database";
	// One planned uuid per modem and SIM for this process: an add whose outcome
	// stayed unknown is retried under the same uuid and records, not new ones.
	const pairKey = JSON.stringify([modemId, simId]);
	let planned = fromDatabase
		? (plannedDatabaseUuids.get(pairKey) ?? randomUUID())
		: undefined;
	if (planned !== undefined) plannedDatabaseUuids.set(pairKey, planned);
	if (planned !== undefined && hint?.source === "provider-database") {
		const recorded = await recordDatabaseApn(
			{ uuid: planned, deviceId: modemId, simId },
			hint,
		);
		if (!recorded) {
			// Without the record the profile would read as manual: create the
			// automatic profile it would have had before.
			Object.assign(config, {
				autoconfig: true,
				apn: "internet",
				username: "",
				password: "",
			});
			delete config.apn_hint;
		}
	}
	const databaseWritten = fromDatabase && config.apn_hint !== undefined;
	// Otherwise a carrier row's APN for this SIM is applied the same way, so the
	// profile's first activation already dials it and never NetworkManager's
	// lookup (`carrier-profile-scope.ts`). Its applied automatic intent says
	// the carrier table chose it, as the takeover's would. That includes a
	// database APN whose record could not be written: for a Verizon SIM the
	// lookup it would fall back to is `vzwims`.
	const carrierRow =
		!databaseWritten && config.autoconfig
			? selectCarrierProfile({ modemInfo, simInfo })?.policy.apn
			: undefined;
	const carrierApn =
		carrierRow !== undefined && recordableApn(carrierRow)
			? carrierRow
			: undefined;
	if (carrierApn !== undefined && planned === undefined) {
		planned = plannedDatabaseUuids.get(pairKey) ?? randomUUID();
		plannedDatabaseUuids.set(pairKey, planned);
	}
	const fromCarrier =
		planned !== undefined &&
		carrierApn !== undefined &&
		(await recordCarrierApn(
			{ uuid: planned, deviceId: modemId, simId },
			carrierApn,
		));
	// Without its record the row's APN is still what this SIM must dial, never
	// the lookup's: the profile then reads as a manual one with that APN.
	const carrierUnrecorded = carrierApn !== undefined && !fromCarrier;
	const written = planned !== undefined && (fromCarrier || databaseWritten);
	if (!written && !carrierUnrecorded && !allowLookup) config.autoconfig = false;
	if (planned !== undefined && !written) plannedDatabaseUuids.delete(pairKey);
	/** Records the planned APN for `identity`, whichever chose it. */
	const record = (identity: CarrierIntentIdentity) =>
		fromCarrier && carrierApn !== undefined
			? recordCarrierApn(identity, carrierApn)
			: hint?.source === "provider-database"
				? recordDatabaseApn(identity, hint)
				: Promise.resolve(false);

	// The NM connection doesn't exist yet, create it
	//const autoconnect = (modemInfo['modem.3gpp.registration-state'] != 'idle') ? 'yes' : 'no';
	const nmConfig: NetworkManagerConnection = {
		type: "gsm",
		ifname: "", // Can be empty for GSM connections - matches by device-id and sim-id
		autoconnect: "yes",
		"connection.autoconnect-retries": 2,
		...bearerIpFamilyFields(
			decideBearerIpFamily(modemInfo, simInfo).family,
			modemNetIfname(modemInfo),
		),
		"gsm.device-id": modemId,
		"gsm.sim-id": simId,
		...(written
			? {
					...(planned !== undefined ? { "connection.uuid": planned } : {}),
					...sanitizeModemConfigForNetworkManager({
						...config,
						autoconfig: false,
						...(fromCarrier && carrierApn !== undefined
							? { apn: carrierApn, username: "", password: "" }
							: {}),
					}),
				}
			: carrierUnrecorded
				? sanitizeModemConfigForNetworkManager(
						Object.assign(config, {
							autoconfig: false,
							apn: carrierApn ?? config.apn,
							username: "",
							password: "",
						}),
					)
				: sanitizeModemConfigForNetworkManager(config)),
	};
	if (operatorId) {
		nmConfig["gsm.sim-operator-id"] = operatorId;
	}
	// Older nmcli rejects the field even when set to "no". An explicit APN
	// with the default of automatic lookup off works on both versions.
	if (!resolveGsmAutoconfigSupport()) delete nmConfig["gsm.auto-config"];

	let uuid = await nmConnAdd(nmConfig);
	let handedBack = false;
	if (written && planned) {
		const identity = { uuid: planned, deviceId: modemId, simId };
		if (uuid === undefined) {
			// No reply proves no profile: nmcli can commit it and still time out,
			// even after a listing without it. A committed one is adopted; else
			// the records stay with the planned uuid, which the next attempt for
			// this modem and SIM reuses, so retries add no further records.
			if (await plannedProfilePresent(identity)) uuid = planned;
		} else if (uuid !== planned) {
			// nmcli filed it under another uuid (it honours `connection.uuid`, so
			// only a stand-in does this): record it there, or hand the lookup back
			// to NetworkManager so the profile never reads as someone's manual APN.
			const recorded = await record({ ...identity, uuid });
			if (recorded) await forgetDatabaseApn(identity);
			else if (fromCarrier && carrierApn !== undefined) {
				// The row's APN stays with the lookup off, read as a manual
				// profile: handing it back would dial the lookup's choice.
				await forgetDatabaseApn(identity);
				Object.assign(config, {
					autoconfig: false,
					apn: carrierApn,
					username: "",
					password: "",
				});
				delete config.apn_hint;
				handedBack = true;
			} else if (
				await nmConnSetFields(uuid, {
					"gsm.auto-config": "yes",
					"gsm.apn": "",
					"gsm.username": "",
					"gsm.password": "",
				})
			) {
				Object.assign(config, {
					autoconfig: true,
					apn: "internet",
					username: "",
					password: "",
				});
				delete config.apn_hint;
				handedBack = true;
			} else {
				// Neither recorded nor handed back: not a profile to adopt.
				logger.warn("new gsm profile left without its APN record", {
					module: "modems",
				});
				uuid = undefined;
			}
		}
		if (uuid !== undefined) plannedDatabaseUuids.delete(pairKey);
		// Still the carrier's profile (not handed back above): the APN in effect.
		if (uuid !== undefined && fromCarrier && !handedBack) {
			Object.assign(config, { apn: carrierApn, username: "", password: "" });
			// No "not listed" note: the carrier table chose this APN.
			delete config.apn_hint;
		}
	}
	if (uuid) {
		config.conn = uuid;
		logger.debug(`Created NM connection ${uuid} for ${modemId}`, config);
	}
}

/**
 * The applied automatic intent of a carrier row's APN for a profile about to
 * be created: what the carrier takeover records once it has applied a row.
 */
async function recordCarrierApn(
	identity: CarrierIntentIdentity,
	apn: string,
): Promise<boolean> {
	try {
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", apn),
		);
		return true;
	} catch (error) {
		logger.warn("carrier table APN could not be recorded", {
			module: "modems",
			error,
		});
		await forgetDatabaseApn(identity);
		return false;
	}
}

/**
 * The carrier intent and provenance of a database APN, written before the
 * profile holds it. The caller is this key's only writer: the uuid is new, or
 * it holds the modem's lease.
 */
export async function recordDatabaseApn(
	identity: CarrierIntentIdentity,
	hint: Extract<ApnHint, { source: "provider-database" }>,
): Promise<boolean> {
	try {
		// Provenance first: an intent never exists without the record that says
		// whose its APN is.
		await writeApnProvenance(
			identity,
			newApnProvenance(identity, hint.apn, hint.homeNetwork),
		);
		await writeCarrierIntent(identity, databaseApnIntent(identity, hint.apn));
		return true;
	} catch (error) {
		logger.warn("provider database APN could not be recorded", {
			module: "modems",
			error,
		});
		await forgetDatabaseApn(identity);
		return false;
	}
}

const plannedDatabaseUuids = new Map<string, string>();

/** Whether NetworkManager holds the planned profile, on its own fields. */
async function plannedProfilePresent(
	identity: CarrierIntentIdentity,
): Promise<boolean> {
	const rows = await nmConnsGet("uuid");
	if (!rows?.includes(identity.uuid)) return false;
	const fields = await nmConnGetFields(identity.uuid, [
		"gsm.device-id",
		"gsm.sim-id",
	] as const);
	return fields?.[0] === identity.deviceId && fields[1] === identity.simId;
}

async function forgetDatabaseApn(identity: CarrierIntentIdentity) {
	try {
		await writeCarrierIntent(identity, undefined);
		await writeApnProvenance(identity, undefined);
	} catch (error) {
		logger.warn("provider database APN record could not be removed", {
			module: "modems",
			error,
		});
	}
}

/** Registration and late SIM resolution share profile selection and enforcement. */
async function resolveModemProfile(
	modemInfo: ModemInfo,
	simInfo: SimInfo,
	isCurrent: () => boolean = () => true,
	createOnly = false,
): Promise<ModemConfig | undefined> {
	const { config, allowLookup } =
		(await getModemConfig(modemInfo, simInfo)) ?? {};
	if (!isCurrent()) return undefined;
	// A profile appeared after we journaled creation. Only a fresh poll
	// with its own settings record may update an existing profile.
	if (createOnly && config?.conn) return undefined;
	// A matching profile must never be replaced by a newly created clone.
	if (config && !config.conn) {
		await addConnectionForModem(modemInfo, simInfo, config, allowLookup);
	} else if (config?.conn) {
		// The default decision never rewrites a stored profile: only positive
		// evidence that IPv4-only cannot work here may change an existing request.
		const ipFamily = decideBearerIpFamily(modemInfo, simInfo);
		const ipFields =
			ipFamily.source === "default"
				? {}
				: bearerIpFamilyFields(ipFamily.family, modemNetIfname(modemInfo));
		if (ipFamily.source !== "default" && isCurrent()) {
			const outcome = await convergeBearerIpFamily(
				config.conn,
				ipFamily.family,
				{ getFields: nmConnGetFields, setFields: nmConnSetFields },
				modemNetIfname(modemInfo),
			);
			if (outcome === "updated") {
				logger.info(
					`gsm profile ${config.conn} now requests ${ipFamily.family} (${ipFamily.source})`,
					{ module: "modems" },
				);
			}
		}
		// Duplicates of a profile holding a database APN get Automatic APN, not
		// that APN: they have no record of their own, so the APN would read as
		// someone's manual choice and be copied to the next SIM. They are
		// disarmed below; the selected profile keeps the APN.
		const enforced = {
			...sanitizeModemConfigForNetworkManager({ ...config }),
			...ipFields,
		};
		const result = await reconcileDuplicateGsmProfiles(
			modemInfo["modem.generic.device-identifier"],
			simInfo["sim.properties.iccid"],
			config.conn,
			enforced,
			{
				...defaultGsmReconcileDeps,
				setFields: (uuid, fields) =>
					isCurrent()
						? defaultGsmReconcileDeps.setFields(uuid, fields)
						: Promise.resolve(false),
				remove: (uuid) =>
					isCurrent()
						? defaultGsmReconcileDeps.remove(uuid)
						: Promise.resolve(false),
			},
		);
		if (result.pruned > 0) resetGsmConnections();
	}
	return config;
}

/** One USB device as the twin check needs it. */
export interface TwinUsbDevice {
	readonly vidPid: string;
	readonly sysfsPath: string | undefined;
}

export interface PresentSimDeps {
	/** Every USB device on the bus; undefined when the bus cannot be read. */
	readonly usbDevices: () => Promise<readonly TwinUsbDevice[] | undefined>;
	/** Canonical sysfs path; undefined when it does not resolve. */
	readonly resolvePath: (path: string) => Promise<string | undefined>;
}

const USB_DEVICES_DIR = "/sys/bus/usb/devices";

/**
 * Every USB device straight from sysfs: no subprocess, and no dependence on
 * udev having imported its properties yet (a twin still being probed has its
 * vid:pid in sysfs from the moment it enumerates).
 */
export async function readSysfsUsbDevices(
	root: string = USB_DEVICES_DIR,
): Promise<readonly TwinUsbDevice[] | undefined> {
	try {
		const devices: TwinUsbDevice[] = [];
		for (const name of await readdir(root)) {
			const dir = join(root, name);
			let vendor: string;
			let product: string;
			try {
				vendor = (await readFile(join(dir, "idVendor"), "utf8")).trim();
				product = (await readFile(join(dir, "idProduct"), "utf8")).trim();
			} catch (error) {
				// Interfaces (`1-1:1.0`) have no ids; anything else is unreadable.
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				return undefined;
			}
			devices.push({
				vidPid: `${vendor}:${product}`.toLowerCase(),
				sysfsPath: await realpath(dir),
			});
		}
		return devices;
	} catch {
		return undefined;
	}
}

/**
 * Is this modem a USB device? true or false only on positive evidence: its
 * ModemManager physdev resolves to a sysfs path that is, or sits below, a USB
 * device (USB ids, or the `usb` subsystem, which USB interfaces such as
 * `1-1:1.0` carry without ids of their own). false only when every level up
 * to the root was read, none is USB and the path is still there afterwards.
 * Undefined when the modem or a path cannot be read, or the device went away
 * during the walk: a USB modem udev has not finished with, or one being
 * unplugged, must not be mistaken for one that is not on USB. A device that
 * went away can still read as USB when a surviving ancestor shows USB
 * evidence before the final check; both answers keep the intent pending.
 */
export async function isUsbModem(id: ModemId): Promise<boolean | undefined> {
	const modemInfo = await mmGetModem(id);
	const device = (
		modemInfo?.["modem.generic.physdev"] ?? modemInfo?.["modem.generic.device"]
	)?.trim();
	if (!device) return undefined;
	const path = await presentSimDeps.resolvePath(device);
	if (path === undefined) return undefined;
	const missing = (error: unknown) =>
		(error as NodeJS.ErrnoException).code === "ENOENT";
	for (let dir = path; ; dir = dirname(dir)) {
		try {
			await readFile(join(dir, "idVendor"), "utf8");
			return true;
		} catch (error) {
			if (!missing(error)) return undefined;
		}
		try {
			if (basename(await readlink(join(dir, "subsystem"))) === "usb")
				return true;
		} catch (error) {
			if (!missing(error)) return undefined;
		}
		if (dirname(dir) === dir) break;
	}
	try {
		await stat(path);
		return false;
	} catch {
		return undefined;
	}
}

const defaultPresentSimDeps: PresentSimDeps = {
	usbDevices: () => readSysfsUsbDevices(),
	resolvePath: async (path) => {
		try {
			return await realpath(path);
		} catch {
			return undefined;
		}
	},
};
let presentSimDeps = defaultPresentSimDeps;

export function setPresentSimDepsForTest(
	overrides: Partial<PresentSimDeps> | null,
): void {
	presentSimDeps =
		overrides === null
			? defaultPresentSimDeps
			: { ...defaultPresentSimDeps, ...overrides };
}

/**
 * ICCIDs of the SIMs in every present modem with this device id. Undefined
 * when we cannot see every modem that may share it:
 *
 * - the list or any listed modem cannot be read, or a listed modem has no
 *   device id yet;
 * - a modem with this device id has no SIM object yet or an unreadable ICCID
 *   (its SIM may still be probing, as `readReadyModemSim` reads it);
 * - a USB device of the same vid:pid as a modem with this device id has no
 *   ModemManager object (ModemManager lists a modem only after probing it,
 *   so an identical twin may not be listed yet), or the bus or a sysfs path
 *   cannot be read.
 *
 * The caller must not conclude a SIM is absent from a read that failed.
 */
export async function readPresentSimIds(
	deviceId: string,
	deps: PresentSimDeps = presentSimDeps,
): Promise<ReadonlySet<string> | undefined> {
	const ids = await mmList();
	if (ids === undefined) return undefined;
	const present = new Set<string>();
	const listedPaths = new Set<string>();
	const ownPaths = new Set<string>();
	for (const id of ids) {
		const modemInfo = await mmGetModem(id);
		if (modemInfo === undefined) return undefined;
		const listedId = modemInfo["modem.generic.device-identifier"]?.trim();
		if (!listedId) return undefined;
		// `physdev` is the sysfs path; `device` is the udev UID, which an
		// ID_MM_PHYSDEV_UID rule can replace with a label. Older ModemManager
		// reports only `device`.
		const device = (
			modemInfo["modem.generic.physdev"] ?? modemInfo["modem.generic.device"]
		)?.trim();
		const path = device ? await deps.resolvePath(device) : undefined;
		if (path !== undefined) listedPaths.add(path);
		if (listedId !== deviceId) continue;
		if (path === undefined) return undefined;
		ownPaths.add(path);
		const simPath = modemInfo["modem.generic.sim"]?.match(
			/^\/org\/freedesktop\/ModemManager1\/SIM\/(\d+)$/,
		)?.[1];
		if (simPath === undefined) return undefined;
		const iccid = (await mmGetSim(Number(simPath)))?.[
			"sim.properties.iccid"
		]?.trim();
		if (!iccid) return undefined;
		present.add(iccid);
	}
	if (ownPaths.size === 0) return present;

	const usb = await deps.usbDevices();
	if (usb === undefined) return undefined;
	const resolved: Array<{ vidPid: string; path: string | undefined }> = [];
	for (const device of usb)
		resolved.push({
			vidPid: device.vidPid,
			path:
				device.sysfsPath === undefined
					? undefined
					: await deps.resolvePath(device.sysfsPath),
		});
	const models = new Set(
		resolved
			.filter((device) => device.path && ownPaths.has(device.path))
			.map((device) => device.vidPid),
	);
	// Every modem with this device id must be a USB device we can see.
	if (models.size === 0) return undefined;
	for (const device of resolved)
		if (
			models.has(device.vidPid) &&
			(device.path === undefined || !listedPaths.has(device.path))
		)
			return undefined;
	return present;
}

export interface ReadyModemSim {
	readonly modemInfo: ModemInfo;
	readonly simInfo: SimInfo;
}

/** A SIM object alone does not prove its ICCID is readable (e.g. PIN locked). */
export async function readReadyModemSim(
	id: ModemId,
): Promise<ReadyModemSim | "unreadable" | undefined> {
	const modemInfo = await mmGetModem(id);
	if (modemInfo === undefined) return undefined;
	const simId = modemInfo["modem.generic.sim"]?.match(
		/^\/org\/freedesktop\/ModemManager1\/SIM\/(\d+)$/,
	)?.[1];
	if (simId === undefined) return "unreadable";
	const simInfo = await mmGetSim(Number(simId));
	if (simInfo === undefined) return undefined;
	if (!simInfo["sim.properties.iccid"]?.trim()) return "unreadable";
	return { modemInfo, simInfo };
}

/**
 * Runs outside the update lock. All profile effects use the existing journaled
 * modem-config path, whose identity lease spans arming, writes and retirement.
 */
export async function resolveLateModemConfig(
	id: ModemId,
	stableKey: string,
	sim: ReadyModemSim,
	isCurrent: () => boolean,
): Promise<"pending" | "attempted" | "resolved"> {
	if (!isCurrent() || modemStableKeyForId(id) !== stableKey) return "pending";
	resetGsmConnections();
	const before = (await getModemConfig(sim.modemInfo, sim.simInfo))?.config;
	if (before === undefined || !isCurrent()) return "pending";
	const guarded = await withJournaledModemMutation(
		stableKey,
		"modem-config",
		async () => {
			// A new automatic profile has no previous settings to restore.
			// Registration will find the added profile or create it again.
			// Only the same modem with unchanged descriptors can clear the row.
			if (!before.conn) {
				const descriptor = await captureModemState(stableKey).catch(
					() => undefined,
				);
				if (!isCurrent() || modemStableKeyForId(id) !== stableKey)
					return { value: undefined };
				if (descriptor !== undefined) return { preState: descriptor };
			}
			return {
				preState: {
					apn: before.apn,
					username: before.username,
					roaming: before.roaming,
					network: before.network,
					autoconfig: before.autoconfig,
					network_type: getModem(id)?.network_type.active ?? "",
				},
			};
		},
		async (mutation) => {
			const fresh = await readReadyModemSim(id);
			if (
				!isCurrent() ||
				modemStableKeyForId(id) !== stableKey ||
				fresh === undefined ||
				fresh === "unreadable" ||
				// Another SIM's profile may already hold a bearer (gsm-sim-swap.ts).
				(fresh.modemInfo["modem.generic.state"] !== "registered" &&
					fresh.modemInfo["modem.generic.state"] !== "connected") ||
				fresh.modemInfo["modem.generic.device-identifier"] !==
					sim.modemInfo["modem.generic.device-identifier"] ||
				fresh.simInfo["sim.properties.iccid"] !==
					sim.simInfo["sim.properties.iccid"]
			)
				return { confirmed: true, value: undefined };
			await mutation.markExecuting();
			if (!isCurrent()) return { confirmed: true, value: undefined };
			// Re-read after admission: NM may have created a matching profile meanwhile.
			resetGsmConnections();
			const config = await resolveModemProfile(
				fresh.modemInfo,
				fresh.simInfo,
				() => isCurrent() && modemStableKeyForId(id) === stableKey,
				!before.conn,
			);
			return { confirmed: true, value: config };
		},
	);
	if (!guarded.ok || !isCurrent()) return "pending";
	const config = guarded.value;
	const modem = getModem(id);
	if (config === undefined || modem === undefined) return "pending";
	if (!config.conn) return "attempted";
	setModem(id, {
		...modem,
		config,
		iccid: sim.simInfo["sim.properties.iccid"],
		sim_network: sim.simInfo["sim.properties.operator-name"] || "Unknown",
		home_network: sim.simInfo["sim.properties.operator-code"],
	});
	return "resolved";
}

/**
 * Re-arm the parked profiles of the SIM this modem holds and park the ones
 * bound to it for SIMs no modem with its device id holds (gsm-sim-swap.ts).
 *
 * Runs outside the update lock through `withJournaledModemMutation`
 * ("modem-config"): the identity lease (refused while a stream is admitted or
 * forwarded, during journal replay, on a blocked identity and while another
 * mutation of this modem runs) plus an armed entry whose pre-state is the
 * modem's descriptor capture with no `format`. Replay on any build, including
 * one without this change, then takes the generic descriptor path: an
 * unchanged modem is restored, because nothing a crash leaves needs undoing
 * (the park records describe themselves). The lease spans the fresh read and
 * every write, and the registration, physical key, device id and SIM are
 * fenced across every await.
 *
 * "done" means both steps finished, or the modem is positively not on USB
 * (nothing is journaled or parked for it); "retry" (refused, stale, a
 * descriptor, SIM or profile we could not read, a store fault or a failed
 * write) leaves the work for a later poll of the same registration. It never
 * throws and always confirms its entry; like any journaled mutation, only a
 * journal operation that fails (an entry write, or the directory sync when
 * the entry is retired) raises the recovery barrier or blocks the modem.
 */
export async function settleModemSimSwap(
	id: ModemId,
	stableKey: string,
	isCurrent: () => boolean,
): Promise<"done" | "retry"> {
	if (!isCurrent() || modemStableKeyForId(id) !== stableKey) return "retry";
	const modem = getModem(id);
	const iccid = modem?.iccid?.trim();
	if (!modem?.config?.conn || !iccid) return "retry";
	try {
		const preState = await captureModemState(stableKey);
		if (!isCurrent()) return "retry";
		if (preState === undefined) {
			// Only a modem positively off USB settles without a capture.
			if ((await isUsbModem(id)) !== false) return "retry";
			logger.info("gsm profile parking skipped: the modem is not on USB", {
				module: "modems",
				id,
			});
			return "done";
		}
		const guarded = await withJournaledModemMutation(
			stableKey,
			"modem-config",
			preState,
			async (mutation) => {
				const fresh = await readReadyModemSim(id);
				const current = (): boolean =>
					isCurrent() && modemStableKeyForId(id) === stableKey;
				if (
					!current() ||
					fresh === undefined ||
					fresh === "unreadable" ||
					fresh.simInfo["sim.properties.iccid"]?.trim() !== iccid
				)
					return { confirmed: true, value: "retry" as const };
				await mutation.markExecuting();
				const deviceId = fresh.modemInfo["modem.generic.device-identifier"];
				const result = await settleSimSwapProfiles(
					deviceId,
					iccid,
					{
						...defaultGsmSimSwapDeps(readPresentSimIds),
						setFields: (uuid, fields) =>
							current()
								? nmConnSetFields(uuid, fields)
								: Promise.resolve(false),
					},
					current,
				).catch((error: unknown) => {
					logger.warn("gsm profile settle did not complete", {
						module: "modems",
						id,
						error: error instanceof Error ? error.message : String(error),
					});
					return { parked: 0, rearmed: 0, complete: false };
				});
				if (result.parked > 0 || result.rearmed > 0) resetGsmConnections();
				return {
					confirmed: true,
					value: result.complete ? ("done" as const) : ("retry" as const),
				};
			},
		);
		return guarded.ok ? guarded.value : "retry";
	} catch (error) {
		logger.warn("gsm profile settle did not complete", {
			module: "modems",
			id,
			error: error instanceof Error ? error.message : String(error),
		});
		return "retry";
	}
}

/**
 * Fetch modem info with a bounded backoff retry for transient mmcli failures.
 * `mmGetModem` swallows its own errors and returns `undefined`; we treat that
 * as a retryable failure by throwing inside the retry wrapper. Returns
 * `undefined` only after all attempts are exhausted.
 */
async function mmGetModemWithRetry(
	id: ModemId,
): Promise<ModemInfo | undefined> {
	return pollWithBackoff(() => mmGetModem(id), {
		...MMCLI_RETRY,
		emptyResultError: () => new Error(`mmGetModem(${id}) returned no info`),
		onExhausted: (err) =>
			logger.error(
				`Failed to get modem info for modem ${id} after retries: ${String(err)}`,
			),
	});
}

/**
 * Budget for one status read in the retained poll. A `-K -m` read is
 * ModemManager answering from its own modem object, normally well under a
 * second; ten seconds without an answer means it is stuck on this modem. With
 * the 30 s `run` default and three attempts, one hung modem held the poll, and
 * the modem update lock with it, for about 90 s of every 30 s tick.
 */
export const STATUS_READ_TIMEOUT_MS = 10_000;

/** Failed status reads in a row before the row says the modem stopped responding. */
export const NOT_RESPONDING_AFTER_FAILED_READS = 2;

const failedStatusReads = new Map<ModemId, number>();

class StatusReadTimedOut extends Error {
	constructor(id: ModemId) {
		super(`mmGetModem(${id}) timed out`);
		this.name = "StatusReadTimedOut";
	}
}

/**
 * The poll's status read: bounded, and a read that ran out of time is not
 * retried, because the next attempt waits on the same stuck modem. Other
 * failures keep the usual short backoff.
 */
async function readModemStatus(
	id: ModemId,
	timeoutMs: number = STATUS_READ_TIMEOUT_MS,
): Promise<ModemInfo | undefined> {
	return pollWithBackoff(
		async () => {
			const read = await mmReadModem(id, { timeoutMs });
			if (read.ok) return read.info;
			if (read.reason === "timed_out") throw new StatusReadTimedOut(id);
			return undefined;
		},
		{
			...MMCLI_RETRY,
			shouldRetry: (err) => !(err instanceof StatusReadTimedOut),
			emptyResultError: () => new Error(`mmGetModem(${id}) returned no info`),
			onExhausted: (err) =>
				logger.error(
					`Failed to get modem info for modem ${id} after retries: ${String(err)}`,
				),
		},
	);
}

/** Forget a modem's failed-read count (it left the roster). */
export function forgetModemStatusReads(id: ModemId): void {
	failedStatusReads.delete(id);
}

/**
 * Whether the latest status read of this modem got no answer. Its row then
 * still says what an earlier read saw.
 */
export function modemStatusReadFailed(id: ModemId): boolean {
	return failedStatusReads.has(id);
}

/** List modem ids with a bounded backoff retry for transient mmcli failures. */
export async function mmListWithRetry(): Promise<Array<ModemId> | undefined> {
	return pollWithBackoff(() => mmList(), {
		...MMCLI_RETRY,
		emptyResultError: () => new Error("mmList returned no result"),
		onExhausted: (err) =>
			logger.error(`Failed to list modems after retries: ${String(err)}`),
	});
}

/**
 * Derive the radio-mode block (`supported` + `active`) from a `-K` payload.
 *
 * `current-modes` and `supported-modes` ride EVERY `mmcli -K -m <id>` read, so
 * re-deriving them costs no extra spawn — the status refresh was simply carrying
 * DISCOVERY's answer forward for the process lifetime. Board-proven on a Quectel
 * RM530N-GL: the modem was moved to `allowed: 3g` by something other than this
 * backend and CeraUI still reported `5g4g` minutes later, past several 30 s
 * polls. Worse than a stale label — `applyModemConfig` compares the request
 * against this value to decide whether a radio write is needed at all, so saving
 * the mode the dialog was SHOWING skipped the mmcli call entirely and answered
 * `{success: true}`. The operator's save was a silent no-op.
 *
 * `undefined` means "this payload could not answer", which is a statement about
 * the READ and never about the radio — the caller keeps what it had rather than
 * blanking a modem's mode list over one unreadable poll.
 */
export function deriveNetworkTypes(
	modemInfo: ModemInfo,
): Modem["network_type"] | undefined {
	const currentRaw = modemInfo["modem.generic.current-modes"];
	const supportedRaw = modemInfo["modem.generic.supported-modes"];
	if (currentRaw === undefined && supportedRaw === undefined) {
		return undefined;
	}

	let current: ReturnType<typeof mmConvertNetworkType> | undefined;
	if (currentRaw) {
		try {
			current = mmConvertNetworkType(currentRaw);
		} catch {
			// An unparsable current-modes line leaves the ACTIVE mode unknown, and
			// "unknown" is not evidence that the previous answer became wrong.
			logger.warn(`Unparsable mmcli current-modes: ${currentRaw}`);
			return undefined;
		}
	}

	const supported = mmConvertNetworkTypes(
		Array.isArray(supportedRaw) ? supportedRaw : [],
	);

	// Make sure the current mode is on the list
	if (current && !supported[current.label]) {
		supported[current.label] = {
			allowed: current.allowed,
			preferred: current.preferred,
		};
	}

	return { supported, active: current?.label ?? null };
}

/**
 * The same `-K` payload, UNFOLDED — every `(allowed, preferred)` pair mmcli
 * reported, plus the pair the radio is on right now.
 *
 * `deriveNetworkTypes` above folds the catalog by allowed-set label and keeps one
 * `preferred` per label, which is what the coarse 3G/4G/5G selector needs and is
 * lossy for anything that ranks within an allowed set. Deriving both from the one
 * payload costs no extra spawn and keeps them incapable of disagreeing about what
 * the modem said.
 *
 * `undefined` follows the same rule as its sibling: it means the PAYLOAD could not
 * answer, so the caller keeps what it had rather than blanking a catalog over one
 * unreadable poll.
 */
export function deriveRadioModeCatalog(
	modemInfo: ModemInfo,
): Modem["radio_modes"] | undefined {
	const currentRaw = modemInfo["modem.generic.current-modes"];
	const supportedRaw = modemInfo["modem.generic.supported-modes"];
	if (currentRaw === undefined && supportedRaw === undefined) {
		return undefined;
	}

	const supported: NetworkType[] = [];
	for (const raw of Array.isArray(supportedRaw) ? supportedRaw : []) {
		try {
			const { allowed, preferred } = mmConvertNetworkType(raw);
			supported.push({ allowed, preferred });
		} catch {
			// One unparsable row is a statement about THAT row. Dropping it keeps the
			// rest of a real catalog usable; aborting would discard a modem's whole
			// 5G posture over a line nothing else needs.
			logger.warn(`Unparsable mmcli supported-mode row: ${raw}`);
		}
	}

	let current: NetworkType | undefined;
	if (currentRaw) {
		try {
			const parsed = mmConvertNetworkType(currentRaw);
			current = { allowed: parsed.allowed, preferred: parsed.preferred };
		} catch {
			return undefined;
		}
	}

	return { supported, ...(current === undefined ? {} : { current }) };
}

/**
 * The SIM's own number(s) from a fresh `-K` payload, or `undefined` when the
 * carrier published none.
 *
 * Unlike `deriveNetworkTypes`, an absent answer is NOT a statement about the
 * read: `parseModemInfo` already rejects a record with no `modem.` key at all,
 * so a successful parse that omits this one means the modem reported no MSISDN.
 * That is why the refresh REPLACES rather than retains — a SIM swap must be able
 * to clear the previous subscriber's number, not latch it on screen.
 */
export function deriveOwnNumbers(
	modemInfo: ModemInfo,
): Array<string> | undefined {
	const numbers = modemInfo["modem.generic.own-numbers"];
	return numbers !== undefined && numbers.length > 0 ? [...numbers] : undefined;
}

/**
 * Rebuild an already-registered modem from a fresh `-K` payload.
 *
 * Pure — the caller owns the fetch and the write — so the merge rule is provable
 * without an mmcli on the host. This is where the mode latch lived: the previous
 * shape spread the whole previous modem and replaced only `status`/`sim_lock`.
 */
export function mergeRefreshedModem(
	previous: Modem,
	modemInfo: ModemInfo,
): Modem {
	const status = buildModemStatus(modemInfo, previous);
	const simLockReading = buildSimLock(modemInfo);
	const simLock =
		simLockReading.state === "unknown"
			? previous.sim_lock
			: simLockReading.state === "present"
				? simLockReading.lock
				: undefined;
	const networkType = deriveNetworkTypes(modemInfo);
	const radioModes = deriveRadioModeCatalog(modemInfo);
	const simPresence = deriveSimPresence(modemInfo);
	const ownNumbers = deriveOwnNumbers(modemInfo);
	const {
		removed: _removed,
		own_numbers: _staleOwnNumbers,
		sim_lock: _staleSimLock,
		...previousRest
	} = previous;
	return {
		...previousRest,
		status,
		// `unknown` is a statement about the READ, so the previous answer stands
		// rather than a modem's SIM silently becoming undetected on one poll.
		...(simPresence !== "unknown" ? { sim_presence: simPresence } : {}),
		...(ownNumbers !== undefined ? { own_numbers: ownNumbers } : {}),
		...(simLock !== undefined ? { sim_lock: simLock } : {}),
		...(networkType !== undefined ? { network_type: networkType } : {}),
		...(radioModes !== undefined ? { radio_modes: radioModes } : {}),
	};
}

async function registerModem(id: number) {
	if (getModem(id)) {
		throw new Error(`Trying to register existing modem id ${id}`);
	}

	// Get all the required info for the modem
	const modemInfo = await mmGetModemWithRetry(id);
	const registrationCapturedAt = Date.now();
	if (!modemInfo) {
		logger.error(`Failed to get modem info for modem ${id}`);
		return;
	}

	let simInfo: SimInfo | undefined;
	let config: ModemConfig | undefined;
	if (modemInfo["modem.generic.sim"]) {
		const simId = modemInfo["modem.generic.sim"].match(
			/\/org\/freedesktop\/ModemManager1\/SIM\/(\d+)/,
		) as [string, string] | null;

		if (simId) {
			simInfo = await mmGetSim(Number.parseInt(simId[1], 10));

			// If a SIM is present, try to find a matching NM connection or create one
			if (simInfo?.["sim.properties.iccid"]?.trim()) {
				config = await resolveModemProfile(modemInfo, simInfo);
			}
		}
	}

	const ifname = modemNetIfname(modemInfo);
	if (!ifname) {
		logger.error(`Failed to find the network interface for modem ${id}`);
		return;
	}

	const networkType = deriveNetworkTypes(modemInfo) ?? {
		supported: {},
		active: null,
	};
	const radioModes = deriveRadioModeCatalog(modemInfo);
	const simPresence = deriveSimPresence(modemInfo);
	const ownNumbers = deriveOwnNumbers(modemInfo);

	// Some firmware answers ModemManager's identity query with a bare numeral —
	// board-measured `manufacturer: 1` / `model: 0`, which rendered as the row
	// title "0 - 12345". modemHardwareName falls back to another string the SAME
	// device reported; nothing here is ever invented. See modem-identity.ts.
	const hwName = modemHardwareName({
		model: modemInfo["modem.generic.model"],
		manufacturer: modemInfo["modem.generic.manufacturer"],
		firmwareRevision: modemInfo["modem.generic.revision"],
		equipmentId: modemInfo["modem.generic.equipment-identifier"],
	});

	let simNetwork = "<NO SIM>";
	if (simInfo) {
		simNetwork = simInfo["sim.properties.operator-name"] || "Unknown";
	}

	// A locked SIM withholds its ICCID and mmcli prints `--`, which the parser
	// already reduces to an empty string — so absence and "not readable yet" are
	// the same honest answer here, and neither may reach the wire as a value.
	const iccid = simInfo?.["sim.properties.iccid"]?.trim();

	// Bridge the already-fetched flat `-K` shape into the nested form
	// parseMmcliModel expects (no second mmcli call). Missing fields stay undefined.
	const { model, manufacturer } = parseMmcliModel({
		modem: {
			generic: {
				model: modemInfo["modem.generic.model"],
				manufacturer: modemInfo["modem.generic.manufacturer"],
			},
		},
	});

	const tac = modemTac(modemInfo["modem.generic.equipment-identifier"]);
	const modem: Modem = {
		...(tac !== undefined ? { tac } : {}),
		ifname: ifname,
		name: hwName,
		sim_network: simNetwork,
		home_network: simInfo?.["sim.properties.operator-code"],
		...(model !== undefined ? { model } : {}),
		...(manufacturer !== undefined ? { manufacturer } : {}),
		...(modemInfo["modem.generic.revision"]?.trim()
			? { firmware: modemInfo["modem.generic.revision"].trim() }
			: {}),
		network_type: networkType,
		...(radioModes !== undefined ? { radio_modes: radioModes } : {}),
		...(simPresence !== "unknown" ? { sim_presence: simPresence } : {}),
		...(ownNumbers !== undefined ? { own_numbers: ownNumbers } : {}),
		...(iccid ? { iccid } : {}),
		...(config !== undefined ? { config } : {}),
	};

	modem.status = buildModemStatus(modemInfo, modem);
	const simLock = buildSimLock(modemInfo);
	if (simLock.state === "present") modem.sim_lock = simLock.lock;

	recordRadioRegistration(modem, {
		value: modemInfo["modem.3gpp.registration-state"],
		capturedAt: registrationCapturedAt,
	});
	setModem(id, modem);
	rememberModemDeviceId(id, modemInfo["modem.generic.device-identifier"]);
	// The saved mode choice follows the modem, not its USB port. Only a keyed
	// tag of the equipment identifier is kept; the identifier itself is not.
	rememberModemIdentity(id, modemInfo["modem.generic.equipment-identifier"]);
}

/** The fields of a modem read that say which modem answered. */
export interface ModemIdentityRead {
	readonly "modem.generic.device-identifier"?: string | undefined;
	readonly "modem.generic.ports"?: ReadonlyArray<string> | undefined;
}

/** The modem's network interface, from the ports a read listed. */
export function modemNetIfname(
	modemInfo: ModemIdentityRead,
): string | undefined {
	const pattern = / \(net\)$/;
	for (const port of modemInfo["modem.generic.ports"] ?? []) {
		if (pattern.test(port)) return port.replace(pattern, "");
	}
	return undefined;
}

/**
 * Whether a read of index `id` describes another modem than the row held
 * under that index.
 *
 * ModemManager numbers its modems again when it restarts, and the new numbers
 * need not follow the old ones: on the bench a restart made the modem that
 * had been index 1 index 0, and the other one index 1. A row only refreshed
 * from such a read keeps the other modem's NetworkManager profile, and a save
 * on it writes that profile.
 *
 * Either name says so: a device identifier other than the one the row
 * registered with (it keys the modem's profiles), or a network interface other
 * than the row's (two modems of one build can share an identifier). A read
 * that names neither says nothing.
 */
export function modemReadNamesAnotherModem(
	id: ModemId,
	row: Pick<Modem, "ifname">,
	modemInfo: ModemIdentityRead,
): boolean {
	const registered = modemDeviceIdForId(id);
	const read = modemInfo["modem.generic.device-identifier"]?.trim();
	if (registered !== undefined && read && read !== registered) return true;
	const ifname = modemNetIfname(modemInfo);
	return ifname !== undefined && row.ifname !== "" && ifname !== row.ifname;
}

/**
 * Whether a read PROVES the index still names the modem the row was registered
 * for: the device identifier it was registered with, and the row's net
 * interface when it has one. Two modems of one build can share an identifier,
 * so the identifier alone is no proof while the row knows its interface. A
 * write to the row's profile or radio needs this; a read that names neither
 * proves nothing.
 */
export function modemReadConfirmsModem(
	id: ModemId,
	row: Pick<Modem, "ifname">,
	modemInfo: ModemIdentityRead,
): boolean {
	if (modemReadNamesAnotherModem(id, row, modemInfo)) return false;
	const registered = modemDeviceIdForId(id);
	if (
		registered !== undefined &&
		modemInfo["modem.generic.device-identifier"]?.trim() !== registered
	)
		return false;
	if (row.ifname !== "") return modemNetIfname(modemInfo) === row.ifname;
	return registered !== undefined;
}

/** Register a modem, swallowing failures so a single bad modem can't break the batch. */
export async function registerModemSafe(id: ModemId): Promise<void> {
	try {
		logger.debug("Trying to register modem", id);
		await registerModem(id);
		logger.debug(
			"Registered modem",
			JSON.stringify(getModem(id), undefined, 2),
		);
	} catch (err) {
		logger.error(`Failed to register modem ${id}: ${String(err)}`);
	}
}

/**
 * Refresh a single already-registered modem's status (signal / connection /
 * registration / network). Produces a NEW `Modem` object (immutable replace)
 * so the T11 cache can detect the change by value — mutating in place would
 * make the cached previous snapshot point at the same (now-updated) object and
 * the diff would be empty.
 *
 * `timeoutMs` shortens the read for a caller that answers someone afterwards.
 * Such a read can say `failureCounts: false`: cut shorter than a poll's, its
 * failure is weaker evidence and is left out of the count towards "not
 * responding". A read that answers clears that count either way.
 *
 * `"replaced"`: the index now names another modem
 * (`modemReadNamesAnotherModem`). The row is left as it was, for the caller
 * to drop and register again; nothing of the read is merged into it.
 */
export async function refreshModemStatus(
	id: ModemId,
	opts: {
		readonly timeoutMs?: number;
		readonly failureCounts?: boolean;
	} = {},
): Promise<"replaced" | undefined> {
	if (!getModem(id)) {
		return;
	}

	const modemInfo = await readModemStatus(id, opts.timeoutMs);
	const registrationCapturedAt = Date.now();
	// Late SIM resolution can update configuration while this read is in flight.
	const modem = getModem(id);
	if (!modem) {
		return;
	}
	if (!modemInfo) {
		if (opts.failureCounts === false) return;
		// The row stays, with its last reading; after a second failed read in a
		// row it says the modem is not responding, until a read answers again.
		const failed = (failedStatusReads.get(id) ?? 0) + 1;
		failedStatusReads.set(id, failed);
		if (
			failed >= NOT_RESPONDING_AFTER_FAILED_READS &&
			modem.not_responding !== true
		) {
			logger.warn(`Modem ${id} is not responding to status reads`);
			setModem(id, { ...modem, not_responding: true });
		}
		return;
	}
	failedStatusReads.delete(id);
	if (modemReadNamesAnotherModem(id, modem, modemInfo)) {
		logger.warn(
			`Modem ${id} now names another modem (ModemManager numbered its modems again); registering it again`,
		);
		return "replaced";
	}
	// A modem that registered while no tag could be made (the device key did not
	// exist yet, or could not be read) gets its tag with the first read that can
	// give it one, instead of staying without for as long as it is listed.
	if (modemIdentityTagForId(id) === undefined)
		rememberModemIdentity(id, modemInfo["modem.generic.equipment-identifier"]);

	const merged = mergeRefreshedModem(modem, modemInfo);
	// `false`, not absent: a status-only frame has to carry the cleared reason.
	const updated =
		merged.not_responding === true
			? { ...merged, not_responding: false }
			: merged;
	recordRadioRegistration(updated, {
		value: modemInfo["modem.3gpp.registration-state"],
		capturedAt: registrationCapturedAt,
	});
	setModem(id, updated);
	return undefined;
}

export { readRadioNas } from "./mmcli.ts";

export interface ModemPairReadDeps {
	readonly paths: typeof readModemIdPaths;
	readonly list: typeof mmList;
	readonly readSim: typeof readReadyModemSim;
}

/** ModemManager's present number for the one modem with this pair, at the key. */
export async function modemIdOfPairAtStableKey(
	key: string,
	pair: { readonly deviceId: string; readonly simId: string },
	deps: ModemPairReadDeps = {
		paths: readModemIdPaths,
		list: mmList,
		readSim: readReadyModemSim,
	},
): Promise<ModemId | undefined> {
	const readPair = async (id: ModemId) => {
		const sim = await deps.readSim(id);
		return sim &&
			sim !== "unreadable" &&
			sim.modemInfo["modem.generic.device-identifier"] === pair.deviceId &&
			sim.simInfo["sim.properties.iccid"] === pair.simId
			? sim
			: undefined;
	};
	const paths = await deps.paths();
	let pairMatches = 0;
	let idAtKey: ModemId | undefined;
	for (const id of (await deps.list()) ?? []) {
		const sim = await readPair(id);
		if (!sim) continue;
		pairMatches++;
		const interfaces = sim.modemInfo["modem.generic.ports"]
			.filter((port) => port.endsWith(" (net)"))
			.map((port) => port.slice(0, -6));
		if (
			interfaces.some((ifname) => {
				const path = paths.get(ifname);
				return path !== undefined && deriveModemStableKey(path) === key;
			})
		)
			idAtKey = id;
	}
	if (pairMatches !== 1 || idAtKey === undefined) return undefined;
	// Read last: a ModemManager restarted during the other reads may have given
	// the number to another modem.
	return (await readPair(idAtKey)) ? idAtKey : undefined;
}

/** Fresh transport projection for recovery before roster hydration. */
export async function isModemPairAtStableKey(
	key: string,
	pair: { readonly deviceId: string; readonly simId: string },
	deps?: ModemPairReadDeps,
): Promise<boolean> {
	return (await modemIdOfPairAtStableKey(key, pair, deps)) !== undefined;
}
