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

import { EventEmitter } from "node:events";
import { isSimlessForBond } from "@ceraui/rpc";
import type {
	NetifConfigError,
	NetifConfigInput,
	NetifMessage,
	NotificationType,
} from "@ceraui/rpc/schemas";
import {
	deriveModemStableKey,
	NETIF_DUPLICATE_IPV4_ERROR,
} from "@ceraui/rpc/schemas";
import type WebSocket from "ws";
import { ipToInt, isSameSubnet } from "../../helpers/ip-addresses.ts";
import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import { ACTIVE_TO } from "../../helpers/shared.ts";
import { getms } from "../../helpers/time.ts";
import {
	getMockState,
	isDevelopment,
	shouldUseMocks,
} from "../../mocks/mock-service.ts";
import {
	getMockIfconfigOutput,
	getMockModemNetMarker,
	shouldMockNetwork,
} from "../../mocks/providers/network.ts";
import { isRuntimeConfigAvailable } from "../config.ts";
import {
	publishUsbDevices,
	USB_DEVICE_POLL_INTERVAL_MS,
} from "../devices/usb-devices-wire.ts";
import { resolvePhysicalDevice } from "../modems/physical-identity.ts";
import { isMappableEntry } from "../streaming/bind-map.ts";
import { isBondLinkMappable, peekBondKeys } from "../streaming/bond-entry.ts";
import {
	getMutationBlocks,
	hasMutationBlocks,
	type MutationBlock,
	modemBlockMatches,
	onMutationBlocksChange,
} from "../streaming/lifecycle-admission.ts";
// Type-only: erased at build time, so it adds no runtime edge back into
// `modules/streaming/`, which imports this module.
import type { BondMappingState } from "../streaming/link-mapping-report.ts";
import {
	notificationBroadcast,
	notificationRemove,
	notificationSend,
} from "../ui/notifications.ts";
import { broadcastMsg, buildMsg } from "../ui/websocket-server.ts";
import { getWifiInterfacesByMacAddress } from "../wifi/wifi-connections.ts";
import {
	wifiDeviceListAdd,
	wifiDeviceListEndUpdate,
	wifiDeviceListStartUpdate,
} from "../wifi/wifi-device-list.ts";
import { isApMode } from "../wifi/wifi-hotspot-types.ts";
import {
	isConcurrentApIfname,
	isSupportedWifiIfname,
	isToolCreatedWifiIfname,
	wifiInterfaceReaders,
} from "../wifi/wifi-interface-creation.ts";
import { scheduleWifiUpdate } from "../wifi/wifi-interfaces.ts";
import {
	bondPhysicalId,
	isBondOptedOut,
	previewBondOptOut,
	resetPersistentBondOptOutForTest,
	resetSessionBondOptOutForTest,
	setPersistentBondOptOut,
} from "./bond-preference.ts";
import {
	clatTranslationFor,
	isClatTunName,
	startClatTranslationPolling,
} from "./clat-translation.ts";
import {
	getDongleMarker,
	getDongleRecords,
	refreshDongleMetadata,
} from "./dongle-metadata.ts";
import { ethernetRoleForWire, isSharedLanPort } from "./ethernet-role.ts";
import {
	isLinkTeardownPending,
	onLinkTeardownPendingChange,
} from "./link-teardown-pending.ts";
import { shouldUseMockMonitor } from "./monitor/mock-monitor.ts";
import { type NetDevCounters, netdevCounterSource } from "./netdev-counters.ts";
import {
	hasNetdevWitness,
	type NetdevWitness,
	netdevChanged,
	netdevContinues,
	netdevEvidenceContinues,
	netdevLifetime,
	netdevMatches,
	netdevPresence,
	netdevRunning,
	netdevWitness,
	noteNetdevWitness,
	onNetdevRetired,
	readNetdevWitness,
	resetNetdevLifetimesForTest,
	retireNetdev,
} from "./netdev-lifetime.ts";
import { advanceNetifTopologyGeneration } from "./netif-topology-generation.ts";
import {
	getRouterCellularAdmin,
	type RouterAdminSim,
	refreshRouterCellularAdmin,
} from "./router-cellular-admin.ts";
import {
	confirmNonUsbReplacement,
	getIdentityDeadlineAt,
	getModemNetMarker,
	getRouterCellularMarker,
	getRouterCellularMarkers,
	getUsbPhysicalDescriptor,
	holdUsbReplacementIdentity,
	identityDeadlineExpired,
	isUsbReplacementPending,
	type NetdevBus,
	notePublishedNetifSnapshot,
	onUsbNetReadingInvalidated,
	onUsbNetScanCommitted,
	readNetdevBus,
	refreshUsbNetMarkers,
	usbNetScanCovers,
	usbNetScanCoversCurrentPresence,
} from "./router-cellular-scan.ts";

export { netdevPresence } from "./netdev-lifetime.ts";

import { onRoamingMoveMarkChange } from "./roaming-move-mark.ts";
import { onNetifChange, setNetifState } from "./state/netif-state.ts";
import type { MonitorEvent, NetifState } from "./state-types.ts";
import {
	getUnclaimedAdapters,
	refreshUnclaimedAdapters,
} from "./unclaimed-adapters.ts";
import { onWifiCarrierLostChange } from "./wifi-carrier-lost.ts";

export { getNetifTopologyGeneration } from "./netif-topology-generation.ts";

export type NetworkInterface = {
	usb?: boolean;
	busUnreadable?: boolean;
	busReadWarned?: boolean;
	identitySettled?: boolean;
	ip?: string;
	ipv6?: string;
	netmask?: string;
	tp: number;
	txb: number;
	rxb: number;
	/** Clock reading of the sample that produced `txb`/`rxb`; absent until sampled. */
	sampledAt?: number;
	/** `txb`/`rxb` are the kernel's counters rather than ifconfig's text. */
	kernelCounters?: true;
	/** Measured interface throughput in BITS per second over the last window. */
	tx_bps?: number;
	rx_bps?: number;
	enabled: boolean;
	error: number;
	same_subnet_group?: string;
};

/**
 * Throughput in bits/second between two byte-counter samples.
 *
 * Returns 0 when there is no baseline, no elapsed time, or the counter went
 * backwards (interface bounce / 32-bit wrap) — a wrap must read as idle, never
 * as a multi-gigabit spike.
 */
export function computeInterfaceRate(
	currentBytes: number,
	previousBytes: number | undefined,
	elapsedMs: number,
): number {
	if (previousBytes === undefined) return 0;
	if (!Number.isFinite(currentBytes) || !Number.isFinite(previousBytes))
		return 0;
	if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
	const delta = currentBytes - previousBytes;
	if (delta <= 0) return 0;
	return Math.round((delta * 8 * 1000) / elapsedMs);
}

export type NetworkInterfaceMessage = {
	netif: {
		name: string;
		ip: string;
		enabled: boolean | unknown;
	};
};

/** Chosen IPv4 and IPv6 sources; `netmask` is a dotted quad, not a prefix length. */
export type IpAddrSelection = { ip?: string; netmask?: string; ipv6?: string };

type ScopedAddress = { ip: string; prefix: number; scope: string };

export const NETIF_ERR_DUPIPV4 = 0x01;
export const NETIF_ERR_HOTSPOT = 0x02;
// A SIM-less router dongle still leases the host a good address from its OWN
// embedded router, so every rule that reads only an address considers it
// bondable and the bond spends a slot on an uplink with no WAN behind it. Like
// NETIF_ERR_HOTSPOT this marks "cannot carry bonded traffic", not a fault.
export const NETIF_ERR_NOSIM = 0x04;
// An operator has declared this Ethernet port a SHARED-LAN router port, so
// NetworkManager serves DHCP/DNS on it and it faces the device's own clients
// rather than a WAN. Like NETIF_ERR_HOTSPOT this marks "cannot carry bonded
// traffic", not a fault — and it is the only flag here raised by an operator's
// stated intent rather than by a device condition, which is why it is the only
// one whose release restores `enabled`.
export const NETIF_ERR_SHAREDLAN = 0x08;

let netif: Record<string, NetworkInterface> = {};
const presenceEpoch = new Map<string, number>();
const polledNames = new Set<string>();
const flappingNames = new Set<string>();
// A name once seen on USB keeps the USB replacement fence after it disappears.
const usbObservedNames = new Set<string>();
// The last MAC a published row carried. Local ingress tokens follow it, so a MAC
// change is judged against what was published, not a sample a newer poll dropped,
// and a sample without a MAC keeps the baseline until the netdev retires.
const publishedMacs = new Map<string, string>();
// A poll sample that saw a name's netdev change and retried. The retry may no
// longer be able to show the change, so the observation waits here, tied to the
// lifetime that sample read, until the next completed sample retires the name.
// Anything that retires the name first ends the observation with that lifetime.
const pendingReplacements = new Map<string, number | undefined>();
type NetdevBusEvidence = {
	readonly result: NetdevBus;
	readonly seen: number;
	/**
	 * The live witness right after the bus read, when the reads around it
	 * continue the row the poll sampled. Only such a read describes that row.
	 */
	readonly witness?: NetdevWitness | undefined;
};
let netifSnapshotReady = false;
let netifRefreshGeneration = 0;
let stopScanSettlement: (() => void) | undefined;
const scanPublicationWarnings = new Set<string>();

export function hasNetifSnapshot(): boolean {
	return netifSnapshotReady;
}

export function getNetworkInterfaceIncarnation(
	name: string,
): number | undefined {
	return netif[name] && polledNames.has(name)
		? presenceEpoch.get(name)
		: undefined;
}

export function resetNetifSnapshotForTest(): void {
	stopScanSettlement?.();
	stopScanSettlement = undefined;
	netif = {};
	netifSnapshotReady = false;
	netifRefreshGeneration++;
	advanceNetifTopologyGeneration();
	scanPublicationWarnings.clear();
	presenceEpoch.clear();
	polledNames.clear();
	flappingNames.clear();
	usbObservedNames.clear();
	publishedMacs.clear();
	pendingReplacements.clear();
	resetNetdevLifetimesForTest();
}

function bumpPresence(name: string): void {
	presenceEpoch.set(name, advanceNetifTopologyGeneration());
}

function installScanSettlement(): void {
	if (stopScanSettlement) return;
	const stopNetdevRetired = onNetdevRetired(
		(name, epoch, fencePoll, retired, replaced) => {
			if (fencePoll) netifRefreshGeneration++;
			presenceEpoch.set(name, epoch);
			publishedMacs.delete(name);
			pendingReplacements.delete(name);
			// Whoever retired the name (poll, monitor or USB scan), a different live
			// netdev now holding it is a replacement and gets the replacement fence.
			// The retiring observer's own comparison decides; a later read here can
			// be unreadable or lack the evidence that showed the change. Without it,
			// a recorded witness that differs from the live one still counts.
			// A retired name last seen on USB waits for a scan of its successor's own
			// identity even after a plain removal (a USB return cannot prove
			// continuity), whether or not the retiring observer fences the poll: a
			// monitor removal of a witness-less row is held too. Other removed names
			// re-read their bus through the new
			// lifetime instead. Wi-Fi names are held too: the radio's own lifetime,
			// not its interface name's, is judged when the successor is published
			// with wireless evidence that continues its validated witness, never
			// from a name-only lookup here, which could describe a different radio.
			const live =
				replaced || retired === undefined ? undefined : readNetdevWitness(name);
			const replacedByLive =
				retired !== undefined &&
				live !== undefined &&
				live.present !== false &&
				hasNetdevWitness(live) &&
				netdevChanged(retired, live);
			if (
				replaced ||
				usbObservedNames.has(name) ||
				(fencePoll && replacedByLive)
			)
				holdUsbReplacementIdentity(name);
			polledNames.delete(name);
			flappingNames.delete(name);
			scanPublicationWarnings.delete(name);
			if (netif[name]) {
				delete netif[name];
				// A scan can retire a row outside the monitor or poll's commit.
				queueMicrotask(() => {
					triggerNetworkInterfacesChange();
					notifyTopologyChange();
				});
			}
		},
	);
	const stopScanCommitted = onUsbNetScanCommitted(() => {
		let released = false;
		for (const [name, int] of Object.entries(netif)) {
			if (
				polledNames.has(name) &&
				usbNetScanCoversCurrentPresence(name) &&
				getUsbPhysicalDescriptor(name) !== undefined
			) {
				usbObservedNames.add(name);
			}
			if (
				(int.usb || int.busUnreadable) &&
				!int.identitySettled &&
				usbNetScanCovers(name) &&
				!isUsbReplacementPending(name)
			) {
				int.identitySettled = true;
				released = true;
			}
		}
		if (released || hasMutationBlocks()) {
			triggerNetworkInterfacesChange();
			broadcastNetif();
		}
	});
	const stopReadingInvalidated = onUsbNetReadingInvalidated(() => {
		// The deferred publication keeps the monitor path honest: it invalidates
		// before dropping the netif entry, so publishing inline would repeat the
		// removed name. These are the frames the scan's own commit edge used to
		// emit for the removal, and the roster must not keep the dongle's row.
		queueMicrotask(() => {
			broadcastNetif();
			void broadcastModemRoster();
		});
	});
	stopScanSettlement = () => {
		stopNetdevRetired();
		stopScanCommitted();
		stopReadingInvalidated();
	};
}

