/*
    CeraUI - web UI for the CERALIVE project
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

import { isIP } from "node:net";

// Resolving the bonded link set for a launch and publishing it, IP list plus
// bind-map sidecar, before anything is spawned.

import { isLocalIp } from "../../../helpers/ip-addresses.ts";
import { logger } from "../../../helpers/logger.ts";
import { netdevPresence } from "../../network/netdev-lifetime.ts";
import { noteListLanded } from "../../network/roaming-list-adoption.ts";
import {
	applyRoamingMoveMarks,
	noteRoamingListLanded,
} from "../../network/roaming-move-mark.ts";
import {
	wifiCarrierDownState,
	wifiCarrierLostMark,
} from "../../network/wifi-carrier-lost.ts";
import type { BondEntry } from "../bind-map.ts";
import {
	type BindMapPublication,
	isBindMapWriterSettled,
} from "../bind-map-writer.ts";
import { bondRowClock, bondRowHeldSince } from "../bond-row-age.ts";
import {
	LINK_CARRYING_EVIDENCE_MS,
	LINK_CARRYING_SHOW_MS,
} from "../link-progress.ts";
import { buildLinkTelemetry } from "../link-telemetry.ts";
import type { LinkTelemetryMessage } from "../link-telemetry-rows.ts";
import {
	type BondCheck,
	captureBond,
	genSrtlaBondEntries,
	genSrtlaBondEntriesForLocalIpAddress,
	interfacesOnSubnet,
	onSrtlaListLanded,
	publishSrtlaBond,
} from "../srtla.ts";

export type SrtlaIpPreparationDeps = {
	readonly isLocal: (address: string) => boolean;
	/** Bonded links on the receiver's subnet: a subset of `bondedList`. */
	readonly localList: (address: string) => BondEntry[];
	readonly bondedList: () => BondEntry[];
	readonly writeList: (
		entries: readonly BondEntry[],
		current: BondCheck,
		localReceiver?: string,
	) => Promise<BindMapPublication>;
	/** A Wi-Fi link whose radio has lost its access point (the carrier watch). */
	readonly carrierLost?: (ifname: string) => boolean;
	/** A Wi-Fi link whose carrier is down right now, marked or not. */
	readonly carrierDown?: (ifname: string) => boolean;
	/** Interfaces the sender's telemetry shows carrying the stream right now. */
	readonly carryingIfaces?: () => ReadonlySet<string>;
	/** The clock row ages are measured on (`bondRowClock`, monotonic). */
	readonly now?: () => number;
	/** The writer has nothing in flight, waiting or stale (`isBindMapWriterSettled`). */
	readonly writerSettled?: () => boolean;
	/** Every interface on the receiver's subnet, bonded or not. */
	readonly onSubnet?: (address: string) => string[];
	/**
	 * The roaming-move rule on the final list (`network/roaming-move-mark.ts`):
	 * the entries to write, whether the marks it applied still hold, and what
	 * to record once the write settled.
	 */
	readonly roamingMoveRule?: (entries: BondEntry[]) => {
		readonly entries: BondEntry[];
		readonly holds: () => boolean;
		readonly settle: (publication: BindMapPublication) => void;
	};
	/** Told when a private receiver gets the whole bond (launch only). */
	readonly warnWholeBond?: (
		receiver: string,
		outsideBond: readonly string[],
	) => void;
};

const defaultSrtlaIpPreparationDeps: SrtlaIpPreparationDeps = {
	isLocal: isLocalIp,
	localList: genSrtlaBondEntriesForLocalIpAddress,
	bondedList: genSrtlaBondEntries,
	writeList: (entries, current, localReceiver) =>
		publishSrtlaBond(entries, undefined, {
			current,
			...(localReceiver === undefined ? {} : { localReceiver }),
		}),
	onSubnet: interfacesOnSubnet,
	warnWholeBond: (receiver, outsideBond) =>
		logger.warn(
			`Receiver ${receiver} is a private address and no bonded link is on its subnet; offering every bonded link in case it is routed (on its subnet but out of the bond: ${outsideBond.length > 0 ? outsideBond.join(", ") : "none"})`,
			{ receiver, outsideBond },
		),
};

