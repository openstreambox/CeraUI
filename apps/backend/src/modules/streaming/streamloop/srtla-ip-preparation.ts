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
	SENDER_LINK_REPORT_FRESH_MS,
	type SenderLinkReport,
	type SenderLinkVerdict,
	senderLinkReport,
	senderLinkVerdict,
} from "../sender-link-report.ts";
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
	/** The sender's last per-link report, whatever its age (`senderLinkReport`). */
	readonly senderLinks?: () => SenderLinkReport | undefined;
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
  family is registered with the receiver: one that is not marked, whose
  carrier is not down right now, that is not a CLAT translator row
  (write-time revalidation may still drop those), whose interface and address
  have been in every applied publication for SURVIVOR_ROW_AGE_MS, and whose
  own sender link, in a fresh report from the sender
  (`sender-link-report.ts`), is registered, not timed out and not held out by
  the stall latch. Whether that link has carried media lately is no input: a
  sender that parks a low-rate stream on one radio leaves the other idle as
  its normal state, and an idle link still exchanges a keepalive with the
  receiver every second.

  The evidence is per address: the report link must name the entry's interface
  and carry its address, so an interface's other address family, or the
  address it had before a new lease, lends nothing. Without a fresh report
  nothing is known and nothing counts as a backup; the same holds for a
  sender that does not report the stall flag.

  What the evidence cannot show: a registered link whose path died upstream
  reads as registered until the sender's connection timeout (15 s as CeraUI
  starts it), and one that answers keepalives but drops media reads so for
  good. Such a backup lets the radio go, and the stream then depends on the
  sender's own stall handling until the radio is back and registered again.

  Otherwise the list keeps the marked entries, and one log line names what
  each other entry of their family was missing: an empty list, or one with
  only links the receiver cannot be reached over, would make the sender drop
  its last usable connection, and radios that lost one access point together
  usually re-associate within a second or two with their sockets intact. The
  rule never takes the last entry of a family out: its backup is an entry
  that stays. (A working CLAT backup therefore does not displace a marked
  radio: the conservative choice, as before this rule.)

  Each entry's state is read once per publication, so one refresh cannot judge
  an entry two ways.

  The rule applies only to the stream session's own live refresh
  (`carrierRule`), whose sender is reloaded right after the write settles. A
  launch (manual start, restoration) ignores marks, because nothing would bring
  a link left out there back, and so does the ingest forwarder's refresh,
  whose sender is reloaded on its own schedule. While the writer is retrying
  or has a publication in flight, nothing counts as a backup: settlement order
  can still change which rows the sender holds.

  The roaming-move marks (`network/roaming-move-mark.ts`) keep their own,
  stricter test on the list this rule leaves: a planned move is this
  process's own doing, so it waits for a backup that provably delivers
  (payload gate open, an original acknowledged within 1 s). A carrier mark
  is about a radio that already carries nothing, so registration is enough
  for it.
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
onSrtlaListLanded((entries, publication) =>
	noteRoamingListLanded(
		entries,
		publication.ok ? publication.generation : undefined,
	),
);

/** A roaming-move mark binds the netdev it was set on, like a carrier mark. */
const liveRoamingMoveRule = (entries: BondEntry[]) =>
	applyRoamingMoveMarks(entries, (ifname, ifindex) =>
		liveFor(ifname, () => ({ ifindex })),
	);

/*
  A backup's `iface ip` row must have been in every IP list the sender read
  (`bond-row-age.ts`, stamped when the writer settles) for as long as a sender
  report stays fresh. A report that still counts was then received after the
  list with this row reached the sender, so it describes the socket the sender
  opened for this listing, not the one a radio had before it left and came
  back under the same address. (It assumes the sender's reload follows the
  settled write at once, which the session's refresh does.)
*/
export const SURVIVOR_ROW_AGE_MS = SENDER_LINK_REPORT_FRESH_MS;

/** What kept another entry from counting as a marked link's backup. */
export type BackupShortfall =
	| "list-write-pending"
	| "translator-row"
	| "carrier-lost"
	| "carrier-down"
	| "row-age"
	| Exclude<SenderLinkVerdict, "registered">;

function withoutDeafWifi(
	entries: BondEntry[],
	carrierLost: (ifname: string) => boolean,
	carrierDown: (ifname: string) => boolean,
	senderLinks: () => SenderLinkReport | undefined,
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
	const report = senderLinks();
	/** The first thing `entry` is missing as a backup; `undefined`: it counts. */
	const shortfall = (entry: BondEntry): BackupShortfall | undefined => {
		const s = state.get(entry);
		if (!settled) return "list-write-pending";
		if (entry.parentIface !== undefined) return "translator-row";
		if (s?.lost) return "carrier-lost";
		if (s?.down) return "carrier-down";
		const since = bondRowHeldSince(entry);
		if (since === undefined || now - since < SURVIVOR_ROW_AGE_MS)
			return "row-age";
		const verdict = senderLinkVerdict(entry, report, now);
		return verdict === "registered" ? undefined : verdict;
	};
	const judged = new Map(entries.map((entry) => [entry, shortfall(entry)]));
	const backedUp = new Set(
		entries.filter((entry) => judged.get(entry) === undefined).map(family),
	);
	const kept = deaf.filter((entry) => !backedUp.has(family(entry)));
	if (kept.length > 0) {
		logger.info("Wi-Fi links without carrier kept: no other registered link", {
			ifnames: kept.map((entry) => entry.iface),
			// Every entry of a kept link's address family and what it lacks as a
			// backup; a kept link itself reads `carrier-lost`.
			links: entries
				.filter((entry) => kept.some((link) => family(link) === family(entry)))
				.map((entry) => ({
					ifname: entry.iface,
					family: family(entry),
					missing: judged.get(entry),
				})),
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
				deps.senderLinks ?? senderLinkReport,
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