// Interfaces excluded from dup-IPv4 detection during a station<->hotspot
// transition: a lingering station lease can transiently share an IP as the
// hotspot comes up, which would fire a false-alarm netif_dup_ip notification.
const dupIpSuppressedIfaces = new Set<string>();

export function setNetifDupIpSuppression(ifname: string, suppressed: boolean) {
	if (suppressed) {
		dupIpSuppressedIfaces.add(ifname);
	} else {
		dupIpSuppressedIfaces.delete(ifname);
	}
}

/*
  THE DUPLICATE-IP POLICY SPLIT.

  `NETIF_ERR_DUPIPV4` used to answer two different questions with one bit:
  "may this interface be used as a generic source-IP" and "may it join the bond".
  Those have OPPOSITE correct answers once a bind-map exists.

  The first stays NO, and must: an operation that steers by SOURCE ADDRESS —
  the Internet connectivity probe, a route lookup — genuinely cannot tell two
  interfaces holding `192.168.8.100` apart, so binding to that address picks one
  of them arbitrarily. That is measured, not theoretical: the bench's two HiLink
  twins ship ONE factory MAC and both lease the same address.

  The second becomes YES whenever the writer can publish a MAPPING ROW for the
  interface, because the row names the interface as well as the address and the
  sender binds the socket with `SO_BINDTODEVICE` — the twins stop being
  indistinguishable the moment egress is pinned by device rather than by address.
  Two identical lines in `BIND_IPS_FILE` are LEGAL and are exactly what the
  positional sidecar disambiguates.

  So the flag stays raised (the operator still sees the warning band, and the
  probe rules still refuse it), and bond membership asks a separate question.
  `enabled` still governs membership, and the flag leaves it alone (see "THE
  DUPLICATE FLAG NEVER TOUCHES `enabled`" below), so the operator's choice and
  the SIM-less hold apply to a duplicate exactly as to any other link.
*/
export function resetBondOptOut(): void {
	resetPersistentBondOptOutForTest();
}

export function resetBondOptOutSession(): void {
	resetSessionBondOptOutForTest();
}

export function setBondOptOut(ifname: string, optOut: boolean): void {
	setPersistentBondOptOut(ifname, optOut);
}

export function isDupIpOnly(int: NetworkInterface): boolean {
	return int.error === NETIF_ERR_DUPIPV4;
}

export function isWifiApInterface(name: string): boolean {
	return Object.values(getWifiInterfacesByMacAddress()).some(
		(entry) => entry?.ifname === name && isApMode(entry),
	);
}

function hasWirelessKernelEvidence(name: string): boolean {
	return (
		wifiInterfaceReaders.pathExists(`/sys/class/net/${name}/phy80211`) ||
		wifiInterfaceReaders.pathExists(`/sys/class/net/${name}/wireless`)
	);
}

/**
 * Wireless sysfs of the netdev this publication validated. The witness read on
 * both sides of the lookup must positively continue the recorded one (shared
 * index or node, nothing different), each read against the recorded witness and
 * against each other, so a radio that took the name after validation, or one
 * only partly readable, cannot vouch for the row.
 */
function hasWirelessEvidenceOfRecordedNetdev(name: string): boolean {
	const recorded = netdevWitness(name);
	const before = readNetdevWitness(name);
	const wireless = hasWirelessKernelEvidence(name);
	const after = readNetdevWitness(name);
	return (
		wireless &&
		netdevEvidenceContinues(recorded, before) &&
		netdevEvidenceContinues(before, after) &&
		netdevEvidenceContinues(recorded, after)
	);
}

/** The live netdev positively continues the one this name's lifetime recorded. */
function continuesRecordedNetdev(name: string): boolean {
	return netdevEvidenceContinues(netdevWitness(name), readNetdevWitness(name));
}

export function isBondIdentityPending(
	name: string,
	int: NetworkInterface,
): boolean {
	return bondIdentityPending(name, int, identityDeadlineExpired);
}

function bondIdentityPending(
	name: string,
	int: NetworkInterface,
	deadlineElapsed: (name: string) => boolean,
): boolean {
	return (
		isUsbReplacementPending(name) ||
		((int.usb === true || int.busUnreadable === true) &&
			!int.identitySettled &&
			!usbNetScanCovers(name) &&
			!deadlineElapsed(name))
	);
}

/**
 * Exclude a blocked modem using the current physical scan, never the modem
 * roster's retained name cache. Settled USB Ethernet and Wi-Fi are independent
 * uplinks; unresolved USB candidates stay out until their evidence is fresh.
 */
export function isHeldOutByModemBlock(
	name: string,
	int: NetworkInterface | undefined,
	blocks: readonly MutationBlock[] = getMutationBlocks(),
): boolean {
	if (blocks.length === 0) return false;
	if (hasWirelessKernelEvidence(name)) return false;
	if (usbNetScanCoversCurrentPresence(name)) {
		const descriptor = getUsbPhysicalDescriptor(name);
		if (descriptor?.deviceClass === "wired-ethernet") return false;
		if (descriptor) {
			const port = deriveModemStableKey(descriptor.idPath);
			const identity = resolvePhysicalDevice(descriptor);
			const sku = `${descriptor.vid}:${descriptor.pid}`.toLowerCase();
			const unit =
				identity.anchor === "usb-serial" ? identity.linkId : undefined;
			return blocks.some((block) => modemBlockMatches(block, port, sku, unit));
		}
	}
	// Settlement/deadline alone cannot identify an unresolved modem. A translated
	// link whose parent vanished must also wait for positive parent evidence.
	return int === undefined || int.usb === true || int.busUnreadable === true;
}

/**
 * May this interface be offered to the bond?
 *
 * A duplicate-IP interface is offered only while `enabled`, and only when the
 * caller can publish a mapping row for it, which is what actually makes it
 * usable. Any OTHER error (a hotspot radio) disqualifies it outright, and an
 * operator who toggled the link out of the bond is honoured in both cases.
 */
export function isBondCandidate(name: string, int: NetworkInterface): boolean {
	return admitsBondLink(name, int, observedBondView);
}

const observedBondView = {
	deadlineElapsed: identityDeadlineExpired,
	optedOut: isBondOptedOut,
	mappable: isBondLinkMappable,
};

function admitsBondLink(
	name: string,
	int: NetworkInterface,
	view: {
		deadlineElapsed: (name: string) => boolean;
		optedOut: (name: string) => boolean;
		mappable: (name: string, ip: string) => boolean;
	},
): boolean {
	if (isWifiApInterface(name)) return false;
	if (!int.ip && !int.ipv6) return false;
	// The image's IPv4 translator for an IPv6-only modem carries that modem's
	// traffic only while its snapshot says so, and follows the modem's toggle.
	let owner = name;
	if (isClatTunName(name)) {
		if (!int.ip) return false;
		const translation = clatTranslationFor(name, int.ip);
		if (
			!translation ||
			view.optedOut(translation.parent) ||
			!view.mappable(name, int.ip)
		)
			return false;
		owner = translation.parent;
	}
	if (isLinkTeardownPending(owner)) return false;
	if (
		isUsbReplacementPending(owner) ||
		isHeldOutByModemBlock(owner, owner === name ? int : netif[owner])
	)
		return false;
	if (bondIdentityPending(name, int, view.deadlineElapsed)) return false;
	if (isConcurrentApIfname(name) || isToolCreatedWifiIfname(name)) return false;
	if (isSharedLanPort(name)) return false;
	if ((int.error & ~NETIF_ERR_DUPIPV4) !== 0) return false;
	if (view.optedOut(name)) return false;
	if (!int.enabled) return false;
	if (isDupIpOnly(int)) return view.mappable(name, int.ip ?? int.ipv6 ?? "");
	return true;
}

/*
  THE CONCURRENT-AP NETDEV CAN NEVER CARRY BONDED TRAFFIC.

  A hybrid radio hosts its access point on a SECOND, virtual `clap-<parent>`
  interface, and NetworkManager's shared mode leases it `10.42.0.1` — a routable
  address on an interface that is RUNNING, `enabled`, and error-free, which is
  every property `isBondCandidate` reads. The existing hotspot exclusion could
  not reach it: that one walks the WiFi registry and flags `isApMode` adapters,
  and a hybrid radio's parent is truthfully a STATION, so nothing ever stamped
  the virtual netdev at all and `genSrtlaIpList` emitted `10.42.0.x`.

  Quarantine the entire reserved `clap-*` namespace, including orphans and
  legs not yet reconciled by Wi-Fi discovery. This flag denies bonding; it is
  not proof of ownership. Client-zone and ingest readers require the registry
  binding independently.

  It is applied in TWO places on purpose. `isBondCandidate` above refuses it
  structurally, so a caller holding a hand-built entry is covered; and the gate
  below stamps `NETIF_ERR_HOTSPOT` into the netif map, so the wire, the
  connectivity-probe eligibility rule and the same-subnet grouping all see the
  exclusion through the flag they already read rather than through a second rule
  each of them would have to learn.

  Like the SIM-less gate it runs on EVERY pass rather than inside `intsChanged`:
  a hybrid AP coming up adds an interface, but the flag must also be right on a
  pass where nothing about the topology moved.
*/
export function applyConcurrentApBondGate(
	interfaces: Record<string, NetworkInterface>,
): void {
	for (const name in interfaces) {
		const int = interfaces[name];
		if (!int) continue;
		if (isConcurrentApIfname(name) || isWifiApInterface(name)) {
			setNetifError(int, NETIF_ERR_HOTSPOT);
		} else if ((int.error & NETIF_ERR_HOTSPOT) !== 0) {
			clearNetifError(int, NETIF_ERR_HOTSPOT);
			if ((int.error & ~NETIF_ERR_DUPIPV4) === 0 && !isBondOptedOut(name))
				int.enabled = true;
		}
	}
}

export function refreshWifiApClientZones(): void {
	const before = JSON.stringify(netif);
	applyConcurrentApBondGate(netif);
	if (before !== JSON.stringify(netif)) triggerNetworkInterfacesChange();
}