/*
  A WI-FI LINK WITHOUT CARRIER CARRIES NOTHING, UNLESS NOTHING ELSE CAN.

  A radio that lost its access point keeps its netif row until the next poll,
  and the sender would keep assigning packets to it. The carrier watch marks it
  (`network/wifi-carrier-lost.ts`), and a live refresh leaves it out of the
  list for whichever receiver this bond serves (a LAN receiver's subnet subset
  included). It is left out only while another entry of the same address
  family is carrying: one that is not marked, whose carrier is not down right
  now, that the sender's own telemetry shows carrying the stream (a fresh row
  with `carrying: true`, so a link that is up but cannot reach the receiver is
  no backup), whose interface and address have been in every applied
  publication for longer than that flag's window (so its progress was made on
  the socket for this address, not on one an address change replaced), and
  that is not a CLAT translator row
  (write-time revalidation may still drop those). Without that evidence nothing
  counts as a backup. The telemetry's `carrying` is transmit progress over a
  short dwell, not a receiver acknowledgement: a backup that stops delivering
  inside that dwell while a radio loses its AP can still let the radio go, at
  the cost of one re-registration when it returns. Otherwise the list keeps those entries: an empty list, or one
  with only links the receiver cannot be reached over, would make the sender
  drop its last usable connection, and radios that lost one access point
  together usually re-associate within a second or two with their sockets
  intact. (A working CLAT backup therefore does not displace a marked radio:
  the conservative choice, as before this rule.)

  Each entry's state is read once per publication, so one refresh cannot judge
  an entry two ways.

  The rule applies only to the stream session's own live refresh
  (`carrierRule`), whose sender is reloaded right after the write settles. A
  launch (manual start, restoration) ignores marks, because nothing would bring
  a link left out there back, and so does the ingest forwarder's refresh,
  whose sender is reloaded on its own schedule. While the writer is retrying
  or has a publication in flight, nothing counts as a backup: settlement order
  can still change which rows the sender holds.
*/
function liveFor(
	ifname: string,
	read: (
		ifname: string,
	) => { readonly ifindex: number | undefined } | undefined,
): boolean {
	const state = read(ifname);
	if (state === undefined) return false;
	// State binds the netdev it was set on; an unreadable index fails open.
	return (
		state.ifindex === undefined ||
		netdevPresence.ifindex(ifname) === state.ifindex
	);
}

const liveCarrierLost = (ifname: string) =>
	liveFor(ifname, wifiCarrierLostMark);
const liveCarrierDown = (ifname: string) =>
	liveFor(ifname, wifiCarrierDownState);

// Every list that reaches disk, the writer's own repairs included, tells the
// roaming-move marks what the sender would read next.
onSrtlaListLanded((entries, publication) => {
	noteRoamingListLanded(
		entries,
		publication.ok ? publication.generation : undefined,
	);
	noteListLanded(entries, publication.changed);
});

/** A roaming-move mark binds the netdev it was set on, like a carrier mark. */
const liveRoamingMoveRule = (entries: BondEntry[]) =>
	applyRoamingMoveMarks(entries, (ifname, ifindex) =>
		liveFor(ifname, () => ({ ifindex })),
	);

/** The fresh telemetry rows that are carrying. Stale or missing: none. */
export function carryingIfacesFrom(
	telemetry: LinkTelemetryMessage | null,
): ReadonlySet<string> {
	if (!telemetry || telemetry.stale) return new Set();
	return new Set(
		telemetry.links
			.filter((row) => !row.stale && row.carrying === true)
			.map((row) => row.iface),
	);
}

/*
  A survivor's `iface ip` row must have been in every IP list the sender read
  (`bond-row-age.ts`, stamped when the writer settles) for longer than the
  telemetry's carrying window plus its largest snapshot gap: `carrying` means
  progress within LINK_CARRYING_SHOW_MS over snapshots at most
  LINK_CARRYING_EVIDENCE_MS apart, so that progress was made while the sender
  held this address. (It assumes the sender's reload follows the settled write
  within the snapshot gap, which the session's refresh does at once.)
*/
export const SURVIVOR_ROW_AGE_MS =
	LINK_CARRYING_SHOW_MS + LINK_CARRYING_EVIDENCE_MS;

function withoutDeafWifi(
	entries: BondEntry[],
	carrierLost: (ifname: string) => boolean,
	carrierDown: (ifname: string) => boolean,
	carryingIfaces: () => ReadonlySet<string>,
	now: number,
	writerSettled: () => boolean,
): BondEntry[] {
	const state = new Map(
		entries.map((entry) => [
			entry,
			{ lost: carrierLost(entry.iface), down: carrierDown(entry.iface) },
		]),
	);
	const deaf = entries.filter((entry) => state.get(entry)?.lost);
	if (deaf.length === 0) return entries;
	const family = (entry: BondEntry) => isIP(entry.ip);
	const settled = writerSettled();
	const carrying = carryingIfaces();
	const heldLongEnough = (entry: BondEntry) => {
		const since = bondRowHeldSince(entry);
		return since !== undefined && now - since >= SURVIVOR_ROW_AGE_MS;
	};
	const carriers = new Set(
		entries
			.filter((entry) => {
				const s = state.get(entry);
				return (
					settled &&
					entry.parentIface === undefined &&
					!s?.lost &&
					!s?.down &&
					carrying.has(entry.iface) &&
					heldLongEnough(entry)
				);
			})
			.map(family),
	);
	const kept = deaf.filter((entry) => !carriers.has(family(entry)));
	if (kept.length > 0) {
		logger.info("Wi-Fi links without carrier kept: no other bond link", {
			ifnames: kept.map((entry) => entry.iface),
		});
	}
	return entries.filter(
		(entry) => !state.get(entry)?.lost || kept.includes(entry),
	);
}

