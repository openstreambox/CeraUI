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

/**
 * The operator's per-modem data-usage policy (cycle day + advisory threshold).
 *
 * THE WRITE IS LOCAL, AND THAT IS A FINDING RATHER THAN A SHORTCUT. ModemManager
 * has no data-usage API at all — re-verified against the bench board's live
 * MM 1.24.2, where the only `Setup`/threshold surface on a real
 * `…/ModemManager1/Modem/N` is `Modem.Signal.Setup` / `Signal.SetupThresholds`,
 * whose keys are `rssi-threshold` and `error-rate-threshold` (radio quality, not
 * bytes). The only byte counters MM offers are the per-bearer read-only `Stats`,
 * which reset with every connection and so cannot carry a monthly cycle. So the
 * policy is durable local state, owned by `@ceralive/modem-control`'s
 * `setUsagePolicy` (a versioned, 0600, fail-soft file), which this module drives.
 *
 * IT IS IMPORTED STATICALLY. `setUsagePolicy` landed in
 * `@ceralive/modem-control@1.0.0`, so while `package.json` pinned the `0.2.0`
 * floor this module resolved it through a lazy `import()` plus a structural
 * probe and answered a typed `usage_policy_unsupported` refusal when the pinned
 * release did not publish it. The pin is now `1.3.0` EXACTLY, so that question
 * is settled at build time by `tsc` and at install time by `bun install` — both
 * strictly stronger than a runtime `typeof === "function"` check, which could
 * only report the gap after a write had already been attempted.
 *
 * THE CACHE EXISTS BECAUSE THE WIRE BUILD IS SYNCHRONOUS. `buildModemsWireMessage`
 * cannot await a file read, so this follows the `policy-route-check.ts` precedent
 * exactly: an async refresh writes a snapshot, and a sync getter serves it.
 */

import { join } from "node:path";

import {
	createUsagePolicyFileStore,
	type SetUsagePolicyResult,
	setUsagePolicy,
	type UsagePolicyStore,
} from "@ceralive/modem-control";

import { logger } from "../../helpers/logger.ts";

import {
	isModemPointerKey,
	type ModemSettingKeys,
	pointersAtNothing,
	type SettingKeyStep,
	type StoredSettingKeys,
	settingHome,
	stepsToCarry,
	stepsToClear,
	stepsToFile,
} from "./modem-setting-keys.ts";

/** One modem's persisted policy. Both fields absent means "no policy set". */
export interface ModemUsagePolicy {
	readonly cycleDay?: number;
	readonly thresholdBytes?: number;
}

export type UsagePolicyWriteOutcome =
	| { readonly ok: true; readonly policy: ModemUsagePolicy }
	| { readonly ok: false; readonly reason: "usage_policy_write_failed" };

const DEFAULT_STORE_FILE = "modem-usage-policy.json";

function storePath(): string {
	const override = process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
	if (override !== undefined && override.length > 0) return override;
	// Beside `config.json` in the working directory, which is `/data`-persisted on
	// a real device — a policy that did not survive an OTA slot swap would silently
	// reset every operator's meter on update.
	return join(process.cwd(), DEFAULT_STORE_FILE);
}

let store: UsagePolicyStore | undefined;

/**
 * The store is built lazily rather than at module scope because
 * {@link storePath} reads the environment, which a test sets per case.
 */
function usagePolicyStore(): UsagePolicyStore {
	store ??= createUsagePolicyFileStore({ path: storePath() });
	return store;
}

let cache: ReadonlyMap<string, ModemUsagePolicy> = new Map();

/**
 * Whether this build can apply a usage-policy write.
 *
 * Constant, because the exact `1.3.0` pin makes it one. It stays a function
 * because `modem.data_usage_policy.supported` is an EXPLICIT wire field — the
 * modem merge preserves an omitted optional, so the claim must be published on
 * every row — and a single named answer is what keeps the wire and this module
 * from ever disagreeing about it.
 */
export function isUsagePolicySupported(): boolean {
	return true;
}

/** The cached policy for a slot key, or `undefined` when none is persisted. */
export function getCachedUsagePolicy(
	slotKey: string,
): ModemUsagePolicy | undefined {
	return cache.get(slotKey);
}

/**
 * The key a modem's policy is filed under.
 *
 * `stable_key` when the device has one, because a policy is a durable statement
 * about a piece of hardware and the legacy numeric id is a ModemManager index a
 * re-enumeration re-issues. A device with no ID_PATH falls back to the legacy id
 * — worse, but still stable within a boot, and the alternative is no policy at all.
 */