/*
  A SHARED-LAN ETHERNET PORT CAN NEVER CARRY BONDED TRAFFIC.

  NetworkManager's `ipv4.method shared` leases the port `10.42.x.1` and serves
  DHCP/DNS on it, so the port is RUNNING, addressed and error-free — every
  property `isBondCandidate` reads said "bond me", exactly as the concurrent-AP
  netdev did before its own gate existed. The difference is that this port faces
  the device's OWN clients rather than a WAN, so bonding it would send video into
  the LAN it is serving.

  Applied in the same TWO places, for the same reason: `isBondCandidate` refuses
  it structurally so a caller holding a hand-built entry is covered, and this
  gate stamps the flag into the netif map so the wire, `probeExclusionReason`,
  the connectivity election and the same-subnet grouping inherit the exclusion
  through the flag they already read rather than each learning a second rule.

  It runs on EVERY pass rather than inside `intsChanged`, beside its two
  siblings: a role flip moves no interface, no address and no counter, so a
  topology-gated stamp would never fire for the one event it exists for.

  IT IS THE ONE GATE HERE THAT ALSO RELEASES. The SIM-less gate clears its flag
  and deliberately leaves `enabled` false, because a SIM reappearing is a
  hardware event the operator did not ask for and re-bonding a link silently is
  not the device's call. A flip back to `uplink` IS the operator asking for this
  port to bond again, and the flag is the only thing that lowered `enabled` — so
  releasing it must undo its own effect, or the operator's own action would
  leave the port permanently excluded with nothing on screen explaining why.
  Their separate bond opt-out is still honoured, and any other error still
  standing keeps the port down.
*/
export function applySharedLanBondGate(
	interfaces: Record<string, NetworkInterface>,
	readRole: (ifname: string) => boolean = isSharedLanPort,
): void {
	for (const name in interfaces) {
		const int = interfaces[name];
		if (!int) continue;

		if (readRole(name)) {
			setNetifError(int, NETIF_ERR_SHAREDLAN);
			continue;
		}

		if ((int.error & NETIF_ERR_SHAREDLAN) === 0) continue;
		clearNetifError(int, NETIF_ERR_SHAREDLAN);
		if ((int.error & ~NETIF_ERR_DUPIPV4) === 0 && !isBondOptedOut(name))
			int.enabled = true;
	}
}

/*
  THE DUPLICATE-IP NOTICE — WHAT THE OPERATOR IS ACTUALLY TOLD.

  The flag above answers a policy question. This answers a HONESTY one, and it
  used to get all three parts of it wrong at once:

    * it was raised at `"error"` severity while its own message ended "...they
      can still be bonded when per-interface link mapping is active", i.e. the
      band asserted a fault and then explained that the fault is handled;
    * it never consulted `isBondMappingActive()`, the ONE authority on whether
      the (ip,iface) mapping is really in force — so the same words appeared
      whether the twins were disambiguated or not; and
    * the RAISE *and* the retraction both sat inside the `intsChanged` branch.
      A bond-mapping transition moves no interface, no address and no flag, so
      nothing re-evaluated and the band could never clear. Same
      raise-but-never-retract family as `policy_route_missing`.

  So the decision is re-made on EVERY pass, against the mapping state and against
  per-interface mappability, and only a group that is genuinely still ambiguous
  produces a band — as a WARNING, never an error, because an excluded twin is a
  degradation of the bond and not a failure of the device.
*/
export const NETIF_DUP_IP_NOTIFICATION = "netif_dup_ip";

export interface DuplicateIpGroup {
	readonly ip: string;
	readonly ifaces: readonly string[];
}

/** The band this pass wants standing, or `undefined` for "say nothing". */
export interface DupIpNotice {
	readonly type: NotificationType;
	readonly msg: string;
}

/**
 * The two facts the notice needs and this module cannot reach.
 *
 * Both live under `modules/streaming/`, which imports THIS module, so a static
 * edge back would cycle — the same reason `queueUpdateGwHook` is installed
 * rather than imported. The defaults answer NO to both, which is the fail-safe
 * direction: an unwired process REPORTS the collision rather than silently
 * claiming it is handled.
 */
export interface DupIpNoticeDeps {
	/** `none` (nothing described), `active` (in force), or `degraded`. */
	readonly mappingState: () => BondMappingState;
	/** Can the writer publish a row for this link — i.e. name its device? */
	readonly isLinkMappable: (ifname: string, ip: string) => boolean;
}

// The fail-safe pair is `none` + "nothing is mappable": an unwired process still
// REPORTS the collision (through the unmappable-member arm) rather than silently
// claiming it is handled, while never inventing a degraded bond nobody launched.
const defaultDupIpNoticeDeps: DupIpNoticeDeps = {
	mappingState: () => "none",
	isLinkMappable: () => false,
};

let dupIpNoticeDeps: DupIpNoticeDeps = defaultDupIpNoticeDeps;

/** Install the notice deps; `null` restores the fail-safe defaults. */
export function setDupIpNoticeDeps(deps: DupIpNoticeDeps | null): void {
	dupIpNoticeDeps = deps ?? defaultDupIpNoticeDeps;
}

/**
 * Install the SHIPPED deps.
 *
 * Exported (rather than inlined into `initNetworkInterfaceMonitoring`) so a test
 * can drive the production pair — the same `isBondMappingActive()` the telemetry
 * rung gates on and the same identity resolution the bind-map writer performs —
 * instead of a double that could agree with a rule nothing else uses.
 */
export async function wireDupIpNoticeDeps(): Promise<void> {
	const [{ getBondMappingState }, { isBondLinkMappable }] = await Promise.all([
		import("../streaming/link-mapping-report.ts"),
		import("../streaming/srtla.ts"),
	]);
	setDupIpNoticeDeps({
		mappingState: getBondMappingState,
		isLinkMappable: isBondLinkMappable,
	});
}

/**
 * The same-IP groups among the interfaces dup-IP detection may judge.
 *
 * PURE, and deliberately recomputed from the addresses on every pass rather than
 * read back off `NETIF_ERR_DUPIPV4`: those flags are only refreshed on a
 * topology change, and the notice has to be re-decided when the BOND MAPPING
 * moves — which changes no flag at all.
 */
export function duplicateIpGroups(
	interfaces: Record<string, NetworkInterface>,
	includeSuppressed = false,
): DuplicateIpGroup[] {
	const byIp = new Map<string, string[]>();
	for (const name in interfaces) {
		const int = interfaces[name];
		if (!int?.ip) continue;
		// A station<->hotspot transition transiently shares an address; that is a
		// false alarm for the notice, so it is not a group member there. The flag
		// itself follows the addresses (`includeSuppressed`): a suppressed
		// collision is still a collision for anything that steers by address.
		if (!includeSuppressed && dupIpSuppressedIfaces.has(name)) continue;
		const seen = byIp.get(int.ip);
		if (seen) seen.push(name);
		else byIp.set(int.ip, [name]);
	}

	const groups: DuplicateIpGroup[] = [];
	for (const [ip, ifaces] of byIp) {
		if (ifaces.length > 1) groups.push({ ip, ifaces });
	}
	return groups;
}

/*
  THE DUPLICATE FLAG NEVER TOUCHES `enabled`.

  `enabled` is the link's bond intent, shared by the operator's toggle and the
  gates that hold a link down (SIM-less, hotspot, shared-LAN). The duplicate
  flag used to force it false as well, and then had no way to know, when the
  collision ended, whether anything else still wanted the link down. Two modems
  on one 464XLAT address, one unplugged, pushed the survivor out of the bond;
  restoring `enabled` on release would instead override the SIM-less hold or an
  operator choice made during the collision.

  So the flag is only an error bit for address-steered uses. Bond admission of a
  duplicate asks for `enabled` AND a mapping row (`admitsBondLink`), and the
  release has nothing to undo.

  It is reconciled on every pass, not only on a topology change: a row the
  monitor or a USB retirement deleted first leaves the next poll with an
  unchanged interface set, and the survivor would otherwise keep a stale flag.
*/

/**
 * Raise/lower `NETIF_ERR_DUPIPV4` to match `groups`. Returns whether any
 * interface's flag changed.
 */
function applyDuplicateIpFlags(
	interfaces: Record<string, NetworkInterface>,
	groups: readonly DuplicateIpGroup[],
): boolean {
	const duplicate = new Set(groups.flatMap((group) => group.ifaces));
	let changed = false;
	for (const name in interfaces) {
		const int = interfaces[name];
		if (!int) continue;
		const flagged = (int.error & NETIF_ERR_DUPIPV4) !== 0;
		const shouldFlag = int.ip !== undefined && duplicate.has(name);
		if (flagged === shouldFlag) continue;
		if (shouldFlag) int.error |= NETIF_ERR_DUPIPV4;
		else int.error &= ~NETIF_ERR_DUPIPV4;
		changed = true;
	}
	return changed;
}

/**
 * What, if anything, to tell the operator about `groups`.
 *
 * The decision is driven by a TRI-STATE, and the third state is the whole point:
 *
 *   * `none` — no launch has described a bond, so nothing is excluded and there
 *     is no "only one of them can carry bonded traffic" to report. A group whose
 *     members are all mappable is therefore SILENT; only a member the device
 *     cannot identify is worth saying, because that one WILL be left out when a
 *     stream does start;
 *   * `active` — the sender binds per interface, so a fully mapped group is
 *     silent and only an `unmappable` member (`bind-map.ts`) warns: no row can
 *     be published for it, so it is excluded from exactly the mechanism that
 *     would have disambiguated it;
 *   * `degraded` — a launch published a verdict the sender could not honour, so
 *     the duplicate source IPs really were collapsed and a link really is
 *     missing. This is the one state that warns about the group as a whole.
 *
 * Silence is not a loss of information: the per-interface `error: "duplicate
 * IPv4 addr"` still rides the `netif` wire and the Network page still renders
 * it, so the operator can see the shared address without being told a handled —
 * or not-yet-attempted — condition is a fault.
 */
export function decideDupIpNotice(
	groups: readonly DuplicateIpGroup[],
	deps: DupIpNoticeDeps = dupIpNoticeDeps,
): DupIpNotice | undefined {
	if (groups.length === 0) return undefined;

	const state = deps.mappingState();
	const sentences: string[] = [];

	for (const group of groups) {
		const shared = `Interfaces ${group.ifaces.join(", ")} share the same IP address: ${group.ip}.`;

		if (state === "degraded") {
			sentences.push(
				`${shared} Streaming is not affected. The only consequence is that per-interface link mapping is not active, so checks that steer by address can't tell them apart and only one of them can carry bonded traffic.`,
			);
			continue;
		}

		const unmappable = group.ifaces.filter(
			(ifname) => !deps.isLinkMappable(ifname, group.ip),
		);
		if (unmappable.length === 0) continue;

		sentences.push(
			state === "active"
				? `${shared} Streaming is not affected. Per-interface link mapping is active, but ${unmappable.join(", ")} could not be identified as a physical device, so it can't be told apart from its twin and is left out of the bond.`
				: `${shared} Streaming is not affected. ${unmappable.join(", ")} could not be identified as a physical device, so once a stream starts it can't be told apart from its twin and will be left out of the bond.`,
		);
	}

	if (sentences.length === 0) return undefined;
	return { type: "warning", msg: sentences.join("; ") };
}

// The band standing after the last decision, so a re-decision that lands on the
// same answer costs no frame. Without it the per-pass evaluation would push a
// `remove` to every client on every 5 s tick of an ordinary, collision-free bond.
let lastDupIpNoticeKey: string | undefined;

/** Drop the notice change-gate (test isolation). */
export function resetDupIpNoticeState(): void {
	lastDupIpNoticeKey = undefined;
}

function publishDupIpNotice(groups: readonly DuplicateIpGroup[]): void {
	const notice = decideDupIpNotice(groups);
	const key = notice === undefined ? "" : `${notice.type}\u0000${notice.msg}`;
	if (key === lastDupIpNoticeKey) return;
	lastDupIpNoticeKey = key;

	if (notice === undefined) {
		notificationRemove(NETIF_DUP_IP_NOTIFICATION);
		return;
	}
	notificationBroadcast(
		NETIF_DUP_IP_NOTIFICATION,
		notice.type,
		notice.msg,
		0,
		true,
		true,
	);
}

const networkInterfacesEventEmitter = new EventEmitter();

// Reduced-cadence backstop poll: events are the primary driver now, this only
// refreshes throughput + confirms IP after an event. The old 1s interval is gone.
const NETIF_POLL_INTERVAL_MS = 5000;
const ROUTER_ADMIN_POLL_INTERVAL_MS = 30_000;
// A driverless adapter does not move between ticks: nothing on the device can
// bind a driver to it without a package install or a reboot, both of which are
// far slower than this. So it rides its own slow cadence rather than the 5 s
// netif poll, and walks two sysfs bus directories at each one.
const UNCLAIMED_ADAPTER_POLL_INTERVAL_MS = 30_000;

