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

import { isIP } from "node:net";

import { isSameSubnet } from "../../helpers/ip-addresses.ts";

import { logger } from "../../helpers/logger.ts";

import {
	clatTranslationFor,
	isClatTunName,
	noteClatRowLeftOut,
	readClatTranslations,
} from "../network/clat-translation.ts";
import {
	cachedDnsAddresses,
	dnsCacheResolve,
	dnsCacheValidate,
} from "../network/dns.ts";
import { queueUpdateGw } from "../network/gateways.ts";
import {
	captureInterface,
	coalesceInterfaceReread,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../network/interface-effect.ts";
import { netdevPresence } from "../network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	isBondIdentityPending,
	isDupIpOnly,
	isHeldOutByModemBlock,
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
	updateNetif,
} from "../network/network-interfaces.ts";
import { isUsbReplacementPending } from "../network/router-cellular-scan.ts";
import { setup } from "../setup.ts";
import {
	isConcurrentApIfname,
	isToolCreatedWifiIfname,
} from "../wifi/wifi-interface-creation.ts";
import { adapterCaptureHook } from "./adapter-leases.ts";
import { type BondEntry, sameMapping } from "./bind-map.ts";
import {
	type BindMapPublication,
	type BindMapWriterDeps,
	defaultBindMapWriterDeps,
	defaultSidecarPath,
	invalidateBindMapReuse,
	isBindMapIpListUncertain,
	oweBindMapReload,
	publishBondMapping,
} from "./bind-map-writer.ts";
import {
	describeBondEntry,
	isBondLinkMappable,
	setBondIdentityResolverForTest,
} from "./bond-entry.ts";
import {
	type BondRowNetdev,
	bondRowNetdevReplaced,
	noteBondRowsInDoubt,
	noteBondRowsWritten,
} from "./bond-row-age.ts";
import { registerSrtlaBond } from "./link-telemetry.ts";
import { signalSenders } from "./streamloop/process-runner.ts";

export { isBondLinkMappable, setBondIdentityResolverForTest };

let receiverIpv6Only = false;

export async function resolveSrtla(addr: string) {
	let srtlaAddr = addr;
	const interfaces = Object.entries(getNetworkInterfaces())
		.filter(([name, entry]) => isBondCandidate(name, entry))
		.map(([, entry]) => entry);
	const hasV4 = interfaces.some((entry) => entry.ip);
	const hasV6 = interfaces.some((entry) => entry.ipv6);

	let addrs: string[] | undefined;
	let fromCache: boolean | undefined;
	let emptyA = false;
	// The cache keeps each family under its own key, so the record type that
	// answered is the one to validate.
	let answered: "a" | "aaaa" | undefined;
	const literal = isIP(addr) !== 0;
	const lookup = async (rrtype: typeof answered, acceptNoData = false) => {
		const result = await dnsCacheResolve(addr, rrtype, acceptNoData);
		answered = rrtype;
		return result;
	};
	try {
		// Resolve the preferred family first; a dropped AAAA query must not hold
		// an IPv4 start open. Fall back to AAAA for an AAAA-only receiver.
		// With no bond candidate yet the address may still be local: A first as
		// well, since only an A answer is stored where a rolled-back release reads it.
		const aaaaFallback =
			!literal && ((hasV4 && hasV6) || interfaces.length === 0);
		let res: Awaited<ReturnType<typeof dnsCacheResolve>>;
		try {
			res = await lookup(
				literal ? undefined : hasV6 && !hasV4 ? "aaaa" : "a",
				aaaaFallback,
			);
		} catch (error) {
			if (!aaaaFallback) throw error;
			res = await lookup("aaaa");
		}
		if (
			aaaaFallback &&
			!res.addrs.some((ip) => isIP(ip) === 4) &&
			(res.fromCache || res.addrs.length === 0)
		) {
			// A lost A keeps cached IPv4. Only a validated empty A can retire
			// it, together with the fresh AAAA answer in one cache update.
			emptyA = !res.fromCache && res.addrs.length === 0;
			res = await lookup("aaaa");
			// Neither family answered: whatever was last known still stands.
			if (emptyA && res.fromCache)
				res = { addrs: cachedDnsAddresses(addr), fromCache: true };
		}
		addrs = res.addrs;
		fromCache = res.fromCache;
	} catch (_err) {
		// A typed lookup reads only its own family. Anything cached for the other
		// one still decides between the last known address and the precise
		// "no compatible address" refusal below.
		const cached = literal ? [] : cachedDnsAddresses(addr);
		if (cached.length === 0) {
			queueUpdateGw();
			throw `Failed to resolve SRTLA addr ${addr}`;
		}
		addrs = cached;
		fromCache = true;
	}

	receiverIpv6Only = addrs.length > 0 && addrs.every((ip) => ip.includes(":"));

	if (fromCache) {
		// Prefer IPv4 for compatibility when available; on a v6-only host keep
		// DNS64/native AAAA answers rather than pinning an unusable A record.
		const ipv4 = addrs.filter((ip) => !ip.includes(":"));
		const ipv6 = addrs.filter((ip) => ip.includes(":"));
		// With no bond candidate, leave admission to IP preparation. It supplies
		// the normal no-network error and still permits a local receiver path.
		const compatible =
			interfaces.length === 0
				? ipv4.length > 0
					? ipv4
					: ipv6
				: hasV4 && ipv4.length > 0
					? ipv4
					: hasV6
						? ipv6
						: [];
		const cachedAddr =
			compatible[Math.floor(Math.random() * compatible.length)];
		if (!cachedAddr) throw `No compatible cached SRTLA address for ${addr}`;
		srtlaAddr = cachedAddr;
		receiverIpv6Only = cachedAddr.includes(":");
		queueUpdateGw();
	} else {
		/* At the moment we don't check that the SRTLA connection was established before
       validating the DNS result. The caching DNS resolver checks for invalid
       results from captive portals, etc, so all results *should* be good already */
		void dnsCacheValidate(
			addr,
			answered,
			emptyA && addrs.some((ip) => isIP(ip) === 6) ? "a" : undefined,
		);
	}

	return srtlaAddr;
}

