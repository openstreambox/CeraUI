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
import { whileModemLinksWait } from "../../network/modem-listing-hold.ts";
import {
	netdevCarrierUp,
	netdevPresence,
} from "../../network/netdev-lifetime.ts";
import { noteListLanded } from "../../network/roaming-list-adoption.ts";
import {
	applyRoamingMoveMarks,
	type CarrierVerdict,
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
	/** The kernel's carrier flag of any link, read now (`netdevCarrierUp`). */
	readonly carrierUp?: (ifname: string) => boolean;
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
	 * to record once the write settled. `carrier` is the carrier rule's
	 * verdict on the same list.
	 */
	readonly roamingMoveRule?: (
		entries: BondEntry[],
		carrier: CarrierVerdict,
	) => {
		readonly entries: BondEntry[];
		readonly holds: () => boolean;
		readonly settle: (publication: BindMapPublication) => void;
	};
	/**
	 * Links that are about to be decided (`whileModemLinksWait`): a launch that
	 * has no link waits for them, until `usable` says it has one and for a
	 * bounded time. Resolves to whether it waited.
	 */
	readonly whileLinksWait?: (usable: () => boolean) => Promise<boolean>;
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
  carrier is up right now (the carrier watch's word for a Wi-Fi station and
  the kernel's carrier flag for every link, so an Ethernet cable pulled since
  the last interface poll is no backup), that is not a CLAT translator row
  (write-time revalidation may still drop those), whose interface and address
  have been in every applied publication for SURVIVOR_ROW_AGE_MS, and whose
  own sender link, in a fresh report from the sender
  (`sender-link-report.ts`), is registered, not timed out and not held out of
  the payload rotation. Whether that link has carried media lately is no input: a
  sender that parks a low-rate stream on one radio leaves the other idle as
  its normal state, and an idle link still exchanges a keepalive with the
  receiver every second.

  The evidence is per address: the report link must name the entry's interface
  and link id and carry its address, so an interface's other address family,
  the address it had before a new lease, or the device that held the name and
  address before, lends nothing. Without a fresh report
  nothing is known and nothing counts as a backup; the same holds for a
  sender that does not report the stall flag.

  What the evidence cannot show: a registered link whose path died upstream
  reads as registered until the sender's connection timeout (15 s as CeraUI
  starts it), and one that answers keepalives but drops media reads so for
  good. Such a backup lets the radio go, and the stream then depends on the
  sender's own stall handling until the radio is back and registered again.

  The decision to let a radio go is logged with the backup that allowed it
  and how long the sender has held that backup's row. It is logged here,
  before the roaming-move rule and before the list is written: that rule can
  still take the backup out, a write can still be refused, and the next
  refresh decides again. A marked radio that neither line names was not
  judged here: it was already out of the collected list (the interface poll
  drops a radio that is not running, with no backup test).

  Otherwise the list keeps the marked entries, and one log line names what
  each other entry of their family was missing: an empty list, or one with
  only links the receiver cannot be reached over, would make the sender drop
  its last usable connection, and radios that lost one access point together
  usually re-associate within a second or two with their sockets intact. The
  rule never takes the last entry of a family out: its backup is an entry
  that stays. (A working CLAT backup therefore does not displace a marked
  radio: the conservative choice, as before this rule.)

  Each entry's state is read once per publication, so one refresh cannot judge
  an entry two ways. A backup is judged when the list is prepared: evidence
  that is fresh then is not judged again while the list is written and the
  sender reloads.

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

  Both removals are judged on the one list that results, so the carrier rule
  hands the move rule its verdict (`CarrierVerdict`). A link that backs a
  marked radio here may itself be marked for a roaming move. When every
  backup one of the radios taken out here has in an address family sits on
  that link's interface (`onlyBackup`), the link stays and the move is refused
  for this round: the move can wait, and the radio without carrier would
  otherwise have left on the word of a link that left with it. When another
  link backs the radio too, both leave. And a marked radio that stays for
  want of a backup is no survivor for a move: an ACK from before it lost its
  access point proves nothing about it now. The move rule reads that from the
  carrier mark itself, in every check it makes (`roaming-move-mark.ts`).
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
const liveRoamingMoveRule = (entries: BondEntry[], carrier: CarrierVerdict) =>
	applyRoamingMoveMarks(
		entries,
		(ifname, ifindex) => liveFor(ifname, () => ({ ifindex })),
		carrier,
	);