// Mirror legacy `netif` into the NetifState cache (mapping `enabled`→`up`).
// setNetifState fires onNetifChange only on a real diff → that callback is the
// sole broadcaster, so identical snapshots produce no `netif` broadcast.
function syncNetifState(): void {
	const next: NetifState = {};
	for (const name in netif) {
		const i = netif[name];
		if (!i) continue;
		next[name] = {
			...(i.ip !== undefined ? { ip: i.ip } : {}),
			...(i.ipv6 !== undefined ? { ipv6: i.ipv6 } : {}),
			up: i.enabled,
			tp: i.tp,
			txb: i.txb,
			...(i.tx_bps !== undefined ? { tx_bps: i.tx_bps } : {}),
			...(i.rx_bps !== undefined ? { rx_bps: i.rx_bps } : {}),
			error: i.error,
		};
	}
	setNetifState(next);
}

// A modem blocked or released changes the bond's members on the next publish.
onMutationBlocksChange(() => triggerNetworkInterfacesChange());

onLinkTeardownPendingChange(() => triggerNetworkInterfacesChange());

// A Wi-Fi link marked or cleared by the carrier watch republishes the bond.
onWifiCarrierLostChange(() => triggerNetworkInterfacesChange());

// A roaming-move mark set, cleared or retried republishes the bond.
onRoamingMoveMarkChange(() => triggerNetworkInterfacesChange());

export function triggerNetworkInterfacesChange() {
	// Reconcile + broadcast on any state mutation (poll, UI toggle, hotspot
	// marking) — broadcast fires only when the diff is non-empty.
	syncNetifState();
	networkInterfacesEventEmitter.emit("change");
	networkInterfacesEventEmitter.emit("sourcesChange");
}

// `updateGwQueue` (gateways.ts) is ONE-SHOT: it is cleared after a successful
// election and the periodic caller then exits forever, so a default route lost
// afterwards is never re-elected. Re-queueing on every topology edge — an
// interface appearing or disappearing, and a dongle's up/gated transition — is
// what makes default-route recovery ONGOING rather than boot-only.
//
// The hook is INSTALLED BY `initNetworkInterfaceMonitoring`, not statically
// imported: `gateways.ts` imports this module, so a static edge back would
// cycle, and an unwired default keeps a test that only drives the parser from
// dialing real DNS through `updateGw`.
let queueUpdateGwHook: (() => void) | null = null;

/** Install (or clear, with `null`) the gateway re-election hook. */
export function setQueueUpdateGwHook(fn: (() => void) | null): void {
	queueUpdateGwHook = fn;
}

function notifyTopologyChange(): void {
	if (!queueUpdateGwHook) return;
	try {
		queueUpdateGwHook();
	} catch (err) {
		logger.debug(`queueUpdateGw hook failed: ${err}`);
	}
}

function isNetifUpState(state: string): boolean {
	const s = state.toLowerCase();
	return s === "up" || s.startsWith("connected");
}

function isNetifDownState(state: string): boolean {
	const s = state.toLowerCase();
	return (
		s === "down" ||
		s === "disconnected" ||
		s === "unavailable" ||
		s === "unmanaged" ||
		s.startsWith("deactivat")
	);
}

function isNetifRosterName(name: string): boolean {
	return (
		Boolean(name) && !isNonUplinkIfname(name) && !isToolCreatedWifiIfname(name)
	);
}

/**
 * Interfaces that are never uplinks: loopback, container bridges, and VPN
 * tunnels (`tailscale0` when tailscaled runs in kernel mode). A tunnel carries
 * traffic only to its private network, so bonding over it would break streams.
 */
export function isNonUplinkIfname(name: string): boolean {
	return name === "lo" || /^(?:docker|l4tbr|tailscale)/.test(name);
}

/**
 * Primary event-driven driver: react to a monitor `device-state` event by
 * adding (link up) or removing (link down) the interface in the legacy `netif`
 * map, then reconcile+broadcast. IP/throughput are NOT carried by the event —
 * the retained slow poll confirms the IP and refreshes throughput afterwards.
 * Other event kinds (connection-state / modem-*) are ignored here.
 */
export function handleNetifMonitorEvent(event: MonitorEvent): void {
	if (event.type !== "device-state") return;

	const name = event.device;
	if (!isNetifRosterName(name)) {
		if (netif[name]) retireNetdev(name);
		return;
	}

	const up = isNetifUpState(event.state);
	if (!up && !isNetifDownState(event.state)) return;
	installScanSettlement();
	const current = readNetdevWitness(name);
	const previous = netdevWitness(name);
	const matches = netdevMatches(previous, current);
	const replaced = netdevChanged(previous, current);
	const wasPresent = netif[name] !== undefined;
	if (up) {
		if (
			replaced ||
			(flappingNames.has(name) && !matches) ||
			(usbNetScanCovers(name) &&
				!hasNetdevWitness(previous) &&
				hasNetdevWitness(current))
		)
			retireNetdev(name, true, replaced);
		if (netif[name]) return;
		flappingNames.delete(name);
		noteNetdevWitness(name, current);
		netif[name] = { tp: 0, txb: 0, rxb: 0, enabled: true, error: 0 };
		bumpPresence(name);
	} else {
		if (replaced || netdevPresence.inSysfs(name) === false) {
			// An unclassified placeholder may have no stale sample to discard.
			// Its new presence epoch still forces a fresh bus read before admission.
			retireNetdev(
				name,
				hasNetdevWitness(previous) || usbNetScanCovers(name),
				replaced && current.present !== false,
			);
		} else {
			// NM events carry no incarnation. Do not let an old down remove the
			// addressed successor while the kernel still reports it operational.
			if (
				matches &&
				netdevLifetime(name) !== undefined &&
				netif[name]?.ip &&
				netdevRunning(name)
			)
				return;
			flappingNames.add(name);
			bumpPresence(name);
			delete netif[name];
		}
		if (!wasPresent) return;
	}
	triggerNetworkInterfacesChange();
	notifyTopologyChange();
}

/** Source changes refresh a running bond without declaring a topology edge. */
export function onNetworkInterfaceSourcesChange(callback: () => void) {
	networkInterfacesEventEmitter.on("sourcesChange", callback);
	return () => {
		networkInterfacesEventEmitter.off("sourcesChange", callback);
	};
}

export function onNetworkInterfacesChange(callback: () => void) {
	networkInterfacesEventEmitter.on("change", callback);

	return () => {
		networkInterfacesEventEmitter.off("change", callback);
	};
}

export function getNetworkInterfaces() {
	return netif;
}

function broadcastNetif(): void {
	broadcastMsg("netif", netIfBuildMsg(), getms() - ACTIVE_TO);
}

/**
 * Poll the dongle runtime metadata on the netif cadence.
 *
 * A dongle's state changes WITHOUT the live `netif` map changing (a gated veth
 * is not RUNNING, so it never enters that map at all), which means
 * `triggerNetworkInterfacesChange`'s diff can never see it. On a real edge this
 * therefore broadcasts directly, and re-queues gateway election because an
 * `up`/gated transition changes which interfaces can carry a default route.
 */
async function refreshDongleState(): Promise<void> {
	try {
		if (!(await refreshDongleMetadata())) return;
		broadcastNetif();
		notifyTopologyChange();
	} catch (err) {
		logger.debug(`dongle metadata refresh degraded: ${err}`);
	}
}

export function initNetworkInterfaceMonitoring() {
	void import("./two-radio/runtime.ts")
		.then((m) => m.initTwoRadioLive())
		.catch((error) => logger.warn(`Two-radio owner unavailable: ${error}`));
	onNetifChange(broadcastNetif);
	void updateNetif();
	setInterval(() => {
		refreshBondDisableEvidence();
		void updateNetif();
	}, NETIF_POLL_INTERVAL_MS);
	void import("./gateways.ts")
		.then((m) => setQueueUpdateGwHook(() => m.queueUpdateGw()))
		.catch((err: unknown) => {
			logger.warn(`gateway re-election hook unavailable: ${err}`);
		});
	void wireDupIpNoticeDeps().catch((err: unknown) => {
		logger.warn(`duplicate-IP notice deps unavailable: ${err}`);
	});
	void refreshDongleState();
	setInterval(() => {
		void refreshDongleState();
	}, NETIF_POLL_INTERVAL_MS);
	void refreshRouterCellularState();
	setInterval(() => {
		void refreshRouterCellularState();
	}, NETIF_POLL_INTERVAL_MS);
	void refreshRouterAdminState();
	setInterval(() => {
		void refreshRouterAdminState();
	}, ROUTER_ADMIN_POLL_INTERVAL_MS);
	void refreshUnclaimedAdapterState();
	setInterval(() => {
		void refreshUnclaimedAdapterState();
	}, UNCLAIMED_ADAPTER_POLL_INTERVAL_MS);
	// The CLAT snapshot has its own poll, off the publication path; a change in
	// the translated links the bond may use republishes it.
	startClatTranslationPolling(triggerNetworkInterfacesChange);
	void publishUsbDevices();
	setInterval(() => {
		void publishUsbDevices();
	}, USB_DEVICE_POLL_INTERVAL_MS);
}

/**
 * Re-probe the buses for adapters no driver has claimed.
 *
 * An undriven adapter owns no network interface at all — that IS the condition —
 * so it is invisible to `triggerNetworkInterfacesChange`'s diff and to every
 * other producer on this wire. The edge therefore broadcasts `status` directly,
 * exactly as the router-cellular refresh broadcasts `netif`.
 */
async function refreshUnclaimedAdapterState(): Promise<void> {
	try {
		if (!(await refreshUnclaimedAdapters())) return;
		broadcastMsg("status", { unclaimed_adapters: getUnclaimedAdapters() });
	} catch (err) {
		logger.debug(`unclaimed-adapter refresh degraded: ${err}`);
	}
}

/**
 * The `modems` roster now contains a row per classified dongle, and that row is
 * derived from data this module owns — so a marker or address edge has to push
 * the roster too, or the Cellular section would sit up to a full modem poll
 * behind the Ethernet-side truth it was relocated from.
 *
 * Imported lazily to keep the dependency one-directional: `modem-wire-producer`
 * reads this module statically, so a static import back would close the cycle.
 */
async function broadcastModemRoster(): Promise<void> {
	try {
		const { broadcastModems } = await import("../modems/modem-status.ts");
		broadcastModems();
	} catch (err) {
		logger.debug(`modem roster rebroadcast degraded: ${err}`);
	}
}

/**
 * Read each classified dongle's own admin API on its OWN slow cadence.
 *
 * It is deliberately NOT on the 5 s netif cadence: this one spawns `curl`
 * against a device on the far side of a USB link, so it is the most expensive
 * probe in this module and the least urgent — a dongle's SIM state and firmware
 * name do not move between ticks.
 */
export async function refreshRouterAdminState(): Promise<void> {
	try {
		const targets = new Map<string, string>();
		for (const [ifname, marker] of getRouterCellularMarkers()) {
			targets.set(ifname, marker.vid_pid);
		}
		if (!(await refreshRouterCellularAdmin(targets))) return;
		await broadcastModemRoster();
	} catch (err) {
		logger.debug(`router-cellular admin refresh degraded: ${err}`);
	}
}

/**
 * Re-read the USB descriptors behind the live interfaces on the netif cadence.
 *
 * A classification edge is invisible to `triggerNetworkInterfacesChange`'s diff
 * — the netif map is byte-identical when a device merely re-enumerates into a
 * different composition — so a real edge broadcasts directly, exactly as the
 * dongle metadata refresh does.
 */
export async function refreshRouterCellularState(): Promise<void> {
	try {
		if (
			!(await refreshUsbNetMarkers(Object.keys(netif), undefined, {
				joinInFlight: true,
			}))
		)
			return;
		broadcastNetif();
		await broadcastModemRoster();
	} catch (err) {
		logger.debug(`router-cellular refresh degraded: ${err}`);
	}
}

export function updateNetif() {
	// Use mock data in development mode
	if (shouldMockNetwork()) {
		const mockOutput = getMockIfconfigOutput();
		processIfconfigOutput(mockOutput);
		return;
	}

	return refreshNetifFromOs();
}

