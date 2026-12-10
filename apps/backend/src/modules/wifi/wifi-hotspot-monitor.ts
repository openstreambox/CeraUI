// allow: SIZE_OK - one pending-activation state machine keeps cancellation, instance proof and terminal publication together.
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
import { retryWithBackoff } from "../../helpers/retry.ts";
import {
	nmcliParseSep,
	nmDevices,
	readNmDeviceActivation,
} from "../network/network-manager.ts";
import {
	type NmProfileInstance,
	sameNmProfileActivation,
	sameNmProfileInstance,
} from "../network/network-manager-profile-instance.ts";
import type { MonitorEvent, WifiState } from "../network/state-types.ts";
import {
	getModeForInterface,
	getWifiState,
	setWifiState,
} from "./state/wifi-state.ts";
import {
	ownsWifiAdapterLock,
	wifiAdapterLockKey,
	withWifiAdapterLock,
} from "./wifi-adapter-lock.ts";
import { registerWifiAdapterLegRelease } from "./wifi-adapter-reconcile-retry.ts";
import { getWifiInterfaceByMacAddress } from "./wifi-connections.ts";
import { nmDisconnectActivation } from "./wifi-hotspot-activity.ts";
import {
	advanceHotspotOperation,
	beginHotspotStartTerminal,
	currentHotspotOperation,
	type HotspotOperationTicket,
	hotspotOperationCurrent,
} from "./wifi-hotspot-readiness.ts";
import { claimHotspotTransition } from "./wifi-hotspot-transition.ts";
import type {
	HotspotActivationDeps,
	HotspotActivationInstance,
	HotspotConfirmationTarget,
	HotspotStartPublication,
	WifiInterfaceWithHotspot,
} from "./wifi-hotspot-types.ts";
import {
	type HybridLegAllocation,
	releaseHybridLeg,
} from "./wifi-hybrid-leg-release.ts";
import type { WifiInterface } from "./wifi-interfaces.ts";
import { captureWifiModeWitness } from "./wifi-mode-witness.ts";
import { noteWifiMutation } from "./wifi-mutation-tokens.ts";
import {
	type WifiOperationBinding,
	wifiOperationGuard,
} from "./wifi-operation-binding.ts";
import { sameRadioLifetime, wifiRadioIdentity } from "./wifi-radio-identity.ts";
import { transitionVirtualBinding } from "./wifi-virtual-binding.ts";

// Bounded confirmation poll: a production backstop for the NM monitor event.
// Re-polls authoritative NM state until the hotspot connection is reported
// active, capped so a hotspot that never comes up rolls the transition back
// instead of hanging in `activating` forever.
/** Maximum number of retry attempts for hotspot activation confirmation poll. */
const HOTSPOT_CONFIRM_ATTEMPTS = 8;
/** Initial backoff delay (ms) for hotspot confirmation retry. */
const HOTSPOT_CONFIRM_BASE_MS = 500;
/** Maximum backoff delay (ms) for hotspot confirmation retry. */
const HOTSPOT_CONFIRM_MAX_MS = 2000;

// ─── cache sync ──────────────────────────────────────────────────────────────

/** Mirror a single interface into the MAC-keyed wifiState cache. */
export function syncWifiStateCache(
	macAddress: string,
	iface: WifiInterface,
): void {
	const prev = getWifiState();
	const next: WifiState = { ...prev };
	next[macAddress] = { ...iface, mode: getModeForInterface(iface) };
	setWifiState(next);
}

// ─── pending NM-confirmation registry ────────────────────────────────────────

/** The Start that owns a terminal frame: its ticket, publisher and device. */
export type HotspotStartOwner = {
	readonly ticket: HotspotOperationTicket;
	readonly deps: Pick<
		HotspotActivationDeps,
		"steering" | "publishOutcome" | "broadcastState"
	>;
	readonly device: number;
	/** Ends this Start's hold on the mode witness once its terminal is settled. */
	readonly release?: (() => void) | undefined;
};