export function srtlaBindMapPath(): string {
	return setup.bind_map_file ?? defaultSidecarPath(setup.ips_file ?? "");
}

/**
 * A duplicate-IP link joins the bond ONLY when it can be described.
 *
 * Without a row the sender cannot tell it from its twin, so admitting it would
 * put a second identical line in the IP list that the legacy path silently
 * collapses — the exact silent loss this contract exists to end.
 */
function admitEntry(int: NetworkInterface, entry: BondEntry): boolean {
	return !isDupIpOnly(int) || isBondLinkMappable(entry.iface, entry.ip);
}

function collectBondEntries(
	accept: (name: string, int: NetworkInterface) => boolean,
	requireMappableDuplicate: boolean,
	family: "receiver" | "ipv4" = "receiver",
): BondEntry[] {
	const entries: BondEntry[] = [];
	const networkInterfaces = getNetworkInterfaces();
	const preferIpv6 =
		family === "receiver" && receiverIpv6Only && !requireMappableDuplicate;
	for (const name in networkInterfaces) {
		const networkInterface = networkInterfaces[name];
		const ip = requireMappableDuplicate
			? networkInterface?.ip
			: preferIpv6
				? (networkInterface?.ipv6 ?? networkInterface?.ip)
				: (networkInterface?.ip ?? networkInterface?.ipv6);
		if (
			!networkInterface ||
			!ip ||
			isConcurrentApIfname(name) ||
			isToolCreatedWifiIfname(name) ||
			(networkInterface.error & NETIF_ERR_HOTSPOT) !== 0
		)
			continue;
		if (!accept(name, networkInterface)) continue;
		const entry = describeBondEntry(name, ip);
		if (requireMappableDuplicate && !admitEntry(networkInterface, entry))
			continue;
		entries.push(entry);
	}
	return oneEntryPerTranslatedModem(entries, preferIpv6);
}

/*
  ONE BOND ENTRY PER MODEM WHILE ITS IPV6-ONLY BEARER IS TRANSLATED.

  An IPv6-only modem with a live CLAT translation shows up twice: the parent
  with its native IPv6 address and the `clat<N>` TUN with the translator's
  IPv4. Both resolve to the same physical modem and so to the same `linkId`.
  Offering both gives the sender two rows with one id, which it rejects
  (falling back to unique source addresses), and an uplink whose family can
  never reach the receiver. Exactly one of them can carry the stream:

  - an IPv6-only receiver: the parent's native IPv6;
  - an IPv4 receiver: the parent's native IPv4 if it has one (it wins on the
    modem's UI row too), otherwise the translator.

  A TUN entry carries `parentIface` only while its translation is usable, so a
  withdrawn or expired translation leaves the parent as it was.
*/
function oneEntryPerTranslatedModem(
	entries: BondEntry[],
	preferIpv6: boolean,
): BondEntry[] {
	const parents = new Set(
		entries.flatMap((entry) =>
			entry.parentIface === undefined ? [] : [entry.parentIface],
		),
	);
	if (parents.size === 0) return entries;
	const nativeIpv4 = new Set(
		entries
			.filter((entry) => parents.has(entry.iface) && isIP(entry.ip) === 4)
			.map((entry) => entry.iface),
	);
	return entries.filter((entry) => {
		if (entry.parentIface !== undefined)
			return !preferIpv6 && !nativeIpv4.has(entry.parentIface);
		if (!parents.has(entry.iface)) return true;
		return preferIpv6 || nativeIpv4.has(entry.iface);
	});
}