// ifconfig (net-tools) reports only ONE IPv4 per interface, so on a link that
// carries both an RFC-3927 link-local (169.254/16) and a real DHCP lease it can
// surface the link-local as THE address. `ip addr show` lists every address
// with a `scope`, letting us prefer the routable global-scope lease. ifconfig
// still drives RUNNING flags and the WiFi device list; a missing or
// failing `ip` degrades to ifconfig-only (the prior single-address behavior).
async function resolveIpAddrOverrides(
	ifindices: Map<string, number>,
): Promise<Map<string, IpAddrSelection> | undefined> {
	let addresses: Map<string, IpAddrSelection>;
	try {
		addresses = parseIpAddrShow(await run("ip", ["addr", "show"]), ifindices);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		logger.debug(`ip addr show unavailable, using ifconfig IPs: ${message}`);
		return undefined;
	}
	return addresses;
}

async function refreshNetifFromOs(): Promise<void> {
	installScanSettlement();
	let generation = ++netifRefreshGeneration;
	try {
		let sample = await readNetifSample(generation);
		if (!sample && generation === netifRefreshGeneration)
			sample = await readNetifSample(generation);
		if (!sample || generation !== netifRefreshGeneration) return;
		const { entries, ipOverrides, ifnames, witnesses, counters } = sample;
		const replaced = new Set<string>();
		// A replacement an earlier sample saw is retired by this completed one,
		// only while the name still has the lifetime that sample read.
		for (const [name, lifetime] of [...pendingReplacements]) {
			pendingReplacements.delete(name);
			if (netdevLifetime(name) !== lifetime) continue;
			retireNetdev(name, true, true);
			replaced.add(name);
		}
		for (const [name, witness] of witnesses) {
			if (observePollWitness(name, witness)) replaced.add(name);
		}
		// The retirements above belong to this sample, not a competing observer.
		generation = netifRefreshGeneration;
		const buses = new Map<string, NetdevBusEvidence>();
		const reads = new Map<string, { seen: number; promise: Promise<void> }>();
		const issue = (name: string): void => {
			buses.delete(name);
			const seen = presenceEpoch.get(name) ?? 0;
			// Bracket the read: its result describes the sampled row only when the
			// witnesses around it continue that row's.
			const sampled = witnesses.get(name);
			const start = readNetdevWitness(name);
			const promise = readNetdevBus(name).then(
				(result) => {
					const end = readNetdevWitness(name);
					const witness =
						sampled !== undefined &&
						netdevEvidenceContinues(sampled, start) &&
						netdevEvidenceContinues(start, end)
							? end
							: undefined;
					if (reads.get(name)?.seen === seen)
						buses.set(name, { result, seen, witness });
				},
				(error: unknown) => {
					if (reads.get(name)?.seen === seen)
						buses.set(name, {
							result: { kind: "unreadable", code: "UNKNOWN" },
							seen,
						});
					logger.debug("netdev bus read failed", { ifname: name, error });
				},
			);
			reads.set(name, { seen, promise });
		};
		const replacementBusChecks: string[] = [];
		for (const name of ifnames) {
			// A replaced or held name gets a fresh sysfs bus read even when the
			// USB scan already covers it: only that read can confirm a non-USB
			// successor and lift the USB replacement hold.
			const needsReplacementBusCheck =
				replaced.has(name) || isUsbReplacementPending(name);
			if (needsReplacementBusCheck) replacementBusChecks.push(name);
			if (
				needsReplacementBusCheck ||
				(!netif[name]?.identitySettled && !netif[name]?.usb)
			)
				issue(name);
		}
		// A replaced name is not scanned in this poll: its successor settles only
		// after the withdrawal is published. The other names still get their scan.
		const scanIfnames = ifnames.filter((name) => !replaced.has(name));
		if (scanIfnames.some((name) => !usbNetScanCovers(name))) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let expired = false;
			const deadline = new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					expired = true;
					resolve();
				}, 2_000);
			});
			try {
				while (
					!expired &&
					generation === netifRefreshGeneration &&
					scanIfnames.some((name) => !usbNetScanCovers(name))
				) {
					await Promise.race([refreshUsbNetMarkers(scanIfnames), deadline]);
				}
			} finally {
				clearTimeout(timer);
			}
			if (generation !== netifRefreshGeneration) return;
			for (const name of ifnames) {
				if (!usbNetScanCovers(name) && !scanPublicationWarnings.has(name)) {
					scanPublicationWarnings.add(name);
					logger.debug("netif publication USB scan bound reached", {
						ifname: name,
					});
				}
			}
		}
		if (ifnames.some((name) => !usbNetScanCovers(name))) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			const stale = () =>
				[...reads]
					.filter(
						([name, read]) =>
							!usbNetScanCovers(name) &&
							read.seen !== (presenceEpoch.get(name) ?? 0),
					)
					.map(([name]) => name);
			if (stale().length > 0) {
				let expired = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const deadline = new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						expired = true;
						resolve();
					}, 250);
				});
				try {
					let names = stale();
					while (!expired && names.length > 0) {
						for (const name of names) issue(name);
						await Promise.race([
							Promise.all(names.map((name) => reads.get(name)?.promise)),
							deadline,
						]);
						await new Promise<void>((resolve) => setImmediate(resolve));
						names = stale();
					}
				} finally {
					clearTimeout(timer);
				}
			}
			for (const [name, read] of reads) {
				if (!buses.has(name) && !usbNetScanCovers(name))
					buses.set(name, {
						result: { kind: "unreadable", code: "TIMEOUT" },
						seen: read.seen,
					});
			}
		}
		if (generation !== netifRefreshGeneration) return;
		// Even when scan coverage is complete, a changed or still-held name
		// needs a chance to resolve a fresh sysfs bus or virtual link.
		const missingReplacementBuses = replacementBusChecks.filter(
			(name) => !buses.has(name),
		);
		if (missingReplacementBuses.length > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.all(
						missingReplacementBuses.map((name) => reads.get(name)?.promise),
					),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 250);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		}
		if (generation !== netifRefreshGeneration) return;
		// A name whose netdev was confirmed gone or replaced during the waits is
		// withdrawn alone; the rest of the sample is still current. The recorded
		// witness supplies the last confirmed presence an unreadable sample lacks.
		const withdrawn = new Set<string>();
		for (const [name, witness] of witnesses) {
			const live = readNetdevWitness(name);
			if (
				netdevChanged(witness, live) ||
				netdevChanged(netdevWitness(name), live) ||
				netdevChanged(netdevWitness(name), witness)
			) {
				retireNetdev(
					name,
					true,
					live.present !== false && hasNetdevWitness(live),
				);
				withdrawn.add(name);
			}
		}
		publishIfconfigEntries(
			entries.filter((entry) => !withdrawn.has(entry.name)),
			ipOverrides,
			undefined,
			buses,
			undefined,
			replaced,
			counters,
		);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error(`Error getting ifconfig: ${message}`);
	}
}

async function readNetifSample(generation: number) {
	// Every name with a row or a polled lifetime is bracketed from before
	// `ip addr`, so its index and node cannot come from two different netdevs.
	const known = new Set([...polledNames, ...Object.keys(netif)]);
	const before = new Map(
		[...known].map((name) => [name, readNetdevWitness(name)]),
	);
	const lifetimes = new Map(
		[...known].map((name) => [name, netdevLifetime(name)]),
	);
	const ifindices = new Map<string, number>();
	const ipOverrides = await resolveIpAddrOverrides(ifindices);
	for (const name of ifindices.keys()) {
		if (!before.has(name)) {
			before.set(name, readNetdevWitness(name));
			lifetimes.set(name, netdevLifetime(name));
		}
	}
	const entries = parseIfconfigEntries(await run("ifconfig", ["-a"]));
	// A name first seen here gets its bracket before the counter read, so
	// counters read from a netdev that is replaced meanwhile are never kept.
	for (const { name } of entries) {
		if (!isNetifRosterName(name) || before.has(name)) continue;
		before.set(name, readNetdevWitness(name));
		lifetimes.set(name, netdevLifetime(name));
	}
	const counters = await netdevCounterSource.read();
	// A superseded sample observes nothing: a newer poll may already have
	// handled what this one saw.
	if (generation !== netifRefreshGeneration) return undefined;
	const ifnames: string[] = [];
	const witnesses = new Map<string, NetdevWitness>();
	const indexedNames = new Map(
		[...ifindices].map(([name, index]) => [index, name]),
	);
	for (const { name, block } of entries) {
		if (!isNetifRosterName(name)) continue;
		ifnames.push(name);
		if (!/\bRUNNING\b/.test(block.split("\n")[0] ?? "")) continue;
		const current = readNetdevWitness(name);
		const earlier = before.get(name);
		const ifindex = ifindices.get(name);
		const knownIndex = current.ifindex ?? netdevWitness(name)?.ifindex;
		// A change seen across this sample is kept for the retry, which may only
		// be able to read the new netdev's partial witness. It is tied to the
		// lifetime the sample read; one retired meanwhile was already handled.
		if (
			netdevChanged(earlier, current) &&
			current.present !== false &&
			hasNetdevWitness(current) &&
			netdevLifetime(name) === lifetimes.get(name)
		)
			pendingReplacements.set(name, lifetimes.get(name));
		if (
			netdevChanged(earlier, current) ||
			(earlier !== undefined &&
				hasNetdevWitness(earlier) !== hasNetdevWitness(current)) ||
			(ifindex !== undefined &&
				current.ifindex !== undefined &&
				ifindex !== current.ifindex) ||
			(ifindex === undefined &&
				knownIndex !== undefined &&
				indexedNames.has(knownIndex))
		)
			return undefined;
		witnesses.set(name, {
			...current,
			ifindex: ifindex ?? current.ifindex,
			mac: block.match(/ether ([0-9a-f:]+)/)?.[1],
		});
	}
	return { entries, ipOverrides, ifnames, witnesses, counters };
}

function observePollWitness(name: string, witness: NetdevWitness): boolean {
	const previous = netdevWitness(name);
	const replaced =
		netdevChanged(previous, witness) ||
		(flappingNames.has(name) && !netdevMatches(previous, witness));
	if (replaced) retireNetdev(name, true, netdevChanged(previous, witness));
	flappingNames.delete(name);
	noteNetdevWitness(name, witness);
	return replaced;
}

type IfconfigEntry = { readonly name: string; readonly block: string };

function parseIfconfigEntries(stdout: string): readonly IfconfigEntry[] {
	return stdout.split("\n\n").map((block) => ({
		name: block.split(":")[0]?.trim() ?? "",
		block,
	}));
}

export function processIfconfigOutput(
	stdout: string,
	ipOverrides?: Map<string, IpAddrSelection>,
	now: number = getms(),
	buses?: ReadonlyMap<string, NetdevBusEvidence>,
	ifindices?: ReadonlyMap<string, number>,
	pollReplacements?: ReadonlySet<string>,
) {
	publishIfconfigEntries(
		parseIfconfigEntries(stdout),
		ipOverrides,
		now,
		buses,
		ifindices,
		pollReplacements,
	);
}