type PendingHotspot = {
	readonly uuid: string;
	/** A newer already-up Start can take over the terminal of this activation. */
	start: HotspotStartOwner;
	activation: HotspotActivationInstance | undefined;
	readonly ifname: string;
	readonly apIfname: string;
	readonly connName: string;
	readonly row: WifiInterfaceWithHotspot;
	readonly controller: AbortController;
	readonly onSuperseded: (() => void) | undefined;
	readonly matches: () => boolean;
	readonly probe: () => Promise<boolean>;
	readonly confirm: () => void;
	readonly giveUp: (
		changed?: { readonly stopped: boolean },
		cancelled?: boolean,
	) => void | Promise<void>;
	/**
	 * Ends this activation's Wi-Fi mutation token: after its confirmation or
	 * give-up has run, or when it was superseded or replaced.
	 */
	readonly settled: () => void;
};

const pendingHotspots = new Map<string, PendingHotspot>();
const pendingByRow = new WeakMap<WifiInterfaceWithHotspot, PendingHotspot>();

function current(pending: PendingHotspot): boolean {
	return (
		!pending.controller.signal.aborted &&
		pendingHotspots.get(pending.ifname) === pending &&
		pendingByRow.get(pending.row) === pending
	);
}

/** Existing pending snapshots are the only in-process confirmation evidence. */
export function getPendingHotspotProfile(
	uuid: string,
): NmProfileInstance | undefined {
	for (const pending of pendingHotspots.values())
		if (
			pending.uuid === uuid &&
			current(pending) &&
			pending.matches() &&
			pending.activation?.profile?.file
		)
			return pending.activation.profile;
	return undefined;
}

/** Only the shared keyfile-write readback calls this; explicit new intents cancel their old frame. */
export function recordPendingHotspotModify(
	uuid: string,
	before: NmProfileInstance | null | undefined,
	after: NmProfileInstance,
): void {
	for (const pending of pendingHotspots.values()) {
		if (
			pending.uuid !== uuid ||
			!current(pending) ||
			!pending.matches() ||
			!sameNmProfileActivation(pending.activation?.profile, before) ||
			!sameNmProfileInstance(before, after)
		)
			continue;
		pending.activation = {
			profile: after,
			activePath: pending.activation?.activePath,
			activeRunId: pending.activation?.activeRunId,
		};
	}
}

export async function matchesHotspotActivation(
	uuid: string,
	ifname: string,
	activation: HotspotActivationInstance,
	deps: Pick<HotspotActivationDeps, "readProfileInstance">,
): Promise<boolean> {
	if (
		!activation.activePath ||
		!activation.activeRunId ||
		activation.activeRunId !== activation.profile?.runId ||
		!sameNmProfileActivation(
			activation.profile,
			await deps.readProfileInstance(uuid),
		)
	)
		return false;
	const state = await readNmDeviceActivation(ifname);
	return (
		state?.connected === true &&
		state.uuid === uuid &&
		state.path === activation.activePath
	);
}

function settleCaptured(
	pending: PendingHotspot,
	confirmed: boolean,
	changed?: { readonly stopped: boolean },
	cancelled?: boolean,
): void | Promise<void> {
	if (!current(pending)) return;
	const exact = !confirmed || pending.matches();
	pending.controller.abort();
	pendingHotspots.delete(pending.ifname);
	pendingByRow.delete(pending.row);
	let after: void | Promise<void>;
	try {
		after =
			confirmed && exact
				? pending.confirm()
				: pending.giveUp(changed, cancelled);
	} catch (error: unknown) {
		pending.settled();
		throw error;
	}
	return Promise.resolve(after).finally(pending.settled);
}

/** Trusted settlement/cancellation of the current pending operation. */
export function settlePending(ifname: string, confirmed: true): void;
export function settlePending(ifname: string, confirmed: false): Promise<void>;
export function settlePending(
	ifname: string,
	confirmed: boolean,
): void | Promise<void> {
	const pending = pendingHotspots.get(ifname);
	if (!confirmed)
		return Promise.resolve(
			pending && settleCaptured(pending, false, undefined, true),
		);
	if (pending) void settleCaptured(pending, true, undefined, true);
}

