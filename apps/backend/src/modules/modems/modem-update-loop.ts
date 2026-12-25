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

import { broadcastRadioHealth } from "./modem-status.ts";
import { refreshRadioHealth } from "./radio-health-runtime.ts";

/*
  Modem update loop — event-driven presence + retained status poll (T17).

  HARD CUTOVER from the old always-on 10s self-recursive `setTimeout` loop:

  - Modem ADD / REMOVE + registration changes are driven by monitor events
    (`modem-added` / `modem-removed` / `device-state`) from the shared
    `IMonitorEmitter` (T12). The monitor has no historical replay, so the
    initial state (and every monitor restart via `onResync`) is reconciled by a
    one-shot `discoverModems()` poll.
  - A RETAINED poll runs ONLY for signal-strength / status refresh, at a reduced
    cadence (30s instead of the old 10s). It never re-lists / re-registers and
    never resets gsm connections.
  - `resetGsmConnections()` is wired exclusively through the T11
    `onGsmConnectionsReset` hook and fires ONLY on modem add/remove (and on
    config change, handled in modems.ts) — never on a status poll.
  - Re-entrancy is serialized via `withModemUpdateLock` (T13); transient `mmcli`
    failures are retried via `retryWithBackoff` (T7).
  - On removal we simply broadcast the cleaned-up state — no hot-plug recovery.

  The `modems` broadcast shape is unchanged: it is still produced by
  `broadcastModems` (modem-status.ts), keyed off the legacy `modemsState`
  record (modems-state.ts). The T11 cache (`modems-state-cache.ts`) sits on top
  as the diff engine that decides WHEN to broadcast and WHEN to reset gsm.

  The "describe a single modem" concern — registration, status building, NM
  connection profile resolution and the bounded `mmcli` retry wrappers — lives
  in the sibling `modem-registration.ts`. This file owns only the presence loop:
  the monitor wiring, the reconcile/snapshot/broadcast glue and the lifecycle.
*/

import { deriveModemStableKey } from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import { getDbusModemCache } from "../cellular/dbus-modem-cache.ts";
import { getUdevProvisionalCache } from "../cellular/udev-provisional-cache.ts";
import {
	carryBondOptOutToModem,
	dropBondOptOutPointers,
	dropBondOptOutPointersAtNothing,
} from "../network/bond-preference.ts";
import {
	noteModemListRead,
	setModemListReader,
} from "../network/modem-listing-hold.ts";
import { createMonitorManager } from "../network/monitor/monitor-manager.ts";
import { onNetworkInterfacesChange } from "../network/network-interfaces.ts";
import {
	modemUpdateFollowUpQueued,
	withModemUpdateLock,
} from "../network/state/device-lock.ts";
import type {
	IMonitorEmitter,
	ModemsState,
	MonitorEvent,
	StateDiff,
} from "../network/state-types.ts";
import { applyJitter } from "../streaming/constants.ts";
import { isStreamReconcileHoldReleased } from "../system/stream-reconciliation-latch.ts";
import { notificationBroadcast } from "../ui/notifications.ts";
import { runAutomaticCarrierProfiles } from "./automatic-carrier-profile.ts";
import { runCellularPreparation } from "./cellular-preparation.ts";
import {
	carryDataPathLost,
	runDeadBearerRecovery,
	seedPendingTeardowns,
	watchDataPathHealth,
} from "./dead-bearer-recovery.ts";
import { resetGsmConnections } from "./gsm-connections.ts";
import type { ModemId } from "./mmcli.ts";
import { forgetModemIdentity } from "./mode-choice-identity.ts";
import {
	loadModeChoiceKey,
	modeChoiceKeyId,
	modeChoiceKeyIsMissing,
	setModeChoiceKeyCreationGate,
} from "./mode-choice-key.ts";
import { recordModeEvaluations } from "./mode-choice-runtime.ts";
import {
	armModemReadyActivation,
	forgetModemReadyActivation,
	runModemReadyActivations,
} from "./modem-ready-activation.ts";
import {
	forgetModemStatusReads,
	mmListWithRetry,
	modemStatusReadFailed,
	refreshModemStatus,
	registerModemSafe,
} from "./modem-registration.ts";
import {
	broadcastModemRestartConfirmations,
	broadcastModems,
} from "./modem-status.ts";
import { modemListReadStarts, nameModemLinks } from "./modem-unit-key.ts";
import {
	createUnlistedModemRead,
	type UnlistedModemRead,
} from "./modem-unlisted-read.ts";
import {
	getModemIdPath,
	installLostModemRows,
	noteAuthoritativeModemCycle,
	noteModemRosterIncomplete,
	noteModemRosterReadStarted,
	refreshModemIdPaths,
	refreshModemRestartConfirmations,
	setPendingNetworkTypeCheck,
} from "./modem-wire-producer.ts";
import { getModem, getModemIds, removeModem } from "./modems-state.ts";
import { reconcileReturnedMutationBlocks } from "./mutation-blocks.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import {
	checkNetworkTypeAfterRestart,
	notePreRestartModemGone,
} from "./network-type-restart-check.ts";
import { modemDeviceLinkId } from "./physical-identity-source.ts";
import { maybeAutoUnlockSimPins } from "./sim-autounlock.ts";
import {
	type ModemDiffEntry,
	onGsmConnectionsReset,
	onModemsChange,
	setModemsState,
	triggerGsmConnectionsReset,
} from "./state/modems-state-cache.ts";
import {
	carryUsagePolicyToModem,
	dropUsagePolicyPointers,
	dropUsagePolicyPointersAtNothing,
	refreshUsagePolicies,
} from "./usage-policy.ts";
import { runUsbSpeedPreparation } from "./usb-speed-preparation.ts";

