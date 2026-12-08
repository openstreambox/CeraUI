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
  |                      |                                   | an unknown modem on that port     |                                  |
  | pointer              | beside the port entry when the    | with its port entry; when its     | keeps it and ignores it; when it |
  | `<modem>@<port>`     | modem is known; once for a port   | modem's setting is filed on       | clears the port entry, the       |
  |                      | entry without one, by the first   | another port or cleared; when it  | pointer points at nothing and    |
  |                      | known modem seen there that has   | points at nothing and the modem   | does not count                   |
  |                      | no setting of its own             | list is read                      |                                  |
  | pointer by itself    | from a pointer, when the port     | when its modem's setting is filed | keeps it and ignores it          |
  | `<modem>@`           | entry it points at is taken or    | or cleared                        |                                  |
  |                      | cleared for another known modem   |                                   |                                  |

  A POINTER ONLY POINTS. It counts while its port entry exists, and the value is
  the port entry's. A release that knows only port entries so keeps the last
  word: an entry it cleared stays cleared when this release runs again, and a
  value it changed is the value.

  A PORT ENTRY WITH A POINTER BELONGS TO THAT MODEM. Another known modem on the
  same port does not get it. A modem that is not known by itself (not listed
  yet, or without a key in this boot) is decided by the port entry alone, and
  filing or clearing for it touches the port entry and nothing else, exactly as
  a release without these keys does.

  This module is pure. It knows keys, not what is stored under them, and plans
  a change as steps for the caller's store.
*/

const SEPARATOR = "@";

/** The keys one modem's setting is looked up under. */
export interface ModemSettingKeys {
	readonly port: string;
	/** Absent for a modem that is not known by itself (yet). */
	readonly device?: string | undefined;
}

/** What a store holds, as far as keys go. */
export interface StoredSettingKeys {
	/** The port entries that exist. */
	readonly ports: ReadonlySet<string>;
	/** Every stored pointer key, whatever it points at. */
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

/** Whether a stored key is a pointer, of any modem. */
export function isModemPointerKey(key: string): boolean {
	return key.indexOf(SEPARATOR) > 0;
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
