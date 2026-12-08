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

  TWO MODEMS, ONE TAG. Two present modems that report the same equipment
  identifier cannot be told apart by it. The tag is then used for neither, so
  one modem's setting can never apply to the other, and the log says so once.
*/

import { logger } from "../../helpers/logger.ts";

import { modemIdentityTagForId } from "./mode-choice-identity.ts";
import { getModems } from "./modems-state.ts";

const reportedShared = new Set<string>();

function listedModems(): Array<{ ifname: string; tag: string | undefined }> {
	return Object.entries(getModems()).map(([id, modem]) => ({
		ifname: modem.ifname,
		tag: modemIdentityTagForId(Number(id)),
	}));
}

/** The tag of the modem behind this interface, when it is that modem's alone. */
export function modemUnitTagForIfname(ifname: string): string | undefined {
	const modems = listedModems();
	const tag = modems.find((modem) => modem.ifname === ifname)?.tag;
	if (tag === undefined) return undefined;
	const sharing = modems.filter((modem) => modem.tag === tag);
	if (sharing.length === 1) {
		reportedShared.delete(tag);
		return tag;
	}
	if (!reportedShared.has(tag)) {
		reportedShared.add(tag);
		logger.warn(
			"Two modems report the same identity; their settings follow the USB port",
			{ module: "modems", modems: sharing.length },
		);
	}
	return undefined;
}

/** Whether the modem list names a modem behind this interface. */
export function isModemListed(ifname: string): boolean {
	return listedModems().some((modem) => modem.ifname === ifname);
}

/** The interfaces of the modems in the modem list. */
export function listedModemIfnames(): string[] {
	return listedModems().map((modem) => modem.ifname);
}

/** Tests only. */
export function resetModemUnitKeys(): void {
	reportedShared.clear();
}