function publishIfconfigEntries(
	entries: readonly IfconfigEntry[],
	ipOverrides?: Map<string, IpAddrSelection>,
	now: number = getms(),
	buses?: ReadonlyMap<string, NetdevBusEvidence>,
	ifindices?: ReadonlyMap<string, number>,
	pollReplacements?: ReadonlySet<string>,
	kernelCounters?: ReadonlyMap<string, NetDevCounters>,
) {
	installScanSettlement();
	const previousNetif = netif;
	const previousIfnames = new Set(Object.keys(netif));
	const firstSnapshot = !netifSnapshotReady;
	let intsChanged = false;
	let wifiIncarnationChanged = false;
	let sourcesChanged = false;
	const newInterfaces: Record<string, NetworkInterface> = {};
	const nonRunningMacs = new Map<string, string>();

	wifiDeviceListStartUpdate();

	for (const { name, block: int } of entries) {
		try {
			if (!isNetifRosterName(name)) continue;

			// Prefer the scope-annotated `ip addr` address (a routable global
			// lease over a link-local) when present; fall back to ifconfig's single
			// inet line otherwise.
			const ipOverride = ipOverrides?.get(name);

			const inetAddrMatch = int.match(/inet (\d+\.\d+\.\d+\.\d+)/);
			const inetAddr = ipOverride?.ip ?? inetAddrMatch?.[1];
			const ipv6 = ipOverride?.ipv6;

			const netmaskMatch = int.match(/netmask (\d+\.\d+\.\d+\.\d+)/);
			const netmask = ipOverride?.netmask ?? netmaskMatch?.[1];

			const flags = (int.match(/flags=\d+<([A-Z,]+)>/)?.[1] ?? "").split(",");
			const isRunning = flags.includes("RUNNING");
			const mac = int.match(/ether ([0-9a-f:]+)/)?.[1];

			// update the list of WiFi devices
			if (isSupportedWifiIfname(name)) {
				if (mac) {
					wifiDeviceListAdd(name, mac, isRunning ? inetAddr : null);
				}
			}

			if (!isRunning) {
				if (mac !== undefined) nonRunningMacs.set(name, mac);
				continue;
			}

			// ifconfig's counters read 0 for a full-length (15 character) name,
			// so the kernel's are preferred whenever the poll could read them.
			const kernel = kernelCounters?.get(name);
			const txBytesMatch = int.match(/TX packets \d+ {2}bytes \d+/);
			const txBytes =
				kernel?.tx ??
				Number.parseInt((txBytesMatch?.[0] ?? "").split(" ").pop() ?? "0", 10);
			const rxBytesMatch = int.match(/RX packets \d+ {2}bytes \d+/);
			const rxBytes =
				kernel?.rx ??
				Number.parseInt((rxBytesMatch?.[0] ?? "").split(" ").pop() ?? "0", 10);

			const ifindex = ifindices?.get(name);
			const publishedMac = publishedMacs.get(name);
			const hadRow = netif[name] !== undefined;
			const replaced =
				pollReplacements?.has(name) ??
				observePollWitness(name, { ifindex, mac });
			const evidence = buses?.get(name);
			const fresh = evidence?.seen === (presenceEpoch.get(name) ?? 0);
			const observedBus =
				fresh && evidence?.result.kind === "bus"
					? evidence.result.bus
					: undefined;
			const current = netif[name];
			const wifi = isSupportedWifiIfname(name);
			if (current && !polledNames.has(name)) {
				// Adopt the monitor's lifetime without invalidating its covering read.
				advanceNetifTopologyGeneration();
			}
			if (replaced) {
				intsChanged = true;
				if (wifi) wifiIncarnationChanged = true;
			} else if (
				current &&
				polledNames.has(name) &&
				publishedMac !== undefined &&
				mac !== undefined &&
				publishedMac !== mac
			) {
				// The same kernel netdev under a new MAC: local ingress ownership
				// tokens are retired with a new presence epoch, USB evidence is kept.
				bumpPresence(name);
				intsChanged = true;
			}
			const nonUsb =
				(fresh && evidence?.result.kind === "virtual") ||
				(observedBus !== undefined && observedBus !== "usb");
			// A positive bus read lifts the hold only for the netdev it describes:
			// the bracketed row, still live and continuing the recorded lifetime.
			if (
				nonUsb &&
				isUsbReplacementPending(name) &&
				evidence?.witness !== undefined &&
				netdevEvidenceContinues(evidence.witness, readNetdevWitness(name)) &&
				continuesRecordedNetdev(name) &&
				confirmNonUsbReplacement(name)
			)
				intsChanged = true;
			// A Wi-Fi radio's lifetime is the radio's own, not its name's. The rule is
			// judged when the successor is seen, because a removed radio has no
			// wireless sysfs left: a held name that now shows it leaves the hold.
			if (
				wifi &&
				isUsbReplacementPending(name) &&
				hasWirelessEvidenceOfRecordedNetdev(name) &&
				confirmNonUsbReplacement(name)
			)
				intsChanged = true;
			if (nonUsb) usbObservedNames.delete(name);
			else if (
				observedBus === "usb" ||
				(!replaced && getUsbPhysicalDescriptor(name) !== undefined)
			)
				usbObservedNames.add(name);
			polledNames.add(name);
			const previous = replaced ? undefined : current;
			// Only a sample from the same counter source is a baseline: ifconfig's 0
			// and the kernel's total would read as a reset or a multi-gigabit spike,
			// and a monitor placeholder's 0 was never sampled at all.
			const baseline =
				previous?.sampledAt !== undefined &&
				(previous.kernelCounters === true) === (kernel !== undefined)
					? previous
					: undefined;
			let tp = 0;
			if (baseline) {
				tp = txBytes - baseline.txb;
			}

			const elapsedMs =
				baseline?.sampledAt !== undefined ? now - baseline.sampledAt : 0;
			const txBps = computeInterfaceRate(txBytes, baseline?.txb, elapsedMs);
			const rxBps = computeInterfaceRate(rxBytes, baseline?.rxb, elapsedMs);

			const enabled = !previous || previous.enabled;
			const error = previous ? previous.error : 0;
			const usb = !nonUsb && (previous?.usb === true || observedBus === "usb");
			const busUnreadable =
				isUsbReplacementPending(name) ||
				(!previous?.identitySettled &&
					(evidence !== undefined
						? !fresh || evidence.result.kind === "unreadable"
						: previous?.busUnreadable === true ||
							((!hadRow || replaced) && netdevLifetime(name) !== undefined)));
			newInterfaces[name] = {
				...(inetAddr !== undefined ? { ip: inetAddr } : {}),
				...(ipv6 !== undefined ? { ipv6 } : {}),
				...(netmask !== undefined ? { netmask } : {}),
				txb: txBytes,
				rxb: rxBytes,
				sampledAt: now,
				...(kernel !== undefined ? { kernelCounters: true as const } : {}),
				tx_bps: txBps,
				rx_bps: rxBps,
				tp,
				enabled,
				error,
				...(usb ? { usb } : {}),
				...(busUnreadable ? { busUnreadable } : {}),
				...(previous?.busReadWarned ? { busReadWarned: true } : {}),
				...(previous?.identitySettled ? { identitySettled: true } : {}),
			};
			if (mac !== undefined) publishedMacs.set(name, mac);
			const entry = newInterfaces[name];
			if (
				entry.busUnreadable &&
				!entry.busReadWarned &&
				isBondIdentityPending(name, entry)
			) {
				const code = !fresh
					? "STALE"
					: evidence.result.kind === "unreadable"
						? evidence.result.code
						: "UNKNOWN";
				logger.warn(
					"netdev bus link unreadable; holding first-sight identity until scan coverage or deadline",
					{ ifname: name, code },
				);
				entry.busReadWarned = true;
			}

			if (netif[name]?.ipv6 !== ipv6) sourcesChanged = true;

			// Detect interfaces that are new or with a different address
			if (
				!netif[name] ||
				netif[name].ip !== inetAddr ||
				(!inetAddr && netif[name].ipv6 !== ipv6)
			) {
				intsChanged = true;
			}
		} catch (err) {
			logger.error(`Error parsing ifconfig: ${err}`);
		}
	}

	// Detect removed interfaces
	for (const i in netif) {
		if (!newInterfaces[i]) {
			intsChanged = true;
		}
	}

	// Ahead of the dup-IP and same-subnet passes so a SIM-less dongle is already
	// disabled when they run, exactly as a dup-IP link is when grouping runs.
	applyRouterSimBondGate(newInterfaces);
	// Same placement, same reason: a concurrent AP is deliberately same-subnet
	// with its own DHCP clients, so it must already carry the hotspot flag the
	// grouping pass reads before that pass runs.
	applyConcurrentApBondGate(newInterfaces);
	// And again for the same reason: a shared-LAN port is deliberately
	// same-subnet with the clients it serves.
	applySharedLanBondGate(newInterfaces);

	const dupIpGroups = duplicateIpGroups(newInterfaces);
	if (
		applyDuplicateIpFlags(newInterfaces, duplicateIpGroups(newInterfaces, true))
	)
		intsChanged = true;

	if (intsChanged) {
		// Same-subnet detection (informational). Runs AFTER dup-IP so a hard
		// dup-IP pair (now flagged NETIF_ERR_DUPIPV4) is skipped and never also
		// tagged as a same-subnet group.
		computeSameSubnetGroups(newInterfaces);
	}

	// Deliberately OUTSIDE the branch above: the bond mapping becoming active is
	// invisible to `intsChanged`, and it is the single event that makes a raised
	// band untrue. The decision is change-gated, so an unchanged verdict costs
	// no frame.
	publishDupIpNotice(dupIpGroups);

	if (wifiDeviceListEndUpdate() || wifiIncarnationChanged) {
		logger.info("updated wifi devices");
		// a delay seems to be needed before NM registers new devices
		scheduleWifiUpdate(1000);
	}

	for (const name in newInterfaces) {
		if (newInterfaces[name]?.error !== netif[name]?.error) intsChanged = true;
	}
	netif = newInterfaces;
	for (const name of Object.keys(netif)) {
		if (!previousIfnames.has(name)) bumpPresence(name);
	}
	for (const name of new Set([...previousIfnames, ...flappingNames])) {
		if (netif[name]) continue;
		// Publication needs carrier; lifetime does not. Check even an already
		// withdrawn name so a replacement cannot inherit evidence while down.
		const live = { ...readNetdevWitness(name), mac: nonRunningMacs.get(name) };
		if (!netdevContinues(netdevWitness(name), live)) {
			retireNetdev(name);
		} else if (!flappingNames.has(name)) {
			flappingNames.add(name);
			bumpPresence(name);
		}
	}
	netifSnapshotReady = true;
	notePublishedNetifSnapshot(Object.keys(netif));

	let released = false;
	for (const [name, int] of Object.entries(netif)) {
		if (
			(int.ip || int.ipv6) &&
			!int.identitySettled &&
			!isBondIdentityPending(name, int)
		) {
			if (int.usb || previousNetif[name]?.busUnreadable) released = true;
			int.identitySettled = true;
		}
	}
	if (intsChanged || firstSnapshot || released) {
		triggerNetworkInterfacesChange();
		if (intsChanged || firstSnapshot) notifyTopologyChange();
		if (released) broadcastNetif();
	} else if (sourcesChanged) {
		networkInterfacesEventEmitter.emit("sourcesChange");
	}

	// Reconcile + broadcast (covers throughput-only deltas too); no-op when the
	// snapshot is unchanged, replacing the old unconditional per-tick broadcast.
	syncNetifState();
}

function intToIp(int: number): string {
	return [
		(int >>> 24) & 0xff,
		(int >>> 16) & 0xff,
		(int >>> 8) & 0xff,
		int & 0xff,
	].join(".");
}

// An RFC-3927 link-local (169.254/16, iproute2 `scope link`) is a kernel/NM
// auto-assigned fallback; it must never outrank a real routable lease on a link
// that has both.
function isLinkLocalIpv4(ip: string, scope: string): boolean {
	return scope === "link" || ip.startsWith("169.254.");
}

// A global-scope routable lease wins; then any other non-link-local address;
// only as a last resort the link-local (parity with the old single-address read
// for a link that carries nothing else).
function selectPreferredAddress(
	addrs: ScopedAddress[],
): ScopedAddress | undefined {
	return (
		addrs.find(
			(a) => a.scope === "global" && !isLinkLocalIpv4(a.ip, a.scope),
		) ??
		addrs.find((a) => !isLinkLocalIpv4(a.ip, a.scope)) ??
		addrs[0]
	);
}

function prefixToNetmask(prefix: number): string {
	if (prefix <= 0) return "0.0.0.0";
	if (prefix >= 32) return "255.255.255.255";
	return intToIp((0xffffffff << (32 - prefix)) >>> 0);
}

/**
 * Parse `ip addr show` into iface → chosen {ip, netmask}. `ip` lists EVERY
 * IPv4 per interface with its `scope`, so unlike single-address ifconfig we can
 * prefer the routable global lease over an RFC-3927 link-local when a link has
 * both — the fix for a board that would otherwise advertise its link-local.
 */