export function usagePolicySlotKey(
	legacyId: string,
	stableKey?: string,
): string {
	return stableKey !== undefined && stableKey.length > 0
		? `stable:${stableKey}`
		: `modem:${legacyId}`;
}

/** Re-read the persisted policies into the sync cache. Never throws. */
export async function refreshUsagePolicies(): Promise<void> {
	try {
		const state = await usagePolicyStore().load(Date.now());
		const next = new Map<string, ModemUsagePolicy>();
		for (const slot of state.slots) {
			// A slot with neither field is no policy, as after a write that cleared it.
			if (slot.cycleDay === undefined && slot.thresholdBytes === undefined)
				continue;
			next.set(slot.logicalSlotId, {
				...(slot.cycleDay !== undefined ? { cycleDay: slot.cycleDay } : {}),
				...(slot.thresholdBytes !== undefined
					? { thresholdBytes: slot.thresholdBytes }
					: {}),
			});
		}
		cache = next;
	} catch (error) {
		logger.warn("modem usage policy: refresh failed; retaining last snapshot", {
			error,
		});
	}
}

/**
 * Persist a policy change for one modem.
 *
 * Tri-state per field, forwarded verbatim to the package: `undefined` leaves the
 * persisted value alone, an explicit `null` clears it.
 */
export async function writeUsagePolicy(
	slotKey: string,
	change: {
		cycleDay?: number | null;
		thresholdBytes?: number | null;
	},
): Promise<UsagePolicyWriteOutcome> {
	let result: SetUsagePolicyResult;
	try {
		result = await setUsagePolicy(
			{ store: usagePolicyStore() },
			{
				logicalSlotId: slotKey,
				...(change.cycleDay !== undefined ? { cycleDay: change.cycleDay } : {}),
				...(change.thresholdBytes !== undefined
					? { thresholdBytes: change.thresholdBytes }
					: {}),
			},
		);
	} catch (error) {
		logger.warn("modem usage policy: write threw", { error });
		return { ok: false, reason: "usage_policy_write_failed" };
	}
	if (result.status !== "applied") {
		logger.warn("modem usage policy: write refused", {
			status: result.status,
			reason: result.reason,
		});
		return { ok: false, reason: "usage_policy_write_failed" };
	}
	const policy: ModemUsagePolicy = result.usage;
	const next = new Map(cache);
	if (policy.cycleDay === undefined && policy.thresholdBytes === undefined) {
		next.delete(slotKey);
	} else {
		next.set(slotKey, policy);
	}
	cache = next;
	return { ok: true, policy };
}

/*
  A POLICY THAT STAYS WITH THE MODEM.

  A policy is filed under the modem's USB port (`stable:<port key>`). For a
  modem that is known by itself (`deviceKey`, only given for a modem whose link
  id comes from its port) a second slot beside it, `device:<key>@<port key>`,
  points at that port slot, and a slot that ends in "@" holds a policy by
  itself. `modem-setting-keys.ts` has the key forms, who writes and clears
  each, and what a release without them does with each. The values are always
  read from the port slot a pointing slot names, so a release that knows only
  port slots still edits and clears the one copy that counts.
*/

/** Who a policy is read or written for. */
export interface UsagePolicyOwner {
	readonly legacyId: string;
	readonly stableKey?: string | undefined;
	/** The modem's own key, when its settings stay with it. */
	readonly deviceKey?: string | undefined;
}

const PORT_SLOT_PREFIX = "stable:";
const DEVICE_SLOT_PREFIX = "device:";

function portSlot(port: string): string {
	return `${PORT_SLOT_PREFIX}${port}`;
}

function pointerSlot(key: string): string {
	return `${DEVICE_SLOT_PREFIX}${key}`;
}

function storedKeys(): StoredSettingKeys {
	const slots = [...cache.keys()];
	return {
		ports: new Set(
			slots
				.filter((slot) => slot.startsWith(PORT_SLOT_PREFIX))
				.map((slot) => slot.slice(PORT_SLOT_PREFIX.length)),
		),
		pointers: slots
			.filter((slot) => slot.startsWith(DEVICE_SLOT_PREFIX))
			.map((slot) => slot.slice(DEVICE_SLOT_PREFIX.length))
			.filter(isModemPointerKey),
	};
}

/** The owner as the key planner sees it; `undefined` without a port key. */
function ownerKeys(owner: UsagePolicyOwner): ModemSettingKeys | undefined {
	if (owner.stableKey === undefined || owner.stableKey.length === 0)
		return undefined;
	return { port: owner.stableKey, device: owner.deviceKey };
}