/** Supersede older observers before another transaction owns the transition. */
export function beginHotspotTransition(
	wifiInterface: WifiInterfaceWithHotspot,
	transition: NonNullable<WifiInterfaceWithHotspot["hotspot"]["transition"]>,
) {
	const superseded = new Set([
		pendingByRow.get(wifiInterface),
		pendingHotspots.get(wifiInterface.ifname),
	]);
	for (const previous of superseded) {
		if (!previous) continue;
		previous.controller.abort();
		previous.settled();
		if (pendingHotspots.get(previous.ifname) === previous)
			pendingHotspots.delete(previous.ifname);
		if (pendingByRow.get(previous.row) === previous)
			pendingByRow.delete(previous.row);
	}
	const ticket = advanceHotspotOperation(wifiInterface);
	captureWifiModeWitness(wifiInterface);
	const claim = Object.assign(
		claimHotspotTransition(wifiInterface, transition),
		{ ticket },
	);
	for (const previous of superseded) previous?.onSuperseded?.();
	return claim;
}

/**
 * The terminal Start frame for an AP that is up: at once without steering,
 * otherwise once its client zone is verified (or `pending` at the deadline).
 * The row shows as awaiting steering as soon as this is called; the returned
 * function starts the wait, which runs outside any adapter lock. A superseded
 * or cancelled Start publishes nothing.
 */
export function beginStartTerminal(
	row: WifiInterfaceWithHotspot,
	uuid: string,
	start: HotspotStartOwner,
	witness?: HotspotActivationInstance,
): () => void {
	return beginHotspotStartTerminal(
		row,
		uuid,
		{ ticket: start.ticket, ...(witness ? { witness } : {}) },
		start.deps.steering,
		(result, waited) => {
			if (waited) start.deps.broadcastState();
			start.deps.publishOutcome?.("start", start.device, result);
		},
		(error: unknown) => {
			logger.warn("Wi-Fi AP steering wait failed", {
				error: error instanceof Error ? error.name : "unknown",
			});
		},
		start.release,
	);
}

/**
 * An already-up Start that finds this exact activation still awaiting NM
 * confirmation takes over its terminal (the older Start publishes nothing).
 */
export function adoptPendingStart(
	row: WifiInterfaceWithHotspot,
	uuid: string,
	start: HotspotStartOwner,
): boolean {
	const pending = pendingByRow.get(row);
	if (!pending || !current(pending) || pending.uuid !== uuid) return false;
	const previous = pending.start;
	pending.start = {
		...start,
		release: () => {
			try {
				previous.release?.();
			} finally {
				start.release?.();
			}
		},
	};
	return true;
}

/**
 * An already-up Start that has confirmed this exact activation itself settles
 * it with its own ticket: the pending activation's transition ends here, so a
 * steering wait can own the AP, and the older Start publishes nothing. An
 * activation the cache no longer matches stays adopted for the monitor.
 */
export function confirmPendingStart(
	row: WifiInterfaceWithHotspot,
	uuid: string,
	start: HotspotStartOwner,
): boolean {
	if (!adoptPendingStart(row, uuid, start)) return false;
	const pending = pendingByRow.get(row);
	if (pending?.matches()) void settleCaptured(pending, true);
	return true;
}

/** Events trigger selected-AP observation; names or parent connectivity are not proof. */
export async function handleWifiMonitorEvent(
	event: MonitorEvent,
): Promise<void> {
	for (const pending of pendingHotspots.values()) {
		const relevant =
			(event.type === "connection-state" &&
				event.state === "activated" &&
				event.connection === pending.connName) ||
			(event.type === "device-state" &&
				event.state === "connected" &&
				event.device === pending.apIfname);
		if (!relevant || !current(pending)) continue;
		try {
			if (await pending.probe()) await settleCaptured(pending, true);
		} catch (error: unknown) {
			logger.warn("Wi-Fi AP confirmation observation failed", {
				error: error instanceof Error ? error.name : "unknown",
			});
		}
	}
}