export function genSrtlaBondEntries(): BondEntry[] {
	return collectBondEntries(isBondCandidate, false);
}

/** The bond as an IPv4 receiver gets it, whatever the last receiver was. */
function genIpv4SrtlaBondEntries(): BondEntry[] {
	return collectBondEntries(isBondCandidate, false, "ipv4");
}

function isLocalBondCandidate(
	name: string,
	int: NetworkInterface,
	receiver: string,
): boolean {
	if (
		!int.ip ||
		!int.netmask ||
		!isSameSubnet(receiver, int.ip, int.netmask) ||
		isBondIdentityPending(name, int)
	)
		return false;
	let owner = name;
	let parent = int;
	if (isClatTunName(name)) {
		const translation = clatTranslationFor(name, int.ip);
		if (!translation || !isBondLinkMappable(name, int.ip)) return false;
		const currentParent = getNetworkInterfaces()[translation.parent];
		if (!currentParent) return false;
		owner = translation.parent;
		parent = currentParent;
	}
	return (
		!isUsbReplacementPending(owner) &&
		!isHeldOutByModemBlock(owner, parent) &&
		isBondCandidate(name, int)
	);
}

/** Is this published bond row an IPv4 source on the receiver's subnet? */
function isOnReceiverSubnet(entry: BondEntry, receiver: string): boolean {
	if (isIP(entry.ip) !== 4) return false;
	const int = getNetworkInterfaces()[entry.iface];
	return (
		int?.ip === entry.ip &&
		int.netmask !== undefined &&
		isSameSubnet(receiver, entry.ip, int.netmask)
	);
}

/**
 * The bonded links on a private receiver's subnet.
 *
 * A receiver on the LAN narrows the bond to the rows that share its subnet; it
 * never widens it. The narrowing runs on the finished IPv4 bond (the receiver
 * is an IPv4 literal, whatever family the previous receiver preferred), after
 * one-row-per-modem deduplication, so it can only drop rows the
 * normal bond publishes, never swap one in (a modem's translator for its native
 * IPv4, say). Every rule `isBondCandidate` applies (the user's bond toggle,
 * hotspot and shared-LAN exclusions, pending identity) holds here too.
 */
export function genSrtlaBondEntriesForLocalIpAddress(
	ipAddress: string,
): BondEntry[] {
	return genIpv4SrtlaBondEntries().filter((entry) =>
		isOnReceiverSubnet(entry, ipAddress),
	);
}

/**
 * Every addressed interface on the receiver's subnet, bonded or not. Only for
 * saying which links could have reached a LAN receiver but are out of the bond.
 */
export function interfacesOnSubnet(ipAddress: string): string[] {
	const networkInterfaces = getNetworkInterfaces();
	return Object.keys(networkInterfaces).filter((name) => {
		const int = networkInterfaces[name];
		return (
			int?.ip !== undefined &&
			int.netmask !== undefined &&
			isSameSubnet(ipAddress, int.ip, int.netmask)
		);
	});
}

export function genSrtlaIpList(): string[] {
	return genSrtlaBondEntries().map((entry) => entry.ip);
}

export function genSrtlaIpListForLocalIpAddress(ipAddress: string): string[] {
	return genSrtlaBondEntriesForLocalIpAddress(ipAddress).map(
		(entry) => entry.ip,
	);
}

export interface SrtlaReloadOptions {
	/** Whether a stream is live right now; a failed reload is re-sent only then. */
	readonly isStreaming?: () => Promise<boolean>;
	/** Pause before the one re-signal of a failed reload. */
	readonly retryDelayMs?: number;
	/** How long one delivery may take before it counts as failed. */
	readonly deliveryDeadlineMs?: number;
}

