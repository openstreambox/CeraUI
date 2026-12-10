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
  A SHORT WAIT FOR THE MODEM LIST.

  "Use for bonding: off" stays with a modem whose link id comes from its USB
  port through a key made from the modem itself (`modems/modem-setting-keys.ts`).
  That key is known only once the modem list has been read. Until then a modem
  that came up under another port key would carry stream traffic although it
  is switched off.

  So such a modem's link stays out of the bond until the list names the modem,
  and for `MODEM_LISTING_HOLD_MS` at most.

  WHICH LINKS. A modem's data interface whose link id comes from its USB port,
  which the modem list does not name yet, while an opt-out is filed for a modem
  the list does not name either (`mayBeOptedOutModemNotYetListed` in
  `bond-preference.ts`; the caller asks it). On a box with one modem switched
  off, that is every such link that comes up before the list was read: nothing
  says yet which of them the opt-out is for.

  This module imports nothing that reads links or settings, so that the
  modules which do can subscribe to it while they load.

  NEVER A LINK THAT IS IN THE BOND. The question is asked when the link would
  otherwise join the bond. Once it was let in, it is not asked again for that
  network device's lifetime, so this wait takes no link out of a running
  bond. Both answers are kept for the network device they were given for, not
  for the interface name: a device that is pulled while it waits and comes
  back under the same name is a new link and is asked about again, whatever
  was answered for the name in between. A link that has been named keeps its name while its network device
  exists (`modem-unit-key.ts`), so ModemManager losing a modem mid-stream
  starts no wait either and changes nothing about a link that is switched
  off.

  HOW IT ENDS. Starting a wait asks for a read of the modem list at once and
  again every `MODEM_LIST_REREAD_MS` while one is open. The read that names
  the modem ends it: the link joins the bond, or stays out because the modem
  is the one switched off. At the bound the wait ends by itself with one log
  line and the link is treated as it was before this wait existed.
*/

import { logger } from "../../helpers/logger.ts";
import { getms } from "../../helpers/time.ts";
import { isModemLinkNamed } from "../modems/modem-unit-key.ts";
import {
	type NetdevWitness,
	netdevIsStill,
	netdevWitness,
	onNetdevRetired,
} from "./netdev-lifetime.ts";

/** The longest a link waits; the USB identity deadline is the same length. */
export const MODEM_LISTING_HOLD_MS = 15_000;
export const MODEM_LIST_REREAD_MS = 5_000;

type Timer = ReturnType<typeof setTimeout>;

type Seen = NetdevWitness | undefined;

/** Links that wait, each with the network device the wait is for. */
const holds = new Map<
	string,
	{ readonly until: number; readonly timer: Timer; readonly seen: Seen }
>();
/** Links that were let into the bond, each with the network device let in. */
const letIn = new Map<string, Seen>();
const changeListeners = new Set<() => void>();
let waiters: Array<() => void> = [];
let readModemList: (() => void) | undefined;
let rereadTimer: Timer | undefined;

function stopRereads(): void {
	if (rereadTimer !== undefined) clearTimeout(rereadTimer);
	rereadTimer = undefined;
}

function scheduleRead(delayMs: number): void {
	rereadTimer = setTimeout(() => {
		rereadTimer = undefined;
		if (holds.size === 0 || readModemList === undefined) return;
		try {
			readModemList();
		} catch (error) {
			logger.warn("Modem list read for a waiting link failed", { error });
		}
		scheduleRead(MODEM_LIST_REREAD_MS);
	}, delayMs);
}

function wake(): void {
	const waiting = waiters;
	waiters = [];
	for (const resolve of waiting) resolve();
}

/** A wait ended: wake whoever waits for one, and have the bond published. */
function changed(): void {
	if (holds.size === 0) stopRereads();
	wake();
	for (const listener of changeListeners) {
		try {
			listener();
		} catch (error) {
			logger.warn("Bond update after a modem list wait failed", { error });
		}
	}
}

function end(ifname: string): boolean {
	const hold = holds.get(ifname);
	if (hold === undefined) return false;
	clearTimeout(hold.timer);
	holds.delete(ifname);
	return true;
}

function start(ifname: string): void {
	const seen = netdevWitness(ifname);
	const timer = setTimeout(() => {
		if (!end(ifname)) return;
		// Another network device has the name by now: it is asked about anew.
		if (netdevIsStill(ifname, seen)) {
			// Released, as before this wait existed: the next pass lets it in.
			letIn.set(ifname, netdevWitness(ifname));
			logger.warn(
				"A modem was not listed in time; its link is no longer kept out of the bond",
				{ module: "network", ifname },
			);
		}
		changed();
	}, MODEM_LISTING_HOLD_MS);
	holds.set(ifname, { until: getms() + MODEM_LISTING_HOLD_MS, timer, seen });
	logger.info("A modem's link waits for the modem list before it is bonded", {
		module: "network",
		ifname,
	});
	if (rereadTimer === undefined && readModemList !== undefined) scheduleRead(0);
}

