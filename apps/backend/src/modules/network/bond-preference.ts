import { getConfig, saveConfig } from "../config.ts";
import { modeChoiceKeyId } from "../modems/mode-choice-key.ts";
import {
	isModemPointerKey,
	isPortEntryKey,
	type ModemSettingKeys,
	modemsWithOwnSetting,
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
} from "../modems/modem-setting-keys.ts";
import { isModemLinkNamed, namedModemLinks } from "../modems/modem-unit-key.ts";
import {
	isMintedLinkId,
	type PhysicalBondKeys,
} from "../modems/physical-identity.ts";
import { modemDeviceLinkId } from "../modems/physical-identity-source.ts";
import {
	peekBondKeys,
	resolveBondPhysicalIdentity,
} from "../streaming/bond-entry.ts";
import { onNetdevRetired } from "./netdev-lifetime.ts";

const sessionOptOut = new Set<string>();

onNetdevRetired((ifname) => sessionOptOut.delete(ifname));

export function bondPhysicalId(ifname: string): string | undefined {
	const identity = resolveBondPhysicalIdentity(ifname);
	if (identity === undefined || identity.anchor === "ifname") return undefined;
	return identity.linkId;
}

/*
  WHERE AN OPT-OUT IS FILED.

  Under the exact link id, and nowhere else: an older serial spelling is
  neither honoured nor migrated.

  A modem whose link id comes from its USB port gets a second key beside that
  entry once the modem is known by itself, so the opt-out holds on whatever
  port the modem comes up. `modem-setting-keys.ts` has the key forms, who
  writes and clears each, and what a release without them does with each. The
  modem's key is made only for a present modem that ModemManager has listed,
  never from a guess. Until then, and in a boot without a usable device key,
  the port entry decides alone and nothing else is read or written.
*/

type ExactOptOut = NonNullable<ReturnType<typeof getConfig>["bond_opt_out"]>;

function settingKeys(identity: PhysicalBondKeys): ModemSettingKeys {
	return {
		port: identity.linkId,
		device: pointerOwner(identity.deviceLinkId, modeChoiceKeyId()),
	};
}

/**
 * What is stored, as the key planner sees it. `pointers` holds the pointers
 * of every device key; `storedKeys` keeps those of the key in use.
 */
function everyStoredKey(stored: ExactOptOut | undefined): StoredSettingKeys {
	const keys = Object.keys(stored ?? {}).filter(
		(key) => stored?.[key] === true,
	);
	// A pointer names a port entry by its link id, or nothing. A key with a
	// separator that is not such a pointer is neither kind and takes no part.
	return {
		ports: new Set(keys.filter(isPortEntryKey)),
		pointers: keys.filter((key) => {
			const port = key.slice(key.indexOf("@") + 1);
			return isModemPointerKey(key) && (port === "" || isMintedLinkId(port));
		}),
	};
}

/** Without a usable device key no pointer is read: the ports decide alone. */
function storedKeys(stored: ExactOptOut | undefined): StoredSettingKeys {
	const { ports, pointers } = everyStoredKey(stored);
	const inUse = modeChoiceKeyId();
	return {
		ports,
		pointers: pointers.filter((key) => pointerDeviceKeyId(key) === inUse),
	};
}

function applied(
	stored: ExactOptOut | undefined,
	steps: readonly SettingKeyStep[],
): ExactOptOut {
	const next = { ...stored };
	for (const step of steps) {
		if (step.do === "keep" || step.do === "point") next[step.as] = true;
		else if (step.do === "file-port") next[step.port] = true;
		else if (step.do === "file-pointer") next[step.key] = true;
		else if (step.do === "drop-port") delete next[step.port];
		else delete next[step.key];
	}
	return next;
}

function saveOptOut(next: ExactOptOut): void {
	getConfig().bond_opt_out = Object.keys(next).length === 0 ? undefined : next;
	saveConfig();
}

/**
 * Read-only view of the exclusion change a disable would make. A stable key
 * can exclude multiple live rows.
 */
export function previewBondOptOut(
	target: string,
	identity: PhysicalBondKeys | undefined,
) {
	const stored = getConfig().bond_opt_out;
	const next =
		identity === undefined || identity.anchor === "ifname"
			? stored
			: transitionOptOut(stored, identity, true);
	return (
		name: string,
		peer: PhysicalBondKeys | undefined,
		phase: "before" | "after",
	) => {
		if (sessionOptOut.has(name) || (phase === "after" && name === target))
			return true;
		return hasStoredOptOut(peer, phase === "after" ? next : stored);
	};
}

function hasStoredOptOut(
	identity: PhysicalBondKeys | undefined,
	stored: ExactOptOut | undefined,
): boolean {
	if (
		identity === undefined ||
		identity.anchor === "ifname" ||
		stored === undefined
	)
		return false;
	return settingHome(storedKeys(stored), settingKeys(identity)) !== undefined;
}