export interface SrtlaPublishOptions extends SrtlaReloadOptions {
	/** Which receiver's links were selected, including an unfiltered selection. */
	readonly receiver?: string;
	/** A launch must get its own result when the writer coalesces submissions. */
	readonly requireOwnPublication?: boolean;
	/** Keep local-subnet admission when a queued CLAT row is revalidated. */
	readonly localReceiver?: string;
	/** Requests the reload that a writer-started republication owes. */
	readonly reload?: (publication: BindMapPublication) => Promise<unknown>;
	/** Keys the telemetry registry on published rows (tests inject it). */
	readonly registerBond?: (entries: readonly BondEntry[]) => void;
	/** The netdevs these rows were read from (`captureBond`); defaults to the bonded list. */
	readonly current?: BondCheck;
}

// Loaded lazily: streaming.ts imports this module.
const isStreamingNow = async () =>
	(await import("./streaming.ts")).getIsStreaming();

/** Recheck the producer and topology immediately before a queued write. */
export async function revalidateClatBondEntries(
	entries: readonly BondEntry[],
	read: typeof readClatTranslations = readClatTranslations,
	localReceiver?: string,
): Promise<readonly BondEntry[]> {
	if (!entries.some((e) => e.clatGeneration !== undefined)) return entries;
	let fresh: Awaited<ReturnType<typeof readClatTranslations>>;
	try {
		fresh = await read();
	} catch {
		fresh = new Map();
	}
	return entries.filter((e) => {
		if (e.clatGeneration === undefined) return true;
		const live = fresh.get(e.iface);
		const int = getNetworkInterfaces()[e.iface];
		const current = describeBondEntry(e.iface, e.ip, false);
		const admitted =
			live?.generation === e.clatGeneration &&
			live.ipv4 === e.ip &&
			current.clatGeneration === e.clatGeneration &&
			current.linkId === e.linkId &&
			int !== undefined &&
			int.ip === e.ip &&
			(localReceiver === undefined
				? isBondCandidate(e.iface, int)
				: isLocalBondCandidate(e.iface, int, localReceiver));
		// Left out by a failed read, or although this read finds the translation as
		// it was (its cached lease just ran out): the next poll may see no change
		// and still has to republish.
		if (!admitted && (!live || live.generation === e.clatGeneration))
			noteClatRowLeftOut();
		return admitted;
	});
}

/**
 * Publish the IP list and its sidecar, then keep the telemetry registry in step.
 *
 * ADR-003 §5.1 publication order lives in `publishBondMapping`; the SIGHUP is
 * the caller's, because only the caller knows whether a sender is running.
 * The one exception is a republication the writer starts itself while the
 * files on disk are stale (after a stuck or failed write): no caller waits on
 * it, so it requests its own reload while streaming. A launch that is not yet
 * marked streaming gets that reload when it commits (`reloadOwedAtLaunchCommit`).
 *
 * The bond record and the telemetry registry are updated inside the writer's
 * queue, from the snapshot that was actually written, so they follow
 * publication order for every caller, including callers whose submission was
 * superseded before it ran.
 */
