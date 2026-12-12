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
 * release did not publish it. The pin is now `1.4.0` EXACTLY, so that question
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
	isValidCycleDay,
	isValidThresholdBytes,
	type SetUsagePolicyResult,
	setUsagePolicy,
	USAGE_POLICY_SCHEMA_VERSION,
	type UsagePolicyStore,
} from "@ceralive/modem-control";

import { logger } from "../../helpers/logger.ts";

import { modeChoiceKeyId } from "./mode-choice-key.ts";
import {
	isModemPointerKey,
	type ModemSettingKeys,
	pointerDeviceKeyId,
	pointerOwner,
	pointersAtNothing,
	type SettingKeyStep,
	type StoredSettingKeys,
	settingHome,
	settingsHeld,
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
 * Constant, because the exact `1.4.0` pin makes it one. It stays a function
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

/*
  ONE WRITER AT A TIME. Every change to the file is a read of it followed by a
  write of the whole document, and two of those that interleave lose one
  change. The save from the modem dialog and the carry-over after a modem list
  read are independent callers, so each takes its turn here.
*/
let turn: Promise<unknown> = Promise.resolve();

function inTurn<T>(work: () => Promise<T>): Promise<T> {
	const run = turn.then(work, work);
	turn = run.catch(() => undefined);
	return run;
}

/** The file's policies by slot. A slot with neither field is no policy. */
async function loadPolicies(
	at: number,
): Promise<Map<string, ModemUsagePolicy>> {
	const state = await usagePolicyStore().load(at);
	const next = new Map<string, ModemUsagePolicy>();
	for (const slot of state.slots) {
		if (slot.cycleDay === undefined && slot.thresholdBytes === undefined)
			continue;
		next.set(slot.logicalSlotId, {
			...(slot.cycleDay !== undefined ? { cycleDay: slot.cycleDay } : {}),
			...(slot.thresholdBytes !== undefined
				? { thresholdBytes: slot.thresholdBytes }
				: {}),
		});
	}
	return next;
}

/** Re-read the persisted policies into the sync cache. Never throws. */
export async function refreshUsagePolicies(): Promise<void> {
	try {
		cache = await inTurn(() => loadPolicies(Date.now()));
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
export function writeUsagePolicy(
	slotKey: string,
	change: {
		cycleDay?: number | null;
		thresholdBytes?: number | null;
	},
): Promise<UsagePolicyWriteOutcome> {
	return inTurn(() => writeSlot(slotKey, change));
}

async function writeSlot(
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
  id comes from its port) a second slot beside it, `device:<key>.<device key id>@<port key>`,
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

/**
 * What is stored, as the key planner sees it. `pointers` holds the pointers
 * of every device key; `storedKeys` keeps those of the key in use.
 */
function everyStoredKey(): StoredSettingKeys {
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

/** Without a usable device key no pointer is read: the ports decide alone. */
function storedKeys(): StoredSettingKeys {
	const { ports, pointers } = everyStoredKey();
	const inUse = modeChoiceKeyId();
	return {
		ports,
		pointers: pointers.filter((key) => pointerDeviceKeyId(key) === inUse),
	};
}

/** The owner as the key planner sees it; `undefined` without a port key. */
function ownerKeys(owner: UsagePolicyOwner): ModemSettingKeys | undefined {
	if (owner.stableKey === undefined || owner.stableKey.length === 0)
		return undefined;
	return {
		port: owner.stableKey,
		device: pointerOwner(owner.deviceKey, modeChoiceKeyId()),
	};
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

function isValid(value: FullChange): boolean {
	return (
		(value.cycleDay === null || isValidCycleDay(value.cycleDay)) &&
		(value.thresholdBytes === null ||
			isValidThresholdBytes(value.thresholdBytes))
	);
}

function policyOf(value: FullChange): ModemUsagePolicy {
	return {
		...(value.cycleDay !== null ? { cycleDay: value.cycleDay } : {}),
		...(value.thresholdBytes !== null
			? { thresholdBytes: value.thresholdBytes }
			: {}),
	};
}

/** What a change plans, given the file as it is now. */
type PolicyPlan = {
	readonly steps: readonly SettingKeyStep[];
	readonly value: FullChange;
};

/**
 * Carry out one planned change as ONE write of the file.
 *
 * The plan is made from the file as it is read here, in this caller's turn,
 * and every step lands in the same atomic save or none does. A policy that
 * moves from one port slot to another is so never deleted without having been
 * filed, and a failed save leaves the file and the cache as they were.
 *
 * Returns the filed policy, `undefined` when nothing was filed, or the failure.
 */
function commit(
	plan: () => PolicyPlan,
): Promise<UsagePolicyWriteOutcome | undefined> {
	return inTurn(async () => {
		const at = Date.now();
		let slots: Map<string, ModemUsagePolicy>;
		let filed: ModemUsagePolicy | undefined;
		try {
			slots = await loadPolicies(at);
			cache = slots;
			const { steps, value } = plan();
			if (steps.length === 0) return undefined;
			const files = steps.some(
				(step) => step.do === "file-port" || step.do === "file-pointer",
			);
			if (files && !isValid(value)) {
				logger.warn("modem usage policy: write refused", {
					status: "rejected",
				});
				return { ok: false, reason: "usage_policy_write_failed" };
			}
			slots = new Map(slots);
			for (const step of steps) {
				if (step.do === "keep" || step.do === "point") {
					const kept = slots.get(portSlot(step.port));
					if (kept !== undefined) slots.set(pointerSlot(step.as), kept);
				} else if (step.do === "file-port") {
					filed = policyOf(value);
					slots.set(portSlot(step.port), filed);
				} else if (step.do === "file-pointer") {
					slots.set(pointerSlot(step.key), policyOf(value));
				} else if (step.do === "drop-port") {
					slots.delete(portSlot(step.port));
				} else {
					slots.delete(pointerSlot(step.key));
				}
			}
			await usagePolicyStore().save({
				schemaVersion: USAGE_POLICY_SCHEMA_VERSION,
				savedAtMs: at,
				slots: [...slots].map(([logicalSlotId, policy]) => ({
					logicalSlotId,
					...policy,
				})),
			});
		} catch (error) {
			logger.warn("modem usage policy: write threw", { error });
			return { ok: false, reason: "usage_policy_write_failed" };
		}
		cache = slots;
		return filed === undefined ? undefined : { ok: true, policy: filed };
	});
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
	const outcome = await commit(() => {
		const value = merged(readUsagePolicy(owner), change);
		const stored = storedKeys();
		return {
			steps: isCleared(value)
				? stepsToClear(stored, keys)
				: stepsToFile(stored, keys),
			value,
		};
	});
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
	let planned = false;
	const failed = await commit(() => {
		const steps = stepsToCarry(storedKeys(), keys);
		planned = steps.length > 0;
		return { steps, value: CLEARED };
	});
	return planned && failed === undefined;
}

/**
 * Drop the slots that point at a port slot which is gone. They do not count,
 * and dropping them keeps a later policy on that port from reviving them.
 * Called when the modem list has been read, before policies are carried.
 */
export async function dropUsagePolicyPointersAtNothing(): Promise<boolean> {
	let planned = false;
	const failed = await commit(() => {
		const gone = pointersAtNothing(storedKeys());
		planned = gone.length > 0;
		return {
			steps: gone.map((key) => ({ do: "drop-pointer", key })),
			value: CLEARED,
		};
	});
	return planned && failed === undefined;
}

/**
 * Drop every slot that files a policy for a modem by itself under another
 * device key than `inUse`; all of them when no key is in use. No modem can be
 * matched to them again. Their port slots stay and decide alone. Returns how
 * many policies they held and how many of those had no port slot, or
 * `undefined` when the file could not be written.
 */
export async function dropUsagePolicyPointers(
	inUse?: string,
): Promise<ReturnType<typeof settingsHeld> | undefined> {
	let held = settingsHeld(new Set(), []);
	const failed = await commit(() => {
		const { ports, pointers } = everyStoredKey();
		const others = pointers.filter((key) => pointerDeviceKeyId(key) !== inUse);
		held = settingsHeld(ports, others);
		return {
			steps: others.map((key) => ({ do: "drop-pointer", key })),
			value: CLEARED,
		};
	});
	return failed === undefined ? held : undefined;
}

/** Test seam — drops the open store and the cache, so the next call re-reads. */
export function resetUsagePolicyState(): void {
	store = undefined;
	cache = new Map();
}