/** The stored opt-outs after a toggle on one link. */
function transitionOptOut(
	stored: ExactOptOut | undefined,
	identity: PhysicalBondKeys,
	optOut: boolean,
): ExactOptOut {
	const keys = settingKeys(identity);
	const plan = optOut ? stepsToFile : stepsToClear;
	return applied(stored, plan(storedKeys(stored), keys));
}

/**
 * Give a port entry made without a modem's own key the key of the modem that
 * sits there, once. Called when the modem list has been read.
 *
 * It covers an entry from a release without these keys and one made before
 * ModemManager had listed the modem.
 */
export function carryBondOptOutToModem(ifname: string): boolean {
	const identity = peekBondKeys(ifname);
	const stored = getConfig().bond_opt_out;
	if (identity === undefined || identity.anchor !== "id-path") return false;
	const steps = stepsToCarry(storedKeys(stored), settingKeys(identity));
	if (steps.length === 0) return false;
	saveOptOut(applied(stored, steps));
	return true;
}

/**
 * Drop the keys that point at a port entry which is gone. They do not count,
 * and dropping them keeps a later entry on that port from reviving them.
 * Called when the modem list has been read, before entries are carried.
 */
export function dropBondOptOutPointersAtNothing(): boolean {
	const stored = getConfig().bond_opt_out;
	const gone = pointersAtNothing(storedKeys(stored));
	if (gone.length === 0) return false;
	saveOptOut(
		applied(
			stored,
			gone.map((key) => ({ do: "drop-pointer", key })),
		),
	);
	return true;
}

/**
 * Drop every key that files an opt-out for a modem by itself under another
 * device key than `inUse`; all of them when no key is in use. No modem can be
 * matched to them again. Their port entries stay and decide alone. Returns how
 * many settings they held, and how many of those had no port entry.
 */
export function dropBondOptOutPointers(
	inUse?: string,
): ReturnType<typeof settingsHeld> {
	const stored = getConfig().bond_opt_out;
	const { ports, pointers } = everyStoredKey(stored);
	const others = pointers.filter((key) => pointerDeviceKeyId(key) !== inUse);
	if (others.length > 0) {
		try {
			saveOptOut(
				applied(
					stored,
					others.map((key) => ({ do: "drop-pointer", key })),
				),
			);
		} catch (error) {
			// They are still in the settings file, so they are still here for the
			// next try: a caller that asks again must not be told there are none.
			getConfig().bond_opt_out = stored;
			throw error;
		}
	}
	return settingsHeld(ports, others);
}

/**
 * Could this interface belong to a modem that is switched off under its own
 * key, while nothing can say so yet?
 *
 * Yes for a modem whose link id comes from its USB port and which the modem
 * list does not name yet, while an opt-out is filed for a modem that the list
 * does not name either: this could be that modem on another port key. The
 * answer is only ever a reason to wait for the list (`modem-listing-hold.ts`),
 * never an opt-out. Without a usable device key nothing filed for a modem is
 * read, so the answer is no.
 */
export function mayBeOptedOutModemNotYetListed(ifname: string): boolean {
	if (isModemLinkNamed(ifname)) return false;
	if (peekBondKeys(ifname)?.anchor !== "id-path") return false;
	const inUse = modeChoiceKeyId();
	if (inUse === undefined) return false;
	const filed = modemsWithOwnSetting(storedKeys(getConfig().bond_opt_out));
	if (filed.length === 0) return false;
	const listed = new Set(
		namedModemLinks().map((link) =>
			pointerOwner(modemDeviceLinkId(link), inUse),
		),
	);
	return filed.some((device) => !listed.has(device));
}

export function isBondOptedOut(ifname: string): boolean {
	if (sessionOptOut.has(ifname)) return true;
	const identity = resolveBondPhysicalIdentity(ifname);
	if (identity === undefined || identity.anchor === "ifname") return false;
	return hasStoredOptOut(identity, getConfig().bond_opt_out);
}

export function setPersistentBondOptOut(
	ifname: string,
	optOut: boolean,
): string | undefined {
	if (optOut) sessionOptOut.add(ifname);
	else sessionOptOut.delete(ifname);
	const identity = resolveBondPhysicalIdentity(ifname);
	if (identity === undefined || identity.anchor === "ifname") return undefined;
	saveOptOut(transitionOptOut(getConfig().bond_opt_out, identity, optOut));
	return identity.linkId;
}

export function resetPersistentBondOptOutForTest(): void {
	sessionOptOut.clear();
	getConfig().bond_opt_out = undefined;
}

export function resetSessionBondOptOutForTest(): void {
	sessionOptOut.clear();
}