/*
  A backup's row (`bond-row-age.ts`: its interface, address and link id,
  stamped when the writer settles) must have been in every IP list the sender
  read for SURVIVOR_ROW_AGE_MS, and the report that vouches for it must have
  been received at least REPORT_AFTER_LISTING_MS after that stamp. A link
  that left the list and came back under the same address has a new socket,
  and a report from before the sender applied the reload still shows the old
  one registered.

  The sender starts reading a list when the reload signal arrives. With a
  bind map that read runs beside its event loop and tries again, for up to
  2 s, while the list and the map do not match yet. What it read is applied
  at the end of the next once-a-second pass, after that pass has pushed its
  report. With a prompt signal and a first read that matches, the first push
  that can show a re-listed row's new socket leaves 1 to 2 s after the write.
  (On a ROCK 5B+ with two Wi-Fi radios the receiver logged a re-listed link's
  registration 27 to 993 ms after the list write: 66 relists, median 349 ms.)

  The row age is longer than that second on purpose. The stamp is the write,
  not the reload the sender took: a signal whose delivery fails is sent again
  after SRTLA_RELOAD_RETRY_DELAY_MS, the sender's read can try again, and a
  push or a pass can be late or go missing. A push sampled before the reload
  can then arrive a second or more after the stamp and still show the old
  socket registered. A row age of one second would count it at once; 2.5 s
  gives later pushes time to replace it.

  This is an allowance, not a proof. The sender does not date its pushes on a
  clock this process can compare and does not say which list it has applied,
  so a reload it took late, or a push with none after it, still counts at
  2.5 s. Closing that needs the row dated from the list the sender has
  applied, not from the write.
  (The session's refresh reloads the sender right after the settled write.)
*/
export const SURVIVOR_ROW_AGE_MS = SENDER_LINK_REPORT_FRESH_MS;
export const REPORT_AFTER_LISTING_MS = 1_000;

/**
 * What kept another entry from counting as a marked link's backup, in the
 * order an entry is checked: the first one that applies is the one named.
 * (An answer of the sender's report that is missing here does not compile.)
 */
export const BACKUP_SHORTFALLS = [
	"list-write-pending",
	"translator-row",
	"carrier-lost",
	"carrier-down",
	"row-age",
	"no-sender-report",
	"stale-sender-report",
	"not-in-sender-report",
	"not-registered",
	"timed-out",
	"stall-state-unknown",
	"stall-gated",
	"payload-gated",
	"report-before-reload",
] as const;
export type BackupShortfall = (typeof BACKUP_SHORTFALLS)[number];

/** What the carrier rule leaves, and what it tells the rule that runs next. */
type CarrierRuleResult = {
	readonly entries: BondEntry[];
	readonly verdict: CarrierVerdict;
};

