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

import { logger } from "../../helpers/logger.ts";
import { getms } from "../../helpers/time.ts";
import {
	type PhysicalDeviceRecord,
	resolvePhysicalDevice,
	setPresentPhysicalDevices,
	usbSerialIdentity,
} from "../modems/physical-identity.ts";
import {
	hasNetdevWitness,
	type NetdevWitness,
	netdevChanged,
	netdevEvidenceContinues,
	netdevWitness,
	noteNetdevWitness,
	onNetdevRetired,
	readNetdevWitness,
	retireNetdev,
} from "./netdev-lifetime.ts";
import {
	collectUsbNetMarkers,
	duplicateSerialKeys,
	type RouterCellularMarker,
	rejectSharedSerial,
	type UsbModemNetMarker,
	type UsbNetMarkerSets,
	type UsbPhysicalDescriptor,
} from "./usb-net-observation.ts";
import type { UsbNetSysfsDeps } from "./usb-net-sysfs.ts";

export type RouterCellularScanDeps = UsbNetSysfsDeps & {
	/** Absent for isolated reader fixtures; production uses device config. */
	sharedSerials?: {
		load(): readonly string[];
		save(hashes: string[]): void;
	};
};

// ─── Cached snapshot consumed by the (synchronous) netif payload assembly ────

let markers: Map<string, RouterCellularMarker> = new Map();
let modemNetMarkers: Map<string, UsbModemNetMarker> = new Map();
let physicalDescriptors: Map<string, UsbPhysicalDescriptor> = new Map();
let sharedSerialHashes = new Set<string>();
let coveredIfnames = new Set<string>();
let coveredEpochs = new Map<string, number>();
const netdevRemovals = new Map<
	string,
	{ epoch: number; hadKernelPresence: boolean }
>();
const awaitingReplacementIdentity = new Set<string>();
const scanCommittedListeners = new Set<
	(usbIfnames: readonly string[]) => void
>();
const readingInvalidatedListeners = new Set<
	(ifname: string, hadUsbDescriptor: boolean) => void
>();
let retirementCommitQueued = false;
const identityFirstPublishedAt = new Map<string, number>();
const identityDeadlineWarnings = new Set<string>();

export const IDENTITY_READINESS_DEADLINE_MS = 15_000;

/** A completed read counts even when the interface has no USB descriptor. */
export function usbNetScanCovers(ifname: string): boolean {
	return coveredIfnames.has(ifname);
}

/** Admission needs a scan of THIS presence, not a settled name's old scan. */
export function usbNetScanCoversCurrentPresence(ifname: string): boolean {
	return (
		coveredIfnames.has(ifname) &&
		coveredEpochs.get(ifname) === (netdevRemovals.get(ifname)?.epoch ?? 0)
	);
}

/** The present-device view is exactly the descriptors of the surviving names. */
function presentDeviceRecords(): PhysicalDeviceRecord[] {
	return [...physicalDescriptors.values()].map((descriptor) =>
		resolvePhysicalDevice(descriptor),
	);
}

export function isUsbReplacementPending(ifname: string): boolean {
	return awaitingReplacementIdentity.has(ifname);
}

/** A retired name's successor waits for fresh identity evidence. */
export function holdUsbReplacementIdentity(ifname: string): void {
	awaitingReplacementIdentity.add(ifname);
}

/** A current, positive bus read can identify a formerly USB name as non-USB. */
export function confirmNonUsbReplacement(ifname: string): boolean {
	return awaitingReplacementIdentity.delete(ifname);
}

/** A removal clears committed observations. A replacement also fences admission. */
export function invalidateUsbNetReading(
	ifname: string,
	epoch: number,
	replaced: boolean,
	hadKernelPresence = false,
): void {
	// A duplicate retirement has no witness of its own. It still fences old
	// reads and carries the kernel presence recorded by the first retirement.
	netdevRemovals.set(ifname, {
		epoch,
		hadKernelPresence:
			hadKernelPresence ||
			netdevRemovals.get(ifname)?.hadKernelPresence === true,
	});
	if (replaced) awaitingReplacementIdentity.add(ifname);
	const coverage = coveredIfnames.delete(ifname);
	coveredEpochs.delete(ifname);
	const descriptor = physicalDescriptors.delete(ifname);
	const marker = markers.delete(ifname);
	const modemMarker = modemNetMarkers.delete(ifname);
	identityFirstPublishedAt.delete(ifname);
	identityDeadlineWarnings.delete(ifname);
	if (!(coverage || descriptor || marker || modemMarker)) return;
	setPresentPhysicalDevices(presentDeviceRecords());
	for (const listener of readingInvalidatedListeners)
		listener(ifname, descriptor);
}