/**
 * Whether this link is kept out of the bond until the modem list names its
 * modem. Ask only for a link that would otherwise be admitted: a "no" lets
 * the link in, and a link that was let in is not asked again.
 *
 * `couldBeSwitchedOff` says whether the link could belong to a modem that is
 * switched off while nothing can say so yet.
 */
export function isHeldForModemListing(
	ifname: string,
	couldBeSwitchedOff: () => boolean,
): boolean {
	if (letIn.has(ifname)) {
		if (netdevIsStill(ifname, letIn.get(ifname))) return false;
		letIn.delete(ifname);
	}
	const hold = holds.get(ifname);
	if (hold !== undefined) {
		if (netdevIsStill(ifname, hold.seen)) return true;
		end(ifname);
	}
	if (!couldBeSwitchedOff()) {
		letIn.set(ifname, netdevWitness(ifname));
		return false;
	}
	start(ifname);
	return true;
}

/** When a waiting link's wait ends at the latest (`getms` clock). */
export function modemListingHoldUntil(ifname: string): number | undefined {
	return holds.get(ifname)?.until;
}

/** Whether any link waits for the modem list now. */
export function modemLinksWait(): boolean {
	return holds.size > 0;
}

/**
 * The modem list has been read, and settings were carried to its modems.
 *
 * `renamed`: a link that had a name is another modem's now, or is no longer
 * (or again) told apart from another. What is filed for it may differ, so the
 * bond is published again although no wait ended.
 */
export function noteModemListRead(renamed = false): void {
	const listed = [...holds.keys()].filter(isModemLinkNamed);
	for (const ifname of listed) end(ifname);
	if (listed.length > 0 || renamed) changed();
}

/**
 * The links changed in some other way than a wait ending: a Start that waits
 * here looks again, so a link that came up meanwhile is not kept waiting
 * behind a modem.
 */
export function noteLinksChanged(): void {
	wake();
}

/**
 * For a Start that has no link: wait while links wait for the modem list.
 *
 * Asks `usable` again whenever a wait ended or the links changed, and returns
 * as soon as it says yes. Gives up when no link waits any more, and `MODEM_LISTING_HOLD_MS` after
 * the call at the latest, whatever links began to wait in the meantime.
 *
 * Resolves to whether it waited at all, so the caller knows to look again.
 */
export async function whileModemLinksWait(
	usable: () => boolean,
): Promise<boolean> {
	// Nothing to wait for: no timer either, so a caller that only asks is not
	// left with one.
	if (holds.size === 0 || usable()) return false;
	let expired = false;
	let wake: (() => void) | undefined;
	const timer = setTimeout(() => {
		expired = true;
		wake?.();
	}, MODEM_LISTING_HOLD_MS);
	try {
		do {
			await new Promise<void>((resolve) => {
				wake = resolve;
				waiters.push(resolve);
			});
		} while (holds.size > 0 && !expired && !usable());
	} finally {
		clearTimeout(timer);
	}
	return true;
}

/** Told whenever a wait ended, to publish the bond again. */
export function onModemListingHoldChange(listener: () => void): () => void {
	changeListeners.add(listener);
	return () => {
		changeListeners.delete(listener);
	};
}

/**
 * How a wait asks for the modem list to be read; set by the modem loop, and
 * taken back when the loop stops. Without a reader nothing is asked for: a
 * wait then ends at its bound, or with a list read that happens anyway.
 *
 * Taking the reader back ends no wait. Each wait keeps its own timer, and
 * that timer is what releases the link when nobody reads the list any more:
 * without it the link would stay out of the bond for good, and ending the
 * wait at once would let in a modem that may be switched off.
 */
export function setModemListReader(reader: (() => void) | undefined): void {
	readModemList = reader;
	if (reader === undefined) stopRereads();
	else if (holds.size > 0 && rereadTimer === undefined) scheduleRead(0);
}

onNetdevRetired((ifname) => {
	letIn.delete(ifname);
	if (end(ifname)) changed();
});

/** Tests only. */
export function resetModemListingHolds(): void {
	for (const ifname of [...holds.keys()]) end(ifname);
	letIn.clear();
	stopRereads();
	wake();
}
