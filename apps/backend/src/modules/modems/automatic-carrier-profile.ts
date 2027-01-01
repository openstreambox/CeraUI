import "./automatic-bearer-family.ts";
import { logger } from "../../helpers/logger.ts";
import {
	nmConnGetFields,
	nmConnSetFields,
} from "../network/network-manager.ts";
import { recordableApn } from "./apn-provenance.ts";
import {
	type CarrierIntent,
	type CarrierIntentIdentity,
	effectiveCarrierAutomatic,
	newCarrierIntent,
	parseCarrierIntent,
	readCarrierIntent,
	sameCarrierIntent,
	writeCarrierIntent,
} from "./automatic-carrier-intent.ts";
import { bearerIpFamilyFields, storedBearerValue } from "./bearer-ip-family.ts";
import {
	type CarrierProfileScope,
	selectCarrierProfile,
} from "./carrier-profile-scope.ts";
import { resetGsmConnections } from "./gsm-connections.ts";
import { oweModemDialAfterChange } from "./modem-ready-activation.ts";
import {
	isModemPairAtStableKey,
	modemNetIfname,
	type ReadyModemSim,
	readReadyModemSim,
	recordDatabaseApn,
} from "./modem-registration.ts";
import {
	getModem,
	getModemIds,
	type ModemConfig,
	setModem,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import { withJournaledModemMutation } from "./mutation-lease.ts";
import {
	captureModemState,
	registerModemConfigInverse,
} from "./mutation-rollback.ts";
import {
	describeHomeApn,
	loadProviderDatabase,
	plmn,
	shouldWriteHomeApn,
} from "./provider-apn.ts";
import type { CarrierPolicy } from "./subscription-policy.ts";

const FORMAT = "automatic-carrier-profile-v1";
const FIELDS = [
	"gsm.apn",
	"gsm.auto-config",
	"ipv4.method",
	"ipv6.method",
	"ipv6.never-default",
	"ipv6.route-table",
	"ipv6.routing-rules",
	"ipv6.ip6-privacy",
	"ipv6.ignore-auto-dns",
] as const;
/** Free text; every other field is one lower-case word. */
const TEXT_FIELDS: readonly string[] = ["gsm.apn", "ipv6.routing-rules"];
/** An undo record without these fields is from a profile that had none set. */
const ADDED_FIELDS: Readonly<Record<string, string>> = {
	"ipv6.route-table": "0",
	"ipv6.routing-rules": "",
};
export interface CarrierProfileDeps {
	readonly readFields: (
		uuid: string,
		names: readonly string[],
	) => Promise<readonly (string | undefined)[] | undefined>;
	readonly writeFields: (
		uuid: string,
		fields: Record<string, string>,
	) => Promise<boolean>;
	readonly pairPresent: (
		key: string,
		identity: CarrierIntentIdentity,
	) => Promise<boolean>;
	readonly readIntent: typeof readCarrierIntent;
	readonly writeIntent: typeof writeCarrierIntent;
	readonly journal: typeof withJournaledModemMutation;
}
export const defaultCarrierProfileDeps: CarrierProfileDeps = {
	readFields: nmConnGetFields,
	writeFields: nmConnSetFields,
	pairPresent: isModemPairAtStableKey,
	readIntent: readCarrierIntent,
	writeIntent: writeCarrierIntent,
	journal: withJournaledModemMutation,
};
const matches = (
	wanted: Readonly<Record<string, string>>,
	actual: Readonly<Record<string, string>>,
) => Object.keys(wanted).every((key) => wanted[key] === actual[key]);
async function readProfile(
	identity: CarrierIntentIdentity,
	deps: CarrierProfileDeps,
): Promise<Record<string, string> | undefined> {
	const values = await deps.readFields(identity.uuid, [
		"gsm.device-id",
		"gsm.sim-id",
		...FIELDS,
	]);
	if (
		!values ||
		values.length !== FIELDS.length + 2 ||
		values[0] !== identity.deviceId ||
		values[1] !== identity.simId
	)
		return undefined;
	const fields: Record<string, string> = {};
	for (const [index, name] of FIELDS.entries()) {
		const raw = values[index + 2];
		if (raw === undefined || raw.length > 256 || /[\r\n\0]/.test(raw))
			return undefined;
		const value = name === "gsm.apn" ? raw : storedBearerValue(name, raw);
		if (
			value === undefined ||
			(!TEXT_FIELDS.includes(name) && !/^[a-z0-9-]+$/.test(value))
		)
			return undefined;
		fields[name] = value;
	}
	return fields;
}
function inverseFrom(state: Readonly<Record<string, unknown>>):
	| {
			identity: CarrierIntentIdentity;
			fields: Record<string, string>;
			intent: CarrierIntent | undefined;
	  }
	| undefined {
	if (
		state.format !== FORMAT ||
		typeof state.uuid !== "string" ||
		!state.uuid ||
		typeof state.deviceId !== "string" ||
		!state.deviceId ||
		typeof state.simId !== "string" ||
		!state.simId ||
		!state.fields ||
		typeof state.fields !== "object" ||
		Array.isArray(state.fields)
	)
		return undefined;
	const identity = {
		uuid: state.uuid,
		deviceId: state.deviceId,
		simId: state.simId,
	};
	const fields: Record<string, string> = {};
	for (const name of FIELDS) {
		const value =
			(state.fields as Record<string, unknown>)[name] ?? ADDED_FIELDS[name];
		if (
			typeof value !== "string" ||
			value.length > 256 ||
			/[\r\n\0]/.test(value) ||
			(!TEXT_FIELDS.includes(name) && !/^[a-z0-9-]+$/.test(value))
		)
			return undefined;
		fields[name] = value;
	}
	try {
		return {
			identity,
			fields,
			intent:
				state.intent === null
					? undefined
					: parseCarrierIntent(identity, state.intent),
		};
	} catch {
		return undefined;
	}
}
export async function restoreAutomaticCarrierProfile(
	key: string,
	state: Readonly<Record<string, unknown>>,
	deps: CarrierProfileDeps = defaultCarrierProfileDeps,
): Promise<"restored" | "failed"> {
	const inverse = inverseFrom(state);
	if (!inverse || !(await deps.pairPresent(key, inverse.identity)))
		return "failed";
	const current = await readProfile(inverse.identity, deps);
	if (!current) return "failed";
	if (!matches(inverse.fields, current)) {
		if (!(await deps.writeFields(inverse.identity.uuid, inverse.fields)))
			return "failed";
		const after = await readProfile(inverse.identity, deps);
		if (!after || !matches(inverse.fields, after)) return "failed";
	}
	await deps.writeIntent(inverse.identity, inverse.intent);
	const intent = await deps.readIntent(inverse.identity);
	return sameCarrierIntent(intent, inverse.intent) ? "restored" : "failed";
}

export async function reconcileAutomaticCarrierProfile(
	key: string,
	identity: CarrierIntentIdentity,
	policy: CarrierPolicy,
	current: () => Promise<boolean>,
	deps: CarrierProfileDeps = defaultCarrierProfileDeps,
	scope: CarrierProfileScope = "apn-and-family",
	ifname?: string,
): Promise<"unchanged" | "updated" | "preserved" | "refused" | "failed"> {
	if (
		!key ||
		(scope === "apn-and-family" && !policy.qualified) ||
		!(await current())
	)
		return "refused";
	const before = await readProfile(identity, deps);
	if (!before) return "refused";
	const oldIntent = await deps.readIntent(identity);
	if (
		!effectiveCarrierAutomatic(
			oldIntent,
			before["gsm.auto-config"] === "yes",
			before["gsm.apn"] ?? "",
		)
	)
		return "preserved";
	const wanted = {
		"gsm.apn": policy.apn,
		"gsm.auto-config": "no",
		...(scope === "apn-and-family" && !policy.familyIsDefault
			? bearerIpFamilyFields(policy.requestFamily, ifname)
			: {}),
	} as Record<string, string>;
	const applied = newCarrierIntent(identity, "automatic", policy.apn);
	if (matches(wanted, before) && sameCarrierIntent(oldIntent, applied))
		return "unchanged";
	// Only the APN is this scope's to set: a profile that already dials the
	// row's APN with NetworkManager's lookup off keeps whatever records put it
	// there (a provider-database APN keeps its provenance and dialog note).
	if (scope === "apn" && matches(wanted, before)) return "unchanged";
	if (!(await deps.pairPresent(key, identity))) return "refused";
	const inverse = {
		format: FORMAT,
		...identity,
		fields: before,
		intent: oldIntent ?? null,
	};
	const result = await deps.journal(
		key,
		"modem-config",
		inverse,
		async (mutation) => {
			const fresh = await readProfile(identity, deps);
			const intent = await deps.readIntent(identity);
			if (
				!fresh ||
				!matches(before, fresh) ||
				!sameCarrierIntent(intent, oldIntent) ||
				!(await current()) ||
				!(await deps.pairPresent(key, identity))
			)
				return { confirmed: true, value: "refused" as const };
			await mutation.markExecuting();
			if (!(await current()) || !(await deps.pairPresent(key, identity)))
				return { confirmed: true, value: "refused" as const };
			try {
				await deps.writeIntent(
					identity,
					newCarrierIntent(identity, "automatic"),
				);
				const written = await deps.writeFields(identity.uuid, wanted);
				const after = await readProfile(identity, deps);
				if (
					written &&
					after &&
					matches(wanted, after) &&
					(await current()) &&
					(await deps.pairPresent(key, identity))
				) {
					await deps.writeIntent(identity, applied);
					if (sameCarrierIntent(await deps.readIntent(identity), applied))
						return { confirmed: true, value: "updated" as const };
				}
				const restored = await restoreAutomaticCarrierProfile(
					key,
					inverse,
					deps,
				);
				return {
					confirmed: restored === "restored",
					value: "failed" as const,
					detail: "automatic carrier profile did not verify",
				};
			} catch (error) {
				const restored = await restoreAutomaticCarrierProfile(
					key,
					inverse,
					deps,
				).catch(() => "failed" as const);
				if (restored !== "restored") throw error;
				return { confirmed: true, value: "failed" as const };
			}
		},
	);
	return result.ok ? result.value : "refused";
}

function sameSelection(
	fresh: ReturnType<typeof selectCarrierProfile>,
	policy: CarrierPolicy,
	scope: CarrierProfileScope,
): boolean {
	return fresh?.policy.key === policy.key && fresh.scope === scope;
}

/**
 * No carrier row applies. A profile NetworkManager looks the APN up for loses it
 * away from the SIM's own network (`provider-apn.ts`), so there it gets the APN
 * listed for that network. The journal entry needs no inverse: whatever a crash
 * leaves is still an automatic profile, which the next poll finishes.
 */
async function applyHomeApn(
	id: number,
	key: string,
	config: ModemConfig,
	identity: CarrierIntentIdentity,
	{ modemInfo, simInfo }: ReadyModemSim,
): Promise<boolean> {
	const db = await loadProviderDatabase();
	const home = simInfo["sim.properties.operator-code"];
	const hint = describeHomeApn(db, home, false);
	if (hint?.source !== "provider-database" || !recordableApn(hint.apn))
		return false;
	const serving = plmn(modemInfo["modem.3gpp.operator-code"]);
	const away = serving !== undefined && serving !== hint.homeNetwork;
	if (!away && !shouldWriteHomeApn(db, hint, serving, config.network))
		return false;
	const lookup = async () => {
		const [deviceId, simId, value] =
			(await nmConnGetFields(identity.uuid, [
				"gsm.device-id",
				"gsm.sim-id",
				"gsm.auto-config",
			] as const)) ?? [];
		return deviceId === identity.deviceId && simId === identity.simId
			? value
			: undefined;
	};
	// "no" for an APN someone entered and for one that is applied already.
	if ((await lookup()) !== "yes") return false;
	const applied = await withJournaledModemMutation(
		key,
		"modem-config",
		async () => {
			const preState = await captureModemState(key);
			return preState && (await lookup()) === "yes"
				? { preState }
				: { value: false };
		},
		async (mutation) => {
			await mutation.markExecuting();
			if (!(await recordDatabaseApn(identity, hint)))
				return { confirmed: true, value: false };
			const written = await nmConnSetFields(identity.uuid, {
				"gsm.auto-config": "no",
				"gsm.apn": hint.apn,
				"gsm.username": hint.username,
				"gsm.password": hint.password,
				// NetworkManager keeps no password flagged as not required (4).
				"gsm.password-flags": hint.password ? "0" : "4",
			});
			// nmcli can lose its reply after NetworkManager took the change. Only
			// then is the profile read again: a read that fails says nothing.
			return {
				confirmed: true,
				value: written || (await lookup()) === "no",
			};
		},
	);
	if (!applied.ok || !applied.value) return false;
	resetGsmConnections();
	const modem = getModem(id);
	if (modem?.config === config) {
		const { apn, username, password } = hint;
		setModem(id, {
			...modem,
			config: { ...config, apn, username, password, apn_hint: hint },
		});
	}
	// NetworkManager may have given this profile up. One that is up stays up.
	oweModemDialAfterChange(key, identity.uuid);
	return true;
}

export async function runAutomaticCarrierProfiles(
	skip: readonly number[] = [],
): Promise<readonly number[]> {
	const changed: number[] = [];
	for (const id of getModemIds()) {
		if (skip.includes(id)) continue;
		const config = getModem(id)?.config;
		const key = modemStableKeyForId(id);
		if (!config?.conn || !config.autoconfig || !key) continue;
		try {
			const sim = await readReadyModemSim(id);
			if (!sim || sim === "unreadable") continue;
			const identity = {
				uuid: config.conn,
				deviceId: sim.modemInfo["modem.generic.device-identifier"],
				simId: sim.simInfo["sim.properties.iccid"],
			};
			const selected = selectCarrierProfile(sim);
			if (!selected) {
				if (await applyHomeApn(id, key, config, identity, sim))
					changed.push(id);
				continue;
			}
			const { policy, scope } = selected;
			const current = async () => {
				if (
					modemStableKeyForId(id) !== key ||
					getModem(id)?.config !== config ||
					!config.autoconfig
				)
					return false;
				const fresh = await readReadyModemSim(id);
				return (
					!!fresh &&
					fresh !== "unreadable" &&
					fresh.modemInfo["modem.generic.device-identifier"] ===
						identity.deviceId &&
					fresh.simInfo["sim.properties.iccid"] === identity.simId &&
					sameSelection(selectCarrierProfile(fresh), policy, scope)
				);
			};
			const result = await reconcileAutomaticCarrierProfile(
				key,
				identity,
				policy,
				current,
				defaultCarrierProfileDeps,
				scope,
				modemNetIfname(sim.modemInfo),
			);
			if (result === "updated") {
				const modem = getModem(id);
				if (modem?.config === config) {
					// The carrier table's APN now: no note about another source.
					setModem(id, {
						...modem,
						config: { ...config, apn: policy.apn, apn_hint: undefined },
					});
					changed.push(id);
				}
				resetGsmConnections();
			}
		} catch (error) {
			logger.warn("automatic carrier profile reconciliation deferred", {
				module: "modems",
				error,
			});
		}
	}
	return changed;
}
registerModemConfigInverse(FORMAT, {
	rollback: restoreAutomaticCarrierProfile,
});
