import { logger } from "../../helpers/logger.ts";
import {
	nmConnGetFields,
	nmConnSetFields,
} from "../network/network-manager.ts";
import type { ModemJournalLease } from "../streaming/lifecycle-admission.ts";
import { getStreamLifecycleState } from "../streaming/stream-lifecycle-status.ts";
import { readApnProvenance, resolveApnOrigin } from "./apn-provenance.ts";
import {
	type CarrierIntentIdentity,
	effectiveCarrierAutomatic,
	readCarrierIntent,
} from "./automatic-carrier-intent.ts";
import { accessCellularAuthority } from "./cellular-authority-store.ts";
import { resolveGsmAutoconfigSupport } from "./gsm-autoconfig.ts";
import { readModemRegistrationState } from "./modem-registration.ts";
import {
	acquireCellularControl,
	type CellularControlTarget,
	cellularTargetPresent,
	readCellularControlTarget,
	readCellularRawIp,
	resetCellularTarget,
	setCellularInitialEps,
	writeCellularRawIp,
} from "./modems.ts";
import {
	getModem,
	getModemIds,
	modemRegistrationToken,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import {
	backgroundModemBlock,
	withBackgroundModemLease,
	withJournaledModemMutation,
} from "./mutation-lease.ts";
import { registerModemConfigInverse } from "./mutation-rollback.ts";
import {
	type CarrierPolicy,
	selectSubscription,
	subscriptionEvidenceFromModem,
} from "./subscription-policy.ts";
import { decideInitialEps, resolveTransportQuirk } from "./transport-policy.ts";

const FORMAT = "cellular-preparation-v1";

export {
	type PreparationRecord,
	preparationKey,
} from "./cellular-preparation-state.ts";

import {
	type PreparationRecord,
	parsePreparationRecord,
	preparationKey,
} from "./cellular-preparation-state.ts";

async function readRecord(key: string): Promise<PreparationRecord | undefined> {
	return accessCellularAuthority(
		"cellular-preparation",
		key,
		parsePreparationRecord,
		async (value) => value,
		process.env.CERALIVE_CELLULAR_PREPARATION_STATE_DIR,
	);
}
async function writeRecord(record: PreparationRecord) {
	await accessCellularAuthority(
		"cellular-preparation",
		record.key,
		parsePreparationRecord,
		async (_value, write) => write(record),
		process.env.CERALIVE_CELLULAR_PREPARATION_STATE_DIR,
	);
}
export interface CellularPreparationDeps {
	readonly target: typeof readCellularControlTarget;
	readonly state: typeof readModemRegistrationState;
	readonly present: typeof cellularTargetPresent;
	readonly acquire: typeof acquireCellularControl;
	readonly raw: typeof readCellularRawIp;
	readonly writeRaw: typeof writeCellularRawIp;
	readonly setEps: typeof setCellularInitialEps;
	readonly reset: typeof resetCellularTarget;
	readonly read: typeof readRecord;
	readonly write: typeof writeRecord;
	readonly fields: typeof nmConnGetFields;
	readonly setFields: typeof nmConnSetFields;
	readonly intent: typeof readCarrierIntent;
	readonly provenance: typeof readApnProvenance;
	readonly journal: typeof withJournaledModemMutation;
	/** Never delays a Start and writes no journal entry. */
	readonly background: typeof withBackgroundModemLease;
	readonly now: () => number;
	readonly busy?: () => boolean;
	readonly autoConfigSupported: () => boolean;
}
export const defaultCellularPreparationDeps: CellularPreparationDeps = {
	target: readCellularControlTarget,
	state: readModemRegistrationState,
	present: cellularTargetPresent,
	acquire: acquireCellularControl,
	raw: readCellularRawIp,
	writeRaw: writeCellularRawIp,
	setEps: setCellularInitialEps,
	reset: resetCellularTarget,
	read: readRecord,
	write: writeRecord,
	fields: nmConnGetFields,
	setFields: nmConnSetFields,
	intent: readCarrierIntent,
	provenance: readApnProvenance,
	journal: withJournaledModemMutation,
	background: withBackgroundModemLease,
	now: Date.now,
	busy: () => getStreamLifecycleState() !== "idle",
	autoConfigSupported: resolveGsmAutoconfigSupport,
};
export type PreparationOutcome =
	| "ready"
	| "pending"
	| "preserved"
	| "waiting-usb"
	| "blocked";
/**
 * `as-is`: an earlier transaction gave this step up and nothing was sent now.
 * The journal held the modem for that failure and someone released it, so the
 * modem is dialled with the settings it has. Answering `blocked` again would
 * keep it from being dialled for good, with no way out on the page.
 */
type StepOutcome = PreparationOutcome | "as-is";
/**
 * Reads first, without holding up a Stream Start. A `yield` stands where the next
 * step writes: Starts are refused from there on and the durable journal entry is
 * armed, not before, since a read leaves nothing to restore.
 */
type PreparationPart<T extends StepOutcome = StepOutcome> = AsyncGenerator<
	void,
	T
>;
const ready = new Map<
	string,
	{
		target: CellularControlTarget;
		registration: symbol | undefined;
		identity: CarrierIntentIdentity;
		policy: string;
		/** The initial EPS settings could not be aligned: dialled as they are. */
		epsAsIs: boolean;
	}
>();
const profileKey = (identity: CarrierIntentIdentity) =>
	preparationKey("profile", identity.uuid, identity.deviceId, identity.simId);
const epoch = (target: CellularControlTarget) =>
	preparationKey(target.generation);
async function automatic(
	uuid: string,
	target: CellularControlTarget,
	deps: CellularPreparationDeps,
) {
	const values = await deps.fields(uuid, [
		"gsm.device-id",
		"gsm.sim-id",
		"gsm.auto-config",
		"gsm.apn",
		"connection.autoconnect",
		"connection.id",
	] as const);
	if (
		values?.length !== 6 ||
		values[0] !== target.deviceId ||
		values[1] !== target.simId ||
		!["yes", "no"].includes(values[4] ?? "")
	)
		return undefined;
	const identity = { uuid, deviceId: target.deviceId, simId: target.simId };
	const intent = await deps.intent(identity);
	return effectiveCarrierAutomatic(intent, values[2] === "yes", values[3])
		? { identity, values, intent }
		: undefined;
}
/** A carrier-table APN whose row no longer selects the SIM is nobody's to dial. */
const lostItsRow = (
	selected: NonNullable<Awaited<ReturnType<typeof automatic>>>,
	policy: CarrierPolicy | undefined,
) => policy === undefined && selected.intent?.appliedApn !== undefined;
/**
 * NetworkManager's own lookup still has to be turned on for the profile. A
 * pending intent can carry the provider database's APN for this SIM
 * (`apn-provenance.ts`): that APN is the choice, never a placeholder to hand
 * back to NetworkManager's own lookup.
 */
const needsGenericLookup = async (
	selected: NonNullable<Awaited<ReturnType<typeof automatic>>>,
	record: Extract<PreparationRecord, { kind: "profile" }>,
	policy: CarrierPolicy | undefined,
	deps: CellularPreparationDeps,
) =>
	!policy &&
	record.birth &&
	selected.intent?.phase === "pending" &&
	selected.values[2] !== "yes" &&
	resolveApnOrigin(
		selected.intent,
		await deps.provenance(selected.identity),
		false,
		selected.values[3] ?? "",
	)?.origin !== "provider-database";
/** Keep NM from submitting an early host call, including after process/USB return. */
async function* takeProfile(
	uuid: string,
	target: CellularControlTarget,
	current: () => Promise<boolean>,
	deps: CellularPreparationDeps,
	policy: CarrierPolicy | undefined,
): PreparationPart<"ready" | "preserved" | "blocked"> {
	const selected = await automatic(uuid, target, deps);
	if (!selected || !(await current())) return "preserved";
	const key = profileKey(selected.identity);
	let record = await deps.read(key);
	if (record && record.kind !== "profile")
		throw new Error("Unexpected preparation authority");
	if (!record) {
		const birth = selected.values[5] === `cellular-${uuid}`;
		if (selected.values[4] === "no" && !birth) return "preserved";
		record = {
			version: 1,
			kind: "profile",
			key,
			original: selected.values[4] as "yes" | "no",
			birth,
			originalAuto: selected.values[2] === "yes" ? "yes" : "no",
			originalApn: selected.values[3],
		};
		// Baseline is durable before demotion, including when the following write fails.
		await deps.write(record);
	}
	if (!(await current())) return "preserved";
	if (lostItsRow(selected, policy)) return "preserved";
	if (selected.values[4] !== "no") {
		yield;
		if (!(await deps.setFields(uuid, { "connection.autoconnect": "no" })))
			return "blocked";
	}
	const generic = await needsGenericLookup(selected, record, policy, deps);
	if (generic && !deps.autoConfigSupported()) return "preserved";
	const enableGeneric = generic && deps.autoConfigSupported();
	if (enableGeneric) {
		yield;
		if (
			!(await deps.setFields(uuid, {
				"gsm.auto-config": "yes",
				"gsm.apn": "",
			}))
		)
			return "blocked";
	}
	const verified = await automatic(uuid, target, deps);
	if (!(await current())) return "preserved";
	return verified &&
		verified.values[4] === "no" &&
		(!enableGeneric ||
			(verified.values[2] === "yes" && verified.values[3] === ""))
		? "ready"
		: "blocked";
}
/** A manual save releases the original NM flag; automatic ownership stays disarmed. */
export async function automaticProfileConnectionFlags(
	identity: CarrierIntentIdentity,
	automaticMode: boolean,
): Promise<Record<string, string>> {
	const record = await readRecord(profileKey(identity));
	if (!record) return {};
	if (record.kind !== "profile")
		throw new Error("Unexpected preparation authority");
	return {
		"connection.autoconnect": automaticMode
			? "no"
			: record.birth
				? "yes"
				: record.original,
	};
}

/** The last read without an answer, and the wait before the next one. */
const unanswered = new Map<
	string,
	{ readonly state: string; readonly at: number; readonly wait: number }
>();
/**
 * The next poll reads again, then ever later ones, every 15 minutes at most.
 * Another `state` starts afresh.
 */
function mayRead(key: string, state: string, now: number): boolean {
	const last = unanswered.get(key);
	const again = last?.state === state;
	if (again && now >= last.at && now - last.at < last.wait) return false;
	const wait = again ? Math.min(last.wait * 2, 900_000) : 20_000;
	unanswered.set(key, { state, at: now, wait });
	return true;
}

async function* prepareUnit(
	target: CellularControlTarget,
	deps: CellularPreparationDeps,
	lease: ModemJournalLease,
): PreparationPart {
	const quirk = resolveTransportQuirk(target.identity);
	if (quirk?.owner !== "network-manager") return "preserved";
	if (!quirk.qmapReadback) return "ready";
	if (!/^\d{14,16}$/.test(target.equipment)) return "blocked";
	const key = preparationKey("qmap", target.equipment);
	let record = await deps.read(key);
	if (record && record.kind !== "qmap")
		throw new Error("Unexpected preparation authority");
	// A modem that came back since is read again: the write may have held and only
	// its reset failed. The failed write itself is not repeated.
	const givenUp = record?.phase === "blocked";
	if (givenUp && record?.epoch === epoch(target)) return "as-is";
	if (record?.phase === "verified" && record.epoch === epoch(target))
		return "ready";
	if (record?.phase === "awaiting-usb" && record.epoch === epoch(target)) {
		if (deps.now() >= record.started && deps.now() - record.started < 75_000)
			return "waiting-usb";
		yield;
		await deps.write({ ...record, phase: "blocked" });
		return "blocked";
	}
	// Reading ends a connection the modem has or is making: no stream runs or
	// starts. Asked right here, since the roster is as old as the last poll.
	const state = await deps.state(target.id);
	if (
		state === undefined ||
		((state === "connected" || state === "connecting") &&
			(deps.busy?.() || !lease.tryUpgrade()))
	)
		return "pending";
	// A read takes the modem off ModemManager, and the other modems are not looked
	// after while it waits for a silent port. A USB return or an IMSI that became
	// readable starts afresh.
	const unitState = `${target.generation} ${target.subscriber}`;
	if (!mayRead(key, unitState, deps.now())) return "pending";
	const control = await deps.acquire(target);
	try {
		if (deps.busy?.()) return "pending";
		const value = await control.readAutoConnect();
		if (value === undefined) return "blocked";
		unanswered.delete(key);
		if (!record) {
			record = {
				version: 1,
				kind: "qmap",
				key,
				original: value,
				phase: "baseline",
				epoch: epoch(target),
				started: deps.now(),
			};
			await deps.write(record);
		}
		if (value === 0) {
			await deps.write({ ...record, phase: "verified", epoch: epoch(target) });
			return "pending";
		}
		if (givenUp) {
			await deps.write({ ...record, epoch: epoch(target) });
			return "as-is";
		}
		yield;
		if (record.phase === "awaiting-usb") {
			await deps.write({ ...record, phase: "blocked" });
			return "blocked";
		}
		if (deps.busy?.()) return "pending";
		await deps.write({
			...record,
			phase: "awaiting-usb",
			epoch: epoch(target),
			started: deps.now(),
		});
		if (deps.busy?.()) {
			await deps.write({ ...record, phase: "baseline" });
			return "pending";
		}
		if (!(await control.disableAutoConnect())) {
			await deps.write({ ...record, phase: "blocked" });
			return "blocked";
		}
		if (deps.busy?.()) {
			// No reset was submitted: retain the baseline for the next idle poll.
			await deps.write({ ...record, phase: "baseline" });
			return "pending";
		}
		try {
			await control.reset();
		} catch {
			if (await deps.present(target)) {
				// Given up here and now: waiting out a return would hold it twice.
				await deps.write({ ...record, phase: "blocked", epoch: epoch(target) });
				throw new Error("Transport reset did not retire its generation");
			}
		}
		return "waiting-usb";
	} finally {
		await control.close();
	}
}
async function* prepareEps(
	target: CellularControlTarget,
	policy: CarrierPolicy | undefined,
	deps: CellularPreparationDeps,
): PreparationPart {
	if (!resolveTransportQuirk(target.identity)?.qmapReadback || !policy)
		return "ready";
	if (!target.initialEps) return "blocked";
	const desired = { apn: policy.apn, family: policy.requestFamily };
	const key = preparationKey("eps", target.equipment, target.simId);
	let record = await deps.read(key);
	if (record && record.kind !== "eps")
		throw new Error("Unexpected preparation authority");
	const givenUp = record?.phase === "blocked";
	if (record?.phase === "awaiting-usb" && record.epoch === epoch(target)) {
		if (deps.now() >= record.started && deps.now() - record.started < 75_000)
			return "waiting-usb";
		yield;
		await deps.write({ ...record, phase: "blocked" });
		return "blocked";
	}
	const decision = decideInitialEps(
		target.initialEps,
		desired,
		// The module holds one setting for all its SIMs: a verified one was replaced
		// for another SIM. Older builds left `attempted` set when they verified it.
		record?.phase !== "verified" && (record?.attempted ?? false),
		true,
	);
	if (!record) {
		record = {
			version: 1,
			kind: "eps",
			key,
			original: target.initialEps,
			desired,
			attempted: false,
			phase: "baseline",
			epoch: epoch(target),
			started: deps.now(),
		};
		await deps.write(record);
	}
	if (decision === "aligned") {
		if (
			record.phase !== "verified" ||
			record.desired.apn !== desired.apn ||
			record.desired.family !== desired.family
		)
			await deps.write({
				...record,
				desired,
				attempted: false,
				phase: "verified",
			});
		return "ready";
	}
	if (givenUp) return "as-is";
	yield;
	if (decision === "blocked") {
		await deps.write({ ...record, phase: "blocked" });
		return "blocked";
	}
	if (deps.busy?.()) return "pending";
	// Consume the pair's attempt BEFORE the setter, even if it rejects.
	const attempt: typeof record = {
		...record,
		desired,
		attempted: true,
		phase: "awaiting-usb",
		epoch: epoch(target),
		started: deps.now(),
	};
	await deps.write(attempt);
	if (deps.busy?.()) {
		await deps.write({ ...record, phase: "baseline", attempted: false });
		return "pending";
	}
	const set = await deps.setEps(target, desired);
	if (set === false) {
		await deps.write({ ...attempt, phase: "blocked" });
		return "blocked";
	}
	if (!set || deps.busy?.()) {
		// Not sent, or a stream interrupted preparation: no failed firmware attempt.
		await deps.write({ ...record, phase: "baseline", attempted: false });
		return "pending";
	}
	const reset = await deps.reset(target);
	// A modem that left is restarting, answered or not: its return is read back.
	if (reset || !(await deps.present(target))) return "waiting-usb";
	if (reset === undefined) {
		// Not sent: the next poll reads whether the setting held without it.
		await deps.write({ ...record, phase: "baseline", attempted: false });
		return "pending";
	}
	await deps.write({ ...attempt, phase: "blocked" });
	return "blocked";
}
/** Raw-IP is set on the host's own interface; its baseline is durable first. */
async function prepareRawIp(
	target: CellularControlTarget,
	deps: CellularPreparationDeps,
): Promise<boolean> {
	const raw = await deps.raw(target);
	if (raw === undefined) return false;
	const key = preparationKey("raw", target.equipment, target.generation);
	const record = await deps.read(key);
	if (record && record.kind !== "raw")
		throw new Error("Unexpected raw-IP authority");
	const baseline = record ?? {
		version: 1 as const,
		kind: "raw" as const,
		key,
		original: raw,
		epoch: epoch(target),
		phase: "baseline" as const,
	};
	if (!record) await deps.write(baseline);
	if (raw !== "Y" && !(await deps.writeRaw(target, "Y"))) return false;
	if (baseline.phase !== "verified")
		await deps.write({ ...baseline, phase: "verified" });
	return true;
}
async function* prepareTransport(
	target: CellularControlTarget,
	policy: CarrierPolicy | undefined,
	current: () => Promise<boolean>,
	deps: CellularPreparationDeps,
	lease: ModemJournalLease,
): PreparationPart {
	const unit = yield* prepareUnit(target, deps, lease);
	// Inhibition deliberately removes the MM object. Release and let its fresh
	// subscription/transport projection reappear before any initial-EPS request.
	if (unit !== "ready" && unit !== "as-is") return unit;
	if (!(await current()) || !(await deps.present(target))) return "pending";
	const eps = yield* prepareEps(target, policy, deps);
	if (eps !== "ready" && eps !== "as-is") return eps;
	if (
		resolveTransportQuirk(target.identity)?.rawIpBeforeCall &&
		!(await prepareRawIp(target, deps))
	)
		return "pending";
	if (!(await current()) || !(await deps.present(target))) return "pending";
	return eps;
}
export async function prepareCellularActivation(
	uuid: string,
	target: CellularControlTarget,
	policy: CarrierPolicy | undefined,
	current: () => Promise<boolean>,
	deps: CellularPreparationDeps = defaultCellularPreparationDeps,
): Promise<PreparationOutcome> {
	const quirk = resolveTransportQuirk(target.identity);
	if (quirk?.owner !== "network-manager" || policy?.qualified === false) {
		ready.delete(uuid);
		return "preserved";
	}
	const cached = ready.get(uuid);
	if (
		cached &&
		// The number the grant is read back with; ModemManager may give a new one.
		cached.target.id === target.id &&
		cached.target.key === target.key &&
		cached.registration === modemRegistrationToken(target.id) &&
		cached.policy === (policy?.key ?? "unknown") &&
		cached.target.subscriber === target.subscriber &&
		JSON.stringify(cached.target.identity) ===
			JSON.stringify(target.identity) &&
		cached.target.generation === target.generation &&
		cached.target.ifindex === target.ifindex &&
		cached.target.simId === target.simId &&
		cached.target.deviceId === target.deviceId &&
		(await current()) &&
		(await deps.present(target)) &&
		(await automatic(uuid, target, deps)) &&
		(!quirk.qmapReadback ||
			!policy ||
			cached.epsAsIs ||
			decideInitialEps(
				target.initialEps,
				{ apn: policy.apn, family: policy.requestFamily },
				true,
				true,
			) === "aligned") &&
		(!resolveTransportQuirk(target.identity)?.rawIpBeforeCall ||
			(await deps.raw(target)) === "Y")
	)
		return "ready";
	ready.delete(uuid);

	if (
		!(await automatic(uuid, target, deps)) ||
		!(await current()) ||
		!(await deps.present(target))
	)
		return "pending";
	const transact = async <T extends StepOutcome>(
		steps: (lease: ModemJournalLease) => PreparationPart<T | "pending">,
	): Promise<T | "pending"> => {
		const result = await deps.background(
			target.key,
			async (lease): Promise<T | "pending"> => {
				const part = steps(lease);
				try {
					if (!(await current()) || !(await deps.present(target)))
						return "pending";
					const { done, value } = await part.next();
					// Nothing was written, so nothing is held: a later poll reads again.
					if (done) return value === "blocked" ? "pending" : value;
					// A stream may have started since.
					if (deps.busy?.()) return "pending";
					const written = await deps.journal<T | "pending">(
						target.key,
						"modem-config",
						{
							format: FORMAT,
							uuid,
							deviceId: target.deviceId,
							simId: target.simId,
							equipmentKey: preparationKey("unit", target.equipment),
							epoch: epoch(target),
						},
						async (mutation) => {
							await mutation.markExecuting();
							let step = await part.next();
							while (!step.done) step = await part.next();
							return { confirmed: step.value !== "blocked", value: step.value };
						},
						lease,
					);
					return written.ok ? written.value : "pending";
				} finally {
					// A write that was not admitted leaves the part at its `yield`, with the
					// modem still off ModemManager: handed back before the lease is released.
					await part.return("pending");
				}
			},
		);
		return result.ok ? result.value : "pending";
	};
	const profile = await transact(() =>
		takeProfile(uuid, target, current, deps, policy),
	);
	if (profile !== "ready") return profile;
	const transport = await transact((lease) =>
		prepareTransport(target, policy, current, deps, lease),
	);
	if (transport !== "ready" && transport !== "as-is") return transport;
	ready.set(uuid, {
		target,
		registration: modemRegistrationToken(target.id),
		identity: { uuid, deviceId: target.deviceId, simId: target.simId },
		policy: policy?.key ?? "unknown",
		epsAsIs: transport === "as-is",
	});
	return "ready";
}
/**
 * What an earlier preparation left in this unit, for this SIM and profile, or
 * undefined when something still has to be read back or written.
 */
async function preparedEarlier(
	uuid: string,
	target: CellularControlTarget,
	policy: CarrierPolicy | undefined,
	deps: CellularPreparationDeps,
): Promise<{ readonly epsAsIs: boolean } | undefined> {
	const selected = await automatic(uuid, target, deps);
	if (selected?.values[4] !== "no" || lostItsRow(selected, policy))
		return undefined;
	const profile = await deps.read(profileKey(selected.identity));
	if (
		profile?.kind !== "profile" ||
		(await needsGenericLookup(selected, profile, policy, deps))
	)
		return undefined;
	if (!resolveTransportQuirk(target.identity)?.qmapReadback)
		return { epsAsIs: false };
	const unit = await deps.read(preparationKey("qmap", target.equipment));
	if (
		unit?.kind !== "qmap" ||
		(unit.phase !== "verified" && unit.phase !== "blocked")
	)
		return undefined;
	if (!policy) return { epsAsIs: false };
	if (
		decideInitialEps(
			target.initialEps,
			{ apn: policy.apn, family: policy.requestFamily },
			true,
			true,
		) === "aligned"
	)
		return { epsAsIs: false };
	const eps = await deps.read(
		preparationKey("eps", target.equipment, target.simId),
	);
	return eps?.kind === "eps" && eps.phase === "blocked"
		? { epsAsIs: true }
		: undefined;
}
const isConnected = (id: number) =>
	getModem(id)?.status?.connection === "connected";
/**
 * Preparation while a stream runs, for a modem without a connection: it came
 * back over USB, or was found only after the Start. NetworkManager is disarmed
 * for its profile and the grant ended with the last USB generation, so without
 * a new one nobody dials it until the stream ends. The grant of a connected
 * modem ended if our service restarted: without a new one nobody reconnects it
 * when its session dies. The unit keeps its settings across a USB return: one
 * that completed preparation is dialled with them. Nothing is sent to the
 * module and nothing reset; anything still to be read back or written waits for
 * the end of the stream.
 */
async function grantEarlierPreparation(
	uuid: string,
	target: CellularControlTarget,
	policy: CarrierPolicy | undefined,
	current: () => Promise<boolean>,
	deps: CellularPreparationDeps = defaultCellularPreparationDeps,
): Promise<void> {
	const quirk = resolveTransportQuirk(target.identity);
	if (quirk?.owner !== "network-manager") return;
	const earlier = await preparedEarlier(uuid, target, policy, deps);
	if (!earlier) return;
	if (quirk.rawIpBeforeCall && (await deps.raw(target)) !== "Y") {
		// Setting it takes the link down.
		if (isConnected(target.id)) return;
		const written = await deps.background(target.key, () =>
			prepareRawIp(target, deps),
		);
		if (!written.ok || !written.value) return;
	}
	if (
		!(await current()) ||
		!(await deps.present(target)) ||
		backgroundModemBlock(target.key)
	)
		return;
	ready.set(uuid, {
		target,
		registration: modemRegistrationToken(target.id),
		identity: { uuid, deviceId: target.deviceId, simId: target.simId },
		policy: policy?.key ?? "unknown",
		epsAsIs: earlier.epsAsIs,
	});
}
/** Never reuse a grant across registrations, even at the same MM number. */
function currentGrant(uuid: string, id: number, key: string) {
	const grant = ready.get(uuid);
	if (!grant) return undefined;
	if (
		grant.target.id === id &&
		grant.target.key === key &&
		grant.registration === modemRegistrationToken(id) &&
		!backgroundModemBlock(key)
	)
		return grant;
	ready.delete(uuid);
	unanswered.delete(uuid);
	return undefined;
}

export async function automaticActivationReady(uuid: string): Promise<boolean> {
	const grant = ready.get(uuid);
	if (!grant || !currentGrant(uuid, grant.target.id, grant.target.key))
		return false;
	if (!(await cellularTargetPresent(grant.target))) {
		if (ready.get(uuid) === grant) ready.delete(uuid);
		return false;
	}
	const fresh = await readCellularControlTarget(
		grant.target.id,
		grant.target.key,
	);
	if (
		!fresh ||
		fresh.generation !== grant.target.generation ||
		fresh.ifindex !== grant.target.ifindex ||
		fresh.simId !== grant.target.simId ||
		fresh.deviceId !== grant.target.deviceId ||
		fresh.subscriber !== grant.target.subscriber
	) {
		if (fresh && ready.get(uuid) === grant) ready.delete(uuid);
		return false;
	}
	if (
		resolveTransportQuirk(fresh.identity)?.rawIpBeforeCall &&
		(await readCellularRawIp(fresh)) !== "Y"
	)
		return false;
	const selection = subscriptionForTarget(fresh);
	if (
		selection.state === "not-qualified" ||
		(selection.state === "recognized" ? selection.policy.key : "unknown") !==
			grant.policy
	)
		return false;
	if (
		selection.state === "recognized" &&
		!grant.epsAsIs &&
		resolveTransportQuirk(fresh.identity)?.qmapReadback &&
		decideInitialEps(
			fresh.initialEps,
			{ apn: selection.policy.apn, family: selection.policy.requestFamily },
			true,
			true,
		) !== "aligned"
	)
		return false;
	const config = getModem(grant.target.id)?.config;
	if (
		config?.conn !== uuid ||
		!config.autoconfig ||
		modemStableKeyForId(grant.target.id) !== grant.target.key
	)
		return false;
	const selected = await automatic(
		uuid,
		grant.target,
		defaultCellularPreparationDeps,
	);
	return (
		!!selected &&
		selected.values[4] === "no" &&
		currentGrant(uuid, fresh.id, fresh.key) === grant
	);
}
function subscriptionForTarget(target: CellularControlTarget) {
	return selectSubscription(subscriptionEvidenceFromModem(target.sim));
}

export async function runCellularPreparation(
	streaming: () => boolean = () => getStreamLifecycleState() !== "idle",
	skip: readonly number[] = [],
	phase: "before-dials" | "after-dials" | "all" = "all",
): Promise<void> {
	for (const id of getModemIds()) {
		if (skip.includes(id)) continue;
		// Preparation can reset a module. A connected one may carry the stream, so
		// it waits until no stream runs; a new stream is not delayed. Until then it
		// is only looked at for a missing or incomplete grant, after the dials.
		const live = streaming();
		const config = getModem(id)?.config,
			key = modemStableKeyForId(id);
		if (!config?.conn || !config.autoconfig || !key) continue;
		const connected = live && isConnected(id);
		if (phase === "before-dials" && connected) continue;
		if (phase === "after-dials" && !connected) continue;
		const registration = modemRegistrationToken(id);
		if (backgroundModemBlock(key)) {
			ready.delete(config.conn);
			continue;
		}
		if (connected) {
			const grant = currentGrant(config.conn, id, key);
			// A SIM can report its subscriber number later than its card ID.
			if (grant?.target.subscriber) continue;
			if (
				!mayRead(config.conn, String(id), defaultCellularPreparationDeps.now())
			)
				continue;
		}
		try {
			const target = await readCellularControlTarget(id, key);
			if (!target) continue;
			const selection = subscriptionForTarget(target);
			if (selection.state === "not-qualified") continue;
			const policy =
				selection.state === "recognized" ? selection.policy : undefined;
			const prepare = live
				? grantEarlierPreparation
				: prepareCellularActivation;
			await prepare(config.conn, target, policy, async () => {
				if (
					getModem(id)?.config !== config ||
					modemStableKeyForId(id) !== key ||
					modemRegistrationToken(id) !== registration
				)
					return false;
				const fresh = await readCellularControlTarget(id, key);
				return (
					fresh?.generation === target.generation &&
					fresh.ifindex === target.ifindex &&
					modemRegistrationToken(id) === registration &&
					fresh.simId === target.simId &&
					fresh.deviceId === target.deviceId &&
					fresh.subscriber === target.subscriber &&
					JSON.stringify(subscriptionForTarget(fresh)) ===
						JSON.stringify(selection)
				);
			});
		} catch {
			logger.warn("cellular transport preparation deferred", {
				module: "modems",
			});
		}
	}
}
// Interrupted firmware effects remain blocked. Private per-unit/pair records
// retain the original baseline and spent attempt for explicit recovery.
registerModemConfigInverse(FORMAT, { rollback: async () => "failed" });