export function parseIpAddrShow(
	stdout: string,
	ifindices?: Map<string, number>,
): Map<string, IpAddrSelection> {
	const byIface = new Map<string, ScopedAddress[]>();
	const v6 = new Map<string, { ip: string; temporary: boolean }[]>();
	let lastV6: string | undefined;
	let current: string | undefined;

	for (const line of stdout.split("\n")) {
		const header = line.match(/^(\d+):\s+([^:@\s]+)/);
		if (header?.[1] && header[2]) {
			current = header[2];
			ifindices?.set(current, Number.parseInt(header[1], 10));
			lastV6 = undefined;
			continue;
		}
		if (current === undefined) continue;
		if (lastV6 && /\b(?:valid_lft|preferred_lft) 0sec\b/.test(line)) {
			v6.set(
				current,
				(v6.get(current) ?? []).filter((entry) => entry.ip !== lastV6),
			);
		}
		if (/^\s*inet/.test(line)) lastV6 = undefined;
		const addr6 = line.match(
			/^\s*inet6\s+([0-9a-f:]+)\/\d+\s+.*\bscope global\b/i,
		);
		if (addr6?.[1] && !/\b(tentative|dadfailed|deprecated)\b/.test(line)) {
			const list = v6.get(current) ?? [];
			list.push({ ip: addr6[1], temporary: /\btemporary\b/.test(line) });
			v6.set(current, list);
			lastV6 = addr6[1];
		}

		const addr = line.match(/^\s*inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)\b/);
		if (!addr?.[1] || !addr[2]) continue;
		const scope = line.match(/\bscope\s+(\S+)/)?.[1] ?? "global";

		const list = byIface.get(current) ?? [];
		list.push({ ip: addr[1], prefix: Number.parseInt(addr[2], 10), scope });
		byIface.set(current, list);
	}

	const selected = new Map<string, IpAddrSelection>();
	for (const [name, addrs] of byIface) {
		const chosen = selectPreferredAddress(addrs);
		if (chosen) {
			selected.set(name, {
				ip: chosen.ip,
				netmask: prefixToNetmask(chosen.prefix),
			});
		}
	}
	for (const [name, addresses] of v6) {
		addresses.sort(
			(a, b) =>
				Number(a.temporary) - Number(b.temporary) || a.ip.localeCompare(b.ip),
		);
		const ipv6 = addresses[0]?.ip;
		if (ipv6) selected.set(name, { ...selected.get(name), ipv6 });
	}
	return selected;
}

function netmaskToPrefix(netmask: string): number {
	let bits = ipToInt(netmask);
	let count = 0;
	while (bits) {
		count += bits & 1;
		bits >>>= 1;
	}
	return count;
}

function subnetCidr(ip: string, netmask: string): string {
	const network = intToIp(ipToInt(ip) & ipToInt(netmask));
	return `${network}/${netmaskToPrefix(netmask)}`;
}

// The AP/hotspot interface is intentionally same-subnet with its DHCP clients,
// so it must never be grouped. It is identified by the existing hotspot markers:
// dup-IP suppression during the station→hotspot transition
// (wifi-hotspot-activation.ts) and the persistent NETIF_ERR_HOTSPOT flag once NM
// confirms hotspot mode (wifi-interfaces.ts).
function isApInterface(name: string, int: NetworkInterface): boolean {
	return (
		dupIpSuppressedIfaces.has(name) || (int.error & NETIF_ERR_HOTSPOT) !== 0
	);
}

// Tag every enabled interface that shares a subnet (same netmask, same network
// address) with another enabled interface on a DIFFERENT IP. Distinct from
// dup-IP: it is not an error (policy routing handles a bonded shared subnet).
// The AP/hotspot and dup-IP-flagged interfaces are excluded. n is tiny, so the
// O(n^2) pairwise scan is fine.
function computeSameSubnetGroups(
	interfaces: Record<string, NetworkInterface>,
): void {
	const candidates: Array<[string, NetworkInterface]> = [];
	for (const name in interfaces) {
		const int = interfaces[name];
		if (!int?.ip || !int.netmask) continue;
		if (!int.enabled) continue;
		if (int.error & NETIF_ERR_DUPIPV4) continue;
		if (isApInterface(name, int)) continue;
		candidates.push([name, int]);
	}

	for (let a = 0; a < candidates.length; a++) {
		const entryA = candidates[a];
		if (!entryA) continue;
		const [, intA] = entryA;
		const ipA = intA.ip;
		const maskA = intA.netmask;
		if (!ipA || !maskA) continue;
		for (let b = a + 1; b < candidates.length; b++) {
			const entryB = candidates[b];
			if (!entryB) continue;
			const [, intB] = entryB;
			const ipB = intB.ip;
			if (!ipB || intB.netmask !== maskA || ipA === ipB) continue;
			if (isSameSubnet(ipA, ipB, maskA)) {
				const cidr = subnetCidr(ipA, maskA);
				intA.same_subnet_group = cidr;
				intB.same_subnet_group = cidr;
			}
		}
	}
}

// The order is deliberate, we want *hotspot* to have higher priority
const netIfErrors = {
	2: "WiFi hotspot",
	1: NETIF_DUPLICATE_IPV4_ERROR,
	4: "no SIM",
	8: "shared LAN",
} as const;

function setNetifError(int: NetworkInterface | undefined, err: number) {
	if (!int) return;

	int.enabled = false;
	int.error |= err;
}

function clearNetifError(int: NetworkInterface | undefined, err: number) {
	if (!int) return;
	int.error &= ~err;
}

export function setNetifHotspot(int: NetworkInterface | undefined) {
	setNetifError(int, NETIF_ERR_HOTSPOT);
}

/*
  THE SIM-LESS ROUTER DONGLE GATE.

  A `router-ethernet` dongle is invisible to ModemManager, so the `no_sim` flag
  the rest of the stack gates on never covers it. Its SIM state is knowable only
  from its OWN admin API, which `router-cellular-admin.ts` already probes on its
  30 s cadence — so the evidence was on the device the whole time and nothing
  consulted it here. Measured on the bench: a SIM-less ZTE MF79U and a SIM-less
  Qualcomm UFI were both in `genSrtlaIpList()` while their SIM-less Huawei
  siblings were out, and the only thing separating the two pairs was that the
  Huaweis happened to collide on `NETIF_ERR_DUPIPV4` as well.

  It re-evaluates on EVERY pass rather than only on a topology change, because
  the verdict moves on the admin probe's own cadence — the netif map is
  byte-identical across a SIM being pulled from a dongle that keeps its lease.

  `sim: "absent"` is the only gating answer, and it is reachable only from a
  device-stated code the dialect parser was willing to justify: an unreachable
  dongle carries no `sim` field at all and a doubtful one reads `unknown`, so a
  missed probe cycle can never take a working uplink out of a live bond.
*/
export function applyRouterSimBondGate(
	interfaces: Record<string, NetworkInterface>,
	readAdmin: (ifname: string) => { sim?: RouterAdminSim } | undefined = (
		ifname,
	) => getRouterCellularAdmin(ifname),
): void {
	for (const name in interfaces) {
		const int = interfaces[name];
		if (!int) continue;
		if (isSimlessForBond({ routerSim: readAdmin(name)?.sim })) {
			setNetifError(int, NETIF_ERR_NOSIM);
		} else {
			clearNetifError(int, NETIF_ERR_NOSIM);
		}
	}
}

const isValidNetworkInterfaceErrorCode = (
	e: number,
): e is keyof typeof netIfErrors => e in netIfErrors;

export function getNetifErrorMsg(i: NetworkInterface) {
	if (i.error === 0) return;

	for (const e in netIfErrors) {
		const errorCode = Number.parseInt(e, 10);
		if (i.error & errorCode && isValidNetworkInterfaceErrorCode(errorCode))
			return netIfErrors[errorCode];
	}
	return undefined;
}

type NetworkInterfaceResponseMessage = NetifMessage;

// Interfaces that carried a dongle marker on the PREVIOUS projection. A name
// that drops out of this set gets exactly one `dongle: null` frame, which is
// what makes the marker retractable rather than a permanent latch.
let lastDongleMarked = new Set<string>();

/** Drop the retraction bookkeeping (test isolation). */
export function resetDongleMarkerTracking(): void {
	lastDongleMarked = new Set();
}

export function netIfBuildMsg() {
	const m: NetworkInterfaceResponseMessage = {};
	// ifconfig text cannot express the software `enabled` flag, so in dev the
	// read-back overlays enabled/ip from MockState (written by configure).
	const mockConfigs = shouldUseMocks()
		? getMockState().netifConfigs
		: undefined;
	for (const i in netif) {
		const networkInterface = netif[i];
		if (!networkInterface || isClatTunName(i)) continue;

		const entry: NetworkInterfaceResponseMessage[string] = {
			...(networkInterface.ip !== undefined ? { ip: networkInterface.ip } : {}),
			...(networkInterface.ipv6 !== undefined
				? { ipv6: networkInterface.ipv6 }
				: {}),
			tp: networkInterface.tp,
			enabled: isBondCandidate(i, networkInterface),
			...(networkInterface.tx_bps !== undefined
				? { tx_bps: networkInterface.tx_bps }
				: {}),
			...(networkInterface.rx_bps !== undefined
				? { rx_bps: networkInterface.rx_bps }
				: {}),
		};
		m[i] = entry;

		const mockConfig = mockConfigs?.get(i);
		if (mockConfig) {
			entry.enabled = mockConfig.enabled;
			if (mockConfig.ip !== undefined) entry.ip = mockConfig.ip;
		}

		entry.addresses = [entry.ip, entry.ipv6].filter(
			(ip): ip is string => ip !== undefined,
		);
		const error = getNetifErrorMsg(networkInterface);
		if (error) {
			entry.error = error;
		}

		if (networkInterface.same_subnet_group) {
			entry.same_subnet_group = networkInterface.same_subnet_group;
		}

		// Explicit on every ethernet row, `uplink` included — a role published
		// only when shared could be raised and never lowered by the consumer
		// merge, so a flip back would leave the row claiming `shared-lan`.
		// A modem's own data function is cellular, whatever its name says: it gets
		// no port role, so no shared-LAN control is ever drawn for it.
		const ethRole = isEthernetRoleWithheld(i)
			? undefined
			: ethernetRoleForWire(i);
		if (ethRole !== undefined) {
			entry.ethRole = ethRole;
			entry.ethRoleOp = true;
		}
	}

	// Project the translated address and counters onto the modem's existing row.
	// The kernel TUN remains the sender's bind device, never a second UI link.
	for (const [name, int] of Object.entries(netif)) {
		if (!isClatTunName(name)) continue;
		const translation = clatTranslationFor(name, int.ip);
		if (!translation) continue;
		const parent = m[translation.parent];
		if (!parent || parent.ip) continue; // Native IPv4 still wins.
		parent.ip = translation.ipv4;
		parent.addresses = [parent.ip, parent.ipv6].filter(
			(ip): ip is string => ip !== undefined,
		);
		parent.enabled = isBondCandidate(name, int);
		parent.tp = int.tp;
		if (int.tx_bps !== undefined) parent.tx_bps = int.tx_bps;
		if (int.rx_bps !== undefined) parent.rx_bps = int.rx_bps;
	}
	applyDongleProjection(m);
	applyRouterCellularProjection(m);
	applyModemNetProjection(m);
	return m;
}

// Interfaces that carried a router-cellular marker on the PREVIOUS projection,
// so a name that drops out gets exactly one `router_cellular: null` frame.
let lastRouterCellularMarked = new Set<string>();

/** Drop the retraction bookkeeping (test isolation). */
export function resetRouterCellularTracking(): void {
	lastRouterCellularMarked = new Set();
}

/**
 * Stamp the router-cellular marker onto the WIRE PROJECTION only.
 *
 * Unlike the dongle marker this NEVER unions a row in: the classification is a
 * statement about an interface the kernel already enumerated, so a device the
 * netif scan cannot see is a device this has nothing to say about. And unlike
 * the dongle marker its retraction is NOT the row's last frame — the interface
 * is still there, it merely stopped classifying (a mode switch, a replug that
 * re-enumerated it as an MM-managed modem), so the row must survive it.
 */
