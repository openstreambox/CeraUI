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
  How a setting stays with a modem whose settings are filed under its USB port.

  A modem without a usable USB serial has its settings filed under the port it
  sits on. A port key can differ from one boot to the next, and it says nothing
  once the modem is moved. So a port entry made for a known modem gets a second
  key beside it, through which the modem finds its entry again on whatever port
  it comes up.

  THE THREE KEY FORMS

  | Form                 | Written                           | Cleared                           | A release without these keys     |
  | -------------------- | --------------------------------- | --------------------------------- | -------------------------------- |
  | port entry           | when a setting is filed for the   | when the setting is cleared for   | reads, writes and clears it; it  |
  | `<port>`             | modem on that port                | the modem it is filed for, or for | is the only form it knows        |
  |                      |                                   | an unknown modem on that port;    |                                  |
  |                      |                                   | when its modem's setting is filed |                                  |
  |                      |                                   | on another port (it moves there)  |                                  |
  | pointer              | beside the port entry when the    | when its modem's setting is       | keeps it and ignores it; when it |
  | `<modem>@<port>`     | modem is known; once for a port   | cleared or filed on another port; | clears the port entry, the       |
  |                      | entry without one, by the first   | when it points at nothing, at a   | pointer points at nothing and    |
  |                      | known modem seen there that has   | read of the modem list in a boot  | does not count                   |
  |                      | no setting of its own             | with a device key; at a start     |                                  |
  |                      |                                   | under another device key          |                                  |
  | pointer by itself    | from a pointer, when the port     | when its modem's setting is filed | keeps it and ignores it          |
  | `<modem>@`           | entry it points at is taken or    | or cleared; at a start under      |                                  |
  |                      | cleared for another known modem   | another device key                |                                  |

  `<modem>` is the modem's key, a dot, and the id of the device key it was made
  under: `lnk_` and 16 hex digits, ".", 8 hex digits.

  A POINTER ONLY POINTS. It counts while its port entry exists, and the value is
  the port entry's. A release that knows only port entries so keeps the last
  word: an entry it cleared stays cleared when this release runs again, and a
  value it changed is the value.

  A PORT ENTRY WITH A POINTER BELONGS TO THAT MODEM. Another known modem on the
  same port does not get it. A modem that is not known by itself (not listed
  yet, or without a key in this boot) is decided by the port entry alone, and
  filing or clearing for it touches the port entry and nothing else, exactly as
  a release without these keys does.

  A POINTER THAT POINTS AT NOTHING IS DROPPED LATE. Clearing a port entry for
  an unknown modem leaves a pointer at it in place: that is what a release
  without these keys does, what a boot without a device key does, and what
  this release does in the seconds before the modem list is read. Such a
  pointer does not count. It is dropped at the next read of the modem list in
  a boot with a device key. Until then, a setting filed again on that same
  port key gives the pointer its entry back, and the modem it names then has
  that setting too, wherever it comes up later.

  A POINTER COUNTS UNDER THE DEVICE KEY IT WAS MADE WITH, AND UNDER NO OTHER.
  A modem's key is made with this device's key (`modem-unit-key.ts`), so under
  another device key no modem can be matched to a stored pointer again. Left in
  place, such a pointer would hold its port entry for a modem nothing can name.
  So every pointer carries the id of its device key, and only pointers with the
  id of the key in use are read. The others take no part, and they are dropped
  at the next start with a usable key, wherever the other key came from: one
  made after the key file was lost, by this release or by one without these
  keys, or a key file that was replaced. Their port entries stay and decide
  alone again. A pointer by itself has no port entry to fall back to, so that
  setting ends with its key.

  Where this release makes the new key itself, it drops every pointer in every
  store first and creates the key afterwards
  (`dropPerModemSettingsOfAnotherKey` in `modem-update-loop.ts`): a stop
  between the two steps leaves neither. In a boot without a usable key nothing
  is dropped.

  This module is pure. It knows keys, not what is stored under them, and plans
  a change as steps for the caller's store.
*/

import { isMintedLinkId } from "./physical-identity.ts";

const SEPARATOR = "@";
const KEY_ID_SEPARATOR = ".";
const KEY_ID_RE = /^[0-9a-f]{8}$/;

/** The keys one modem's setting is looked up under. */
export interface ModemSettingKeys {
	readonly port: string;
	/**
	 * The modem as its pointers name it ({@link pointerOwner}). Absent for a
	 * modem that is not known by itself (yet).
	 */
	readonly device?: string | undefined;
}