/*
  WHICH LINKS A RECEIVER GETS.

  The bond is the user's: the per-link bond toggles (and every other exclusion
  `isBondCandidate` applies) decide the candidate set for every receiver.

  A private or link-local IPv4 receiver narrows that set to the bonded links on
  its subnet, because a modem cannot reach a LAN address. When no bonded link
  shares its subnet the receiver may still be routed (a venue VLAN behind the
  Wi-Fi's gateway, a host route), so it gets the whole bond, as a hostname
  resolving to the same address already does; the log says so and names any
  link on its subnet that is out of the bond. Only an empty bond refuses a
  launch.
*/
/** Mask the MAC an `enx`/`wlx` name carries, keeping the vendor half. */
export function maskMacDerivedIfname(name: string): string {
	return name.replace(
		/^(enx|wlx)([0-9a-f]{6})[0-9a-f]{6}$/i,
		(_match, prefix: string, vendor: string) => `${prefix}${vendor}******`,
	);
}

function selectReceiverLinks(
	srtlaAddr: string,
	deps: SrtlaIpPreparationDeps,
	purpose: "launch" | "refresh",
): { entries: BondEntry[]; localReceiver?: string } {
	const bonded = deps.bondedList();
	if (!deps.isLocal(srtlaAddr)) return { entries: bonded };
	const onSubnet = deps.localList(srtlaAddr);
	if (onSubnet.length > 0)
		return { entries: onSubnet, localReceiver: srtlaAddr };
	if (purpose === "launch" && bonded.length > 0) {
		const outside = (deps.onSubnet?.(srtlaAddr) ?? [])
			.filter((name) => !bonded.some((entry) => entry.iface === name))
			.map(maskMacDerivedIfname);
		deps.warnWholeBond?.(srtlaAddr, outside);
	}
	return { entries: bonded };
}

/**
 * The source addresses a launch toward `srtlaAddr` would bond right now, by
 * the same selection the launch makes (a private receiver's subnet links, or
 * the whole bond). Read-only: it publishes and logs nothing.
 */
export function receiverLinkSources(
	srtlaAddr: string,
	deps: SrtlaIpPreparationDeps = defaultSrtlaIpPreparationDeps,
): string[] {
	return selectReceiverLinks(srtlaAddr, deps, "refresh").entries.map(
		(entry) => entry.ip,
	);
}

/**
 * Publish the launch or live bond. A launch requires at least one link.
 *
 * The returned publication is what tells the caller whether a SIGHUP is owed and
 * whether the spawn may carry `--bind-map`. A live refresh publishes an empty
 * set to withdraw the last link.
 */
export async function prepareSrtlaIpAddresses(
	srtlaAddr: string,
	deps: SrtlaIpPreparationDeps = defaultSrtlaIpPreparationDeps,
	purpose: "launch" | "refresh" = "launch",
	options: { readonly carrierRule?: boolean } = {},
): Promise<BindMapPublication> {
	const at = (deps.now ?? bondRowClock)();
	const { entries: collected, localReceiver } = selectReceiverLinks(
		srtlaAddr,
		deps,
		purpose,
	);
	const liveRefresh = purpose === "refresh" && options.carrierRule === true;
	const final = liveRefresh
		? withoutDeafWifi(
				collected,
				deps.carrierLost ?? liveCarrierLost,
				deps.carrierDown ?? liveCarrierDown,
				deps.carryingIfaces ?? (() => carryingIfacesFrom(buildLinkTelemetry())),
				at,
				deps.writerSettled ?? isBindMapWriterSettled,
			)
		: collected;
	// Last, on the list the sender would get: a survivor that another rule
	// filtered away cannot let a roaming radio go.
	const moves = liveRefresh
		? (deps.roamingMoveRule ?? liveRoamingMoveRule)(final)
		: undefined;
	const entries = moves?.entries ?? final;
	if (purpose === "launch" && entries.length === 0) {
		throw new Error("no_available_network_connections");
	}
	const bond = captureBond(
		entries,
		localReceiver === undefined
			? deps.bondedList
			: () => deps.localList(srtlaAddr),
	);
	// A list that leaves a link out for a roaming move is renamed into place,
	// and the sender told to reload it, only while that mark still holds: a
	// mark that ended during the write has its reversal queued behind it.
	const current: BondCheck =
		moves === undefined
			? bond
			: Object.assign(() => bond() && moves.holds(), {
					rows: (rows: readonly BondEntry[]) =>
						bond.rows(rows) && moves.holds(),
				});
	const publication = await deps.writeList(entries, current, localReceiver);
	moves?.settle(publication);
	return publication;
}