// A retirement discards the name's committed observations. Whether a successor
// must also wait for fresh identity is the netif owner's call (Wi-Fi radios keep
// their own lifetime), so the hold is set there, not here.
onNetdevRetired((ifname, epoch, _fencePoll, retired, replaced) => {
	const hadUsbDescriptor = physicalDescriptors.has(ifname);
	invalidateUsbNetReading(ifname, epoch, false, retired?.present === true);
	if (!hadUsbDescriptor || replaced || retirementCommitQueued) return;
	// The netif owner's retirement listener still has to withdraw the row.
	// A scan committing other changes in this turn publishes both together.
	retirementCommitQueued = true;
	queueMicrotask(() => {
		if (!retirementCommitQueued) return;
		try {
			publishScanCommit();
		} catch (err) {
			logger.debug("usb-net scan degraded", { err });
		}
	});
});

/** Fired once per removal that actually discarded committed USB state. */
export function onUsbNetReadingInvalidated(
	listener: (ifname: string, hadUsbDescriptor: boolean) => void,
): () => void {
	readingInvalidatedListeners.add(listener);
	return () => {
		readingInvalidatedListeners.delete(listener);
	};
}

/** The publication clock is shared by every identity-minting consumer. */
export function notePublishedNetifSnapshot(
	ifnames: readonly string[],
	now: number = getms(),
): void {
	const present = new Set(ifnames);
	for (const ifname of identityFirstPublishedAt.keys()) {
		if (!present.has(ifname)) {
			identityFirstPublishedAt.delete(ifname);
			identityDeadlineWarnings.delete(ifname);
		}
	}
	for (const ifname of present) {
		if (!identityFirstPublishedAt.has(ifname))
			identityFirstPublishedAt.set(ifname, now);
	}
}

export function getIdentityDeadlineAt(ifname: string): number | undefined {
	const firstSeen = identityFirstPublishedAt.get(ifname);
	return firstSeen === undefined
		? undefined
		: firstSeen + IDENTITY_READINESS_DEADLINE_MS;
}

export function identityDeadlineExpired(
	ifname: string,
	now: number = getms(),
): boolean {
	const deadline = getIdentityDeadlineAt(ifname);
	if (deadline === undefined || now < deadline) return false;
	if (!usbNetScanCovers(ifname) && !identityDeadlineWarnings.has(ifname)) {
		identityDeadlineWarnings.add(ifname);
		logger.warn("USB identity deadline expired; using fallback identity", {
			ifname,
		});
	}
	return true;
}

export function onUsbNetScanCommitted(
	listener: (usbIfnames: readonly string[]) => void,
): () => void {
	scanCommittedListeners.add(listener);
	return () => {
		scanCommittedListeners.delete(listener);
	};
}

function publishScanCommit(): void {
	retirementCommitQueued = false;
	const usbIfnames = [...physicalDescriptors.keys()];
	for (const listener of scanCommittedListeners) listener(usbIfnames);
}

function snapshotKey(current: UsbNetMarkerSets): string {
	return JSON.stringify({
		covered: [...coveredIfnames].sort(),
		epochs: [...coveredEpochs].sort(([a], [b]) => a.localeCompare(b)),
		router: [...current.routerCellular.entries()].sort(([a], [b]) =>
			a.localeCompare(b),
		),
		modem: [...current.modemNet.entries()].sort(([a], [b]) =>
			a.localeCompare(b),
		),
		physical: [...current.physical.entries()].sort(([a], [b]) =>
			a.localeCompare(b),
		),
	});
}

function cachedSets(): UsbNetMarkerSets {
	return {
		routerCellular: markers,
		modemNet: modemNetMarkers,
		physical: physicalDescriptors,
	};
}

/*
 * SINGLE-FLIGHT + GENERATION FENCING, and why the fence is scoped to THIS sweep.
 *
 * `refreshUsbNetMarkers` is driven by the 5 s netif cadence and by any caller
 * wanting a fresh marker set, so two sweeps of the same sysfs tree can be in
 * flight at once — and a replug, which is exactly what triggers the second
 * sweep, is also what makes the reads slow. Whichever sweep finished LAST used
 * to win, so an OLDER sweep landing late overwrote a NEWER one's view of the
 * very topology change that prompted it. Same defect class, and the same
 * remedy, as `sources.ts`'s `hotplugRefreshGeneration`.
 *
 * The counter is module-local and fences ONLY the three caches below. It is
 * deliberately NOT a shared lock over unrelated scans: putting the modem,
 * dongle-metadata or policy-route sweeps behind one gate would let an unrelated
 * slow read stall this one for no correctness gain.
 */