/**
 * The modem as its pointers name it: its own key and the id of the device key
 * that key was made under. `undefined` when either is missing.
 */
export function pointerOwner(
	modemKey: string | undefined,
	deviceKeyId: string | undefined,
): string | undefined {
	if (modemKey === undefined || deviceKeyId === undefined) return undefined;
	return `${modemKey}${KEY_ID_SEPARATOR}${deviceKeyId}`;
}

/** What a store holds, as far as keys go. */
export interface StoredSettingKeys {
	/** The port entries that exist. */
	readonly ports: ReadonlySet<string>;
	/** Every stored pointer made under the device key in use, whatever it points at. */
	readonly pointers: readonly string[];
}

/** One change to a store. `keep` and `point` take the port entry's value. */
export type SettingKeyStep =
	| { readonly do: "keep"; readonly port: string; readonly as: string }
	| { readonly do: "point"; readonly port: string; readonly as: string }
	| { readonly do: "file-port"; readonly port: string }
	| { readonly do: "file-pointer"; readonly key: string }
	| { readonly do: "drop-port"; readonly port: string }
	| { readonly do: "drop-pointer"; readonly key: string };

/** The key that points from a modem to a port entry, or to nothing. */
export function modemPointerKey(device: string, port = ""): string {
	return `${device}${SEPARATOR}${port}`;
}

/**
 * Whether a stored key is a pointer, of any modem and any device key.
 *
 * Only a key that starts with a modem's name in its exact form counts: the
 * form of every link id, a dot, and a device key's id. Anything else with a
 * separator in it was not written here: it is no pointer and no port entry,
 * and it is left as it is.
 */
export function isModemPointerKey(key: string): boolean {
	return pointerDeviceKeyId(key) !== undefined;
}

/** The id of the device key a pointer was made under; `undefined` for any other key. */
export function pointerDeviceKeyId(key: string): string | undefined {
	const at = key.indexOf(SEPARATOR);
	if (at < 0) return undefined;
	const owner = key.slice(0, at);
	const dot = owner.indexOf(KEY_ID_SEPARATOR);
	const id = owner.slice(dot + 1);
	return dot > 0 && isMintedLinkId(owner.slice(0, dot)) && KEY_ID_RE.test(id)
		? id
		: undefined;
}

/** Whether a stored key could be a port entry: it has no separator in it. */
export function isPortEntryKey(key: string): boolean {
	return !key.includes(SEPARATOR);
}

function split(pointer: string): { device: string; port: string } {
	const at = pointer.indexOf(SEPARATOR);
	return { device: pointer.slice(0, at), port: pointer.slice(at + 1) };
}

/** The ports this modem's pointers name; "" for a pointer by itself. */
function pointedPorts(stored: StoredSettingKeys, device: string): string[] {
	return stored.pointers
		.map(split)
		.filter((pointer) => pointer.device === device)
		.map((pointer) => pointer.port);
}

/** The modems whose pointers name this port entry. */
function claimants(stored: StoredSettingKeys, port: string): string[] {
	return stored.pointers
		.map(split)
		.filter((pointer) => pointer.port === port)
		.map((pointer) => pointer.device);
}

/** Pointers that name a port entry which is not stored: they do not count. */
export function pointersAtNothing(stored: StoredSettingKeys): string[] {
	return stored.pointers.filter((pointer) => {
		const { port } = split(pointer);
		return port !== "" && !stored.ports.has(port);
	});
}

/**
 * How many of these pointers hold a setting, and how many of those have no
 * port entry the setting could fall back to when the pointer goes.
 */
export function settingsHeld(
	ports: ReadonlySet<string>,
	pointers: readonly string[],
): { settings: number; withoutPortEntry: number } {
	const held = pointers.map(split).map(({ port }) => port);
	const withoutPortEntry = held.filter((port) => port === "").length;
	return {
		settings: withoutPortEntry + held.filter((port) => ports.has(port)).length,
		withoutPortEntry,
	};
}

/**
 * The modems that have a setting of their own: a pointer by itself, or one at
 * a port entry that is stored.
 */
export function modemsWithOwnSetting(stored: StoredSettingKeys): string[] {
	const devices = stored.pointers
		.map(split)
		.filter(({ port }) => port === "" || stored.ports.has(port))
		.map(({ device }) => device);
	return [...new Set(devices)];
}

/** Where a modem's setting is read from, if it has one. */
export type SettingHome =
	| { readonly port: string; readonly own?: undefined }
	| { readonly own: string; readonly port?: undefined };