// Retained status poll cadence. Reduced from the old 10s self-recursive loop:
// signal/status only, no presence detection, no gsm reset.
//
// Under the D-Bus backend this is NO LONGER how an operator learns anything —
// plug/unplug, state, registration, rejection and SIM events all arrive push-
// driven from the observer. It is retained UNCHANGED, at this rate, purely as
// the reconciliation backstop that keeps `modems-state` warm so a demotion to
// mmcli has rows to serve immediately. Polling faster than the event source
// buys nothing and costs an mmcli spawn per modem per tick.
/** Interval (ms) for retained modem status poll (signal/status refresh only). */
const STATUS_POLL_INTERVAL_MS = 30_000;

/**
 * Build a value-distinct snapshot of the legacy `modemsState` record, keyed by
 * numeric id, and publish it into the T11 cache. The cache reconciles it
 * against the previous snapshot and fires `onModemsChange` only on a non-empty
 * diff — which drives both the broadcast and (for add/remove) the gsm reset.
 */
function publishModemsSnapshot(): void {
	// A modem listed again under a new id keeps the "No data" its path last
	// read, so its first row cannot say "Connected" before a probe got through.
	carryDataPathLost();
	const snapshot: ModemsState = {};
	for (const id of getModemIds()) {
		const modem = getModem(id);
		if (modem) {
			snapshot[id] = modem;
		}
	}
	setModemsState(snapshot);
	refreshModemRestartConfirmations(broadcastModemRestartConfirmations);
}

/**
 * Broadcast the `modems` message in response to a reconcile diff.
 *
 * Only newly-added modems carry their full descriptor; every other modem sends
 * a status-only partial. This holds in mock mode too: the frontend merges each
 * `status.modems` frame field-by-field per modem id (subscriptions
 * `mergeModemList`), so a periodic status refresh MUST NOT re-send full state —
 * `buildModemMessage` ALWAYS includes `available_networks` (and `config`) in a
 * full descriptor, so re-sending it on every tick clobbers an operator-scan
 * list or config the client already holds (e.g. a pending modem scan would
 * false-confirm when its `available_networks` is overwritten with `{}`). This
 * mirrors the real device: a status poll refreshes signal/registration only,
 * never the operator scan list. The initial full snapshot still reaches every
 * client via the post-login `buildModemsMessage()` push and the discovery
 * diff's `added` entries. (Formerly mock mode wholesale-replaced full state on
 * every tick, a stale assumption from before the frontend merged per-field.)
 */
function broadcastFromDiff(diff: StateDiff<ModemDiffEntry>): void {
	const fullState: Record<number, true> = {};
	for (const entry of diff.added) {
		fullState[entry.id] = true;
	}
	broadcastModems(fullState);
}

/**
 * A modem that restarted to apply a network type is listed again: say so if
 * the type did not apply. A quiet success needs no notice; the row shows it.
 */
function reportNetworkTypeAfterRestart(id: ModemId): void {
	const check = checkNetworkTypeAfterRestart(
		modemStableKeyForId(id),
		getModem(id)?.network_type.active ?? null,
		id,
	);
	if (check?.kind !== "not-applied") return;
	notificationBroadcast(
		`modem_network_type_restart_${id}`,
		"warning",
		`${check.label} restarted, but kept its previous network type. The change didn't apply.`,
		0,
		false,
		true,
	);
}

