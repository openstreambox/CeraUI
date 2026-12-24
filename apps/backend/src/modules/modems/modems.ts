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
  ModemManager / NetworkManager based modem management
*/

import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	createDbusTransport,
	type DbusTransport,
	type DbusTransportOptions,
} from "@ceralive/modem-control/transport";
import {
	decideModemReactivation,
	diffModemConnectionFields,
	type ModemConnectionHold,
	networkTypeChangeRestartsModem,
	normalizeModemConnectionFields,
} from "@ceraui/rpc/schemas";
import type WebSocket from "ws";
import { logger } from "../../helpers/logger.ts";
import {
	argMatch,
	ID_RE,
	RunAbortError,
	RunTimeoutError,
	run,
} from "../../helpers/run.ts";
import { extractMessage } from "../../helpers/types.ts";
import {
	exchangeUsbSerial,
	identifyUsbSerial,
	type UsbSerialIdentity,
	usbGeneration,
} from "../../helpers/usb-serial.ts";
import {
	type ConnectionUUID,
	nmConnGetFields,
	nmConnSetFields,
	nmDisconnect,
} from "../network/network-manager.ts";
import {
	readApnProvenance,
	resolveApnOrigin,
	writeApnProvenance,
} from "./apn-provenance.ts";
import {
	newCarrierIntent,
	newPendingCarrierIntent,
	readCarrierIntent,
	writeCarrierIntent,
} from "./automatic-carrier-intent.ts";
import {
	parseDellCarrierConfigs,
	pdcId,
	qmiActivationRequested,
} from "./carrier-config-protocol.ts";
import { selectCarrierProfile } from "./carrier-profile-scope.ts";
import { automaticProfileConnectionFlags } from "./cellular-preparation.ts";
import { requestDataPathCheck } from "./data-path-check.ts";
import { readFiveGPreference } from "./five-g-preference.ts";
import {
	ATTACH_DEADLINE_MS,
	ATTACH_STEP_MS,
	type AttachApnDeps,
	type AttachApnResult,
	type AttachPlan,
	type AttachSetResult,
	attachRestartStillIdle,
	FM350_MODEL,
	prepareAttachApn,
	RESTART_STEPS,
	releaseAttachHold,
	repairAttachApn,
} from "./fm350-attach-apn.ts";
import { fm350InternalCallEnabled } from "./fm350-internal-call-gate.ts";
import { resolveGsmAutoconfigSupport } from "./gsm-autoconfig.ts";
import { getGsmConnections, resetGsmConnections } from "./gsm-connections.ts";
import { reconcileDuplicateGsmProfiles } from "./gsm-duplicate-reconcile.ts";
import { setGsmOperatorName } from "./gsm-operators-cache.ts";
import {
	type ModemInfo,
	mmcliBinary,
	mmcliParseSep,
	mmGetModem,
	mmList,
	mmReadModem,
	mmReadModemFields,
	mmSetNetworkTypes,
	type NetworkType,
} from "./mmcli.ts";
import { noteModeSetInModemSettings } from "./mode-choice-saved.ts";
import { modemNetworkScan } from "./modem-network-scan.ts";
import {
	sanitizeModemConfigForNetworkManager,
	writeLookupOverPassword,
} from "./modem-nm-config.ts";
import {
	noteModemDial,
	noteModemDialConnected,
	oweModemDial,
} from "./modem-ready-activation.ts";
import {
	isModemPairAtStableKey,
	type ModemIdentityRead,
	modemIdOfPairAtStableKey,
	modemReadConfirmsModem,
	type ReadyModemSim,
	readReadyModemSim,
} from "./modem-registration.ts";
import { broadcastModems } from "./modem-status.ts";
import {
	getModem,
	type Modem,
	type ModemConfig,
	modemDeviceIdForId,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import { tryClaimNetworkModeWrite } from "./network-mode-slot.ts";
import { expectNetworkTypeAfterRestart } from "./network-type-restart-check.ts";
import {
	dialModemProfile,
	type ProfileActivation,
	readProfileActivationWithin,
	watchModemProfile,
} from "./save-dial.ts";
import type { RequestedFamily } from "./subscription-policy.ts";
import type { InitialEpsSettings } from "./transport-policy.ts";
import {
	type InternalContext,
	type InternalGrant,
	type InternalRegistration,
	internalContextCommand,
	type ModemTransportIdentity,
	parseInternalContext,
	parseInternalContextActive,
	parseInternalContextDns,
	parseInternalGrant,
	parseInternalIpv4Grant,
	parseInternalRegistration,
	parseQcfgUsbSpeed,
	parseQmapAutoConnect,
	resolveTransportQuirk,
} from "./transport-policy.ts";
import {
	claimUsbRestart,
	resolveUsbRestartTarget,
	type UsbRestartAdmission,
	type UsbRestartClaim,
	type UsbRestartTarget,
	usbDeviceReadable,
} from "./usb-modem-restart.ts";

type ModemConfigMessage = {
	config: {
		device: number;
		roaming?: boolean;
		autoconfig?: boolean;
		apn?: unknown;
		username?: unknown;
		password?: unknown;
		network?: unknown;
		network_type?: unknown;
	};
};

export { mmList as listManagedModemIndices };

/** Live modem properties, including the firmware's carrier configuration. */
export async function readManagedModemProperties(index: number) {
	return mmcliParseSep(
		await run(mmcliBinary, ["-K", "-m", String(index)], {
			timeout: 2000,
			maxBuffer: 65536,
		}),
	);
}

type DellCarrierPort = {
	port: string;
	device: string;
	generation: string;
	mbim: boolean;
};

async function dellCarrierArgs(target: DellCarrierPort): Promise<string[]> {
	const sysfs = await realpath(`/sys/class/usbmisc/${target.port}/device`);
	if (
		!sysfs.startsWith(`${target.device}/`) ||
		(await usbGeneration(target.device)) !== target.generation
	)
		throw new Error("Carrier configuration port changed");
	return [
		"-d",
		`/dev/${target.port}`,
		"-p",
		...(target.mbim ? ["--device-open-mbim"] : []),
	];
}

export async function listDellCarrierConfigs(target: DellCarrierPort) {
	const args = await dellCarrierArgs(target);
	return parseDellCarrierConfigs(
		await run("qmicli", [...args, "--pdc-list-configs=software"], {
			timeout: 10_000,
			maxBuffer: 65536,
		}),
	);
}

export async function requestDellCarrierConfig(
	target: DellCarrierPort,
	id: string,
	onReset: () => void,
): Promise<boolean> {
	if (!pdcId.test(id)) return false;
	const args = await dellCarrierArgs(target);
	onReset();
	try {
		const stdout = await run(
			"qmicli",
			[...args, `--pdc-activate-config=software,${id}`],
			{ timeout: 10_000, maxBuffer: 65536 },
		);
		return qmiActivationRequested({ stdout });
	} catch (error) {
		return (
			typeof error === "object" &&
			error !== null &&
			qmiActivationRequested(error)
		);
	}
}

type ModemScanMessage = {
	scan: {
		device: string;
	};
};

export type ModemsMessage = {
	modems: ModemConfigMessage | ModemScanMessage;
};

/** The carrier table's APN for the SIM a modem holds right now. */
export type CarrierApn = { readonly apn: string; readonly simId: string };

async function readCarrierApn(device: number): Promise<CarrierApn | undefined> {
	const sim = await readReadyModemSim(device);
	if (sim === undefined || sim === "unreadable") return undefined;
	const choice = selectCarrierProfile(sim);
	if (choice === undefined) return undefined;
	return {
		apn: choice.policy.apn,
		simId: sim.simInfo["sim.properties.iccid"],
	};
}

async function updateModemConnection(
	connectionUuid: ConnectionUUID,
	config: ModemConfig,
	carrier?: CarrierApn,
	/**
	 * Awaited right before the profile write is dispatched, after everything
	 * this write reads and records first. Not called when nothing is written.
	 */
	beforeWrite?: () => Promise<void>,
) {
	// The profile write already runs under the caller's lifecycle lease/journal.
	const connections = await getGsmConnections();
	if (!connections) return false;
	const selected = connections.byUuid[connectionUuid];
	if (!selected) return false;
	const identity =
		selected?.deviceId && selected.simId
			? {
					uuid: connectionUuid,
					deviceId: selected.deviceId,
					simId: selected.simId,
				}
			: undefined;
	const before = identity ? await readCarrierIntent(identity) : undefined;
	const provenance =
		identity && before ? await readApnProvenance(identity) : undefined;
	// Automatic APN on a profile whose APN the provider database chose keeps
	// that choice: NetworkManager's own lookup is what the APN was written to
	// avoid, so a save of roaming or the network leaves it in place.
	const databaseApn =
		identity && config.autoconfig && before?.pendingApn
			? resolveApnOrigin(before, provenance, false, selected.apn)
			: undefined;
	if (
		identity &&
		before?.pendingApn &&
		selected.apnOrigin?.origin === "provider-database" &&
		databaseApn?.origin === "provider-database"
	) {
		const {
			"gsm.apn": _apn,
			"gsm.username": _username,
			"gsm.password": _password,
			"gsm.password-flags": _passwordFlags,
			...fields
		} = sanitizeModemConfigForNetworkManager(config);
		Object.assign(config, {
			apn: before.pendingApn,
			username: selected.username,
			password: selected.password,
			apn_hint: {
				source: "provider-database",
				homeNetwork: databaseApn.network,
				apn: before.pendingApn,
				username: selected.username,
				password: selected.password,
			},
		} satisfies Partial<ModemConfig>);
		const keptFields = {
			...fields,
			"gsm.auto-config": "no",
			...(await automaticProfileConnectionFlags(identity, true)),
		};
		await beforeWrite?.();
		const kept = await nmConnSetFields(connectionUuid, keptFields);
		if (kept) resetGsmConnections();
		return kept;
	}
	// Automatic APN on a SIM the carrier table knows: CeraUI applies the row's
	// APN itself, exactly as the carrier takeover would on its next pass
	// (`automatic-carrier-profile.ts`), so the reconnect this save may cause
	// never dials NetworkManager's own lookup (`vzwims` on Verizon). When the
	// SIM can't be read for this save, an APN the table already applied to this
	// profile stays: a roaming toggle must not hand the profile to the lookup.
	const tableApn =
		carrier?.simId === identity?.simId
			? carrier?.apn
			: carrier === undefined &&
					before?.mode === "automatic" &&
					before.phase === "applied" &&
					before.appliedApn !== undefined &&
					before.appliedApn === selected.apn
				? before.appliedApn
				: undefined;
	if (
		identity &&
		config.autoconfig &&
		tableApn !== undefined &&
		resolveGsmAutoconfigSupport()
	) {
		const nmConfig = {
			...sanitizeModemConfigForNetworkManager({
				...config,
				autoconfig: false,
				apn: tableApn,
				username: "",
				password: "",
			}),
			...(await automaticProfileConnectionFlags(identity, true)),
		};
		await writeCarrierIntent(
			identity,
			newCarrierIntent(identity, "automatic", tableApn),
		);
		// A write whose reply was lost may still have committed: then the
		// applied intent is the one that describes the profile, and putting the
		// old one back would make it read as a manual profile. It counts as
		// committed only when NetworkManager holds every field this save wrote.
		const committed = async () => {
			// Secrets and their flags read back in another form; not compared.
			const names = Object.keys(nmConfig).filter(
				(name) => !name.startsWith("gsm.password"),
			);
			const now = await nmConnGetFields(connectionUuid, names).catch(
				() => undefined,
			);
			return (
				now !== undefined &&
				now.length === names.length &&
				names.every(
					(name, i) =>
						(now[i] ?? "") ===
						String((nmConfig as Record<string, unknown>)[name]),
				)
			);
		};
		try {
			await beforeWrite?.();
			const written = await nmConnSetFields(connectionUuid, nmConfig);
			if (!written) {
				// Committed after all: the save did what it was asked.
				if (!(await committed())) {
					await writeCarrierIntent(identity, before);
					return false;
				}
			}
			Object.assign(config, { apn: tableApn, username: "", password: "" });
			delete config.apn_hint;
			if (provenance)
				await writeApnProvenance(identity, undefined).catch(() =>
					logger.warn("APN provenance could not be removed", {
						module: "modems",
					}),
				);
			resetGsmConnections();
			return true;
		} catch (error) {
			if (!(await committed())) await writeCarrierIntent(identity, before);
			throw error;
		}
	}
	const nmConfig = {
		...sanitizeModemConfigForNetworkManager(config),
		...(identity
			? await automaticProfileConnectionFlags(identity, config.autoconfig)
			: {}),
	};
	// The settings that come back when either write over a password fails.
	const entered =
		config.autoconfig && selected.password
			? {
					...sanitizeModemConfigForNetworkManager({
						...selected,
						autoconfig: false,
					}),
					...(identity
						? await automaticProfileConnectionFlags(
								identity,
								selected.autoconfig === true,
							)
						: {}),
				}
			: undefined;
	const undo = async () => {
		if (entered) {
			await nmConnSetFields(connectionUuid, entered);
			resetGsmConnections();
		}
		if (identity) await writeCarrierIntent(identity, before);
	};
	if (identity)
		await writeCarrierIntent(
			identity,
			config.autoconfig
				? newPendingCarrierIntent(identity, "")
				: newCarrierIntent(identity, "manual"),
		);
	try {
		if (!entered) await beforeWrite?.();
		const written = entered
			? await writeLookupOverPassword(
					connectionUuid,
					nmConfig,
					nmConnSetFields,
					beforeWrite,
				)
			: await nmConnSetFields(connectionUuid, nmConfig);
		if (!written) await undo();
		// The new intent no longer carries the recorded APN, so neither may its
		// provenance; a record left by a failed removal no longer matches it.
		if (written && identity && provenance)
			await writeApnProvenance(identity, undefined).catch(() =>
				logger.warn("APN provenance could not be removed", {
					module: "modems",
				}),
			);
		// The cached index carries each profile's origin, which this write
		// changed; a template read from it must not still say "database".
		if (written) resetGsmConnections();
		return written;
	} catch (error) {
		await undo();
		throw error;
	}
}

/**
 * Make the operator's answer true on EVERY profile bound to this modem's SIM.
 *
 * Writing only the selected profile leaves the operator's choice hostage to
 * NetworkManager's own activation logic. `gsm.home-only` is the case that makes
 * this a safety defect rather than a tidiness one: it becomes the bearer's
 * allow-roaming flag at `Simple.Connect`, so a duplicate still carrying `no`
 * registers a roaming session for an operator who disabled roaming — silently,
 * with the UI still reporting the value the written profile holds.
 *
 * The identity is read from the profile itself (`byUuid`), never from `Modem`:
 * `gsm.device-id`/`gsm.sim-id` are what NetworkManager matches on, so they are
 * the only keys that name the same set of profiles NM would choose among.
 */
async function enforceModemConfigAcrossProfiles(
	connectionUuid: ConnectionUUID,
	config: ModemConfig,
): Promise<number> {
	const profiles = (await getGsmConnections())?.byUuid ?? {};
	const { deviceId, simId } = profiles[connectionUuid] ?? {};
	if (!deviceId || !simId) return 0;

	const result = await reconcileDuplicateGsmProfiles(
		deviceId,
		simId,
		connectionUuid,
		sanitizeModemConfigForNetworkManager({ ...config }),
	);
	// A duplicate's own record is about an earlier save: these settings would
	// read as that choice, and the duplicate would count as saved too.
	const recorded = Object.values(profiles).filter(
		(profile) =>
			profile.recorded &&
			profile.uuid !== connectionUuid &&
			profile.deviceId === deviceId &&
			profile.simId === simId,
	);
	for (const duplicate of recorded)
		await writeCarrierIntent(duplicate, undefined);
	if (result.pruned > 0 || recorded.length > 0) resetGsmConnections();
	return result.duplicates;
}

/**
 * Is NetworkManager holding this profile right now?
 *
 * `nmcli --get-values GENERAL.STATE connection show <uuid>` prints the state for
 * a profile NM has attached to a device and NOTHING AT ALL for a detached one —
 * measured on the board: `activated` for the live ethernet profile, EMPTY output
 * for the idle gsm one. So a non-empty answer is positive evidence NM has the
 * profile in hand (including `activating`, where a bearer is being built from
 * the values we are about to replace), and an empty answer is positive evidence
 * it does not. A failed read proves neither, so it stays `unknown` and is
 * treated as held — see `decideModemReactivation`.
 */
async function readModemConnectionHold(
	connectionUuid: ConnectionUUID,
): Promise<ModemConnectionHold> {
	const fields = await nmConnGetFields(connectionUuid, [
		"GENERAL.STATE",
	] as const);
	if (!fields) return "unknown";
	return (fields[0] ?? "").trim() === "" ? "idle" : "held";
}

/** Injected so the reactivation DECISION is provable without an nmcli on the host. */
export type ModemApplyDeps = {
	readonly writeConnection: (
		connectionUuid: ConnectionUUID,
		config: ModemConfig,
		carrier?: CarrierApn,
		beforeWrite?: () => Promise<void>,
	) => Promise<boolean>;
	readonly readConnectionHold: (
		connectionUuid: ConnectionUUID,
	) => Promise<ModemConnectionHold>;
	readonly enforceAcrossProfiles: (
		connectionUuid: ConnectionUUID,
		config: ModemConfig,
	) => Promise<number>;
	readonly disconnect: (connectionUuid: ConnectionUUID) => Promise<unknown>;
	/**
	 * Dial the profile and say whether it is up once NetworkManager has
	 * settled: false when it is not, or when the wait ran out.
	 */
	readonly connect: (
		connectionUuid: ConnectionUUID,
		device: number,
	) => Promise<boolean>;
	/**
	 * Wait for a dial NetworkManager is already running on the profile, without
	 * starting one. `undefined`: its state could not be read. Optional so a
	 * harness that never meets such a profile need not name it; absent, that
	 * dial is not waited for.
	 */
	readonly watch?: (
		connectionUuid: ConnectionUUID,
	) => Promise<boolean | undefined>;
	/**
	 * The profile's state in NetworkManager at this moment, for a save that
	 * took nothing down. Optional like `watch`; absent, such a save neither
	 * dials nor waits.
	 */
	readonly readActivation?: (
		connectionUuid: ConnectionUUID,
	) => Promise<ProfileActivation>;
	/**
	 * Whether ModemManager has the modem registered and without a connection
	 * at this moment. `undefined`: it could not be read. Asked only for a
	 * profile that read idle.
	 */
	readonly readRegistered?: (device: number) => Promise<boolean | undefined>;
	/**
	 * A fresh ModemManager read of the modem at this index, taken before the
	 * save writes anything, to prove the index still names the modem whose
	 * profile the registry holds. `undefined`: it could not be read, and the
	 * save is refused. Optional: absent, the check is skipped.
	 */
	readonly readModemInfo?: (device: number) => Promise<ModemInfo | undefined>;
	readonly setNetworkTypes: (
		id: number,
		allowed: string,
		preferred: string,
	) => Promise<unknown>;
	readonly autoconfigSupported: () => boolean;
	/** The carrier table's APN for the modem's SIM; absent: none is applied. */
	readonly carrierApn?: (device: number) => Promise<CarrierApn | undefined>;
	/**
	 * The restart a network-type change needs on a modem whose firmware hangs
	 * on that write (`networkTypeChangeRestartsModem`). Optional so a harness
	 * that never touches such a modem need not name it.
	 */
	readonly networkTypeRestart?: NetworkTypeRestartDeps;
	/**
	 * The FM350-GL's attach APN, written by a save (`fm350-attach-apn.ts`).
	 * Optional: absent, no save reads the modem for it.
	 */
	readonly attachApn?: AttachApnDeps;
};

export interface NetworkTypeRestartDeps {
	readonly stableKeyFor: (id: number) => string | undefined;
	readonly resolve: (
		ifname: string,
		stableKey: string | undefined,
	) => Promise<UsbRestartTarget | undefined>;
	/**
	 * Whether this interface's USB device reads at all: a device that reads with
	 * another id has no qualified restart, one that does not read is unknown.
	 */
	readonly readable: (ifname: string) => Promise<boolean>;
	/**
	 * Whether this index, asked now, is still the physical device the restart
	 * targets: ModemManager names exactly one net port for it, and that port's
	 * USB device is the target's (same sysfs directory, same bus and device
	 * number). The mode write goes to the index and the restart to the device;
	 * after a ModemManager restart two modems can trade indices, so this is
	 * asked before the slot is taken AND again right before the mode command,
	 * since other reads (a carrier lookup, the profile write) sit in between.
	 */
	readonly bound: (id: number, target: UsbRestartTarget) => Promise<boolean>;
	/**
	 * Take the restart slot BEFORE the write. It is held until the restart ran,
	 * so no other restart can take it during the write (about 30 s on a hang).
	 */
	readonly claim: (
		target: UsbRestartTarget,
	) =>
		| { readonly ok: true; readonly claim: UsbRestartClaim }
		| { readonly ok: false; readonly why: UsbRestartAdmission };
	readonly expect: (
		stableKey: string,
		requested: string,
		label: string,
		previousId: number,
	) => void;
}

const realNetworkTypeRestartDeps: NetworkTypeRestartDeps = {
	// Lambdas, not references: these modules sit in an import cycle with this
	// one, so their bindings are read at call time, never at module init.
	stableKeyFor: (id) => modemStableKeyForId(id),
	resolve: (ifname, stableKey) => resolveUsbRestartTarget(ifname, stableKey),
	readable: (ifname) => usbDeviceReadable(ifname),
	bound: async (id, target) => {
		const info = await mmGetModem(id);
		const net = info?.["modem.generic.ports"]?.filter((port) =>
			port.endsWith(" (net)"),
		);
		if (net?.length !== 1 || net[0] === undefined) return false;
		const now = await resolveUsbRestartTarget(
			net[0].slice(0, -" (net)".length),
			target.stableKey,
		);
		return (
			now !== undefined &&
			now.usbDir === target.usbDir &&
			now.device === target.device &&
			now.vidPid === target.vidPid
		);
	},
	claim: (target) => claimUsbRestart(target),
	expect: (stableKey, requested, label, previousId) =>
		expectNetworkTypeAfterRestart(
			stableKey,
			requested,
			label,
			Date.now(),
			previousId,
		),
};

let defaultNetworkTypeRestartDeps: NetworkTypeRestartDeps =
	realNetworkTypeRestartDeps;

/** Test seam for callers that cannot pass deps (the configure procedure). */
export function setNetworkTypeRestartDepsForTest(
	deps: NetworkTypeRestartDeps | null,
): void {
	defaultNetworkTypeRestartDeps = deps ?? realNetworkTypeRestartDeps;
}

/**
 * How long each of the two reads behind the decision to dial may take. Both
 * answer in well under 100 ms on a board; one that is not there by then is
 * not waited for, and nothing is dialled on a state nobody read.
 */
const DIAL_DECISION_READ_MS = 3000;

/** How an mmcli call failed, in words that carry nothing from its command line. */
export function mmcliFailureKind(err: unknown): string {
	if (err instanceof RunTimeoutError) return "timed out";
	if (err instanceof RunAbortError) return "aborted";
	const code = (err as { code?: unknown } | null)?.code;
	if (typeof code === "number") return `exit status ${code}`;
	return "did not run";
}

/** `promise`'s answer, or `undefined` when it has none within `ms`. */
async function withinMs<T>(
	promise: Promise<T>,
	ms: number,
): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	try {
		return await Promise.race([promise, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** The APN a gsm profile holds: `""` when NetworkManager picks it at the dial. */
async function readProfileApn(
	connection: ConnectionUUID,
): Promise<string | undefined> {
	const auto = resolveGsmAutoconfigSupport();
	const fields = await nmConnGetFields(
		connection,
		auto ? (["gsm.apn", "gsm.auto-config"] as const) : (["gsm.apn"] as const),
	);
	if (!fields) return undefined;
	if (auto && (fields[1] ?? "").trim() === "yes") return "";
	return (fields[0] ?? "").trim();
}

/**
 * How a profile write mmcli reported as failed ended. The patched plugin
 * starts its error with a tag (`fm350gl attach check: …`); mmcli's own
 * D-Bus timeout says "Timeout was reached". Read here only, never logged:
 * the error text can carry the APN.
 */
export function classifyAttachSetFailure(
	err: unknown,
): Exclude<AttachSetResult, "ok"> {
	if (err instanceof RunTimeoutError) return "silent";
	const stderr = (err as { stderr?: unknown } | null)?.stderr;
	const text = typeof stderr === "string" ? stderr : "";
	if (text.includes("fm350gl attach check: no answer")) return "silent";
	if (text.includes("fm350gl attach check: detached")) return "detached";
	// Not checked (a bearer started, a radio cycle already pending, the modem
	// went away): refused, so nothing restarts.
	if (text.includes("fm350gl attach check: not checked")) return "refused";
	if (text.includes("Timeout was reached")) return "silent";
	return "refused";
}

/** nmcli's exit status for a connection, device or access point it lacks. */
const NMCLI_NOT_FOUND = 10;

/** One `nmcli device` call on a modem's device; `undefined` when it failed. */
async function nmcliDeviceStep(
	args: ReadonlyArray<string>,
	onFailure?: (err: unknown) => void,
): Promise<string | undefined> {
	try {
		return await run("nmcli", [...args], {
			timeout: ATTACH_STEP_MS.hold,
			maxBuffer: 4096,
		});
	} catch (err) {
		logger.warn(
			`NetworkManager device ${args[0] === "-g" ? "read" : "write"} failed: ${mmcliFailureKind(err)}`,
		);
		onFailure?.(err);
		return undefined;
	}
}

/**
 * A device's autoconnect as NetworkManager reads it back: `"gone"` when
 * NetworkManager answers that it has no such device, `undefined` when it gave
 * no usable answer.
 */
async function readDeviceAutoconnect(
	device: string,
): Promise<string | undefined> {
	let gone = false;
	const read = await nmcliDeviceStep(
		["-g", "GENERAL.AUTOCONNECT", "device", "show", device],
		(err) => {
			gone = (err as { code?: unknown } | null)?.code === NMCLI_NOT_FOUND;
		},
	);
	return gone ? "gone" : read?.trim();
}

/**
 * End a hold of NetworkManager's autoconnect. The hold is a runtime setting of
 * the device and ends with it: a modem that left, as a restarting one does,
 * comes back as a new device with autoconnect on, so nothing is left to undo.
 */
export async function releaseDeviceAutoconnect(
	device: string,
	setOn: () => Promise<unknown>,
	read: () => Promise<string | undefined>,
): Promise<boolean> {
	for (let attempt = 0; attempt < 2; attempt++) {
		await setOn();
		const now = await read();
		if (now === "yes") return true;
		if (now === "gone") {
			logger.info(
				`Modem device ${device} left NetworkManager, its autoconnect hold ended with it`,
			);
			return true;
		}
	}
	return false;
}

const MODEL = "modem.generic.model";
const STATE = "modem.generic.state";
const PRIMARY_PORT = "modem.generic.primary-port";
const EPS_FAMILY = "modem.3gpp.eps.initial-bearer.settings.ip-type";
const DEVICE_ID = "modem.generic.device-identifier";
const PORTS = "modem.generic.ports";

const realAttachApnDeps: AttachApnDeps = {
	read: async (device) => {
		const read = await mmReadModemFields(
			device,
			[MODEL, STATE, PRIMARY_PORT, EPS_FAMILY, DEVICE_ID],
			ATTACH_STEP_MS.read,
			[PORTS],
		);
		if (read === undefined) return undefined;
		const { fields, lists } = read;
		const model = fields[MODEL];
		const state = fields[STATE];
		if (model === undefined || state === undefined) return undefined;
		return {
			model,
			state,
			family: fields[EPS_FAMILY],
			primaryPort: fields[PRIMARY_PORT],
			identity: {
				[DEVICE_ID]: fields[DEVICE_ID],
				[PORTS]: lists[PORTS],
			},
		};
	},
	profileApn: (connection) =>
		withinMs(
			readProfileApn(connection as ConnectionUUID).catch(() => undefined),
			ATTACH_STEP_MS.profile,
		),
	// Once the set is asked for, the hold counts as taken whatever its answer
	// said, so the release always runs: a set whose reply was lost may have
	// turned autoconnect off.
	holdAutoconnect: async (port) => {
		const device = argMatch(ID_RE, port);
		if ((await readDeviceAutoconnect(device)) !== "yes") return "none";
		await nmcliDeviceStep(["device", "set", device, "autoconnect", "no"]);
		const now = await readDeviceAutoconnect(device);
		if (now === "no") return "held";
		logger.warn(
			`Autoconnect on modem device ${device} could not be confirmed off`,
		);
		return "unconfirmed";
	},
	releaseAutoconnect: async (port) => {
		const device = argMatch(ID_RE, port);
		return releaseDeviceAutoconnect(
			device,
			() => nmcliDeviceStep(["device", "set", device, "autoconnect", "yes"]),
			() => readDeviceAutoconnect(device),
		);
	},
	// mmcli's own D-Bus timeout ends the call 2 s before the process limit, so
	// a write that runs long is reported by mmcli, not killed mid-answer.
	setAttachProfile: async (device, apn, family, timeoutMs) => {
		try {
			await run(
				mmcliBinary,
				[
					"-m",
					String(device),
					`--timeout=${Math.max(5, Math.floor((timeoutMs - 2000) / 1000))}`,
					`--3gpp-profile-manager-set=profile-id=0,apn=${apn},ip-type=${family}`,
				],
				{ timeout: timeoutMs, maxBuffer: 16384 },
			);
			return "ok";
		} catch (err) {
			const result = classifyAttachSetFailure(err);
			logger.warn(
				`ModemManager step attach profile on modem ${device} failed: ${mmcliFailureKind(err)} (${result})`,
			);
			return result;
		}
	},
	sleep: (ms) => Bun.sleep(ms),
	now: () => performance.now(),
};

export const defaultModemApplyDeps: ModemApplyDeps = {
	writeConnection: updateModemConnection,
	readConnectionHold: readModemConnectionHold,
	enforceAcrossProfiles: enforceModemConfigAcrossProfiles,
	disconnect: nmDisconnect,
	connect: async (connectionUuid, device) => {
		// On the clock the redial and the first activation space themselves by,
		// so neither dials this modem again on top of the save's own dial. A dial
		// that ended connected is marked as one: the next registration then waits
		// the short return delay, not the five minutes that follow a failed dial.
		const key = modemStableKeyForId(device);
		if (key !== undefined) noteModemDial(key, connectionUuid);
		const up = await dialModemProfile(connectionUuid);
		if (up && key !== undefined) noteModemDialConnected(key);
		return up;
	},
	watch: (connectionUuid) => watchModemProfile(connectionUuid),
	readActivation: (connectionUuid) =>
		readProfileActivationWithin(connectionUuid, DIAL_DECISION_READ_MS),
	readRegistered: async (device) => {
		const read = await mmReadModem(device, {
			timeoutMs: DIAL_DECISION_READ_MS,
		});
		// `connected` is not asked for: the modem then has a bearer on another
		// profile, and a dial of this one would take that away.
		return read.ok
			? read.info["modem.generic.state"] === "registered"
			: undefined;
	},
	readModemInfo: async (device) => {
		const read = await mmReadModem(device, {
			timeoutMs: DIAL_DECISION_READ_MS,
		});
		return read.ok ? read.info : undefined;
	},
	setNetworkTypes: mmSetNetworkTypes,
	autoconfigSupported: resolveGsmAutoconfigSupport,
	carrierApn: readCarrierApn,
	attachApn: realAttachApnDeps,
};

/**
 * Why a modem-config write was refused. Wire-stable tokens: the RPC returns
 * them verbatim and the dialog keys operator copy off them, so they are renamed
 * only alongside the schema and all ten locales.
 */
export type ModemConfigRefusal =
	| "device_busy"
	| "restart_unavailable"
	| "unknown_modem"
	| "unconfigured_modem"
	| "modem_replaced"
	| "invalid_config"
	| "unsupported_network_type"
	| "unavailable_network"
	| "write_failed";

export type ModemConfigOutcome =
	| {
			ok: true;
			/** The save dialled the modem and NetworkManager reported it up. */
			reconnected: boolean;
			restarting?: true;
			/** The save dialled the modem and it is not up: the save landed, the link did not. */
			disconnected?: true;
			/**
			 * The save wrote the FM350's attach APN (`applied`), or tried and a
			 * step failed (`failed`). Absent when it was not needed.
			 */
			attachApn?: "applied" | "failed";
	  }
	| { ok: false; reason: ModemConfigRefusal };

/**
 * Apply a modem configuration, and SAY whether it landed.
 *
 * Every early return below used to be a silent one — the caller dispatched this
 * with `void` and answered `{success: true}` regardless — so a save the device
 * refused outright was reported to the operator as saved. That is the same
 * class of defect todo 47 found in the interface-address field, and it is why
 * this returns an outcome rather than `void`.
 */
export async function applyModemConfig(
	msg: ModemConfigMessage["config"],
	deps: ModemApplyDeps = defaultModemApplyDeps,
	/**
	 * When the call for this save arrived, on the attach clock
	 * (`performance.now()`). A save that waited for the modem lock behind
	 * another one has that much less time for its attach part.
	 */
	receivedAt?: number,
): Promise<ModemConfigOutcome> {
	// `!msg.device` would also reject mmcli id 0, which is a perfectly ordinary
	// modem index — the check is about a MISSING id, not a falsy one.
	if (msg.device === undefined || !Number.isFinite(msg.device)) {
		logger.info("Ignoring modem config for unknown modem (no id)");
		return { ok: false, reason: "unknown_modem" };
	}

	// The attach part of the save ends a fixed time after the call arrived, so
	// the dialog's call budget covers the whole save (`fm350-attach-apn.ts`).
	const saveStartedAt =
		deps.attachApn === undefined
			? undefined
			: (receivedAt ?? deps.attachApn.now());
	const modem = getModem(msg.device);
	if (!modem) {
		logger.info(`Ignoring modem config for unknown modem ${msg.device}`);
		return { ok: false, reason: "unknown_modem" };
	}

	const connUuid = modem.config?.conn;
	if (!connUuid || !modem.config) {
		logger.warn(`Ignoring modem config for unconfigured modem ${msg.device}`);
		logger.debug("Modem config", modem.config);
		return { ok: false, reason: "unconfigured_modem" };
	}

	// Ensure the configuration message has all the required fields
	if (
		(msg.roaming !== true && msg.roaming !== false) ||
		(msg.autoconfig !== true && msg.autoconfig !== false) ||
		typeof msg.apn !== "string" ||
		typeof msg.username !== "string" ||
		typeof msg.password !== "string" ||
		typeof msg.network !== "string" ||
		typeof msg.network_type !== "string"
	) {
		logger.error(`Received invalid configuration for modem ${msg.device}`);
		logger.debug("Invalid configuration message", msg);
		return { ok: false, reason: "invalid_config" };
	}

	// Ensure the selected network type is supported
	const networkType = modem.network_type.supported[msg.network_type];
	if (!networkType) {
		logger.error(
			`Received invalid network type ${msg.network_type} for modem ${msg.device}`,
		);
		return { ok: false, reason: "unsupported_network_type" };
	}

	// Only allow automatic network selection, the network previously saved, or a network included in the scan results
	if (
		msg.network &&
		msg.network !== "" &&
		msg.network !== modem.config.network &&
		!modem.available_networks?.[msg.network]
	) {
		logger.warn(
			`Received unavailable network ${msg.network} for modem ${msg.device}`,
		);
		return { ok: false, reason: "unavailable_network" };
	}

	// ModemManager numbers its modems again when it restarts, and the registry
	// row at this index may still hold the profile of the modem that had the
	// index before. Writing it would change the other modem's profile, so the
	// save is refused until the status poll has registered the index again.
	// The read must name the row's own modem: one that fails, times out or
	// names neither identifier is refused too, because the next poll may be
	// about to find the index renumbered.
	// `unconfigured_modem`: the row is not yet set up for the modem now there,
	// and the dialog says to wait for the modem to finish starting up.
	if (deps.readModemInfo) {
		const liveInfo = await deps.readModemInfo(msg.device);
		if (!liveInfo || !modemReadConfirmsModem(msg.device, modem, liveInfo)) {
			logger.warn(
				`Refusing modem config for modem ${msg.device}: a read could not confirm the index still names this modem`,
			);
			return { ok: false, reason: "unconfigured_modem" };
		}
	}

	const admittedDeviceId = modemDeviceIdForId(msg.device);
	// Taken now as well: another modem can have the index by the save's end.
	const stableKey = (
		deps.networkTypeRestart ?? defaultNetworkTypeRestartDeps
	).stableKeyFor(msg.device);

	// A radio-mode write shares ONE slot with the 5G/LTE choice, taken before
	// anything is written, so two mode writes never race and a busy slot is an
	// honest "busy" with nothing changed — not a half-applied save.
	const writesMode = msg.network_type !== modem.network_type.active;

	// A build whose firmware hangs on this write is restarted right after it,
	// so the restart is resolved and its slot TAKEN before anything is written:
	// a write that cannot be followed by its restart would leave the modem hung.
	// If the build's USB device has no qualified restart, the plain write stays;
	// only a qualified restart that cannot start now refuses the save.
	let restartPlan: RestartPlan | undefined;
	if (
		writesMode &&
		networkTypeChangeRestartsModem(modem.model, modem.firmware)
	) {
		const restart = deps.networkTypeRestart ?? defaultNetworkTypeRestartDeps;
		const target = await restart.resolve(
			modem.ifname,
			restart.stableKeyFor(msg.device),
		);
		if (target === undefined) {
			// This build hangs on the write. A restart that cannot be resolved is
			// refused, never skipped: a transient sysfs failure must not turn into
			// a hung modem. (Its USB mode reading with another id is the same
			// answer: no measured restart, so no write either.)
			const readable = await restart.readable(modem.ifname);
			logger.warn(
				`Refusing a network type change on modem ${msg.device}: it needs a restart, and ${readable ? "its USB device has no qualified one" : "its USB device could not be read"}`,
			);
			return { ok: false, reason: "restart_unavailable" };
		} else if (!(await restart.bound(msg.device, target))) {
			logger.warn(
				`Refusing a network type change on modem ${msg.device}: it is no longer the USB device behind ${modem.ifname}`,
			);
			return { ok: false, reason: "restart_unavailable" };
		} else {
			const taken = restart.claim(target);
			if (!taken.ok) {
				logger.warn(
					`Refusing a network type change on modem ${msg.device}: it needs a restart that cannot start now (${taken.why})`,
				);
				return { ok: false, reason: "restart_unavailable" };
			}
			restartPlan = { target, claim: taken.claim };
		}
	}

	const releaseModeSlot = writesMode ? tryClaimNetworkModeWrite() : undefined;
	if (writesMode && releaseModeSlot === undefined) {
		restartPlan?.claim.release();
		return { ok: false, reason: "device_busy" };
	}
	// An FM350-GL gets the saved APN into its attach profile after the write
	// (`fm350-attach-apn.ts`). It is read, and NetworkManager's autoconnect on
	// it held, BEFORE the profile write, so the write starts no dial whose
	// network search would hold the modem's AT port. Asked only of a modem whose
	// row names the FM350-GL or no model yet, so a save on any other modem costs
	// no extra read, and never on a save that restarts the module anyway.
	const attachDeps =
		restartPlan === undefined &&
		saveStartedAt !== undefined &&
		(modem.model === undefined || modem.model.trim() === FM350_MODEL)
			? deps.attachApn
			: undefined;
	const attachDeadlineAt =
		saveStartedAt === undefined
			? undefined
			: saveStartedAt + ATTACH_DEADLINE_MS;
	let attachPlan: AttachPlan | undefined;
	try {
		attachPlan =
			attachDeps === undefined || attachDeadlineAt === undefined
				? undefined
				: await prepareAttachApn(
						msg.device,
						modem.model?.trim() === FM350_MODEL,
						attachDeadlineAt,
						attachDeps,
					);
		return await applyModemConfigClaimed(
			{
				device: msg.device,
				roaming: msg.roaming,
				autoconfig: msg.autoconfig,
				apn: msg.apn,
				username: msg.username,
				password: msg.password,
				network: msg.network,
				network_type: msg.network_type,
			},
			modem,
			modem.config,
			connUuid,
			networkType,
			deps,
			// The mode command goes to the index as well: the same read, right
			// before it, has to prove the index still names this modem.
			async () => {
				if (!deps.readModemInfo) return true;
				const now = await deps.readModemInfo(msg.device).catch(() => undefined);
				return (
					now !== undefined &&
					modemDeviceIdForId(msg.device) === admittedDeviceId &&
					modemReadConfirmsModem(msg.device, modem, now)
				);
			},
			stableKey,
			restartPlan,
			attachPlan === undefined ||
				attachDeps === undefined ||
				attachDeadlineAt === undefined
				? undefined
				: {
						plan: attachPlan,
						deadlineAt: attachDeadlineAt,
						deps: attachDeps,
						// The identifier is taken now, so a row registered again
						// for another modem meanwhile confirms nothing.
						confirmsModem: (identity) =>
							modemDeviceIdForId(msg.device) === admittedDeviceId &&
							modemReadConfirmsModem(msg.device, modem, identity),
					},
		);
	} finally {
		releaseModeSlot?.();
		// A save that never reached its write leaves the slot unused.
		restartPlan?.claim.release();
		// After the save's own dial, so NetworkManager starts none of its own
		// in between.
		if (
			attachDeps !== undefined &&
			!(await releaseAttachHold(attachPlan, attachDeps))
		) {
			logger.error(
				`NetworkManager autoconnect on modem ${msg.device} could not be turned back on`,
			);
		}
	}
}

type RestartPlan = {
	readonly target: UsbRestartTarget;
	readonly claim: UsbRestartClaim;
};

/** The FM350 attach write a save runs after its profile write. */
type AttachRun = {
	readonly plan: AttachPlan;
	readonly deadlineAt: number;
	readonly deps: AttachApnDeps;
	/** Whether a read proves the index still names the modem being saved. */
	readonly confirmsModem: (identity: ModemIdentityRead) => boolean;
};

/**
 * Restart a module whose attach write failed or did not get it registered,
 * where a restart is qualified for its USB device. True when it was started.
 * The index is checked against the USB device first, as for a network-type
 * restart, with a bounded read: ModemManager can be slow to answer for a
 * module whose AT port is silent. ModemManager is read once more right before
 * the sysfs write, and the restart is dropped unless it shows the modem idle.
 */
async function restartAfterAttach(
	device: number,
	modem: Modem,
	deps: ModemApplyDeps,
	attachDeps: Pick<AttachApnDeps, "read">,
): Promise<boolean> {
	const restart = deps.networkTypeRestart ?? defaultNetworkTypeRestartDeps;
	const target = await restart
		.resolve(modem.ifname, restart.stableKeyFor(device))
		.catch(() => undefined);
	if (target === undefined) {
		logger.warn(`Modem ${device} has no qualified restart for its USB device`);
		return false;
	}
	const bound = await withinMs(
		restart.bound(device, target).catch(() => false),
		ATTACH_RESTART_BOUND_READ_MS,
	);
	if (bound !== true) {
		logger.warn(
			`Not restarting modem ${device}: it could not be confirmed as the USB device behind ${modem.ifname}`,
		);
		return false;
	}
	const taken = restart.claim(target);
	if (!taken.ok) {
		logger.warn(`Modem ${device} cannot be restarted now (${taken.why})`);
		return false;
	}
	const outcome = await taken.claim.run("attach-apn", () =>
		attachRestartStillIdle(device, attachDeps),
	);
	if (outcome.kind !== "dispatched") {
		logger.error(
			`Modem ${device} could not be restarted after its attach APN write (${outcome.kind})`,
		);
		return false;
	}
	return true;
}

/** The bound of the identity read before an attach restart. */
const ATTACH_RESTART_BOUND_READ_MS = 5000;

type ValidatedModemConfig = {
	readonly device: number;
	readonly roaming: boolean;
	readonly autoconfig: boolean;
	readonly apn: string;
	readonly username: string;
	readonly password: string;
	readonly network: string;
	readonly network_type: string;
};

async function applyModemConfigClaimed(
	msg: ValidatedModemConfig,
	modem: Modem,
	modemConfig: ModemConfig,
	connUuid: ConnectionUUID,
	networkType: NetworkType,
	deps: ModemApplyDeps,
	confirmsModem: () => Promise<boolean>,
	stableKey: string | undefined,
	restartPlan?: RestartPlan,
	attachRun?: AttachRun,
): Promise<ModemConfigOutcome> {
	// If a new network is selected, write it to the GSM operators cache
	const newNetwork =
		msg.network &&
		msg.network !== "" &&
		modem.available_networks?.[msg.network];
	if (newNetwork) {
		void setGsmOperatorName(msg.network, newNetwork.name);
	}

	// Captured BEFORE the write, because `sanitizeModemConfigForNetworkManager`
	// normalizes `modem.config` in place on its way through.
	const autoconfigSupported = deps.autoconfigSupported();
	const previousFields = normalizeModemConnectionFields(
		modemConfig,
		autoconfigSupported,
	);

	// Temporary config that we'll attempt to write
	const updatedConfig: ModemConfig = {
		autoconfig: msg.autoconfig,
		apn: msg.apn,
		username: msg.username,
		password: msg.password,
		roaming: msg.roaming,
		network: msg.network,
		// The database lists nothing for this SIM whatever is saved; that note
		// stays while NetworkManager picks the APN. A database APN's note is put
		// back by the write only when the save keeps that APN.
		apn_hint:
			msg.autoconfig && modemConfig.apn_hint?.source === "not-listed"
				? modemConfig.apn_hint
				: undefined,
	};
	const nextFields = normalizeModemConnectionFields(
		updatedConfig,
		autoconfigSupported,
	);
	// Read before the write, so the write itself never waits on mmcli.
	const carrier =
		nextFields.autoconfig && deps.carrierApn
			? await deps.carrierApn(msg.device).catch(() => undefined)
			: undefined;
	// Whether NetworkManager holds the profile is read BEFORE the write.
	// NetworkManager checks autoconnect again on every profile update, so a
	// profile that is idle and free to autoconnect is dialled from the new
	// values the moment they are written. Read after the write, that dial looks
	// like a held profile, and the save would take down the very activation
	// that applies its change. It is read only for a save that changes a
	// connect-time value, so an untouched save still costs no nmcli spawn.
	// The writer reads it right before it dispatches the write, after its own
	// lookups and records, so a dial that starts while those run is still seen
	// as held. A writer that never gets that far leaves it to the read below.
	//
	// A save that also changes the network type keeps the read after the
	// write: the mode command must not land in the middle of a dial, so a dial
	// NetworkManager started from the write is taken down first there.
	const fieldsChange =
		diffModemConnectionFields(previousFields, nextFields).length > 0;
	let holdBeforeWrite: ModemConnectionHold | undefined;
	const written = await deps.writeConnection(
		connUuid,
		updatedConfig,
		carrier,
		fieldsChange && msg.network_type === modem.network_type.active
			? async () => {
					holdBeforeWrite = await deps.readConnectionHold(connUuid);
				}
			: undefined,
	);
	if (written) {
		// This preserves the 'conn' UUID value
		Object.assign(modemConfig, updatedConfig);
		// Ahead of any reconnect below, so the profile NetworkManager brings back
		// up already agrees with the operator whichever one it picks.
		await deps.enforceAcrossProfiles(connUuid, updatedConfig);
	} else {
		logger.error(
			`Failed to update NM connection ${connUuid} for modem ${msg.device}`,
		);
		logger.debug("Failed modem config update", updatedConfig);
	}

	// Every gsm connect-time value is baked into the bearer, so a change to one
	// can only be applied by re-establishing it — but this used to run
	// UNCONDITIONALLY, so re-saving an untouched dialog, or toggling roaming and
	// putting it back, tore the bearer down for nothing. A write that failed is
	// likewise nothing to reactivate for.
	const changed = written && fieldsChange;
	const decision = changed
		? decideModemReactivation({
				previous: previousFields,
				next: nextFields,
				hold: holdBeforeWrite ?? (await deps.readConnectionHold(connUuid)),
			})
		: ({ reactivate: false, reason: "unchanged" } as const);

	modem.inhibit = true;
	if (decision.reactivate) {
		logger.info(
			`Reconnecting modem ${msg.device} to apply ${decision.changed.join(", ")}`,
		);
		await deps.disconnect(connUuid);
	}
	// A refused radio-mode write is a FAILED save, not a footnote. This used to
	// be swallowed on the theory that the configure-echo reported it — but the
	// echo parrots the REQUEST, so a mode the modem rejected reached the operator
	// as "Saved" with the requested value locked into the dialog.
	let networkTypeWritten = true;
	let restarting = false;
	// The index no longer names this modem for certain: no read by it says
	// whether to dial, and nothing more goes to the radio.
	let modemLost = false;
	// Asked again right before the mode command: everything since the first
	// check (a carrier lookup, the profile write, a disconnect) took time, and
	// a ModemManager restart in between can hand this index to another modem.
	// Then nothing reaches the radio and nothing is restarted.
	const stillBound =
		restartPlan === undefined ||
		msg.network_type === modem.network_type.active ||
		(await (deps.networkTypeRestart ?? defaultNetworkTypeRestartDeps).bound(
			msg.device,
			restartPlan.target,
		));
	if (!stillBound) {
		networkTypeWritten = false;
		logger.warn(
			`Not writing network type ${msg.network_type} to modem ${msg.device}: its index no longer names the USB device the restart targets`,
		);
	} else if (
		restartPlan === undefined &&
		msg.network_type !== modem.network_type.active &&
		!(await confirmsModem())
	) {
		// A plain mode command has no USB device to check, so the modem is read
		// again: a ModemManager restart during the profile write can hand this
		// index to another modem.
		networkTypeWritten = false;
		modemLost = true;
		logger.warn(
			`Not writing network type ${msg.network_type} to modem ${msg.device}: a read could not confirm the index still names this modem`,
		);
	} else if (msg.network_type !== modem.network_type.active) {
		const result = await deps.setNetworkTypes(
			msg.device,
			networkType.allowed,
			networkType.preferred,
		);
		if (restartPlan !== undefined) {
			// Whatever mmcli answered, the AT port is hung now (a timeout is the
			// usual answer), so the module is restarted. Whether it stored the new
			// type is read when it comes back, never claimed here.
			const restart = deps.networkTypeRestart ?? defaultNetworkTypeRestartDeps;
			logger.info(
				`Restarting modem ${msg.device} to apply network type ${msg.network_type} (write ${result ? "confirmed" : "unconfirmed"})`,
			);
			const outcome = await restartPlan.claim.run("network-type");
			if (outcome.kind === "dispatched") {
				restart.expect(
					restartPlan.target.stableKey,
					msg.network_type,
					modem.model?.trim() || modem.name,
					msg.device,
				);
				restarting = true;
			} else {
				networkTypeWritten = false;
				logger.error(
					`Modem ${msg.device} could not be restarted after a network type write (${outcome.kind}); it may stay unresponsive until it is replugged`,
				);
			}
		} else if (result) {
			const before = readFiveGPreference(modem.radio_modes);
			modem.network_type.active = msg.network_type;
			// The write landing says nothing about the data session: on one FM350
			// firmware it died within seconds while every listing still read
			// connected. The status poll checks the path itself.
			requestDataPathCheck(
				(deps.networkTypeRestart ?? defaultNetworkTypeRestartDeps).stableKeyFor(
					msg.device,
				),
				"network-type",
			);
			// The saved 5G/LTE choice follows this write, so the two controls
			// cannot disagree. Saving is bookkeeping: its failure is logged, and
			// the save itself still reports what the radio did.
			noteModeSetInModemSettings(msg.device, before, {
				supported: modem.radio_modes?.supported ?? [],
				current: networkType,
			});
		} else {
			networkTypeWritten = false;
			logger.error(
				`Failed to set network type ${msg.network_type} on modem ${msg.device}`,
			);
		}
	}
	// `nmcli conn down` is a disconnect the user asked for as far as
	// NetworkManager is concerned: it holds the profile back from autoconnect
	// until something activates it again, and neither the first-activation
	// intent (one per ModemManager object) nor the redial (profiles preparation
	// owns) does that by itself for a hand-set profile. Measured on a ROCK 5B+
	// with a cellular modem: after a save that changed the APN the modem stayed
	// registered and disconnected for the 10 minutes it was watched. So the
	// save that takes the bearer down also dials it, after the network type is
	// written, and reports NetworkManager's answer. A restarting module is
	// dialled when it is back, by the first-activation intent. A save that can
	// say neither leaves the dial to the redial (`oweModemDial`).
	//
	// A registered modem whose profile NetworkManager is not holding is dialled
	// as well, changed or not: a profile left down by an earlier save or a
	// failed dial has nothing else that would start it, and "save again" is the
	// one retry the dialog can offer.
	//
	// Whether to dial is read now, from NetworkManager and ModemManager, and
	// never taken from the status row: the row is up to half a minute old, so a
	// modem it still shows connected can be off the network, and one it shows
	// registered can have lost its registration. The reads come here, after the
	// writes above, because NetworkManager dials a changed profile by itself and
	// a read taken earlier would miss that.
	//
	//  - The profile is up: nothing to do, and the save claims no reconnect.
	//  - NetworkManager is working on it: not dialled, because an Up would
	//    restart that activation. The save waits for it and reports what came of
	//    it, so a dial that fails there is not answered with a plain "saved".
	//  - The profile is idle and the modem is registered: the save dials.
	//  - The profile is idle and the modem is not registered: left to connect in
	//    its own time, as before.
	//  - A state that could not be read is no evidence for any of these.
	//
	// The read of the modem takes time, up to its 3 s limit when ModemManager is
	// slow, and NetworkManager can have started its own dial by the end of it.
	// So the profile is read once more after it, and only a profile that is
	// still idle is dialled. What is left between that read and the Up is one
	// process start.
	//
	// An unchanged save on a connected modem costs one `nmcli` read for this.
	//
	// An FM350-GL gets the saved APN into its attach profile before any dial
	// (`fm350-attach-apn.ts`) when the save changed the APN or the modem is
	// off the network, also after the save took the profile down: the module
	// may be searching with a wrong one, and a dial can neither start nor
	// repair that. The write succeeds only on a confirmed attach, and the save
	// then waits for ModemManager to show the registration. A write that got no
	// answer, or that left the module detached after its radio cycle, restarts
	// the module where a restart is qualified; it is dialled when it is back. A
	// repair that did not end with the modem shown registered dials nothing,
	// also after the save took the profile down, unless ModemManager shows the
	// modem registered by the time the profile is read.
	let attach: AttachApnResult | undefined;
	if (!restarting && !modemLost && written && attachRun !== undefined) {
		attach = await repairAttachApn(
			attachRun.plan,
			connUuid,
			{
				takenDown: decision.reactivate,
				apnChanged:
					previousFields.apn !== nextFields.apn ||
					previousFields.autoconfig !== nextFields.autoconfig,
				deadlineAt: attachRun.deadlineAt,
				confirmsModem: attachRun.confirmsModem,
			},
			attachRun.deps,
		);
		if (attach?.ok === false) {
			logger.error(
				`Writing the attach APN of modem ${msg.device} failed at ${attach.step}`,
			);
			if (RESTART_STEPS.has(attach.step)) {
				logger.info(
					`Restarting modem ${msg.device} after its attach APN write (${attach.step})`,
				);
				restarting = await restartAfterAttach(
					msg.device,
					modem,
					deps,
					attachRun.deps,
				);
			}
		} else if (attach?.ok) {
			logger.info(
				`Wrote the attach APN of modem ${msg.device}${attach.registered ? "" : "; it does not show as registered yet"}`,
			);
		}
	}
	// A repair that did not end with the modem shown registered: nothing is
	// dialled unless ModemManager shows it registered by now.
	const attachHalted =
		attach !== undefined && (!attach.ok || !attach.registered);
	let afterSave: "dial" | "watch" | undefined;
	// Already up when first read: NetworkManager dialled it by itself after
	// the write. It counts as connected, without another dial.
	let upAlready = false;
	// The index no longer names this modem for certain, so no state read by it
	// says whether to dial: that is left to its registration or the redial.
	const modemUnconfirmed =
		modemLost || (attach?.ok === false && attach.step === "identity");
	if (restarting || modemUnconfirmed) {
		afterSave = undefined;
	} else if (decision.reactivate && attach === undefined) {
		afterSave = "dial";
	} else if (attachHalted && !decision.reactivate) {
		afterSave = undefined;
	} else if (written) {
		// After an attach write the profile is read before any Up, also when
		// this save took it down: the take-down may have done nothing, and
		// NetworkManager may have started its own activation meanwhile.
		const state = (await deps.readActivation?.(connUuid)) ?? "unknown";
		if (state === "up") {
			// Only after a confirmed attach: up without one can be the old
			// connection the take-down did not end.
			upAlready = attach?.ok === true;
		} else if (state === "changing") {
			afterSave = "watch";
		} else if (
			decision.reactivate &&
			attachHalted &&
			(await deps.readRegistered?.(msg.device)) !== true
		) {
			// Taken down, and not shown registered after a repair that did not
			// end so: not dialled here, but by the redial once it registers.
			afterSave = undefined;
		} else if (decision.reactivate) {
			// Only a profile read as idle is dialled after an attach write: an Up
			// on one NetworkManager is dialling by itself restarts that dial. A
			// state that could not be read is read once more, and is watched,
			// not dialled, when it still cannot be.
			const now =
				state === "idle"
					? state
					: ((await deps.readActivation?.(connUuid)) ?? "unknown");
			if (now === "idle") afterSave = "dial";
			// Up without a confirmed attach can be the old connection the
			// take-down did not end: not counted as connected.
			else if (now === "up") upAlready = attach?.ok === true;
			else afterSave = "watch";
		} else if (
			state === "idle" &&
			(await deps.readRegistered?.(msg.device)) === true
		) {
			const now = (await deps.readActivation?.(connUuid)) ?? "unknown";
			if (now === "idle") afterSave = "dial";
			// Activating, or already up, by NetworkManager's own dial: the watch
			// reports it without an Up.
			else if (now !== "unknown") afterSave = "watch";
		}
	}
	let up: boolean | undefined = upAlready ? true : undefined;
	if (afterSave === "dial") up = await deps.connect(connUuid, msg.device);
	else if (afterSave === "watch") up = await deps.watch?.(connUuid);
	// Taken down here, not dialled here and not known to be up again: that dial
	// is still owed. One made here is not, also when it failed: it was the
	// activation NetworkManager waits for before it dials by itself again.
	if (
		decision.reactivate &&
		!restarting &&
		afterSave !== "dial" &&
		up !== true &&
		stableKey !== undefined
	)
		oweModemDial(stableKey, connUuid);
	if (up === false) {
		logger.warn(
			`Modem ${msg.device} did not connect after its settings were saved`,
		);
	}
	delete modem.inhibit;

	// Send the updated settings to the clients
	broadcastModems({ [msg.device]: true });

	if (!written || !networkTypeWritten) {
		return { ok: false, reason: "write_failed" };
	}
	if (restarting) {
		// Not connected again yet: the module is off for about two minutes and is
		// dialled when it is back.
		return { ok: true, reconnected: false, restarting: true };
	}
	if (attach !== undefined) {
		// Connected by this save's own dial after a repair that did not finish:
		// the modem registered, and the dial wrote the saved APN into the
		// module's attach profile, which is what the write was for. There is
		// nothing left to report. A profile found up, or brought up by
		// NetworkManager's own dial, is no such evidence: it can be the old
		// connection that the take-down did not end, so the failure stays.
		if (!attach.ok)
			return up === true && afterSave === "dial"
				? { ok: true, reconnected: true }
				: { ok: true, reconnected: up === true, attachApn: "failed" };
		if (up !== true)
			return {
				ok: true,
				reconnected: false,
				attachApn: "applied",
				disconnected: true,
			};
		return { ok: true, reconnected: true, attachApn: "applied" };
	}
	if (up === false) {
		return { ok: true, reconnected: false, disconnected: true };
	}
	return { ok: true, reconnected: up === true };
}

async function handleModemScan(
	_conn: WebSocket,
	msg: ModemScanMessage["scan"],
) {
	const modemId = Number.parseInt(msg.device, 10);
	if (!msg || !getModem(modemId)) return;

	await modemNetworkScan(modemId);
}

export function handleModems(conn: WebSocket, msg: ModemsMessage["modems"]) {
	for (const type in msg) {
		switch (type) {
			case "config":
				void applyModemConfig(
					extractMessage<ModemConfigMessage, typeof type>(msg, type),
				);
				break;
			case "scan":
				void handleModemScan(
					conn,
					extractMessage<ModemScanMessage, typeof type>(msg, type),
				);
				break;
		}
	}
}

/** Private transport projection. Subscriber identifiers never enter the wire roster. */
/** System-bus sessions for the cellular owners. Address selection lives at
 * this facade, rather than depending on the D-Bus package's session-bus default.
 */
export function createCellularSystemTransport(
	options: Pick<DbusTransportOptions, "reconnect" | "callTimeoutMs"> = {},
	factory: typeof createDbusTransport = createDbusTransport,
): DbusTransport {
	return factory({
		...(options.reconnect !== undefined
			? { reconnect: options.reconnect }
			: {}),
		...(options.callTimeoutMs !== undefined
			? { callTimeoutMs: options.callTimeoutMs }
			: {}),
		busAddress:
			process.env.DBUS_SYSTEM_BUS_ADDRESS ??
			"unix:path=/run/dbus/system_bus_socket",
	});
}
export interface CellularControlTarget {
	readonly id: number;
	readonly key: string;
	readonly deviceId: string;
	readonly simId: string;
	readonly subscriber: string;
	readonly equipment: string;
	readonly ifname: string;
	readonly netDevice: string;
	readonly ifindex: string;
	readonly usbDevice: string;
	readonly generation: string;
	readonly serial?: UsbSerialIdentity;
	readonly identity: ModemTransportIdentity;
	readonly sim: ReadyModemSim;
	readonly initialEps?: InitialEpsSettings;
}
export async function readCellularControlTarget(
	id: number,
	key: string,
): Promise<CellularControlTarget | undefined> {
	const sim = await readReadyModemSim(id);
	if (!sim || sim === "unreadable") return undefined;
	const info = sim.modemInfo;
	const net = info["modem.generic.ports"].filter((p) => p.endsWith(" (net)"));
	if (net.length !== 1) return undefined;
	const ifname = net[0]?.slice(0, -6);
	if (!ifname || !/^[a-zA-Z0-9_-]{1,15}$/.test(ifname)) return undefined;
	const netDevice = await realpath(`/sys/class/net/${ifname}/device`);
	let usbDevice = netDevice;
	while (usbDevice !== dirname(usbDevice)) {
		try {
			await readFile(join(usbDevice, "devnum"));
			break;
		} catch {
			usbDevice = dirname(usbDevice);
		}
	}
	if (usbDevice === dirname(usbDevice)) return undefined;
	const mode = info["modem.generic.ports"].some((p) => p.endsWith(" (qmi)"))
		? "qmi"
		: info["modem.generic.ports"].some((p) => p.endsWith(" (mbim)"))
			? "mbim"
			: "rndis";
	const driver = basename(await realpath(join(netDevice, "driver")));
	if (
		(mode === "qmi" && driver !== "qmi_wwan") ||
		(mode === "mbim" && driver !== "cdc_mbim") ||
		(mode === "rndis" && driver !== "rndis_host")
	)
		return undefined;
	if (mode === "rndis") {
		const descriptor = await Promise.all(
			["bInterfaceClass", "bInterfaceSubClass", "bInterfaceProtocol"].map(
				(name) => readFile(join(netDevice, name), "utf8"),
			),
		);
		if (
			descriptor.map((value) => value.trim().toLowerCase()).join("/") !==
			"e0/01/03"
		)
			return undefined;
	}
	const identity = {
		model: info["modem.generic.model"],
		firmware: info["modem.generic.revision"] ?? "",
		mode,
	} as const;
	if (!resolveTransportQuirk(identity)) return undefined;
	const deviceId = info["modem.generic.device-identifier"],
		simId = sim.simInfo["sim.properties.iccid"];
	if (!(await isModemPairAtStableKey(key, { deviceId, simId })))
		return undefined;
	const candidates: UsbSerialIdentity[] = [];
	const primaryCandidates: UsbSerialIdentity[] = [];
	for (const port of info["modem.generic.ports"].filter((p) =>
		p.endsWith(" (at)"),
	)) {
		const candidate = await identifyUsbSerial(port.slice(0, -5), usbDevice);
		if (
			candidate &&
			!candidates.some((c) => c.usbInterface === candidate.usbInterface)
		) {
			candidates.push(candidate);
			const name = port.slice(0, -5);
			const dev = (await readFile(`/sys/class/tty/${name}/dev`, "utf8")).trim();
			if (/^\d+:\d+$/.test(dev)) {
				try {
					const data = await readFile(`/run/udev/data/c${dev}`, "utf8");
					if (/^E:ID_MM_PORT_TYPE_AT_PRIMARY=1$/m.test(data))
						primaryCandidates.push(candidate);
				} catch {
					/* Missing udev authority cannot select between AT interfaces. */
				}
			}
		}
	}
	const family = info["modem.3gpp.eps.initial-bearer.settings.ip-type"];
	const apn = info["modem.3gpp.eps.initial-bearer.settings.apn"];
	return {
		id,
		key,
		deviceId,
		simId,
		subscriber: sim.simInfo["sim.properties.imsi"] ?? "",
		equipment: info["modem.generic.equipment-identifier"],
		ifname,
		netDevice,
		usbDevice,
		ifindex: (
			await readFile(`/sys/class/net/${ifname}/ifindex`, "utf8")
		).trim(),
		generation: await usbGeneration(usbDevice),
		identity,
		sim,
		...(primaryCandidates.length === 1 && primaryCandidates[0]
			? { serial: primaryCandidates[0] }
			: primaryCandidates.length === 0 &&
					candidates.length === 1 &&
					candidates[0]
				? { serial: candidates[0] }
				: {}),
		...(apn !== undefined &&
		(family === "ipv4" || family === "ipv6" || family === "ipv4v6")
			? { initialEps: { apn, family } }
			: {}),
	};
}
export async function cellularTargetPresent(
	target: CellularControlTarget,
): Promise<boolean> {
	try {
		return (
			(await usbGeneration(target.usbDevice)) === target.generation &&
			(await realpath(`/sys/class/net/${target.ifname}/device`)) ===
				target.netDevice &&
			(
				await readFile(`/sys/class/net/${target.ifname}/ifindex`, "utf8")
			).trim() === target.ifindex
		);
	} catch {
		return false;
	}
}
export function parseCellularSubscriber(reply: string): string | undefined {
	const lines = reply
		.split(/[\r\n]+/)
		.map((line) => line.trim())
		.filter((line) => line && line !== "AT+CIMI" && line !== "OK");
	return lines.length === 1 && /^\d{14,16}$/.test(lines[0] ?? "")
		? lines[0]
		: undefined;
}
export interface CellularControl {
	readonly valid: () => Promise<boolean>;
	readonly verifySubscriber: () => Promise<boolean>;
	readonly readAutoConnect: () => Promise<number | undefined>;
	readonly disableAutoConnect: () => Promise<boolean>;
	readonly readUsbSpeed: () => Promise<string | undefined>;
	/** Writes the value and returns the readback; the caller resets after. */
	readonly setUsbSpeed: (value: "20") => Promise<string | undefined>;
	readonly reset: () => Promise<void>;
	readonly registration: () => Promise<boolean>;
	readonly defineContext: (
		cid: number,
		apn: string,
		family: RequestedFamily,
	) => Promise<void>;
	readonly activateContext: (cid: number, active: boolean) => Promise<void>;
	readonly readIpv4Grant: (cid: number) => Promise<string | undefined>;
	readonly close: () => Promise<void>;
}
export interface InternalCellularControl extends CellularControl {
	/** Positive digit-only observation; unreadable is not a different SIM. */
	readonly readSubscriber: () => Promise<string | undefined>;
	readonly newCallAllowed?: () => boolean;
	readonly registrationState: () => Promise<InternalRegistration>;
	readonly readContext: (cid: number) => Promise<InternalContext | undefined>;
	readonly contextActive: (cid: number) => Promise<boolean | undefined>;
	readonly readGrant: (cid: number) => Promise<InternalGrant | undefined>;
	readonly readContextDns: (
		cid: number,
	) => Promise<readonly string[] | undefined>;
	readonly onRevoked: (callback: () => void) => () => void;
	readonly defineContext: (
		cid: number,
		apn: string,
		family: RequestedFamily,
		settings?: readonly string[],
	) => Promise<void>;
}
const MM_DEST = "org.freedesktop.ModemManager1";
export async function inhibitControl(
	transport: DbusTransport,
	uid: string,
	inhibit: boolean,
	timeoutMs = inhibit ? 300_000 : 10_000,
) {
	const reply = await transport.callMethod({
		destination: MM_DEST,
		path: "/org/freedesktop/ModemManager1",
		interface: MM_DEST,
		member: "InhibitDevice",
		signature: "sb",
		args: [uid, inhibit],
		timeoutMs,
	});
	if (reply.signature !== "" || reply.body.length)
		throw new Error("Invalid inhibition acknowledgement");
}
export interface CellularControlAcquireDeps {
	readonly enabled?: (target: CellularControlTarget) => boolean;
	readonly scopeCurrent?: () => boolean;
	readonly present: typeof cellularTargetPresent;
	readonly pair: typeof isModemPairAtStableKey;
	readonly resolveUid: (path: string) => Promise<string>;
	readonly transport: typeof createCellularSystemTransport;
	readonly exchange: typeof exchangeUsbSerial;
}
export const defaultCellularControlAcquireDeps: CellularControlAcquireDeps = {
	present: cellularTargetPresent,
	pair: isModemPairAtStableKey,
	resolveUid: realpath,
	transport: createCellularSystemTransport,
	exchange: exchangeUsbSerial,
};
/** Own a dedicated, non-reconnecting bus connection for the inhibition lifetime. */
export async function acquireCellularControl(
	target: CellularControlTarget,
	signal?: AbortSignal,
	deps: CellularControlAcquireDeps = defaultCellularControlAcquireDeps,
): Promise<InternalCellularControl> {
	target = Object.freeze({
		...target,
		identity: Object.freeze({ ...target.identity }),
		...(target.serial ? { serial: Object.freeze({ ...target.serial }) } : {}),
		sim: Object.freeze({
			modemInfo: Object.freeze({ ...target.sim.modemInfo }),
			simInfo: Object.freeze({ ...target.sim.simInfo }),
		}),
	});
	const enabled = () =>
		resolveTransportQuirk(target.identity)?.owner !== "internal-call" ||
		(deps.enabled?.(target) ??
			fm350InternalCallEnabled(target.key, target.identity));
	if (
		!enabled() ||
		!target.serial ||
		!/^\d{14,16}$/.test(target.subscriber) ||
		!(await deps.present(target)) ||
		!(await deps.pair(target.key, target))
	)
		throw new Error("Cellular control identity unresolved");
	const uid = (target.sim.modemInfo as unknown as Record<string, unknown>)[
		"modem.generic.device"
	];
	if (
		typeof uid !== "string" ||
		!uid ||
		(await deps.resolveUid(uid)) !== target.usbDevice
	)
		throw new Error("Inhibition identity unresolved");
	const serial = target.serial;
	const transport = deps.transport({
		reconnect: { enabled: false },
		callTimeoutMs: 300_000,
	});
	let held = false,
		closed = false,
		revoked = false;
	let closing: Promise<void> | undefined;
	let closingRequested = false;
	const revocationListeners = new Set<() => void>();
	const revoke = () => {
		if (revoked) return;
		revoked = true;
		for (const callback of revocationListeners) callback();
	};
	transport.on("disconnected", revoke);
	signal?.addEventListener("abort", revoke, { once: true });
	const valid = async () =>
		held &&
		deps.scopeCurrent?.() !== false &&
		!closed &&
		!closingRequested &&
		!closing &&
		!revoked &&
		!signal?.aborted &&
		transport.isConnected() &&
		(await deps.present(target));
	const exchange = async (command: string) => {
		if (!(await valid()))
			throw new Error("Internal control authority was revoked");
		const reply = await deps.exchange(serial, command, valid, signal);
		if (!(await valid()))
			throw new Error("Internal control authority was revoked");
		return reply;
	};
	const readSubscriber = async () =>
		parseCellularSubscriber(await exchange("AT+CIMI"));
	const verifySubscriber = async () =>
		(await readSubscriber()) === target.subscriber;
	const requireSubscriber = async () => {
		if (!(await verifySubscriber()))
			throw new Error("Cellular subscription changed");
	};
	const cidArg = (cid: number) => {
		if (!Number.isInteger(cid) || cid < 1 || cid > 16)
			throw new Error("Invalid context");
		return cid;
	};
	const close = async () => {
		if (closed) return;
		if (closing) return closing;
		closingRequested = true;
		closing = (async () => {
			try {
				if (held && !revoked && transport.isConnected())
					await inhibitControl(transport, uid, false);
			} finally {
				held = false;
				signal?.removeEventListener("abort", revoke);
				await transport.disconnect();
			}
		})();
		try {
			await closing;
			closed = true;
		} finally {
			closing = undefined;
		}
	};
	try {
		await transport.connect();
		await transport.subscribeSignal(
			{
				interface: "org.freedesktop.DBus",
				member: "NameOwnerChanged",
				path: "/org/freedesktop/DBus",
				sender: "org.freedesktop.DBus",
			},
			(event) => {
				if (event.body[0] === MM_DEST) revoke();
			},
		);
		await inhibitControl(transport, uid, true);
		held = true;
		// A successful call is the ownership acknowledgement; the dedicated connection
		// must remain alive. A disconnected/replaced bus never regains ownership.
		if (!(await valid()) || !(await verifySubscriber()))
			throw new Error("Cellular control not verified");
		const quirk = resolveTransportQuirk(target.identity);
		const requireQmap = () => {
			if (!quirk?.qmapReadback)
				throw new Error("Transport operation not admitted");
		};
		const requireUsbSpeed = (value?: string) => {
			if (!quirk?.usbSpeed || (value !== undefined && value !== quirk.usbSpeed))
				throw new Error("Transport operation not admitted");
		};
		const requireInternal = () => {
			if (quirk?.owner !== "internal-call")
				throw new Error("Transport operation not admitted");
		};
		return {
			valid,
			readSubscriber,
			newCallAllowed: enabled,
			verifySubscriber,
			onRevoked: (callback) => {
				revocationListeners.add(callback);
				if (revoked || closed || closingRequested || signal?.aborted)
					callback();
				return () => {
					revocationListeners.delete(callback);
				};
			},
			registrationState: async () =>
				parseInternalRegistration(await exchange("AT+CEREG?")),
			readContext: async (cid) => {
				requireInternal();
				return parseInternalContext(await exchange("AT+CGDCONT?"), cidArg(cid));
			},
			contextActive: async (cid) => {
				requireInternal();
				return parseInternalContextActive(
					await exchange("AT+CGACT?"),
					cidArg(cid),
				);
			},
			readGrant: async (cid) => {
				requireInternal();
				return parseInternalGrant(
					await exchange(`AT+CGPADDR=${cidArg(cid)}`),
					cid,
				);
			},
			readContextDns: async (cid) => {
				requireInternal();
				return parseInternalContextDns(
					await exchange(`AT+CGCONTRDP=${cidArg(cid)}`),
					cid,
				);
			},
			readAutoConnect: async () => {
				requireQmap();
				return parseQmapAutoConnect(await exchange('AT+QMAP="auto_connect"'));
			},
			disableAutoConnect: async () => {
				requireQmap();
				await requireSubscriber();
				await exchange('AT+QMAP="auto_connect",0,0');
				return (
					parseQmapAutoConnect(await exchange('AT+QMAP="auto_connect"')) === 0
				);
			},
			readUsbSpeed: async () => {
				requireUsbSpeed();
				return parseQcfgUsbSpeed(await exchange('AT+QCFG="usbspeed"'));
			},
			setUsbSpeed: async (value) => {
				requireUsbSpeed(value);
				await requireSubscriber();
				await exchange(`AT+QCFG="usbspeed","${value}"`);
				return parseQcfgUsbSpeed(await exchange('AT+QCFG="usbspeed"'));
			},
			reset: async () => {
				if (resolveTransportQuirk(target.identity)?.owner === "internal-call")
					throw new Error("FM350 internal calls cannot reset the modem");
				await requireSubscriber();
				await exchange("AT+CFUN=1,1");
			},
			registration: async () => {
				const reply = await exchange("AT+CEREG?");
				return ["home", "roaming"].includes(parseInternalRegistration(reply));
			},
			defineContext: async (cid, apn, family, settings) => {
				requireInternal();
				const command = internalContextCommand(
					cidArg(cid),
					apn,
					family,
					settings,
				);
				await requireSubscriber();
				await exchange(command);
			},
			activateContext: async (cid, active) => {
				requireInternal();
				if (active && !enabled())
					throw new Error("Internal new-call permission was withdrawn");
				await requireSubscriber();
				if (active && !enabled())
					throw new Error("Internal new-call permission was withdrawn");
				await exchange(`AT+CGACT=${active ? 1 : 0},${cidArg(cid)}`);
			},
			readIpv4Grant: async (cid) => {
				requireInternal();
				return parseInternalIpv4Grant(
					await exchange(`AT+CGPADDR=${cidArg(cid)}`),
					cid,
				);
			},
			close,
		};
	} catch (error) {
		await close().catch(() => undefined);
		throw error;
	}
}

/**
 * A restarted ModemManager numbers its modems anew, so the number has to be
 * this modem's right before the command. `undefined`: not certain, nothing was
 * sent. `false`: the command failed.
 */
async function commandCellularTarget(
	target: CellularControlTarget,
	command: string,
): Promise<boolean | undefined> {
	if (!(await cellularTargetPresent(target))) return undefined;
	const id = await modemIdOfPairAtStableKey(target.key, target).catch(
		() => undefined,
	);
	if (id !== target.id) return undefined;
	try {
		await run(mmcliBinary, ["-m", String(id), command], {
			timeout: 60_000,
			maxBuffer: 16384,
		});
		return true;
	} catch {
		return false;
	}
}
export async function setCellularInitialEps(
	target: CellularControlTarget,
	settings: InitialEpsSettings,
): Promise<boolean | undefined> {
	if (!/^[a-zA-Z0-9._-]{1,100}$/.test(settings.apn)) return false;
	return commandCellularTarget(
		target,
		`--3gpp-set-initial-eps-bearer-settings=apn=${settings.apn},ip-type=${settings.family}`,
	);
}
export async function resetCellularTarget(
	target: CellularControlTarget,
): Promise<boolean | undefined> {
	return commandCellularTarget(target, "--reset");
}
export async function readCellularRawIp(
	target: CellularControlTarget,
): Promise<"Y" | "N" | undefined> {
	if (!(await cellularTargetPresent(target))) return undefined;
	const value = (
		await readFile(`/sys/class/net/${target.ifname}/qmi/raw_ip`, "utf8")
	).trim();
	return value === "Y" || value === "N" ? value : undefined;
}

export async function writeCellularRawIp(
	target: CellularControlTarget,
	wanted: "Y" | "N",
): Promise<boolean> {
	if (
		!resolveTransportQuirk(target.identity)?.rawIpBeforeCall ||
		!(await cellularTargetPresent(target))
	)
		return false;
	const state: unknown = JSON.parse(
		await run("ip", ["-j", "address", "show", "dev", target.ifname], {
			timeout: 5000,
			maxBuffer: 65536,
		}),
	);
	if (!Array.isArray(state) || state.length !== 1) return false;
	const row = state[0] as { ifindex?: unknown; addr_info?: unknown };
	if (
		String(row.ifindex) !== target.ifindex ||
		!Array.isArray(row.addr_info) ||
		row.addr_info.some(
			(address: unknown) =>
				!address ||
				typeof address !== "object" ||
				!("scope" in address) ||
				address.scope === "global",
		)
	)
		return false;
	const handle = await open(
		`/sys/class/net/${target.ifname}/qmi/raw_ip`,
		constants.O_WRONLY | constants.O_NOFOLLOW,
	);
	try {
		if (!(await cellularTargetPresent(target))) return false;
		await run("ip", ["link", "set", "dev", target.ifname, "down"], {
			timeout: 5000,
			maxBuffer: 4096,
		});
		if (!(await cellularTargetPresent(target))) return false;
		await handle.writeFile(wanted);
	} finally {
		await handle.close();
	}
	return (
		(await cellularTargetPresent(target)) &&
		(await readCellularRawIp(target)) === wanted
	);
}

/** The USB link speed of the modem's own device in Mbit/s, as sysfs reports it. */
export async function readCellularUsbSpeed(
	target: CellularControlTarget,
): Promise<number | undefined> {
	try {
		const value = Number(
			(await readFile(join(target.usbDevice, "speed"), "utf8")).trim(),
		);
		return Number.isFinite(value) && value > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}