function withoutDeafWifi(
	entries: BondEntry[],
	carrierLost: (ifname: string) => boolean,
	carrierDown: (ifname: string) => boolean,
	carrierUp: (ifname: string) => boolean,
	senderLinks: () => SenderLinkReport | undefined,
	now: number,
	writerSettled: () => boolean,
): CarrierRuleResult {
	const lost = new Map(
		entries.map((entry) => [entry, carrierLost(entry.iface)]),
	);
	const deaf = entries.filter((entry) => lost.get(entry));
	if (deaf.length === 0)
		return {
			entries,
			verdict: { onlyBackup: () => false },
		};
	// Only a publication with a marked radio reads the other links' carrier.
	const state = new Map(
		entries.map((entry) => [
			entry,
			{
				lost: lost.get(entry) === true,
				down:
					lost.get(entry) === true ||
					carrierDown(entry.iface) ||
					!carrierUp(entry.iface),
			},
		]),
	);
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
		if (verdict !== "registered") return verdict;
		if (
			report === undefined ||
			report.receivedAt - since < REPORT_AFTER_LISTING_MS
		)
			return "report-before-reload";
		return undefined;
	};
	const judged = new Map(entries.map((entry) => [entry, shortfall(entry)]));
	const backedUp = new Set(
		entries.filter((entry) => judged.get(entry) === undefined).map(family),
	);
	const kept = deaf.filter((entry) => !backedUp.has(family(entry)));
	const left = deaf.filter((entry) => !kept.includes(entry));
	if (left.length > 0) {
		// The counterpart of the line below: which link lets each radio go, and
		// how long the sender has held its row. It is this rule's decision, not
		// the written list: the roaming-move rule runs after it and can still
		// take the named backup out, and the write can be refused or replaced by
		// a newer one. The line's own fields are about the first radio; of its
		// family's backups the one listed longest stands for them.
		const backups = entries
			.filter((entry) => judged.get(entry) === undefined)
			.filter((entry) => left.some((link) => family(link) === family(entry)))
			.map((entry) => ({
				ifname: entry.iface,
				family: family(entry),
				row_age_ms: Math.round(now - (bondRowHeldSince(entry) ?? now)),
			}));
		const first = left[0];
		const oldest = backups
			.filter((backup) => first && backup.family === family(first))
			.reduce<(typeof backups)[number] | undefined>(
				(a, b) => (a && a.row_age_ms >= b.row_age_ms ? a : b),
				undefined,
			);
		logger.info(
			"Wi-Fi links without carrier to be left out: backup link registered",
			{
				ifname: first?.iface,
				backup: oldest?.ifname,
				row_age_ms: oldest?.row_age_ms,
				// How long ago the sender's report that vouches for the backups came.
				report_age_ms:
					report === undefined
						? undefined
						: Math.round(now - report.receivedAt),
				ifnames: left.map((entry) => entry.iface),
				backups,
			},
		);
	}
	if (kept.length > 0) {
		// The line's own fields are about the first kept link: the other entries
		// of its address family, and of those the one that got furthest through
		// the checks stands for them in `missing`.
		const first = kept[0];
		const others = entries
			.filter((entry) => !kept.includes(entry))
			.filter((entry) => first && family(first) === family(entry))
			.map((entry) => judged.get(entry));
		const nearest = BACKUP_SHORTFALLS.filter((name) =>
			others.includes(name),
		).at(-1);
		logger.info("Wi-Fi links without carrier kept: no backup link", {
			// A support download keeps these two fields of the line and no lists.
			ifname: first?.iface,
			missing: nearest ?? "no-other-link",
			ifnames: kept.map((entry) => entry.iface),
			// Every entry of a kept link's address family and what it lacks as a
			// backup. A kept link itself reads `carrier-lost`, or
			// `list-write-pending` like every entry while the writer is unsettled.
			links: entries
				.filter((entry) => kept.some((link) => family(link) === family(entry)))
				.map((entry) => ({
					ifname: entry.iface,
					family: family(entry),
					missing: judged.get(entry),
				})),
		});
	}
	// A radio is left out only with a backup in its family, so the backups
	// counted below are never none.
	const leftOut = deaf.filter((entry) => !kept.includes(entry));
	return {
		entries: entries.filter(
			(entry) => !state.get(entry)?.lost || kept.includes(entry),
		),
		verdict: {
			// Every backup that a radio left out has, in one of its address
			// families, is on `ifname`: without that link it would have stayed.
			onlyBackup: (ifname) =>
				leftOut.some((radio) =>
					entries
						.filter(
							(entry) =>
								judged.get(entry) === undefined &&
								family(entry) === family(radio),
						)
						.every((backup) => backup.iface === ifname),
				),
		},
	};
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
	let { entries: collected, localReceiver } = selectReceiverLinks(
		srtlaAddr,
		deps,
		purpose,
	);
	// A launch without any link is refused. Not while a modem's link only waits
	// for the modem list: that takes seconds and has a bound, and the link may
	// be all this box has. The launch goes on with the first link it gets.
	if (purpose === "launch" && collected.length === 0) {
		const waited = await (deps.whileLinksWait ?? whileModemLinksWait)(
			() => selectReceiverLinks(srtlaAddr, deps, "refresh").entries.length > 0,
		);
		if (waited) {
			({ entries: collected, localReceiver } = selectReceiverLinks(
				srtlaAddr,
				deps,
				purpose,
			));
		}
	}
	const liveRefresh = purpose === "refresh" && options.carrierRule === true;
	const carrier = liveRefresh
		? withoutDeafWifi(
				collected,
				deps.carrierLost ?? liveCarrierLost,
				deps.carrierDown ?? liveCarrierDown,
				deps.carrierUp ?? netdevCarrierUp,
				deps.senderLinks ?? senderLinkReport,
				at,
				deps.writerSettled ?? isBindMapWriterSettled,
			)
		: undefined;
	const final = carrier?.entries ?? collected;
	// Last, on the list the sender would get: a survivor that another rule
	// filtered away cannot let a roaming radio go, and a link the carrier
	// rule's removals rest on does not go either.
	const moves = carrier
		? (deps.roamingMoveRule ?? liveRoamingMoveRule)(final, carrier.verdict)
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