function applyRouterCellularProjection(
	m: NetworkInterfaceResponseMessage,
): void {
	const marked = new Set<string>();

	for (const name in m) {
		const entry = m[name];
		if (!entry) continue;
		const marker = getRouterCellularMarker(name);
		if (marker) {
			entry.router_cellular = {
				vendor: marker.vendor,
				model: marker.model,
				vid_pid: marker.vid_pid,
				kind: marker.kind,
				duplicate_model: marker.duplicate_model,
			};
			marked.add(name);
		} else if (lastRouterCellularMarked.has(name)) {
			entry.router_cellular = null;
		}
	}

	lastRouterCellularMarked = marked;
}

// Interfaces that carried a modem-net marker on the PREVIOUS projection, so a
// name that drops out gets exactly one `usb_modem_net: null` frame.
let lastModemNetMarked = new Set<string>();

/** Drop the retraction bookkeeping (test isolation). */
export function resetModemNetTracking(): void {
	lastModemNetMarked = new Set();
}

/**
 * Whether this interface is the data function of a USB device with a modem
 * control port: a cellular link by lineage, also once the modem service has
 * lost the modem, and never an Ethernet port.
 */
export function isModemDataInterface(name: string): boolean {
	return (
		(shouldUseMocks()
			? getMockModemNetMarker(name)
			: getModemNetMarker(name)) !== undefined
	);
}

/**
 * Whether this interface may not (yet) be given an Ethernet port role: it is a
 * modem's data function, or a USB interface the USB sweep has not classified
 * yet, which could still turn out to be one.
 */
export function isEthernetRoleWithheld(name: string): boolean {
	if (isModemDataInterface(name)) return true;
	if (shouldUseMocks()) return false;
	const entry = netif[name];
	// A bus that could not be read may be USB: unknown is not "not a modem".
	return (
		entry?.busUnreadable === true ||
		(entry?.usb === true && !usbNetScanCovers(name))
	);
}

/**
 * Stamp the modem-data-function marker onto the WIRE PROJECTION only.
 *
 * Same rules as the router-cellular projection above, for the same reasons: it
 * never unions a row in, and its retraction keeps the row.
 */
function applyModemNetProjection(m: NetworkInterfaceResponseMessage): void {
	const marked = new Set<string>();

	for (const name in m) {
		const entry = m[name];
		if (!entry) continue;
		const marker = shouldUseMocks()
			? getMockModemNetMarker(name)
			: getModemNetMarker(name);
		if (marker) {
			entry.usb_modem_net = marker;
			marked.add(name);
		} else if (lastModemNetMarked.has(name)) {
			entry.usb_modem_net = null;
		}
	}

	lastModemNetMarked = marked;
}

/**
 * Stamp the dongle marker onto the WIRE PROJECTION only.
 *
 * Three things happen here and none of them touches the live `netif` map:
 *
 *  1. a live `dg<N>h` row gains its `{slot, state}` marker;
 *  2. an `acquiring`/`down` dongle — whose veth is administratively DOWN and
 *     address-less, so it is not RUNNING and never enters `netif` at all — is
 *     UNIONED in as a wire-only row with no `ip`, `enabled: false` and zero
 *     counters. `genSrtlaIpList` reads the live map's `enabled && ip`, so it is
 *     untouched by construction rather than by a filter someone could remove;
 *  3. any name marked on the previous projection but not on this one emits one
 *     final `dongle: null` frame, on its live row when it still has one and as a
 *     bare wire-only row when it does not.
 */
function applyDongleProjection(m: NetworkInterfaceResponseMessage): void {
	const marked = new Set<string>();

	for (const name in m) {
		const marker = getDongleMarker(name);
		const entry = m[name];
		if (!entry) continue;
		if (marker) {
			entry.dongle = marker;
			marked.add(name);
		} else if (lastDongleMarked.has(name)) {
			entry.dongle = null;
		}
	}

	for (const [veth, record] of getDongleRecords()) {
		if (m[veth]) continue;
		if (record.state === "up") continue;
		m[veth] = {
			tp: 0,
			enabled: false,
			tx_bps: 0,
			rx_bps: 0,
			dongle: { slot: record.slot, state: record.state },
		};
		marked.add(veth);
	}

	for (const name of lastDongleMarked) {
		if (marked.has(name) || m[name]) continue;
		m[name] = { tp: 0, enabled: false, dongle: null };
	}

	lastDongleMarked = marked;
}

// The legacy raw count. A duplicate is left out, as it was while the flag still
// forced `enabled` false: an unmappable twin's intent alone carries no traffic.
function countActiveNetif() {
	let count = 0;
	for (const int in netif) {
		const entry = netif[int];
		if (entry?.enabled && (entry.error & NETIF_ERR_DUPIPV4) === 0) count++;
	}
	return count;
}

type BondDisableContext = Pick<
	import("../system/device-detection.ts").BondGuardDeviceObserver,
	"isStillReal" | "refresh"
>;
let realBondDisableContext: BondDisableContext | undefined;

export function bondDisableSimulationSelected(): boolean {
	return (
		isDevelopment() ||
		shouldUseMockMonitor() ||
		process.env.HWSIM_REPO !== undefined
	);
}

function refreshBondDisableEvidence(): void {
	if (!bondDisableSimulationSelected() && isRuntimeConfigAvailable())
		realBondDisableContext?.refresh();
}

export function setBondDisableGuardContext(
	observer: BondDisableContext | undefined,
	realMonitor: boolean,
): void {
	realBondDisableContext = realMonitor ? observer : undefined;
	refreshBondDisableEvidence();
}

function wouldRemoveLastBondCandidate(target: string): boolean {
	if (
		!realBondDisableContext ||
		bondDisableSimulationSelected() ||
		!isRuntimeConfigAvailable() ||
		!realBondDisableContext.isStillReal()
	)
		return false;

	const identities = new Map<string, ReturnType<typeof peekBondKeys>>();
	const keys = (name: string) => {
		if (!identities.has(name)) identities.set(name, peekBondKeys(name));
		return identities.get(name);
	};
	const optedOut = previewBondOptOut(target, keys(target));
	let earliestBefore = Infinity;
	let earliestAfter = Infinity;
	const projection = {
		deadlineElapsed: () => true,
		mappable: (iface: string, ip: string) => {
			const linkId = keys(iface)?.linkId;
			return linkId !== undefined && isMappableEntry({ iface, ip, linkId });
		},
	};
	const before = {
		...projection,
		optedOut: (name: string) => optedOut(name, keys(name), "before"),
	};
	const after = {
		...projection,
		optedOut: (name: string) => optedOut(name, keys(name), "after"),
	};
	for (const [name, int] of Object.entries(netif)) {
		const readyAt = bondIdentityPending(name, int, () => false)
			? (getIdentityDeadlineAt(name) ?? Infinity)
			: -Infinity;
		if (readyAt < earliestAfter && admitsBondLink(name, int, after))
			earliestAfter = readyAt;
		if (readyAt < earliestBefore && admitsBondLink(name, int, before))
			earliestBefore = readyAt;
	}
	// Judge both views at one request-time instant, after preparing their
	// readiness thresholds. A later sender refresh can see a peer become ready.
	const now = getms();
	return earliestBefore <= now && now < earliestAfter;
}

/**
 * Whether `handleNetif` applied anything, and if not, why.
 *
 * Every rejection here used to be a bare `return`, which the RPC layer reported
 * as `{success: true}` — so a save discarded by the stale-address guard (which
 * discards the BOND TOGGLE alongside the address it was checking) reached the
 * operator as "Saved".
 */
export type NetifApplyOutcome =
	| { ok: true; applied: NetifConfigInput }
	| { ok: false; reason: NetifConfigError };

export function readAppliedNetifConfig(
	name: string,
): NetifConfigInput | undefined {
	const entry = netIfBuildMsg()[name];
	if (entry === undefined) return undefined;
	return {
		name,
		...(entry.ip !== undefined ? { ip: entry.ip } : {}),
		enabled: entry.enabled,
	};
}

function finishBondMutation(
	msg: NetworkInterfaceMessage["netif"],
	outcome: { ok: false; reason: NetifConfigError } | undefined,
): NetifApplyOutcome {
	const applied = readAppliedNetifConfig(msg.name);
	const reason = outcome?.reason ?? "applied";
	logger.info("network bond mutation", {
		iface: msg.name,
		physical_id: bondPhysicalId(msg.name) ?? null,
		requested: msg.enabled,
		resulted: applied?.enabled ?? null,
		reason,
	});
	if (outcome !== undefined) return outcome;
	if (applied === undefined) return { ok: false, reason: "unknown_interface" };
	return { ok: true, applied };
}

const disableAllRefused = { ok: false, reason: "disable_all_refused" } as const;

function notifyDisableAll(conn: WebSocket): void {
	notificationSend(
		conn,
		"netif_disable_all",
		"error",
		"Can't disable all networks",
		10,
	);
}

/**
 * The IPv4 `netIfBuildMsg` shows for this interface: its own address, or for
 * an IPv6-only modem the address of the translator that carries its IPv4.
 */
function projectedNetifIpv4(name: string): string | undefined {
	const own = netif[name]?.ip;
	if (own !== undefined) return own;
	for (const [tun, entry] of Object.entries(netif)) {
		if (!isClatTunName(tun)) continue;
		const translation = clatTranslationFor(tun, entry.ip);
		if (translation?.parent === name) return translation.ipv4;
	}
	return undefined;
}

export function handleNetif(
	conn: WebSocket,
	msg: NetworkInterfaceMessage["netif"],
): NetifApplyOutcome {
	const int = netif[msg.name];
	if (!int) {
		return finishBondMutation(msg, {
			ok: false,
			reason: "unknown_interface",
		});
	}

	// The echo is the address the dialog was SHOWN, so it is compared with the
	// same projection the wire carries, and "no IPv4" reads the same on both
	// sides: the RPC layer sends an address-less view as "".
	if ((projectedNetifIpv4(msg.name) ?? "") !== (msg.ip ?? "")) {
		return finishBondMutation(msg, {
			ok: false,
			reason: "stale_address",
		});
	}

	if (msg.enabled === true || msg.enabled === false) {
		// A toggle on a duplicate-IP link sets its bond intent like any other link,
		// once a mapping row can tell it from its twin. The flag (and its warning
		// band) is deliberately left standing: the link is still unusable for a
		// generic source-IP operation, which is a different claim.
		if (isDupIpOnly(int)) {
			// A duplicate flag is only ever raised on an addressed link.
			if (msg.enabled && !isBondLinkMappable(msg.name, int.ip ?? "")) {
				return finishBondMutation(msg, {
					ok: false,
					reason: "bond_unmappable",
				});
			}
			if (!msg.enabled && wouldRemoveLastBondCandidate(msg.name)) {
				notifyDisableAll(conn);
				return disableAllRefused;
			}
			int.enabled = msg.enabled;
			setBondOptOut(msg.name, !msg.enabled);
			triggerNetworkInterfacesChange();
			conn.send(buildMsg("netif", netIfBuildMsg()));
			return finishBondMutation(msg, undefined);
		}

		if (msg.enabled) {
			const err = getNetifErrorMsg(int);
			if (err) {
				notificationSend(
					conn,
					"netif_enable_error",
					"error",
					`Can't enable ${msg.name}: ${err}`,
					10,
				);
				return finishBondMutation(msg, {
					ok: false,
					reason: "enable_refused",
				});
			}
		} else if (int.enabled && countActiveNetif() === 1) {
			notifyDisableAll(conn);
			return finishBondMutation(msg, disableAllRefused);
		}

		if (!msg.enabled && wouldRemoveLastBondCandidate(msg.name)) {
			notifyDisableAll(conn);
			return disableAllRefused;
		}
		int.enabled = msg.enabled;
		setBondOptOut(msg.name, !msg.enabled);
		triggerNetworkInterfacesChange();
	}

	conn.send(buildMsg("netif", netIfBuildMsg()));
	return finishBondMutation(msg, undefined);
}
