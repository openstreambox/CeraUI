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

import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import { getms } from "../../helpers/time.ts";
import { emitEvent } from "../events/emit.ts";
import { hasCapability } from "../system/board-capabilities.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	decideConnectivityClaim,
	deviceBoundProbeExclusionReason,
	eligibleProbeCandidates,
	NO_INTERNET_KEYS,
	type ProbeCandidate,
	probeExclusionReason,
} from "./connectivity-candidates.ts";
import {
	type ConnectivityProbes,
	defaultConnectivityProbes,
	electConnectivityCandidate,
	logConnectivityElection,
	raceConnectivityAddresses,
} from "./connectivity-election.ts";
import type {
	DefaultRouteAdmission,
	DefaultRouteReleaseCondition,
} from "./default-route.ts";
import { dnsCacheResolve, dnsCacheValidate } from "./dns.ts";
import { resolveDefaultRouteInterface } from "./gateway-default-interface.ts";
import { recoverNaturalGateway } from "./gateway-natural-recovery.ts";
import { gatewayRoutePreference } from "./gateway-route-lifecycle.ts";
import {
	captureInterface,
	coalesceInterfaceReread,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "./interface-effect.ts";
import { CONNECTIVITY_CHECK_DOMAIN, checkConnectivity } from "./internet.ts";
import { naturalUplinkRecovery } from "./natural-uplink-recovery.ts";
import { getNetworkInterfaces } from "./network-interfaces.ts";
import type { UplinkHealthRecord } from "./uplink-health/model.ts";
import {
	isUplinkClientSteeringEligible,
	onUplinkHealthChange,
} from "./uplink-health/state.ts";

export {
	buildRouteAddArgv,
	GatewayRouteError,
	type GwDeps,
	parseDefaultRouteLine,
	setDefaultRoute,
} from "./default-route.ts";

export const UPDATE_GW_INT = 2000;
/**
 * Pace of the whole election, with its repository requests over the uplink in
 * use, while nothing but a held preference keeps the timer going. The passes
 * between only look at that uplink and at the way back.
 */
const HELD_ELECTION_INT = 60_000;

export const NO_INTERNET_NOTIFICATION = "no_internet";

let internetReachable = true;
function recordInternetConnectivity(reachable: boolean): void {
	if (reachable === internetReachable) return;
	internetReachable = reachable;
	emitEvent(reachable ? "internet_restored" : "internet_lost", {});
}

let updateGwInFlight: Promise<boolean> | undefined;
let updateGwLastRun = 0;
let updateGwLastElection = 0;
let updateGwQueue = true;
// Whether the running pass may end before the election.
let updateGwShort = false;

const heldFamily = ({ routeRunner }: GatewayElectionDeps) =>
	routeRunner && naturalUplinkRecovery(routeRunner).heldFamily;

export function queueUpdateGw(deps?: GatewayElectionDeps) {
	updateGwQueue = true;
	void updateGwWrapper(false, deps);
}

/**
 * What health says for sure about a link's Internet. Congestion, a single miss
 * and a single answer say nothing new, so then what was known stays.
 */
function internetVerdict(
	{ state, reason }: UplinkHealthRecord,
	known: "up" | "page" | "down" = "up",
): "up" | "page" | "down" {
	if (state !== "degraded") return state;
	return reason === "captive_portal" ? "page" : known;
}

/**
 * Queue an election when a link loses its Internet or has it back, as long as
 * some link has it. That can happen while the interface stays as it was, and
 * then no topology edge queues one. A page alone may still let the repository
 * through, so the loss that follows it queues one too.
 */
export function electOnUplinkHealthChange(
	deps?: GatewayElectionDeps,
): () => void {
	let known = new Map<string, "up" | "page" | "down">();
	return onUplinkHealthChange((records) => {
		const before = known;
		known = new Map(
			records.map((record) => [
				record.iface,
				internetVerdict(record, before.get(record.iface)),
			]),
		);
		const changed =
			known.size !== before.size ||
			[...known].some(([iface, verdict]) => before.get(iface) !== verdict);
		if (changed && [...known.values()].includes("up")) queueUpdateGw(deps);
	});
}

export type GatewayElectionDeps = {
	readonly canRouteClients: () => Promise<boolean>;
	readonly resolve: () => ReturnType<typeof dnsCacheResolve>;
	readonly validateDns: () => void;
	readonly checkConnectivity: typeof checkConnectivity;
	readonly interfaces: typeof getNetworkInterfaces;
	readonly eligible: (ifname: string) => boolean;
	readonly defaultInterface: typeof resolveDefaultRouteInterface;
	readonly installRoute: (
		ifname: string,
		family: 4 | 6,
		admit: DefaultRouteAdmission | undefined,
		current: InterfaceCheck,
	) => Promise<void>;
	readonly releaseRoutes?: (
		condition?: DefaultRouteReleaseCondition,
		admit?: DefaultRouteAdmission,
	) => Promise<void>;
	readonly probes: ConnectivityProbes;
	readonly routeRunner?: typeof run;
	readonly now?: () => number;
	readonly onReplacement?: () => void;
};

function defaultGatewayElectionDeps(): GatewayElectionDeps {
	return {
		canRouteClients: () => hasCapability("client-internet"),
		resolve: () => dnsCacheResolve(CONNECTIVITY_CHECK_DOMAIN),
		validateDns: () => {
			void dnsCacheValidate(CONNECTIVITY_CHECK_DOMAIN);
		},
		checkConnectivity,
		interfaces: getNetworkInterfaces,
		eligible: isUplinkClientSteeringEligible,
		defaultInterface: resolveDefaultRouteInterface,
		installRoute: (ifname, family, admit, current) =>
			gatewayRoutePreference.apply(ifname, family, admit, current),
		releaseRoutes: (condition, admit) =>
			condition
				? gatewayRoutePreference.release(condition, admit)
				: gatewayRoutePreference.apply(undefined, 4, admit),
		probes: defaultConnectivityProbes,
		routeRunner: run,
	};
}

function candidateRosterIdentity(
	candidates: readonly ProbeCandidate[],
): string {
	return JSON.stringify(
		candidates
			.map(({ name, ip, binding }) =>
				JSON.stringify([
					name,
					ip,
					binding.kind,
					binding.kind === "device" ? binding.ifname : binding.ip,
				]),
			)
			.sort(),
	);
}

export async function updateGw(
	deps: GatewayElectionDeps = defaultGatewayElectionDeps(),
	mayEndEarly: () => boolean = () => false,
): Promise<boolean> {
	if (!(await deps.canRouteClients())) return true;
	let addrs: Array<string> = [];
	let fromCache = false;
	try {
		const resolveResult = await deps.resolve();
		addrs = resolveResult.addrs;
		fromCache = resolveResult.fromCache;
	} catch (err) {
		logger.warn(`Failed to resolve ${CONNECTIVITY_CHECK_DOMAIN}: ${err}`);
	}

	// IPv4 and IPv6 may use different uplinks, so note which of them answered.
	const answered = new Set<number>();
	const defaultObservation = await raceConnectivityAddresses(
		addrs,
		async (addr) => {
			const reachable = await deps.checkConnectivity(addr);
			if (reachable) answered.add(isIP(addr));
			return reachable;
		},
	).catch((error: unknown) => {
		if (!(error instanceof AggregateError)) throw error;
		logger.warn("Default-route connectivity observation unavailable", {
			error,
		});
		return "unknown" as const;
	});
	const defaultReachable = defaultObservation === true;
	if (defaultReachable) {
		if (!fromCache) deps.validateDns();

		logger.info("Internet reachable via the default route");
		recordInternetConnectivity(true);
		notificationRemove(NO_INTERNET_NOTIFICATION);
	}

	const netif = deps.interfaces();
	const candidates = eligibleProbeCandidates(netif).filter((candidate) =>
		deps.eligible(candidate.name),
	);
	// Capture values before the awaits; the underlying netif records may mutate.
	const capturedRoster = candidateRosterIdentity(candidates);
	const currentRoster: DefaultRouteAdmission = () =>
		candidateRosterIdentity(
			eligibleProbeCandidates(deps.interfaces()).filter((candidate) =>
				deps.eligible(candidate.name),
			),
		) === capturedRoster;
	const netdevs = new Map(
		candidates.map((candidate) => [
			candidate.name,
			captureInterface(candidate.name),
		]),
	);
	let invalidated = false;
	// An unreadable roster is no evidence that a candidate is still current.
	const eligibleNow = (name: string) => {
		try {
			return deps.eligible(name);
		} catch {
			return false;
		}
	};
	// The netdev and address a candidate was read with. Eligibility and probe
	// exclusions are the roster's question, admitted once at the first route write.
	const sameNetdev = (candidate: (typeof candidates)[number]) =>
		deps.interfaces()[candidate.name]?.ip === candidate.ip &&
		netdevs.get(candidate.name)?.() === true;
	const isCurrent = (candidate: (typeof candidates)[number]) => {
		const current =
			sameNetdev(candidate) &&
			deviceBoundProbeExclusionReason(deps.interfaces()[candidate.name]) ===
				undefined &&
			eligibleNow(candidate.name);
		if (!current) invalidated = true;
		return current;
	};

	const replaced = () => {
		deps.onReplacement?.();
		return false;
	};
	const defaultIf = await deps.defaultInterface(4);
	const recovery = await recoverNaturalGateway(
		deps,
		candidates,
		isCurrent,
	).catch((error: unknown) => {
		if (error instanceof InterfaceReplacedError) return replaced();
		throw error;
	});
	if (recovery !== undefined) {
		if (recovery) {
			recordInternetConnectivity(true);
			notificationRemove(NO_INTERNET_NOTIFICATION);
		}
		return recovery;
	}
	const held = heldFamily(deps);
	if (held && answered.has(held) && mayEndEarly()) return true;
	// Keep the current default ahead of equal-ranked peers to avoid route churn.
	candidates.sort(
		(a, b) => Number(b.name === defaultIf) - Number(a.name === defaultIf),
	);
	const claim = decideConnectivityClaim({
		candidateCount: candidates.length,
		defaultIfname: defaultIf,
		defaultExclusionReason: defaultIf
			? probeExclusionReason(netif[defaultIf])
			: undefined,
	});

	if (claim.kind === "suppressed") {
		logger.info(
			`Default route is on ${claim.ifname} (${claim.reason}) — not a connectivity verdict; re-electing from ${candidates.length} eligible interface(s)`,
		);
	} else if (!defaultReachable) {
		recordInternetConnectivity(false);
		notificationBroadcast(
			NO_INTERNET_NOTIFICATION,
			"warning",
			claim.message,
			10,
			true,
			false,
			true,
			NO_INTERNET_KEYS[claim.kind],
		);
	}

	for (const name in netif) {
		const reason = deviceBoundProbeExclusionReason(netif[name]);
		if (reason) {
			logger.warn(
				`Not probing internet connectivity via ${name} (${netif[name]?.ip}): ${reason}`,
			);
		}
	}

	const election = await electConnectivityCandidate(
		addrs,
		candidates,
		deps.probes,
		isCurrent,
	);
	// Also carried to the owner's first mutation; neither sampled check is a lease.
	if (!currentRoster()) {
		logger.info(
			"Gateway candidates changed during probing; withholding result",
		);
		return false;
	}
	logConnectivityElection(election);

	const elected = election.elected;
	const goodIf = elected?.name;

	if (elected && goodIf) {
		const current = () => isCurrent(elected);
		if (!current()) return replaced();
		try {
			const family = election.family ?? 4;
			// Admitted once on the roster, the route transaction and its rollback
			// stop only for a replaced netdev, not for a later eligibility change.
			await interfaceEffect(current, () =>
				deps.installRoute(goodIf, family, currentRoster, () =>
					sameNetdev(elected),
				),
			);
			if (deps.routeRunner)
				await naturalUplinkRecovery(deps.routeRunner).observeOwnership();
			if (!current()) return replaced();
		} catch (err) {
			if (err instanceof InterfaceReplacedError || !current())
				return replaced();
			logger.warn("Default-route application failed", {
				ifname: goodIf,
				error: err,
			});
			return false;
		}
		if (!fromCache && addrs.length > 0) deps.validateDns();
		recordInternetConnectivity(true);
		notificationRemove(NO_INTERNET_NOTIFICATION);
		if (
			election.results.find(({ candidate }) => candidate.name === goodIf)
				?.repository.used === "none"
		) {
			logger.warn(
				"Using connectivity-only host uplink; repository HTTPS unavailable",
				{ ifname: goodIf },
			);
		}

		return true;
	}

	if (invalidated) return replaced();
	// Deliberately NO notification here: the withheld claim stays withheld. A
	// failed candidate probe is not evidence — it steers by source address, which
	// selects a route only where the kernel supports policy routing (see
	// ConnectivityClaim). Log it so the state is still diagnosable.
	if (claim.kind === "suppressed") {
		logger.warn(
			`No eligible interface answered the connectivity check while the default route sits on ${claim.ifname} (${claim.reason}); not claiming the device is offline`,
		);
	}

	if (
		defaultObservation === "unknown" ||
		election.results.some(
			({ repository }) =>
				repository.ipv4 === "unknown" || repository.ipv6 === "unknown",
		)
	) {
		return false;
	}
	try {
		await deps.releaseRoutes?.(undefined, currentRoster);
	} catch (error) {
		if (error instanceof InterfaceReplacedError) return replaced();
		logger.warn("Default-route release failed", { error });
		return false;
	}
	return defaultReachable;
}

const rereadGateway = coalesceInterfaceReread(async () => {
	await updateGwWrapper();
}, UPDATE_GW_INT);

export function updateGwWrapper(
	force = false,
	deps: GatewayElectionDeps = defaultGatewayElectionDeps(),
): Promise<boolean> {
	if (updateGwInFlight) {
		// Whoever forces an election gets a whole one from the pass it joins.
		if (force) updateGwShort = false;
		return updateGwInFlight;
	}
	// Do nothing if no request is queued and no preference is held
	if (!force && !updateGwQueue && !heldFamily(deps))
		return Promise.resolve(false);

	// Rate limit
	const ts = getms();
	const to = updateGwLastRun + UPDATE_GW_INT;
	if (!force && ts < to) return Promise.resolve(false);

	// Proceeding, update status
	updateGwLastRun = ts;
	updateGwShort =
		!force && !updateGwQueue && ts < updateGwLastElection + HELD_ELECTION_INT;
	if (!updateGwShort) updateGwLastElection = ts;
	updateGwQueue = false;

	updateGwInFlight = updateGw(
		{ ...deps, onReplacement: deps.onReplacement ?? rereadGateway },
		() => updateGwShort,
	)
		.catch((error: unknown) => {
			logger.warn("Gateway election failed", { error });
			return false;
		})
		.then((result) => {
			if (!result) updateGwQueue = true;
			return result;
		})
		.finally(() => {
			updateGwInFlight = undefined;
		});
	return updateGwInFlight;
}