function ownHome(
	stored: StoredSettingKeys,
	id: ModemSettingKeys,
): SettingHome | undefined {
	if (id.device === undefined) return undefined;
	const ports = pointedPorts(stored, id.device);
	const live = ports.filter((port) => port !== "" && stored.ports.has(port));
	if (live.includes(id.port)) return { port: id.port };
	const [first] = live;
	if (first !== undefined) return { port: first };
	return ports.includes("") ? { own: modemPointerKey(id.device) } : undefined;
}

/**
 * The stored entry that decides for a modem.
 *
 * Its own first: the port entry its pointer names, or its pointer by itself.
 * Then the entry of the port it sits on, when that is nobody's, or when the
 * modem is not known by itself and the port is all there is to go by.
 */
export function settingHome(
	stored: StoredSettingKeys,
	id: ModemSettingKeys,
): SettingHome | undefined {
	const own = ownHome(stored, id);
	if (own !== undefined) return own;
	if (!stored.ports.has(id.port)) return undefined;
	if (id.device === undefined) return { port: id.port };
	return claimants(stored, id.port).length === 0
		? { port: id.port }
		: undefined;
}

/** Hand the pointers of other modems at this port a life of their own. */
function release(
	stored: StoredSettingKeys,
	port: string,
	device: string,
): SettingKeyStep[] {
	const steps: SettingKeyStep[] = [];
	for (const other of claimants(stored, port)) {
		if (other === device) continue;
		if (stored.ports.has(port))
			steps.push({ do: "keep", port, as: modemPointerKey(other) });
		steps.push({ do: "drop-pointer", key: modemPointerKey(other, port) });
	}
	return steps;
}

/** Drop what the modem has filed anywhere but on `keep`. */
function forget(
	stored: StoredSettingKeys,
	device: string,
	keep?: string,
): SettingKeyStep[] {
	const steps: SettingKeyStep[] = [];
	for (const port of pointedPorts(stored, device)) {
		if (port === keep) continue;
		if (port !== "") {
			steps.push(...release(stored, port, device));
			if (stored.ports.has(port)) steps.push({ do: "drop-port", port });
		}
		steps.push({ do: "drop-pointer", key: modemPointerKey(device, port) });
	}
	return steps;
}

/**
 * File a setting for a modem on the port it sits on.
 *
 * For a known modem the port entry becomes its own: what it had filed on
 * other ports goes, and another modem's pointer at an entry taken or dropped
 * here is kept as a pointer by itself first, so no modem's setting changes
 * but this one's.
 */
export function stepsToFile(
	stored: StoredSettingKeys,
	id: ModemSettingKeys,
): SettingKeyStep[] {
	if (id.device === undefined) return [{ do: "file-port", port: id.port }];
	return [
		...release(stored, id.port, id.device),
		...forget(stored, id.device, id.port),
		{ do: "file-port", port: id.port },
		{ do: "file-pointer", key: modemPointerKey(id.device, id.port) },
	];
}

/**
 * Clear a modem's setting.
 *
 * For a known modem: everything it has filed, on every port, and the entry of
 * the port it sits on when that is nobody's. A port entry that belongs to
 * another modem stays.
 */
export function stepsToClear(
	stored: StoredSettingKeys,
	id: ModemSettingKeys,
): SettingKeyStep[] {
	if (id.device === undefined) {
		return stored.ports.has(id.port)
			? [{ do: "drop-port", port: id.port }]
			: [];
	}
	const steps = forget(stored, id.device);
	const mine = pointedPorts(stored, id.device).includes(id.port);
	if (
		!mine &&
		stored.ports.has(id.port) &&
		claimants(stored, id.port).length === 0
	)
		steps.push({ do: "drop-port", port: id.port });
	return steps;
}

/**
 * Give the entry of the port a known modem sits on to that modem, once.
 *
 * Only an entry that is nobody's, and only to a modem that has no setting of
 * its own: an entry from a release without these keys, or one filed while the
 * modem was not known. Nothing is taken from another modem.
 */
export function stepsToCarry(
	stored: StoredSettingKeys,
	id: ModemSettingKeys,
): SettingKeyStep[] {
	if (
		id.device === undefined ||
		!stored.ports.has(id.port) ||
		claimants(stored, id.port).length > 0 ||
		ownHome(stored, id) !== undefined
	)
		return [];
	return [
		{ do: "point", port: id.port, as: modemPointerKey(id.device, id.port) },
	];
}
