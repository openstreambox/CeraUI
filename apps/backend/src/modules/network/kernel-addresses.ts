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
  CAN THE SENDER BIND THIS ADDRESS ON THIS INTERFACE RIGHT NOW?

  A link that comes back (a radio re-associating, a mark clearing) is handed
  to the sender with the address its netif row holds, and a sender reload
  binds a fresh socket to it. That bind fails while the address is not on the
  interface, and for IPv6 also while it is tentative: Linux runs duplicate
  address detection again whenever the carrier returns, and refuses to bind a
  tentative address for about a second. getifaddrs (`os.networkInterfaces`)
  lists tentative addresses, so IPv6 is read from `/proc/net/if_inet6`, whose
  flags say so.

  A leaf: no imports beyond Node's, so the carrier watch's wiring and the bond
  publication can both use it.
*/

import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";

/** IFA_F_DADFAILED and IFA_F_TENTATIVE: the kernel will not bind these. */
const UNBINDABLE_IPV6_FLAGS = 0x08 | 0x40;

export type Inet6Entry = {
	/** 32 lowercase hex digits. */
	readonly address: string;
	readonly ifname: string;
	readonly flags: number;
};

/** One line of `/proc/net/if_inet6`: address, index, prefix, scope, flags, name. */
export function parseIfInet6(text: string): Inet6Entry[] {
	const entries: Inet6Entry[] = [];
	for (const line of text.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length !== 6) continue;
		const [address, , , , flags, ifname] = fields;
		if (!address || !/^[0-9a-f]{32}$/i.test(address) || !flags || !ifname)
			continue;
		const value = Number.parseInt(flags, 16);
		if (!Number.isFinite(value)) continue;
		entries.push({ address: address.toLowerCase(), ifname, flags: value });
	}
	return entries;
}

/** An IPv6 address as 32 lowercase hex digits, or undefined. */
export function expandIpv6(address: string): string | undefined {
	const bare = address.split("%")[0] ?? "";
	if (isIP(bare) !== 6) return undefined;
	let text = bare.toLowerCase();
	// An embedded IPv4 tail (::ffff:192.0.2.1) becomes two hex groups.
	const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
	if (v4) {
		const [a, b, c, d] = v4.slice(1).map(Number) as [
			number,
			number,
			number,
			number,
		];
		text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const [head = "", tail] = text.split("::");
	const left = head === "" ? [] : head.split(":");
	const right = tail === undefined || tail === "" ? [] : tail.split(":");
	const missing = 8 - left.length - right.length;
	if (missing < 0 || (tail === undefined && missing !== 0)) return undefined;
	const groups = [...left, ...Array(missing).fill("0"), ...right];
	return groups.map((group) => group.padStart(4, "0")).join("");
}

export type KernelAddresses = {
	readonly ipv4: (
		ifname: string,
	) => readonly NetworkInterfaceInfo[] | undefined;
	readonly inet6: () => readonly Inet6Entry[] | undefined;
};

const kernel: KernelAddresses = {
	ipv4: (ifname) => networkInterfaces()[ifname],
	inet6: () => {
		try {
			return parseIfInet6(readFileSync("/proc/net/if_inet6", "utf8"));
		} catch {
			return undefined;
		}
	},
};

/**
 * `address` is on `ifname` and bindable now. An address that cannot be read
 * either way counts as bindable, as before this check existed.
 */
export function addressBindable(
	ifname: string,
	address: string,
	source: KernelAddresses = kernel,
): boolean {
	const family = isIP(address);
	if (family === 4) {
		let listed: readonly NetworkInterfaceInfo[] | undefined;
		try {
			listed = source.ipv4(ifname);
		} catch {
			return true;
		}
		return (listed ?? []).some(
			(info) => info.family === "IPv4" && info.address === address,
		);
	}
	if (family !== 6) return true;
	const wanted = expandIpv6(address);
	const table = source.inet6();
	if (wanted === undefined || table === undefined) return true;
	return table.some(
		(entry) =>
			entry.ifname === ifname &&
			entry.address === wanted &&
			(entry.flags & UNBINDABLE_IPV6_FLAGS) === 0,
	);
}

/**
 * Every address a netif row lists (`ip`, `ipv6`) is bindable on `ifname`. No
 * row, or a row without addresses, has nothing to wait for: the bond does not
 * list it.
 */
export function rowAddressesBindable(
	ifname: string,
	row: { readonly ip?: string; readonly ipv6?: string } | undefined,
	source: KernelAddresses = kernel,
): boolean {
	return [row?.ip, row?.ipv6]
		.filter((address): address is string => !!address)
		.every((address) => addressBindable(ifname, address, source));
}