export async function publishSrtlaBond(
	entries: readonly BondEntry[],
	writerDeps: BindMapWriterDeps = defaultBindMapWriterDeps(
		setup.ips_file ?? "",
		srtlaBindMapPath(),
	),
	options: SrtlaPublishOptions = {},
): Promise<BindMapPublication> {
	const captured = options.current ?? captureBond(entries);
	// Checked against the rows this call's write carries after revalidation.
	let written: readonly BondEntry[] = entries;
	let ownPublication: BindMapPublication | undefined;
	const current: InterfaceCheck = () => captured.rows(written);
	try {
		const publication = await publishBondMapping(
			entries,
			{
				...writerDeps,
				captureAdapterProof:
					writerDeps.captureAdapterProof ?? adapterCaptureHook(),
				onReplaced: () => {
					writerDeps.onReplaced?.();
					requestBondReread();
				},
				netdevReplaced: (rows) =>
					writerDeps.netdevReplaced?.(rows) === true ||
					rows.some(bondRowNetdevReplaced),
				prepareEntries: async (submitted) => {
					const prepared =
						(await writerDeps.prepareEntries?.(submitted)) ?? submitted;
					written = await revalidateClatBondEntries(
						prepared,
						undefined,
						options.localReceiver,
					);
					return written;
				},
				onSettled: (published, publication, origin) => {
					ownPublication = publication;
					const receiver = landedIpList(publication)
						? options.receiver
						: lastBond?.receiver;
					writerDeps.onSettled?.(published, publication, origin);
					// The netdevs changed after the write: the reread publishes the
					// ones now holding the names, and this bond is never current.
					if (current() === false) {
						noteBondRowsInDoubt();
						// These rows are on disk: record them, so every guarded effect
						// refuses until the reread publishes, and that publication reloads.
						if (landedIpList(publication)) {
							lastBond = {
								entries: [...published],
								publication,
								current,
								receiver,
							};
							invalidateBindMapReuse();
							oweBindMapReload();
							// The files changed since a launch's spawn read them.
							if (publication.changed) publicationSequence += 1;
							notifyListLanded(published, publication);
						}
						requestBondReread();
						return;
					}
					// Keys the telemetry registry on the ids just published, so a rendered row
					// follows its PHYSICAL device across a reload rather than a file position,
					// and keeps the legacy conn_id -> interface fallback in step with it.
					// Only rows whose IP list reached disk: after a timeout or a failed IP
					// write the sender still reads the previous list.
					if (wroteIpList(publication)) {
						(options.registerBond ?? registerSrtlaBond)(published);
						const digest = publication.ok
							? publication.ipsFileSha256
							: undefined;
						noteBondRowsWritten(published, {
							restart: origin.republished,
							uncertaintyEpoch: origin.uncertaintyEpoch,
							netdev: captured.netdev,
							...(publication.ok && digest !== undefined
								? {
										publication: {
											generation: publication.generation,
											ips_file_sha256: digest,
										},
									}
								: {}),
						});
					} else {
						noteBondRowsInDoubt();
					}
					if (
						lastBond !== undefined &&
						lastBond.receiver === receiver &&
						rewroteBond(lastBond, published, publication)
					) {
						// The same list and bind map are on disk again: the record stays,
						// so a launch that read them is not refused. Its rows were checked
						// again at this write, and that check is the one to ask from now on.
						// The receipt is the newest one too, as readers of the record
						// (the reload check keys on it) saw it before the record was kept.
						lastBond.current = current;
						lastBond.publication = publication;
					} else {
						lastBond = {
							entries: [...published],
							publication,
							receiver,
							// The sender reads the list on disk: a write that did not land
							// keeps that list's check, failing or not. An IP rename that landed
							// before its publication timed out put this list there.
							current:
								landedIpList(publication) || lastBond === undefined
									? current
									: (lastBond.current ?? current),
						};
					}
					if (wroteIpList(publication) && publication.changed)
						publicationSequence += 1;
					if (landedIpList(publication))
						notifyListLanded(published, publication);
					// Every landed repair is announced, changed or not: a sender whose
					// reload was refused still owes it, with stable interfaces too.
					if (origin.republished && wroteIpList(publication)) {
						if (publication.changed)
							void reloadIfStreaming(publication, options);
						notifyBondRepublished(publication.changed);
					}
				},
			},
			current,
		);
		if (options.requireOwnPublication && ownPublication !== publication)
			return { ok: false, reason: "superseded", changed: false };
		// A timed-out caller is answered before its abandoned attempt settles (if it
		// ever does), so the writer's observer never sees it: the list it leaves
		// behind may still land, and the next written list restarts every row age.
		if (!wroteIpList(publication)) noteBondRowsInDoubt();
		return publication;
	} catch (error) {
		if (error instanceof InterfaceReplacedError) {
			requestBondReread();
		}
		throw error;
	}
}

type ListLandedListener = (
	entries: readonly BondEntry[],
	publication: BindMapPublication,
) => void;
const listLandedListeners = new Set<ListLandedListener>();

/**
 * Told whenever an IP list reaches disk, the writer's own repairs and
 * republications included: what the sender reads on its next reload.
 */
export function onSrtlaListLanded(listener: ListLandedListener): () => void {
	listLandedListeners.add(listener);
	return () => listLandedListeners.delete(listener);
}

function notifyListLanded(
	entries: readonly BondEntry[],
	publication: BindMapPublication,
): void {
	for (const listener of listLandedListeners) listener(entries, publication);
}

const wroteIpList = (publication: BindMapPublication) =>
	publication.ok ||
	publication.reason === "unmappable" ||
	publication.reason === "sidecar_write_failed";

/** The publication's IP list is on disk, including one whose rename landed
 * before the publication timed out. */