let usbNetScanGeneration = 0;

type InFlightUsbNetScan = {
	readonly generation: number;
	/** The interface set this sweep was asked about. */
	readonly key: string;
	/** Identity, not shape — two different deps read two different trees. */
	readonly deps: RouterCellularScanDeps;
	readonly result: Promise<boolean>;
};

let inFlightUsbNetScan: InFlightUsbNetScan | undefined;

function scanRequestKey(ifnames: readonly string[]): string {
	// NUL cannot appear in an interface name, so it can never merge two
	// different requests into one key.
	return ifnames.join("\u0000");
}

export function scanUsbNetMarkers(
	ifnames: readonly string[],
	deps: RouterCellularScanDeps,
	reads?: Map<string, { epoch: number; witness: NetdevWitness }>,
): Promise<UsbNetMarkerSets> {
	return collectUsbNetMarkers(
		ifnames,
		deps,
		reads
			? (ifname) =>
					reads.set(ifname, {
						epoch: netdevRemovals.get(ifname)?.epoch ?? 0,
						witness: readNetdevWitness(ifname),
					})
			: undefined,
	);
}

async function runUsbNetScan(
	ifnames: readonly string[],
	deps: RouterCellularScanDeps,
	generation: number,
	resample: boolean,
): Promise<boolean> {
	try {
		const reads = new Map<string, { epoch: number; witness: NetdevWitness }>();
		const scanned = await scanUsbNetMarkers(ifnames, deps, reads);
		if (generation !== usbNetScanGeneration) {
			// A newer sweep (or a reset) started while this one was reading, so
			// this result describes a world that has already been superseded.
			// Dropping it is the whole point: committing would republish the
			// PREVIOUS topology over the current one.
			logger.debug("usb-net scan superseded", {
				generation,
				current: usbNetScanGeneration,
			});
			return false;
		}
		const stale = new Set<string>();
		const absent = new Set<string>();
		for (const name of ifnames) {
			const read = reads.get(name);
			const current = readNetdevWitness(name);
			const previous = netdevWitness(name);
			const removal = netdevRemovals.get(name);
			if (
				current.present === false &&
				(previous?.present === true ||
					read?.witness.present === true ||
					removal?.hadKernelPresence)
			)
				absent.add(name);
			if (!read || read.epoch !== (removal?.epoch ?? 0)) {
				stale.add(name);
				continue;
			}
			if (
				netdevChanged(previous, current) ||
				netdevChanged(read.witness, current)
			) {
				// This comparison is the evidence: retirement carries it, so the
				// successor is held even when no later read can show the change.
				retireNetdev(
					name,
					true,
					current.present !== false && hasNetdevWitness(current),
				);
				stale.add(name);
			} else if (netdevChanged(previous, read.witness)) {
				// The scan's first read already saw a different netdev than the one
				// recorded. That read is the evidence; the final one need not repeat it.
				retireNetdev(
					name,
					true,
					read.witness.present !== false && hasNetdevWitness(read.witness),
				);
				stale.add(name);
			} else if (
				absent.has(name) ||
				hasNetdevWitness(read.witness) !== hasNetdevWitness(current)
			) {
				stale.add(name);
			} else {
				noteNetdevWitness(name, current);
				if (current.present === true && removal?.hadKernelPresence)
					removal.hadKernelPresence = false;
			}
		}
		for (const name of stale) {
			scanned.routerCellular.delete(name);
			scanned.modemNet.delete(name);
			scanned.physical.delete(name);
		}
		// Taken here rather than before the read: only the newest generation can
		// reach this line, so nothing else can have committed in between — and a
		// `resetUsbNetMarkers()` mid-flight would have fenced us out above.
		const before = snapshotKey(cachedSets());
		const persisted = deps.sharedSerials?.load() ?? [];
		const duplicates = duplicateSerialKeys(scanned.physical.values());
		const next = new Set([...persisted, ...sharedSerialHashes, ...duplicates]);
		let scopedLegacy = false;
		for (const descriptor of scanned.physical.values()) {
			if (
				usbSerialIdentity(descriptor.serial, descriptor.vid).scopeLegacyDigests(
					next,
				)
			)
				scopedLegacy = true;
		}
		const newest = [...next].slice(-64);
		if (
			(duplicates.size > 0 || scopedLegacy) &&
			newest.join(",") !== persisted.join(",")
		) {
			deps.sharedSerials?.save(newest);
		}
		sharedSerialHashes = new Set(newest);
		for (const descriptor of scanned.physical.values()) {
			rejectSharedSerial(descriptor, sharedSerialHashes);
		}
		markers = scanned.routerCellular;
		modemNetMarkers = scanned.modemNet;
		physicalDescriptors = scanned.physical;
		coveredIfnames = new Set(ifnames.filter((name) => !stale.has(name)));
		coveredEpochs = new Map(
			[...reads]
				.filter(([name]) => coveredIfnames.has(name))
				.map(([name, read]) => [name, read.epoch]),
		);
		setPresentPhysicalDevices(presentDeviceRecords());
		let identified = false;
		for (const [name, descriptor] of physicalDescriptors) {
			const read = reads.get(name);
			if (
				awaitingReplacementIdentity.has(name) &&
				// The anchoring read must positively continue the held successor.
				read !== undefined &&
				netdevEvidenceContinues(netdevWitness(name), read.witness) &&
				(descriptor.deviceClass === "wired-ethernet" ||
					resolvePhysicalDevice(descriptor).anchor !== "ifname")
			) {
				awaitingReplacementIdentity.delete(name);
				identified = true;
			}
		}
		const changed = identified || snapshotKey(cachedSets()) !== before;
		if (changed) publishScanCommit();
		if (resample && [...stale].some((name) => !absent.has(name))) {
			// A confirmed absence ends this request for the name. An appearance
			// needs its own scan, even if the kernel reuses the same name.
			const retryIfnames = ifnames.filter((name) => !absent.has(name));
			queueMicrotask(() => {
				if (generation === usbNetScanGeneration)
					void refreshUsbNetMarkers(retryIfnames, deps, { resample: false });
			});
		}
		return changed;
	} catch (err) {
		logger.debug("usb-net scan degraded", { err });
		return false;
	} finally {
		if (inFlightUsbNetScan?.generation === generation) {
			inFlightUsbNetScan = undefined;
		}
	}
}