function findModemIdByIfname(ifname: string): ModemId | undefined {
	for (const id of getModemIds()) {
		if (getModem(id)?.ifname === ifname) {
			return id;
		}
	}
	return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Event-driven drivers
// ─────────────────────────────────────────────────────────────────────────────

let clearedOtherKeys = false;
let heldByOtherKeys = { settings: 0, withoutPortEntry: 0 };
/** Counts the loop's stops, so that work begun before one knows it is over. */
let stops = 0;

/**
 * Settings filed for a modem by itself are filed under a tag made with this
 * device's key, and each carries that key's id. Under another key none of
 * them can be matched to a modem again, so at a start they are dropped, in
 * both stores, and their port entries decide alone again:
 *
 * - With a usable key: those made under any other key.
 * - Where no key exists: all of them, because a new key is about to be made.
 *   Only then may it be created (`setModeChoiceKeyCreationGate`): a stop
 *   between the two steps leaves no such settings and no key, and the next
 *   start goes on from there.
 * - With a key file that cannot be used: nothing.
 *
 * One log line with counts, and only when something held a setting.
 */
export async function dropPerModemSettingsOfAnotherKey(): Promise<void> {
	if (clearedOtherKeys) return;
	const startedIn = stops;
	const missing = modeChoiceKeyIsMissing();
	const inUse = missing ? undefined : modeChoiceKeyId();
	if (!missing && inUse === undefined) return;
	try {
		// Counted over every attempt of this start: one store can be cleared a
		// while before the other.
		const count = (held: typeof heldByOtherKeys): void => {
			heldByOtherKeys = {
				settings: heldByOtherKeys.settings + held.settings,
				withoutPortEntry:
					heldByOtherKeys.withoutPortEntry + held.withoutPortEntry,
			};
		};
		count(dropBondOptOutPointers(inUse));
		const policies = await dropUsagePolicyPointers(inUse);
		// The loop was stopped meanwhile: this start is over. What it cleared is
		// cleared, but it says nothing for a later start, which looks itself.
		if (startedIn !== stops) return;
		if (policies === undefined) return;
		count(policies);
		const { settings, withoutPortEntry } = heldByOtherKeys;
		if (settings > 0) {
			logger.warn(
				"Per-modem settings could not be kept and fall back to their ports",
				{
					module: "modems",
					settings,
					// Of those, the ones that have no port entry: they are gone.
					...(withoutPortEntry > 0
						? { without_port_entry: withoutPortEntry }
						: {}),
				},
			);
		}
		clearedOtherKeys = true;
	} catch (error) {
		logger.warn("Per-modem settings of another device key were not cleared", {
			error,
		});
	}
}

/**
 * Settings filed under a modem's USB port before the modem was known by itself
 * get the modem's own key, once (`modem-setting-keys.ts`). Run after every
 * roster read: it writes only on the first sight of such a modem on such a
 * port, and never for a modem ModemManager has not listed.
 *
 * Without this device's key no modem is known by itself in this boot, and
 * nothing filed for one is read, written or dropped.
 */
export async function carryPortSettingsToModems(): Promise<void> {
	// A start that could not clear what another key left tries again here.
	// Work still queued when the loop was stopped does not: its start is over.
	if (initialized) await dropPerModemSettingsOfAnotherKey();
	if (loadModeChoiceKey() === undefined) return;
	try {
		dropBondOptOutPointersAtNothing();
		await dropUsagePolicyPointersAtNothing();
		for (const id of getModemIds()) {
			const ifname = getModem(id)?.ifname;
			if (ifname === undefined) continue;
			carryBondOptOutToModem(ifname);
			const deviceKey = modemDeviceLinkId(ifname);
			if (deviceKey === undefined) continue;
			await carryUsagePolicyToModem({
				legacyId: String(id),
				stableKey: deriveModemStableKey(getModemIdPath(ifname)),
				deviceKey,
			});
		}
	} catch (error) {
		logger.warn("Modem settings were not carried over to the modem", {
			error,
		});
	}
}

/** A row whose latest status read failed still says what an earlier read saw. */
const statusReadAnswered = (id: ModemId): boolean => !modemStatusReadFailed(id);

/**
 * Forget everything held under a modem index. The caller publishes.
 */
function dropModemRow(id: ModemId): void {
	forgetModemReadyActivation(id);
	removeModem(id);
	forgetModemIdentity(id);
	forgetModemStatusReads(id);
}

/**
 * The index now names another modem (`refreshModemStatus` said `"replaced"`):
 * the row goes, published as gone, so every client drops the old modem's
 * settings with it, and the modem now listed there is registered as new. It
 * then resolves its own NetworkManager profile.
 */
function dropReplacedModemRows(ids: ReadonlyArray<ModemId>): void {
	if (ids.length === 0) return;
	for (const id of ids) dropModemRow(id);
	publishModemsSnapshot();
}

/** A `modem-added` event: register (or refresh if already known) then publish. */
async function handleModemAdded(id: ModemId): Promise<void> {
	await withModemUpdateLock(async () => {
		const readStarted = modemListReadStarts();
		// Already present (e.g. discovered at startup): refresh, don't re-register,
		// unless the index now names another modem.
		if (getModem(id) && (await refreshModemStatus(id)) === "replaced") {
			dropReplacedModemRows([id]);
		}
		if (!getModem(id)) {
			await registerModemSafe(id);
		}
		await refreshModemIdPaths();
		const renamed = nameModemLinks(readStarted, id, statusReadAnswered);
		await carryPortSettingsToModems();
		noteModemListRead(renamed);
		// Publish: a freshly registered modem reconciles as `added`, which the
		// onModemsChange handler turns into a gsm reset + full broadcast.
		publishModemsSnapshot();
	});
}

/** A `modem-removed` event: drop the modem and publish the cleaned-up state. */
async function handleModemRemoved(id: ModemId): Promise<void> {
	await withModemUpdateLock(async () => {
		if (!getModem(id)) {
			return;
		}
		logger.warn(`Modem ${id} removed`);
		dropModemRow(id);
		// Publish: reconciles as `removed` → gsm reset + broadcast (no hot-plug recovery).
		publishModemsSnapshot();
	});
}

/** A `device-state` event for a modem's net interface: refresh that modem only. */
async function handleDeviceState(device: string): Promise<void> {
	await withModemUpdateLock(async () => {
		const id = findModemIdByIfname(device);
		if (id === undefined) {
			return;
		}
		if ((await refreshModemStatus(id)) === "replaced") {
			dropReplacedModemRows([id]);
			await registerModemSafe(id);
			if (getModem(id)) armModemReadyActivation(id);
			// The modem now here can be on another interface, and quiet polls
			// only read ID_PATHs on a presence change.
			await refreshModemIdPaths();
		}
		publishModemsSnapshot();
	});
}

async function handleMonitorEvent(event: MonitorEvent): Promise<void> {
	switch (event.type) {
		case "modem-added":
			await handleModemAdded(Number.parseInt(event.id, 10));
			break;
		case "modem-removed":
			await handleModemRemoved(Number.parseInt(event.id, 10));
			break;
		case "device-state":
			await handleDeviceState(event.device);
			break;
		default:
			// connection-state and any other events are handled by other layers.
			break;
	}
}

/** Effectful surface of the presence reconcile, injectable for tests. */
export interface ModemPresenceDeps {
	listModems: typeof mmListWithRetry;
	registerModem: typeof registerModemSafe;
	refreshStatus: typeof refreshModemStatus;
	refreshIdPaths: typeof refreshModemIdPaths;
}

const defaultModemPresenceDeps: ModemPresenceDeps = {
	listModems: mmListWithRetry,
	registerModem: registerModemSafe,
	refreshStatus: refreshModemStatus,
	refreshIdPaths: refreshModemIdPaths,
};

let presenceDeps: ModemPresenceDeps = defaultModemPresenceDeps;

/** Override the presence reconcile's effectful surface. `null` restores it. */
export function setModemPresenceDepsForTest(
	deps: Partial<ModemPresenceDeps> | null,
): void {
	presenceDeps =
		deps === null
			? defaultModemPresenceDeps
			: { ...defaultModemPresenceDeps, ...deps };
}

/**
 * The presence + status reconcile shared by the startup/resync discovery and
 * the retained poll. The caller MUST already hold the modem update lock.
 *
 * A `mmcli -L` that could not be read is a statement about the READ, never
 * about the hardware, so `undefined` RETAINS every modem and refreshes status
 * only. Reading it as an empty roster would evict the whole registry — and with
 * it every modem's resolved NM profile — on one transient failure, which at the
 * 30 s cadence is a live hazard rather than the rare boot-time one it was while
 * only discovery called this.
 */
async function reconcileModemPresenceLocked(
	alwaysRefreshIdPaths: boolean,
): Promise<void> {
	// No automatic restart while this read (with its retries) is unresolved:
	// a modem could be returning right now. The shown roster is unaffected.
	noteModemRosterReadStarted();
	const readStarted = modemListReadStarts();
	const modemList = await presenceDeps.listModems();

	// Status reads run side by side: one modem whose reads hang costs the poll
	// one bounded read, not a delay for every modem listed after it. Every read
	// settles before the lock is released, even when one of them throws.
	// A row whose index now names another modem is dropped and published as
	// gone before anything else runs, and that index is registered again below.
	const refreshAll = async (
		ids: Iterable<ModemId>,
	): Promise<Array<ModemId>> => {
		const list = [...ids];
		const results = await Promise.allSettled(
			list.map((id) => presenceDeps.refreshStatus(id)),
		);
		const replaced = list.filter((_id, n) => {
			const result = results[n];
			return result?.status === "fulfilled" && result.value === "replaced";
		});
		dropReplacedModemRows(replaced);
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
		return replaced;
	};
	const registerIds = async (ids: Iterable<ModemId>): Promise<void> => {
		for (const id of ids) {
			await presenceDeps.registerModem(id);
			if (getModem(id)) armModemReadyActivation(id);
		}
	};

	if (modemList === undefined) {
		// The roster shown stays as it was, but nothing may look lost on a read
		// that failed: a modem could be returning right now. An index whose read
		// answered for another modem is listed, so it is registered again.
		noteModemRosterIncomplete();
		const replaced = await refreshAll(getModemIds());
		await registerIds(replaced);
		if (replaced.length > 0) await presenceDeps.refreshIdPaths();
		publishModemsSnapshot();
		return;
	}

	const present = new Set<ModemId>(modemList);
	let presenceChanged = false;
	// A listed modem not read yet (a new object ModemManager is still probing)
	// makes the roster incomplete NOW, before its read, which may stall.
	if (modemList.some((id) => !getModem(id))) noteModemRosterIncomplete();

	for (const id of getModemIds()) {
		if (!present.has(id)) {
			logger.warn(`Modem ${id} removed`);
			dropModemRow(id);
			presenceChanged = true;
		}
	}
	const replaced = await refreshAll(
		modemList.filter((id) => getModem(id) !== undefined),
	);
	if (replaced.length > 0) presenceChanged = true;
	const unregistered = modemList.filter((id) => !getModem(id));
	if (unregistered.length > 0) presenceChanged = true;
	await registerIds(unregistered);

	// An ID_PATH names where a device is PLUGGED IN, so only a presence EDGE can
	// move it — refreshing on every quiet tick buys a udev read per tick and
	// nothing else. Discovery refreshes unconditionally because it is also the
	// boot seed, which has no earlier edge to have populated the map.
	if (alwaysRefreshIdPaths || presenceChanged) {
		await presenceDeps.refreshIdPaths();
	}

	// Complete only when every modem ModemManager listed was also read: a modem
	// whose detail read failed is absent from the state while still listed, and
	// must never look lost because of it.
	noteAuthoritativeModemCycle(modemList.every((id) => getModem(id)));
	// The rows are the modems this read listed: their links get their names
	// (`modem-unit-key.ts`) before anything is carried or let into the bond.
	const renamed = nameModemLinks(readStarted, undefined, statusReadAnswered);
	await carryPortSettingsToModems();
	// After the carry, so a link that waited for this list is judged with its
	// modem's settings in place.
	noteModemListRead(renamed);
	publishModemsSnapshot();
}

/**
 * Full reconcile: list the modems currently present, register the new ones,
 * drop the gone ones, refresh the survivors, then publish. Used for the initial
 * startup state and on every monitor restart (`onResync`) — the monitor has no
 * historical replay, so a full poll is the only way to close the gap.
 */
export async function discoverModems(): Promise<void> {
	await withModemUpdateLock(() => reconcileModemPresenceLocked(true));
}

/**
 * Retained poll: reconcile PRESENCE and refresh status for every modem, at the
 * reduced cadence.
 *
 * It re-lists deliberately. `modem-added`/`modem-removed` are emitted ONLY by
 * the scripted `MockMonitorEmitter`: the production monitor is
 * `NmcliMonitorManager`, whose `parseMonitorLine` can answer with nothing but
 * `connection-state` and `device-state`, because `nmcli monitor` reports
 * NetworkManager devices and has no view of the ModemManager modem lifecycle at
 * all. So on real hardware presence used to be discovered exactly ONCE, at
 * boot, and a modem that appeared afterwards was never registered — never
 * resolved an NM profile, and therefore could never be brought up.
 *
 * Board-measured on a Rock 5B+ (2026-08-19): ModemManager created modem9 at
 * 23:59:52 and modem10 (a Fibocom FM350-GL) at 00:00:21, having dropped modems
 * 3 and 5 at 23:58. An hour later CeraUI was still polling `mmcli -K -m 3` and
 * `-m 5` — two indices that no longer existed — had logged not one line about 9
 * or 10, and the FM350 sat `registered` with a real SIM, full signal and NO
 * NetworkManager profile of any kind. `nmcli connection show` carried no GSM
 * profile for its device id.
 *
 * Re-listing costs ONE `mmcli -L` spawn per tick and is the only signal on this
 * device that can see a modem arrive. Do NOT "restore" the event-driven-only
 * form without first giving the production monitor a real modem-lifecycle event
 * source (the D-Bus observer or udev), and note that the mmcli backend — still
 * the supported rollback value — has no such source at all.
 */
export async function runModemStatusPoll(): Promise<void> {
	recordModeEvaluations();
	await withModemUpdateLock(() => reconcileModemPresenceLocked(false));
	await runModemPollFollowUps();
}

/** What the retained poll is still running from earlier ticks. */
interface PollInFlight {
	reconcile: boolean;
	followUps: boolean;
}

/**
 * One tick of the retained poll: {@link runModemStatusPoll}, with each half
 * skipped while an earlier tick's run of it is still going.
 *
 * The status read is skipped only behind the previous status read. Queued
 * behind it, it would take the modem update lock's single trailing slot and
 * replace whatever a configuration save or SIM unlock had queued there. The
 * carrier, bearer and radio steps after it run outside the lock and can take
 * longer than a tick (their own reads of a hung modem have no short budget), so
 * they are skipped on their own, without delaying the next status read.
 */
async function runStatusPollTick(inFlight: PollInFlight): Promise<void> {
	if (inFlight.reconcile) return;
	inFlight.reconcile = true;
	try {
		recordModeEvaluations();
		await withModemUpdateLock(() => reconcileModemPresenceLocked(false));
	} finally {
		inFlight.reconcile = false;
	}
	if (inFlight.followUps) return;
	inFlight.followUps = true;
	try {
		await runModemPollFollowUps();
	} finally {
		inFlight.followUps = false;
	}
}

/** The poll's steps after the status read, outside the modem update lock. */
async function runModemPollFollowUps(): Promise<void> {
	// These steps can reset a module and read the stream as idle to do it. Until
	// boot reconciliation has returned or thrown, that idle is not evidence; the
	// next poll runs them.
	if (!isStreamReconcileHoldReleased()) return;
	// The USB 2 switch is a transport fix for any SIM, so it comes before the
	// carrier-dependent steps and does not wait for registration.
	const reset = await runUsbSpeedPreparation();
	const automatic = await runAutomaticCarrierProfiles(reset);
	await runCellularPreparation(undefined, reset, "before-dials");
	const ready = [
		...new Set([...automatic, ...(await runModemReadyActivations(reset))]),
	];
	// A bearer that is up but carries nothing; health probes already said so.
	const configured = [
		...new Set([
			...ready,
			...(await runDeadBearerRecovery([...reset, ...ready])),
		]),
	];
	if (configured.length > 0) {
		for (const id of configured) triggerGsmConnectionsReset(id);
		broadcastModems(Object.fromEntries(configured.map((id) => [id, true])));
	}
	// Verifying a connected modem can wait for an unresponsive peer. Give
	// disconnected modems and dead bearers their turn first.
	await runCellularPreparation(undefined, reset, "after-dials");
	// Diagnostic I/O must not hold the lock needed by hotplug and configuration,
	// so it samples the committed roster, never mutable state mid-change.
	try {
		await refreshRadioHealth();
	} catch {
		logger.warn("Radio diagnostics unavailable for this poll");
	}
	broadcastRadioHealth();
	// Presence reconciliation must not delay carrier work or radio observations.
	await reconcileReturnedMutationBlocks();
}

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle
// ─────────────────────────────────────────────────────────────────────────────

let initialized = false;
let monitorRef: IMonitorEmitter | null = null;
/**
 * A read of the modem list for a link that waits for it
 * (`network/modem-listing-hold.ts`) or for a row that has no modem yet
 * (`modem-unlisted-read.ts`): the status read without the steps after it, so a
 * modem that came up since the last tick is named within seconds.
 *
 * Skipped while a status read runs, for the reason {@link runStatusPollTick}
 * gives. That read reports the list too, and whoever asked asks again later.
 *
 * Skipped also while other modem work already waits for its turn: the lock
 * keeps one follow-up, and this read would take the place of a save or a SIM
 * operation that waits there.
 *
 * Resolves with `false` when it was skipped.
 */
async function readModemListBetweenPolls(
	inFlight: PollInFlight,
): Promise<boolean> {
	if (inFlight.reconcile || modemUpdateFollowUpQueued()) return false;
	inFlight.reconcile = true;
	try {
		await withModemUpdateLock(() => reconcileModemPresenceLocked(false));
	} finally {
		inFlight.reconcile = false;
	}
	return true;
}

let monitorListener: ((event: MonitorEvent) => void) | null = null;
let statusPollTimer: ReturnType<typeof setTimeout> | null = null;
let unsubModemsChange: (() => void) | null = null;
let unsubGsmReset: (() => void) | null = null;
let unsubDbusViews: (() => void) | null = null;
let unlistedRead: UnlistedModemRead | null = null;
let unsubProvisional: (() => void) | null = null;
let unsubLostModems: (() => void) | null = null;
let unsubDataPath: (() => void) | null = null;

// Serializes async work kicked off by sync monitor callbacks so callers (and
// tests) can await the loop reaching a quiescent state.
let pendingWork: Promise<unknown> = Promise.resolve();

function trackWork(work: Promise<unknown>): void {
	pendingWork = pendingWork.then(
		() => work,
		() => work,
	);
}

/** Resolves once all in-flight monitor-driven modem updates have settled. */
export function whenModemUpdatesSettled(): Promise<unknown> {
	return pendingWork;
}

export interface InitModemUpdateLoopOptions {
	/** Inject an emitter (tests). Defaults to the env-selected monitor manager. */
	monitor?: IMonitorEmitter;
	/** Run the initial full discovery poll. Default true. */
	autoDiscover?: boolean;
	/** Boot SIM PIN auto-unlock after the initial discovery. Default true. */
	autoUnlock?: boolean;
	/** Start the retained 30s status poll. Default true. */
	startPoll?: boolean;
}

/**
 * Wire the event-driven modem presence + retained status poll. Replaces the old
 * always-on 10s self-recursive `updateModems()` loop.
 */
export async function initModemUpdateLoop(
	options: InitModemUpdateLoopOptions = {},
): Promise<void> {
	if (initialized) {
		return;
	}
	initialized = true;
	const startedIn = stops;

	const { autoDiscover = true, autoUnlock = true, startPoll = true } = options;

	// Before any modem is read: a modem's first answered read (when it registers,
	// or its next status read while it has no tag) is what creates a missing key.
	setModeChoiceKeyCreationGate(() => clearedOtherKeys);
	await dropPerModemSettingsOfAnotherKey();
	// Stopped while the settings were cleared: nothing of this start is set up,
	// also not when the loop was started again meanwhile.
	if (startedIn !== stops) return;

	// `resetGsmConnections()` is wired EXCLUSIVELY through the T11 hook. It fires
	// on modem add/remove (triggered from the diff below) and on config change
	// (modems.ts) — never on a status poll.
	unsubGsmReset = onGsmConnectionsReset(() => {
		resetGsmConnections();
	});

	// Reconcile diffs drive everything observable: presence changes invalidate
	// the cached NM gsm connections, and every non-empty diff broadcasts.
	// A mode-only refresh produces no diff, so the post-restart check also runs
	// on every completed roster cycle.
	setPendingNetworkTypeCheck(() => {
		for (const id of getModemIds()) reportNetworkTypeAfterRestart(id);
	});
	unsubModemsChange = onModemsChange((diff) => {
		for (const entry of [...diff.added, ...diff.removed]) {
			triggerGsmConnectionsReset(entry.id);
		}
		// Added, and also changed: the returning modem's first reading may not
		// carry its modes yet, and the check waits for one that does.
		// A removed object frees its index: if ModemManager hands the same index
		// to the restarted modem, that reading counts.
		for (const entry of diff.removed) {
			notePreRestartModemGone(entry.id);
		}
		for (const entry of [...diff.added, ...diff.changed]) {
			reportNetworkTypeAfterRestart(entry.id);
		}
		broadcastFromDiff(diff);
	});

	// The push half of the cutover. The D-Bus cache serves `readDbusViews()`,
	// which the wire producer reads SYNCHRONOUSLY — so a changed observation only
	// reaches an operator if something broadcasts. The mmcli diff engine above
	// cannot see it: these rows never enter `modems-state`.
	unsubDbusViews = getDbusModemCache().subscribe(() => {
		try {
			broadcastModems();
		} catch (error) {
			logger.warn("dbus modem broadcast failed", { error });
		}
		// The row alone has no saved settings: the modem list has to be read.
		unlistedRead?.check();
	});

	// Same seam, same reason, for the optimistic udev rows (todo 18): the whole
	// point of an attach-time row is that it beats the 30 s poll, so it has to
	// push. The one thing that differs is the failure cost — an optimistic row is
	// a latency improvement, so a broadcast that throws must never take the
	// authoritative modem list down with it.
	unsubProvisional = getUdevProvisionalCache().subscribe(() => {
		try {
			broadcastModems();
		} catch (error) {
			logger.warn("provisional modem broadcast failed", { error });
		}
	});

	// A modem the modem service lost keeps its data interface, so the netif
	// sweep is what sees it come, change and go; its Cellular row follows.
	const broadcastSafely = (): void => {
		try {
			broadcastModems();
		} catch (error) {
			logger.warn("lost modem broadcast failed", { error });
		}
	};
	const checkLostModems = installLostModemRows(broadcastSafely);
	unsubLostModems = onNetworkInterfacesChange(() => {
		try {
			checkLostModems();
		} catch (error) {
			logger.warn("lost modem check failed", { error });
		}
	});

	// A link health reads down flips its row to "No data" at once.
	unsubDataPath = watchDataPathHealth();

	const monitor =
		options.monitor ??
		createMonitorManager(() => {
			// Monitor restarted — re-poll to close the no-replay gap.
			trackWork(discoverModems());
		});
	monitorRef = monitor;

	monitorListener = (event: MonitorEvent) => {
		trackWork(handleMonitorEvent(event));
	};
	monitor.on("monitor-event", monitorListener);
	monitor.start();

	// BEFORE the first discovery, because that discovery's broadcast is the first
	// `modems` payload a client sees and it must already carry the operator's
	// persisted meter bounds rather than reporting them unset for one frame.
	await refreshUsagePolicies();

	if (autoDiscover) {
		await discoverModems();
		// A backend that restarted mid-teardown keeps a still-deactivating link
		// out of the bond from here, not only from the first 30 s poll.
		try {
			await seedPendingTeardowns();
		} catch (error) {
			logger.warn("modem link teardown seed did not complete", { error });
		}
	}

	// From here on: the discovery above was the first read, and it reported the
	// list to any link that was already waiting.
	const inFlight: PollInFlight = { reconcile: false, followUps: false };
	// Not for a loop that was stopped during the reads above: the stop took the
	// reader back, and a start after it sets its own.
	if (startedIn === stops) {
		const readList = (): Promise<boolean> => {
			const read = readModemListBetweenPolls(inFlight).catch(
				(error: unknown) => {
					logger.error("Modem status poll failed", { error });
					return true;
				},
			);
			trackWork(read);
			return read;
		};
		setModemListReader(() => void readList());
		unlistedRead = createUnlistedModemRead({
			views: () => getDbusModemCache().readViews(),
			isListed: (id) => getModem(id) !== undefined,
			read: readList,
		});
		// A modem announced while the reads above ran.
		unlistedRead.check();
	}

	if (autoUnlock) {
		await maybeAutoUnlockSimPins();
	}

	if (startPoll) {
		// Self-rescheduling jittered timeout (not setInterval) so a fleet of
		// devices de-correlates its 30s polls instead of all hitting mmcli — and,
		// downstream, the modems broadcast — on the same wall-clock boundary.
		const scheduleStatusPoll = (): void => {
			statusPollTimer = setTimeout(() => {
				// Handled here, when it fails: `trackWork` only reaches this tick once
				// the earlier work it is chained behind has settled, and a tick can
				// start while an earlier tick's carrier work still runs.
				const tick = runStatusPollTick(inFlight).catch((error: unknown) => {
					logger.error("Modem status poll failed", { error });
				});
				trackWork(tick);
				scheduleStatusPoll();
			}, applyJitter(STATUS_POLL_INTERVAL_MS));
		};
		scheduleStatusPoll();
	}
}

/** Tear down the loop: clear the poll timer, unsubscribe, and stop the monitor. */
export function stopModemUpdateLoop(): void {
	stops++;
	setModemListReader(undefined);
	unlistedRead?.stop();
	unlistedRead = null;
	setModeChoiceKeyCreationGate(undefined);
	clearedOtherKeys = false;
	heldByOtherKeys = { settings: 0, withoutPortEntry: 0 };
	if (statusPollTimer !== null) {
		clearInterval(statusPollTimer);
		statusPollTimer = null;
	}
	if (monitorRef && monitorListener) {
		monitorRef.off("monitor-event", monitorListener);
		monitorRef.stop();
	}
	monitorRef = null;
	monitorListener = null;
	unsubModemsChange?.();
	unsubGsmReset?.();
	unsubDbusViews?.();
	unsubProvisional?.();
	unsubLostModems?.();
	unsubLostModems = null;
	unsubDataPath?.();
	unsubDataPath = null;
	setPendingNetworkTypeCheck(undefined);
	unsubModemsChange = null;
	unsubGsmReset = null;
	unsubDbusViews = null;
	unsubProvisional = null;
	initialized = false;
}