export const landedIpList = (publication: BindMapPublication) =>
	wroteIpList(publication) ||
	(!publication.ok && publication.ipListLanded === true);

/**
 * Counts publications that owe the sender a reload. A launch notes the count
 * when its spawn reads the bond; if it moved by the time the launch commits as
 * streaming, the reload that every publication in between skipped (nothing was
 * streaming yet) is delivered then.
 */
let publicationSequence = 0;
let launchSequence: number | undefined;

/** The spawn is reading the published bond now. */
export function noteSenderLaunchBond(): void {
	launchSequence = publicationSequence;
}

/**
 * Called once a launch commits as streaming: deliver the reload owed to
 * publications that settled after its spawn read the bond. Their callers, and
 * the writer's own republications, skipped the reload because the stream was
 * not marked streaming yet. Answers whether a reload was delivered.
 */
export async function reloadOwedAtLaunchCommit(
	current: () => boolean,
	/** Defaults to `restartSrtla`'s own delivery. */
	deliver?: () => Promise<boolean>,
	options: SrtlaReloadOptions = {},
): Promise<boolean> {
	if (launchSequence === undefined || launchSequence === publicationSequence)
		return false;
	if (!current()) return false;
	logger.info(
		"SRTLA bond changed while the stream was starting; reloading the sender",
		{ publications: publicationSequence - launchSequence },
	);
	launchSequence = publicationSequence;
	return restartSrtla(deliver, options);
}

async function reloadIfStreaming(
	publication: BindMapPublication,
	options: SrtlaPublishOptions,
): Promise<void> {
	try {
		if (!(await (options.isStreaming ?? isStreamingNow)())) return;
		await (options.reload ?? (() => restartSrtla(undefined, options)))(
			publication,
		);
	} catch (error) {
		logger.warn("SRTLA reload after republication failed", { error });
	}
}

/**
 * What the writer last put on disk.
 *
 * The spawn path needs BOTH halves: whether a usable sidecar exists (so it may
 * pass `--bind-map`) and exactly which rows were published (so it can name the
 * collision group when it may not).
 */
export type BondCheck = InterfaceCheck & {
	/**
	 * The same check for the rows a write actually carries: write-time
	 * revalidation may drop captured rows, never add uncaptured ones.
	 */
	readonly rows: (rows: readonly BondEntry[]) => boolean;
	readonly netdev?:
		| ((entry: BondEntry) => BondRowNetdev | undefined)
		| undefined;
};

const bondRowKey = ({ iface, ip }: BondEntry) => JSON.stringify([iface, ip]);

export function captureBond(
	entries: readonly BondEntry[],
	eligible: () => readonly BondEntry[] = genSrtlaBondEntries,
): BondCheck {
	const witnesses = new Map(
		entries.map((entry) => {
			const { iface } = entry;
			return [
				bondRowKey(entry),
				{
					current: captureInterface(iface),
					ifindex: netdevPresence.ifindex(iface)?.toString(),
				},
			] as const;
		}),
	);
	const netdev = (entry: BondEntry) => witnesses.get(bondRowKey(entry));
	const rows = (subset: readonly BondEntry[]) => {
		if (
			!subset.every((entry) => {
				const live = getNetworkInterfaces()[entry.iface];
				// A row can carry the link's IPv4 or its IPv6 toward an IPv6-only receiver.
				return (
					(live?.ip === entry.ip || live?.ipv6 === entry.ip) &&
					netdev(entry)?.current() === true
				);
			})
		)
			return false;
		const current = new Map(eligible().map((entry) => [entry.iface, entry]));
		return subset.every((entry) => {
			const live = current.get(entry.iface);
			return (
				live !== undefined &&
				live.ip === entry.ip &&
				live.linkId === entry.linkId &&
				live.identityState === entry.identityState
			);
		});
	};
	return Object.assign(() => rows(entries), { rows, netdev });
}

export interface PublishedBond {
	readonly current?: InterfaceCheck;
	readonly receiver?: string | undefined;
	readonly entries: readonly BondEntry[];
	readonly publication: BindMapPublication;
}

/** The record. A rewrite of the same list updates these two fields in place. */
let lastBond:
	| (Omit<PublishedBond, "current" | "publication"> & {
			current?: InterfaceCheck;
			publication: BindMapPublication;
	  })
	| undefined;