/**
 * Refresh the cached markers from the current interface set.
 *
 * Single-flight: an identical request already in flight is JOINED rather than
 * re-read. Generation-fenced: a completion tagged with a stale generation is
 * discarded, so overlapping sweeps can never commit out of order.
 *
 * @returns whether the observable state changed, so a caller may rebroadcast on
 *   a real edge rather than every tick. A superseded sweep reports `false` — it
 *   published nothing, and the sweep that fenced it out reports the edge.
 *   NEVER throws.
 */
export function refreshUsbNetMarkers(
	ifnames: readonly string[],
	deps: RouterCellularScanDeps,
	options: {
		readonly joinInFlight?: boolean;
		readonly resample?: boolean;
	} = {},
): Promise<boolean> {
	const key = scanRequestKey(ifnames);
	const pending = inFlightUsbNetScan;
	if (
		pending &&
		pending.deps === deps &&
		(options.joinInFlight || pending.key === key)
	) {
		// The identical question is already being asked of the identical tree; a
		// second sweep could only answer it twice and race its own twin.
		return pending.result;
	}
	const generation = ++usbNetScanGeneration;
	const result = runUsbNetScan(
		ifnames,
		deps,
		generation,
		options.resample ?? true,
	);
	inFlightUsbNetScan = { generation, key, deps, result };
	return result;
}

/** The marker for an interface, or `undefined` when it is not a router dongle. */
export function getRouterCellularMarker(
	ifname: string,
): RouterCellularMarker | undefined {
	return markers.get(ifname);
}

/** The full cached marker set (read-only). */
export function getRouterCellularMarkers(): ReadonlyMap<
	string,
	RouterCellularMarker
> {
	return markers;
}

/** The marker for an interface that is an MM-managed modem's data function. */
export function getModemNetMarker(
	ifname: string,
): UsbModemNetMarker | undefined {
	return modemNetMarkers.get(ifname);
}

/** The physical facts read for an interface, for the identity resolver. */
export function getUsbPhysicalDescriptor(
	ifname: string,
): UsbPhysicalDescriptor | undefined {
	return physicalDescriptors.get(ifname);
}

/** Drop every cached marker (test isolation). */
export function resetUsbNetMarkers(): void {
	// A sweep still in flight describes the world BEFORE this reset, so it is
	// fenced out rather than left to repopulate the caches this just cleared.
	usbNetScanGeneration += 1;
	inFlightUsbNetScan = undefined;
	retirementCommitQueued = false;
	markers = new Map();
	modemNetMarkers = new Map();
	physicalDescriptors = new Map();
	sharedSerialHashes = new Set();
	coveredIfnames = new Set();
	coveredEpochs = new Map();
	netdevRemovals.clear();
	awaitingReplacementIdentity.clear();
	identityFirstPublishedAt.clear();
	identityDeadlineWarnings.clear();
	setPresentPhysicalDevices([]);
}
