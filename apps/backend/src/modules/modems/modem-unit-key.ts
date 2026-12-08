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
  Which modem sits behind an interface, for settings that stay with the modem.

  The answer is the identity tag a modem gets when it registers
  (`mode-choice-identity.ts`): a keyed hash of its equipment identifier under
  this device's own key. Its only inputs are that identifier and that key, so
  it does not change with the USB port, the boot or the modem's firmware, and
  nothing stored under it can be tested against a guessed identifier.

  There is no tag before ModemManager has listed the modem, without a usable
  device key, and for a modem that reports no equipment identifier. Then the
  caller has no key for the modem and its USB port decides alone, as it did
  before these keys existed.

  A NAME IS GIVEN BY A READ OF THE MODEM LIST AND STAYS WITH THE NETWORK DEVICE.
  The modem list knows a modem's interface by name only, and an interface name
  outlives its network device: when one modem goes and another comes up under
  the same name, a row can still say that name. So nothing here looks a row up
  by name. Each read of the modem list names the links of the modems it lists
  (`nameModemLinks`), and a link keeps the name it was given for as long as the
  same network device exists:

  - The modem list losing the modem (ModemManager restarts, the modem stops
    answering on its control port) does not take the name away. The link
    keeps that modem's settings, no wait starts and nothing stored changes.
  - The network device going away ends the name. What comes up under that
    interface name afterwards is a new link without one, and a read of the
    modem list that began before the old device went cannot name it.

  What this cannot see: ModemManager itself still listing a modem on an
  interface name that the kernel has already given to another device, in a
  read that began after that. A name given to an interface with no network
  device behind it does not pass to one that appears later.

  TWO MODEMS, ONE TAG. Two modems in one read of the list that report the same
  equipment identifier cannot be told apart by it. The tag is then used for
  neither, so one modem's setting can never apply to the other, and the log
  says so once.
*/

import { logger } from "../../helpers/logger.ts";
import {
	type NetdevWitness,
	netdevEvidenceContinues,
	netdevWitness,
	onNetdevRetired,
} from "../network/netdev-lifetime.ts";

import { modemIdentityTagForId } from "./mode-choice-identity.ts";
import { getModems } from "./modems-state.ts";

type LinkName = {
	/** The modem's identity tag, when it has one. */
	readonly tag: string | undefined;
	/** No other listed modem reported the same tag. */
	alone: boolean;
	/** The network device the name was given to, as far as it was known. */
	readonly witness: NetdevWitness | undefined;
	/** The latest read of the modem list still listed the modem. */
	listed: boolean;
};

const names = new Map<string, LinkName>();
const retiredAt = new Map<string, number>();
const reportedShared = new Set<string>();
let retirements = 0;

onNetdevRetired((ifname) => {
	names.delete(ifname);
	retiredAt.set(ifname, ++retirements);
});

/** Call before a read of the modem list; pass the result to `nameModemLinks`. */
export function modemListReadStarts(): number {
	return retirements;
}

/**
 * A read that began at `started` is in the modem rows now: name the links of
 * the modems it read. That is every row after a read of the whole list, and
 * the one row `only` after a read of a single modem; the other rows were not
 * read then and name nothing.
 *
 * A row whose interface lost its network device since the read began is not
 * used either: the read saw the device that is gone.
 */
export function nameModemLinks(started: number, only?: number): void {
	const rows = Object.entries(getModems())
		.filter(([, modem]) => modem.ifname !== "")
		.map(([id, modem]) => ({
			id: Number(id),
			ifname: modem.ifname,
			tag: modemIdentityTagForId(Number(id)),
		}));
	const sharing = new Map<string, number>();
	for (const { tag } of rows) {
		if (tag !== undefined) sharing.set(tag, (sharing.get(tag) ?? 0) + 1);
	}
	for (const tag of reportedShared) {
		if ((sharing.get(tag) ?? 0) < 2) reportedShared.delete(tag);
	}
	for (const [tag, modems] of sharing) {
		if (modems < 2) continue;
		// Also for a link that had the tag to itself until now.
		for (const name of names.values()) if (name.tag === tag) name.alone = false;
		if (reportedShared.has(tag)) continue;
		reportedShared.add(tag);
		logger.warn(
			"Two modems report the same identity; their settings follow the USB port",
			{ module: "modems", modems },
		);
	}

	for (const { id, ifname, tag } of rows) {
		if (only !== undefined && id !== only) continue;
		if ((retiredAt.get(ifname) ?? 0) > started) continue;
		names.set(ifname, {
			tag,
			alone: tag !== undefined && sharing.get(tag) === 1,
			witness: netdevWitness(ifname),
			listed: true,
		});
	}
	if (only !== undefined) return;
	const listed = new Set(rows.map((row) => row.ifname));
	for (const [ifname, name] of names) {
		if (listed.has(ifname) || !name.listed) continue;
		name.listed = false;
		logger.info(
			"A modem left the modem list while its link is up; the link keeps that modem's settings",
			{ module: "modems", ifname },
		);
	}
}

/** The name this interface's network device was given, if it still has it. */
function nameOf(ifname: string): LinkName | undefined {
	const name = names.get(ifname);
	if (name === undefined) return undefined;
	const now = netdevWitness(ifname);
	const same =
		name.witness === undefined
			? now === undefined
			: now !== undefined && netdevEvidenceContinues(name.witness, now);
	if (same) return name;
	// Another network device than the one that was named.
	names.delete(ifname);
	return undefined;
}

/** The tag of the modem behind this interface, when it is that modem's alone. */
export function modemUnitTagForIfname(ifname: string): string | undefined {
	const name = nameOf(ifname);
	return name?.alone === true ? name.tag : undefined;
}

/** Whether a read of the modem list has named the modem behind this interface. */
export function isModemLinkNamed(ifname: string): boolean {
	return nameOf(ifname) !== undefined;
}

/** The interfaces whose modem a read of the modem list has named. */
export function namedModemLinks(): string[] {
	return [...names.keys()].filter(isModemLinkNamed);
}

/** Tests only. */
export function resetModemUnitKeys(): void {
	names.clear();
	retiredAt.clear();
	reportedShared.clear();
}