export function registerPendingConfirmation(
	target: HotspotConfirmationTarget & {
		readonly macAddress: string;
		readonly binding?: WifiOperationBinding | undefined;
		readonly radioProof?: ReturnType<typeof wifiOperationGuard>["observe"];
		readonly allocation?: HybridLegAllocation;
		readonly transition?: ReturnType<typeof claimHotspotTransition>;
	},
	wifiInterface: WifiInterfaceWithHotspot,
	deps: HotspotActivationDeps,
	publication: HotspotStartPublication = deps,
): void {
	transitionVirtualBinding(wifiInterface, { kind: "associate" });
	const ifname = wifiInterface.ifname;
	const hotspot = wifiInterface.hotspot;
	const device = wifiInterface.id;
	const owner = target.credentialOwner ?? target.macAddress;
	const controller = new AbortController();
	const virtual = target.ifname !== ifname;
	const lifetime = wifiRadioIdentity.state.rows.get(ifname)?.lifetime;
	const apLifetime = wifiRadioIdentity.state.rows.get(target.ifname)?.lifetime;
	const binding = target.binding;
	const transition = target.transition;
	const clearTransition = () => {
		if (transition) transition.clear();
		else delete hotspot.transition;
	};
	const radioProof = target.radioProof ?? wifiOperationGuard(binding).observe;
	const ownsCache = (): boolean =>
		wifiInterface.hotspot === hotspot && hotspot.conn === target.uuid;
	const matches = (): boolean =>
		ownsCache() &&
		wifiInterface.ifname === ifname &&
		(!virtual || wifiInterface.concurrentHotspot?.ifname === target.ifname) &&
		(lifetime === undefined ||
			sameRadioLifetime(
				lifetime,
				wifiRadioIdentity.state.rows.get(ifname)?.lifetime,
			)) &&
		(apLifetime === undefined ||
			sameRadioLifetime(
				apLifetime,
				wifiRadioIdentity.state.rows.get(target.ifname)?.lifetime,
			));
	const confirm = (): void => {
		const start = pending.start;
		deps.credentials.clearCreation?.(owner, target.uuid);
		if (virtual)
			transitionVirtualBinding(wifiInterface, {
				kind: "set",
				ifname: target.ifname,
				activeConn: target.uuid,
			});
		else wifiInterface.conn = target.uuid;
		clearTransition();
		if (!virtual) deps.setDupIpSuppression(ifname, false);
		// The exact activation the probe confirmed is the witness the terminal
		// rechecks; the row shows as awaiting steering in this very broadcast.
		const activation = pending.activation;
		const terminal = beginStartTerminal(
			wifiInterface,
			target.uuid,
			start,
			activation?.activePath && activation.profile ? activation : undefined,
		);
		deps.broadcastState();
		transition?.finish(false);
		syncWifiStateCache(target.macAddress, wifiInterface);
		terminal();
	};
	const reportFailure = (
		changed: { readonly stopped: boolean } | undefined,
		releasePending = false,
	) => {
		if (
			wifiInterface.hotspot === hotspot &&
			(!binding || getWifiInterfaceByMacAddress(binding.key) === wifiInterface)
		) {
			clearTransition();
			if (ownsCache()) {
				const binding = wifiInterface.concurrentHotspot;
				if (
					!releasePending &&
					(!changed || changed.stopped) &&
					virtual &&
					binding?.ifname === target.ifname &&
					(binding.activeConn === null || binding.activeConn === target.uuid)
				)
					transitionVirtualBinding(wifiInterface, { kind: "clear" });
				if (!virtual) deps.setDupIpSuppression(ifname, false);
			}
			deps.broadcastState();
			transition?.finish(false);
			syncWifiStateCache(target.macAddress, wifiInterface);
		}
		transition?.finish();
		const start = pending.start;
		try {
			if (hotspotOperationCurrent(start.ticket))
				start.deps.publishOutcome?.("start", start.device, {
					success: false,
					error: changed ? "radio-changed" : "not-confirmed",
					...(releasePending || (changed && !changed.stopped)
						? { reason: "deactivation-failed" }
						: {}),
				});
		} finally {
			start.release?.();
		}
	};
	const giveUp: PendingHotspot["giveUp"] = (changed, cancelled) => {
		const allocation = target.allocation;
		if (!allocation) return reportFailure(changed);
		const key = wifiAdapterLockKey(owner);
		const release = () =>
			releaseHybridLeg(allocation, deps, {
				receipt: true,
				deleteCreated: false,
			});
		const reconcile = async () => {
			const released = await release();
			if (!released) registerWifiAdapterLegRelease(owner, release);
			return released;
		};
		if (ownsWifiAdapterLock(key))
			return reconcile().then((released) => reportFailure(changed, !released));
		// Explicit cancellation does not start a new locked operation.
		if (cancelled) return reportFailure(changed);
		return withWifiAdapterLock(key, reconcile).then((lock) => {
			if (!lock.success) registerWifiAdapterLegRelease(owner, release);
			reportFailure(changed, !lock.success || !lock.result);
		});
	};
	const exactActivation = (activation: HotspotActivationInstance) =>
		matchesHotspotActivation(target.uuid, target.ifname, activation, deps);
	let flight: Promise<boolean> | undefined;
	const probe = (): Promise<boolean> => {
		if (!current(pending) || !(binding ? ownsCache() : matches()))
			return Promise.resolve(false);
		flight ??= Promise.resolve()
			.then(async () => {
				if (
					deps.pollHotspotActive &&
					!(await deps.pollHotspotActive(
						wifiInterface,
						target.uuid,
						target.ifname,
						pending.activation,
					))
				)
					return false;
				if (!current(pending) || !(binding ? ownsCache() : matches()))
					return false;
				const rows = await nmDevices("device,type,state,con-uuid");
				const up =
					rows?.some((raw) => {
						const [apIfname, type, state, uuid] = nmcliParseSep(raw);
						return (
							apIfname === target.ifname &&
							type === "wifi" &&
							(state === "connected" || state === "connected (externally)") &&
							uuid === target.uuid
						);
					}) ?? false;
				if (!up || !current(pending) || !(binding ? ownsCache() : matches()))
					return false;
				const activation = pending.activation;
				const exact = activation?.profile || activation?.activePath;
				if (exact && !(await exactActivation(activation))) return false;
				if (!binding || !current(pending)) return current(pending) && matches();
				const proof = await radioProof();
				if (
					!current(pending) ||
					!ownsCache() ||
					pending.activation !== activation
				)
					return false;
				if (proof === "match") {
					await settleCaptured(pending, true);
					return true;
				}
				if (proof !== "replaced" || !exact || !activation) return false;
				const lock = await withWifiAdapterLock(
					wifiAdapterLockKey(owner),
					async () => {
						if (
							!current(pending) ||
							!ownsCache() ||
							pending.activation !== activation ||
							!(await exactActivation(activation)) ||
							!current(pending) ||
							!ownsCache() ||
							pending.activation !== activation
						)
							return false;
						const stopped = await nmDisconnectActivation(
							target.uuid,
							activation.activePath && activation.activeRunId
								? {
										path: activation.activePath,
										runId: activation.activeRunId,
										ifname: target.ifname,
									}
								: undefined,
							deps,
						);
						await settleCaptured(pending, false, { stopped });
						return true;
					},
				);
				return lock.success && lock.result;
			})
			.finally(() => {
				flight = undefined;
			});
		return flight;
	};
	// NetworkManager may still be bringing this AP up (a timed-out nmcli does
	// not cancel it): Wi-Fi is changing until the confirmation settles.
	const settled = noteWifiMutation("hotspot-activation");
	const pending: PendingHotspot = {
		uuid: target.uuid,
		start: {
			ticket: currentHotspotOperation(wifiInterface),
			deps: {
				...(deps.steering ? { steering: deps.steering } : {}),
				broadcastState: deps.broadcastState,
				...(publication.publishOutcome
					? { publishOutcome: publication.publishOutcome }
					: {}),
			},
			device,
			release: publication.onConfirmationSuperseded,
		},
		activation: target.activation,
		ifname,
		apIfname: target.ifname,
		connName: hotspot.name ?? ifname,
		row: wifiInterface,
		controller,
		onSuperseded: () => {
			transition?.finish();
			pending.start.release?.();
		},
		matches,
		probe,
		confirm,
		giveUp,
		settled,
	};
	// A pending entry replaced here can no longer settle itself.
	for (const replaced of new Set([
		pendingHotspots.get(ifname),
		pendingByRow.get(wifiInterface),
	]))
		replaced?.settled();
	pendingHotspots.set(ifname, pending);
	pendingByRow.set(wifiInterface, pending);
	if (deps.pollHotspotActive) {
		retryWithBackoff(
			async () => {
				if (!current(pending)) return true;
				if (await probe()) {
					await settleCaptured(pending, true);
					return true;
				}
				throw new Error("hotspot not yet confirmed");
			},
			{
				maxAttempts: HOTSPOT_CONFIRM_ATTEMPTS,
				baseDelayMs: HOTSPOT_CONFIRM_BASE_MS,
				maxDelayMs: HOTSPOT_CONFIRM_MAX_MS,
				shouldRetry: () => current(pending) && matches(),
				signal: controller.signal,
			},
		)
			.then(() => settleCaptured(pending, true))
			.catch(() => settleCaptured(pending, false));
	}
}