/**
 * The publication put the list and bind map `bond` already describes on disk
 * again: the same rows, the same outcome, and nothing a sender has to reload.
 *
 * `changed` is the writer's answer to "does a sender holding the previous
 * files need a reload", which is the question a launch asks about the files it
 * read. A reload that is owed, a disk state in doubt, a different mapping or a
 * new generation all report `changed`, and all replace the record.
 */
function rewroteBond(
	bond: PublishedBond,
	entries: readonly BondEntry[],
	publication: BindMapPublication,
): boolean {
	const prior = bond.publication;
	if (publication.changed || !wroteIpList(publication) || !wroteIpList(prior))
		return false;
	if (!sameMapping(bond.entries, entries)) return false;
	if (publication.ok && prior.ok)
		return (
			publication.generation === prior.generation &&
			publication.ipsFileSha256 === prior.ipsFileSha256 &&
			publication.sidecarPath === prior.sidecarPath
		);
	return !publication.ok && !prior.ok && publication.reason === prior.reason;
}

export function getLastPublishedBond(): PublishedBond | undefined {
	return lastBond;
}

export function resetPublishedBond(): void {
	lastBond = undefined;
	// A refusal's reread would otherwise read the host's interfaces later.
	requestBondReread.cancel();
}

export async function setSrtlaIpList(
	entries: readonly BondEntry[],
): Promise<BindMapPublication> {
	return publishSrtlaBond(entries);
}

const requestBondReread = coalesceInterfaceReread(async () => {
	try {
		await updateNetif();
	} catch (error) {
		logger.warn("Failed to reread the bond interfaces", { error });
	}
}, 100);

export class IpListNotReadyError extends InterfaceReplacedError {}

export function runWithCurrentBond<T>(
	bond: PublishedBond | undefined,
	effect: () => T,
): T {
	if (isBindMapIpListUncertain("spawn")) throw new IpListNotReadyError();
	try {
		return interfaceEffect(
			bond && (() => bond === lastBond && bond.current?.() !== false),
			effect,
		);
	} catch (error) {
		if (error instanceof InterfaceReplacedError) requestBondReread();
		throw error;
	}
}

/** Pause before the one re-signal of a failed reload. */
export const SRTLA_RELOAD_RETRY_DELAY_MS = 1_000;

/** A delivery that has not answered after this long counts as failed, so one
 * stuck signaller cannot hold every later reload behind it. */
export const SRTLA_RELOAD_DELIVERY_DEADLINE_MS = 5_000;

/** Deliver through the supervised sender handles. */
const signalSupervisedSenders = supervisedSenderDelivery(() =>
	runWithPublishedBond(() => signalSenders("SIGHUP")),
);

/**
 * Delivery from a count of supervised senders that received the signal.
 *
 * This is the seam a reload by tracked process handle plugs into
 * (`supervisedSenderDelivery(() => signalSenders("SIGHUP"))`): delivered means
 * at least one supervised sender received SIGHUP. A count of zero, or a throw,
 * is a failed delivery and invalidates reuse like any other.
 */
export function supervisedSenderDelivery(
	signalSupervised: () => number,
): () => Promise<boolean> {
	return async () => signalSupervised() > 0;
}

interface ReloadRequest {
	deliver: () => Promise<boolean>;
	options: SrtlaReloadOptions;
	readonly result: ReturnType<typeof Promise.withResolvers<boolean>>;
}

let reloadSession = 0;
let reloadInFlight = false;
let reloadFollowUp: ReloadRequest | undefined;

/** Drop reload coordination state (test isolation). */
export function resetSrtlaReloadForTest(): void {
	reloadSession += 1;
	reloadInFlight = false;
	reloadFollowUp = undefined;
	publicationSequence = 0;
	launchSequence = undefined;
}

const bondRepublishedListeners = new Set<(changed: boolean) => void>();

/**
 * Told whenever the writer's own republication puts a list on disk, with
 * whether that list owes every sender a reload (`changed`). A sender whose
 * reload was refused still owes it and pays it on an unchanged repair too.
 */
export function onBondRepublished(
	listener: (changed: boolean) => void,
): () => void {
	bondRepublishedListeners.add(listener);
	return () => {
		bondRepublishedListeners.delete(listener);
	};
}

function notifyBondRepublished(changed: boolean): void {
	for (const listener of bondRepublishedListeners) {
		try {
			listener(changed);
		} catch (error) {
			logger.warn("bond republication observer failed", { error });
		}
	}
}

/**
 * Run a reload on the sender only while the last published bond is current and
 * the IP list on disk is known to be the one it describes. A refused reload is
 * owed: the next list that lands reports `changed`, so its publisher reloads.
 */