/** The slot that holds the owner's policy now, if any. */
function homeSlot(owner: UsagePolicyOwner): string | undefined {
	const keys = ownerKeys(owner);
	if (keys === undefined) {
		const slot = usagePolicySlotKey(owner.legacyId);
		return cache.has(slot) ? slot : undefined;
	}
	const home = settingHome(storedKeys(), keys);
	if (home === undefined) return undefined;
	return home.own === undefined ? portSlot(home.port) : pointerSlot(home.own);
}

/** The cached policy for a modem, or `undefined` when none is persisted. */
export function readUsagePolicy(
	owner: UsagePolicyOwner,
): ModemUsagePolicy | undefined {
	const slot = homeSlot(owner);
	return slot === undefined ? undefined : cache.get(slot);
}

type FullChange = { cycleDay: number | null; thresholdBytes: number | null };

function merged(
	current: ModemUsagePolicy | undefined,
	change: { cycleDay?: number | null; thresholdBytes?: number | null },
): FullChange {
	return {
		cycleDay:
			change.cycleDay === undefined
				? (current?.cycleDay ?? null)
				: change.cycleDay,
		thresholdBytes:
			change.thresholdBytes === undefined
				? (current?.thresholdBytes ?? null)
				: change.thresholdBytes,
	};
}

const CLEARED: FullChange = { cycleDay: null, thresholdBytes: null };

function isCleared(value: FullChange): boolean {
	return value.cycleDay === null && value.thresholdBytes === null;
}

/**
 * Carry out planned steps in order, and stop at the first write that fails:
 * a step that keeps another modem's policy comes before the step that would
 * otherwise lose it.
 */
async function applySteps(
	steps: readonly SettingKeyStep[],
	value: FullChange,
): Promise<UsagePolicyWriteOutcome | undefined> {
	let filed: UsagePolicyWriteOutcome | undefined;
	for (const step of steps) {
		let result: UsagePolicyWriteOutcome;
		if (step.do === "keep" || step.do === "point") {
			const kept = cache.get(portSlot(step.port));
			if (kept === undefined) continue;
			result = await writeUsagePolicy(pointerSlot(step.as), merged(kept, {}));
		} else if (step.do === "file-port") {
			result = await writeUsagePolicy(portSlot(step.port), value);
			filed = result;
		} else if (step.do === "file-pointer") {
			result = await writeUsagePolicy(pointerSlot(step.key), value);
		} else {
			const slot =
				step.do === "drop-port" ? portSlot(step.port) : pointerSlot(step.key);
			if (!cache.has(slot)) continue;
			result = await writeUsagePolicy(slot, CLEARED);
		}
		if (!result.ok) return result;
	}
	return filed;
}

/**
 * Persist a policy change for one modem, on the port it sits on now.
 *
 * A change that leaves no field set clears the policy. For a known modem that
 * clears it on every port, so it does not come back when the port key changes.
 */
export async function writeModemUsagePolicy(
	owner: UsagePolicyOwner,
	change: { cycleDay?: number | null; thresholdBytes?: number | null },
): Promise<UsagePolicyWriteOutcome> {
	const keys = ownerKeys(owner);
	if (keys === undefined)
		return writeUsagePolicy(usagePolicySlotKey(owner.legacyId), change);
	const next = merged(readUsagePolicy(owner), change);
	const stored = storedKeys();
	const steps = isCleared(next)
		? stepsToClear(stored, keys)
		: stepsToFile(stored, keys);
	const outcome = await applySteps(steps, next);
	return outcome ?? { ok: true, policy: {} };
}

/**
 * Give a port slot made without a modem's own key the key of the modem that
 * sits there, once. Called when the modem list has been read.
 */
export async function carryUsagePolicyToModem(
	owner: UsagePolicyOwner,
): Promise<boolean> {
	const keys = ownerKeys(owner);
	if (keys === undefined) return false;
	const steps = stepsToCarry(storedKeys(), keys);
	if (steps.length === 0) return false;
	return (await applySteps(steps, CLEARED)) === undefined;
}

/**
 * Drop the slots that point at a port slot which is gone. They do not count,
 * and dropping them keeps a later policy on that port from reviving them.
 * Called when the modem list has been read, before policies are carried.
 */
export async function dropUsagePolicyPointersAtNothing(): Promise<boolean> {
	const gone = pointersAtNothing(storedKeys());
	if (gone.length === 0) return false;
	await applySteps(
		gone.map((key) => ({ do: "drop-pointer", key })),
		CLEARED,
	);
	return true;
}

/** Test seam — drops the open store and the cache, so the next call re-reads. */
export function resetUsagePolicyState(): void {
	store = undefined;
	cache = new Map();
}