export function runWithPublishedBond<T>(effect: () => T): T {
	const bond = lastBond;
	let uncertain = false;
	try {
		return interfaceEffect(() => {
			uncertain = isBindMapIpListUncertain();
			return (
				!uncertain &&
				(bond === undefined ||
					(bond === lastBond && bond.current?.() !== false))
			);
		}, effect);
	} catch (error) {
		if (error instanceof InterfaceReplacedError) {
			oweBindMapReload();
			// The writer repairs an uncertain list itself; a stale bond is reread.
			if (!uncertain) requestBondReread();
		}
		throw error;
	}
}

/**
 * Ask the sender to reload its IP list and bind map (SIGHUP), and say whether
 * the signal was delivered. Delivered is not applied: only the sender's
 * applied receipt proves that. The default delivery runs through
 * `runWithPublishedBond`, so it refuses while the bond is not current or the
 * list on disk is uncertain; that reload stays owed to the next landed list.
 *
 * One delivery runs at a time. Requests made while one is in flight share a
 * single follow-up delivery, because the in-flight signal may predate the
 * publication that requested the next one. A failed delivery invalidates
 * no-op reuse, so the next publication reloads, and is re-sent once while the
 * stream is still live: a publication made during the failed delivery may
 * have been a no-op that requested nothing.
 */
export function restartSrtla(
	deliver: () => Promise<boolean> = signalSupervisedSenders,
	options: SrtlaReloadOptions = {},
): Promise<boolean> {
	if (!reloadInFlight) return runReload(deliver, options);
	if (reloadFollowUp === undefined) {
		reloadFollowUp = {
			deliver,
			options,
			result: Promise.withResolvers<boolean>(),
		};
	} else {
		reloadFollowUp.deliver = deliver;
		reloadFollowUp.options = options;
	}
	return reloadFollowUp.result.promise;
}

let reloadObserver: ((delivered: Promise<boolean>) => void) | undefined;
export function observeSenderReload(
	observer: (delivered: Promise<boolean>) => void,
): () => void {
	reloadObserver = observer;
	return () => {
		if (reloadObserver === observer) reloadObserver = undefined;
	};
}

function runReload(
	deliver: () => Promise<boolean>,
	options: SrtlaReloadOptions,
): Promise<boolean> {
	reloadInFlight = true;
	const session = reloadSession;
	const run = reloadWithOneRetry(deliver, options);
	reloadObserver?.(run);
	void run.then(() => {
		if (session !== reloadSession) return;
		reloadInFlight = false;
		const next = reloadFollowUp;
		reloadFollowUp = undefined;
		if (next !== undefined) {
			void runReload(next.deliver, next.options).then(next.result.resolve);
		}
	});
	return run;
}

async function deliverOnce(
	deliver: () => Promise<boolean>,
	options: SrtlaReloadOptions,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<false>((resolve) => {
		timer = setTimeout(
			() => resolve(false),
			options.deliveryDeadlineMs ?? SRTLA_RELOAD_DELIVERY_DEADLINE_MS,
		);
	});
	try {
		/* Unknown or late delivery is not success. */
		const delivered = (await Promise.race([deliver(), deadline])) === true;
		logger.info("SRTLA reload signal result", { delivered });
		return delivered;
	} catch (error) {
		logger.error("SRTLA reload signal failed", { error });
		return false;
	} finally {
		clearTimeout(timer);
	}
}

async function mayResignal(options: SrtlaReloadOptions): Promise<boolean> {
	// A follow-up already queued delivers after this one; it is the retry.
	if (reloadFollowUp !== undefined) return false;
	try {
		return await (options.isStreaming ?? isStreamingNow)();
	} catch {
		return false;
	}
}

async function reloadWithOneRetry(
	deliver: () => Promise<boolean>,
	options: SrtlaReloadOptions,
): Promise<boolean> {
	if (await deliverOnce(deliver, options)) return true;
	invalidateBindMapReuse();
	if (await mayResignal(options)) {
		const delay = options.retryDelayMs ?? SRTLA_RELOAD_RETRY_DELAY_MS;
		if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
		if (await mayResignal(options)) {
			logger.warn("SRTLA reload delivery failed; signalling once more");
			if (await deliverOnce(deliver, options)) return true;
		}
	}
	logger.warn("SRTLA reload delivery failed; next publication must reload");
	return false;
}
