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

/** A single ModemManager reset of a qualified USB unit. The per-port lease holds
 * until that unit registers in its next USB generation or observation expires.
 */

import {
	type ConnectionStatus,
	MODEM_RESTART_COOLDOWN_SECONDS,
	type ModemRestartFamily,
	type ModemRestartQualification,
	modemRestartQualification,
	type RestartModemInput,
	type RestartModemOutcome,
	type RestartModemOutput,
	type RestartModemRefusal,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import { identityForLinkId } from "../streaming/link-registry.ts";
import { buildLinkTelemetry } from "../streaming/link-telemetry.ts";
import { senderLinkReport } from "../streaming/sender-link-report.ts";
import {
	isStreamSessionUnconfirmed,
	streamLiveness,
} from "../streaming/stream-liveness.ts";
import type { SessionLiveness } from "../streaming/stream-session-ownership.ts";
import { resolveModemIndex } from "./five-g-apply.ts";
import { modemRestartDevice } from "./modem-restart-device.ts";
import { discoverModems } from "./modem-update-loop.ts";
import { getModems, type Modem } from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import {
	modemRestartAdmissionRefusal,
	withModemRestartLease,
} from "./mutation-lease.ts";

/**
 * What became of ModemManager's reset (the transport lives with the other
 * ModemManager calls and is injected by the RPC procedure):
 *   accepted  ModemManager confirmed it.
 *   refused   ModemManager answered that it could not reset the modem.
 *   unknown   a timeout, a transport failure or anything else: the reset may
 *             have been delivered, so it is observed.
 */
export type MmResetResult = "accepted" | "refused" | "unknown";

export type RestartUnitIdentity = {
	readonly stableKey: string;
	readonly unitLinkId: string;
	readonly generation: string;
	readonly endpoint: string;
};

export type RestartObservation =
	| { readonly kind: "unknown" | "absent" }
	| {
			readonly kind: "present";
			readonly id: number;
			readonly generation: string;
			readonly connection: ConnectionStatus;
	  };

type RestartDispatch =
	| { readonly kind: "refused"; readonly refusal: RestartModemRefusal }
	| { readonly kind: "sent"; readonly result: MmResetResult };

export type RestartTarget = {
	readonly id: number;
	readonly stableKey: string;
	readonly family: ModemRestartFamily;
};

export type ModemRestartDeps = {
	readonly modems: () => Readonly<Record<number, Modem>>;
	readonly stableKeyForId: (id: number) => string | undefined;
	readonly dispatch: (
		target: RestartTarget & { readonly confirmation: string },
		mayDispatch: (
			unit: RestartUnitIdentity,
			ifname: string | undefined,
		) => RestartModemRefusal | undefined,
		signal: AbortSignal,
	) => Promise<RestartDispatch>;
	readonly observe: (
		unit: RestartUnitIdentity,
		signal: AbortSignal,
	) => Promise<RestartObservation>;
	/** Refreshes the shown roster independently of settlement. */
	readonly refreshRoster: () => Promise<void>;
	readonly streamLiveness: () => SessionLiveness;
	/**
	 * Whether the sender is using a link other than `ifname` right now (see
	 * {@link otherBondLinkLiveIn}). `undefined` when there is no telemetry.
	 */
	readonly otherLinkLive: (
		ifname: string,
		otherModemIfnames: readonly string[],
	) => boolean | undefined;
	readonly now: () => number;
	readonly sleep: (ms: number) => Promise<void>;
	readonly pollMs: number;
};

/** Kernel names of uplinks that can never be an alias of a cellular modem's link. */
const NON_CELLULAR_UPLINK = /^(?:eth|en|wl|usb)[A-Za-z0-9_.-]*$/;

/**
 * Pure rule behind `otherLinkLive`. A row counts only when its interface is
 * positively a different uplink (another modem's interface or a non-cellular
 * kernel name; never the target, a CLAT alias, an unmappable row, a raw address
 * or a `link-N` placeholder) and the sender is using it NOW: the row is fresh,
 * has a non-zero weight, and reports a non-zero bitrate. Session byte totals are
 * not enough: a timed-out link keeps its historical bytes with zero weight.
 */
export function otherBondLinkLiveIn(
	links: readonly {
		readonly iface: string;
		readonly stale: boolean;
		readonly weight_percent?: number | undefined;
		readonly bitrate_bps?: number | undefined;
		readonly identity_state?: string | undefined;
	}[],
	ifname: string,
	otherModemIfnames: readonly string[],
): boolean {
	return links.some(
		(link) =>
			link.iface !== ifname &&
			!link.stale &&
			link.identity_state !== "unmappable" &&
			!link.iface.startsWith("clat") &&
			(otherModemIfnames.includes(link.iface) ||
				NON_CELLULAR_UPLINK.test(link.iface)) &&
			(link.weight_percent ?? 0) > 0 &&
			(link.bitrate_bps ?? 0) > 0,
	);
}

function otherBondLinkLive(
	ifname: string,
	otherModemIfnames: readonly string[],
): boolean | undefined {
	const telemetry = buildLinkTelemetry();
	if (telemetry === null) return undefined;
	// Until its next report the sender lists a link that just left the bond, and
	// one with a new address still with the traffic of its old socket. The stats
	// file names no address, so without the sender's own report no bonded link is
	// proof and the owner is asked.
	const sent = senderLinkReport()?.links ?? [];
	const links = telemetry.links.filter(({ link_id }) => {
		// A session without a bind map has no ids, and its rows can be named after
		// the wrong interface once a link has left.
		if (link_id === undefined) return false;
		const ip = identityForLinkId(link_id)?.ip;
		return (
			ip !== undefined &&
			sent.some((link) => link.linkId === link_id && link.ip === ip)
		);
	});
	return otherBondLinkLiveIn(links, ifname, otherModemIfnames);
}

export const defaultModemRestartDeps: ModemRestartDeps = {
	...modemRestartDevice(),
	modems: getModems,
	stableKeyForId: modemStableKeyForId,
	refreshRoster: discoverModems,
	streamLiveness: () =>
		isStreamSessionUnconfirmed() ? "unknown" : streamLiveness(),
	otherLinkLive: otherBondLinkLive,
	now: () => performance.now(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	pollMs: 3_000,
};

/** The stable key of the modem restarting right now; one at a time, device-wide. */
let restarting: string | undefined;
/** When each modem's last attempt ended, for the cooldown. */
const lastAttemptEnded = new Map<string, number>();

/** Forget the one-at-a-time claim and every cooldown (tests). */
export function resetModemRestartDeps(): void {
	restarting = undefined;
	lastAttemptEnded.clear();
}

function otherModemIfnames(id: number, deps: ModemRestartDeps): string[] {
	return Object.entries(deps.modems())
		.filter(([key, modem]) => Number(key) !== id && modem.ifname !== "")
		.map(([, modem]) => modem.ifname);
}

function restartStreamLiveness(deps: ModemRestartDeps): SessionLiveness {
	try {
		return deps.streamLiveness();
	} catch {
		return "unknown";
	}
}

/** Every refusal goes through here, so each one leaves the same warning line. */
function refuse(
	refusal: RestartModemRefusal,
	context: { family?: string; stableKey?: string } = {},
	extra: { retryAfterSeconds?: number } = {},
): RestartModemOutput {
	logger.warn("modem restart refused", {
		module: "modems",
		restartRefusal: refusal,
		...(context.family ? { restartFamily: context.family } : {}),
		...(context.stableKey ? { stableKey: context.stableKey } : {}),
		...(extra.retryAfterSeconds !== undefined
			? { retryAfterSeconds: extra.retryAfterSeconds }
			: {}),
	});
	return { started: false, refusal, ...extra };
}

export async function restartModem(
	input: RestartModemInput,
	deps: ModemRestartDeps,
): Promise<RestartModemOutput> {
	const id = resolveModemIndex(input.device);
	const modem = id === undefined ? undefined : deps.modems()[id];
	if (id === undefined || modem === undefined) return refuse("unknown_modem");

	const qualification = modemRestartQualification(modem.model);
	if (qualification === undefined) return refuse("not_qualified");
	const family = qualification.family;

	const stableKey = deps.stableKeyForId(id);
	if (!stableKey) return refuse("identity_unresolved", { family });
	const context = { family, stableKey };
	// The index the operator confirmed must still be the modem they confirmed.
	if (stableKey !== input.stableKey) return refuse("stale_target", context);

	if (restarting !== undefined) return refuse("restart_in_progress", context);

	const ended = lastAttemptEnded.get(stableKey);
	if (ended !== undefined) {
		const left = Math.ceil(
			(ended + MODEM_RESTART_COOLDOWN_SECONDS * 1000 - deps.now()) / 1000,
		);
		if (left > 0)
			return refuse("cooldown", context, { retryAfterSeconds: left });
	}

	const checkStream = (ifname: string | undefined) => {
		const liveness = restartStreamLiveness(deps);
		if (liveness === "unknown") return "stream_liveness_unknown";
		if (
			liveness === "streaming" &&
			input.onlyLinkConfirmed !== true &&
			(!ifname ||
				deps.otherLinkLive(ifname, otherModemIfnames(id, deps)) !== true)
		)
			return "only_link_live";
		return undefined;
	};
	const streamingRefusal = checkStream(modem.ifname);
	if (streamingRefusal) return refuse(streamingRefusal, context);

	restarting = stableKey;
	try {
		const outcome = await withModemRestartLease(stableKey, () =>
			runRestart(
				id,
				stableKey,
				qualification,
				input.confirmation,
				checkStream,
				deps,
			),
		);
		if (!outcome.ok) return refuse(outcome.refusal, context);
		if (outcome.value.started) lastAttemptEnded.set(stableKey, deps.now());
		return outcome.value;
	} finally {
		restarting = undefined;
	}
}

/** An unresponsive read may not hold the modem lease past its deadline. */
async function beforeTimeout<T>(
	ms: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
	if (ms <= 0) return undefined;
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			run(abort.signal).catch(() => undefined),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => {
					abort.abort();
					resolve(undefined);
				}, ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function runRestart(
	id: number,
	stableKey: string,
	qualification: ModemRestartQualification,
	confirmation: string,
	checkStream: (ifname: string | undefined) => RestartModemRefusal | undefined,
	deps: ModemRestartDeps,
): Promise<RestartModemOutput> {
	const family = qualification.family;
	const startedAt = deps.now();
	const remaining = () =>
		qualification.boundSeconds * 1000 - (deps.now() - startedAt);
	const finish = (
		outcome: RestartModemOutcome,
		modem?: Extract<RestartObservation, { kind: "present" }>,
	): RestartModemOutput => {
		const result: RestartModemOutput = {
			started: true,
			outcome,
			method: "mm-reset",
			elapsedSeconds: Math.round((deps.now() - startedAt) / 100) / 10,
			...(modem
				? { device: String(modem.id), connection: modem.connection }
				: {}),
		};
		logModemRestartOutcome(family, stableKey, id, result);
		return result;
	};

	let anchor: RestartUnitIdentity | undefined;
	const dispatch = await beforeTimeout(remaining(), (signal) =>
		deps.dispatch(
			{ id, stableKey, family, confirmation },
			(verified, ifname) => {
				const refusal =
					modemRestartAdmissionRefusal(stableKey) ?? checkStream(ifname);
				if (refusal) return refusal;
				anchor = verified;
				logger.info("modem restart started", {
					module: "modems",
					restartFamily: family,
					stableKey,
					oldDevice: id,
					streaming: restartStreamLiveness(deps) === "streaming",
				});
				return undefined;
			},
			signal,
		),
	);
	if (dispatch?.kind === "refused")
		return refuse(dispatch.refusal, { family, stableKey });
	const unit = anchor;
	if (!unit) return refuse("unit_identity_unproven", { family, stableKey });
	if (dispatch?.result === "refused") return finish("failed");

	let observed: RestartObservation = { kind: "unknown" };
	let refreshing = false;
	while (remaining() > 0) {
		await deps.sleep(Math.min(deps.pollMs, remaining()));
		if (remaining() <= 0) break;
		if (!refreshing) {
			refreshing = true;
			// Publication may retain rows or wait behind another operation. The
			// outcome comes only from the separate, bounded hardware observation.
			void deps
				.refreshRoster()
				.catch(() => undefined)
				.finally(() => {
					refreshing = false;
				});
		}
		observed = (await beforeTimeout(Math.min(remaining(), 8_000), (signal) =>
			deps.observe(unit, signal),
		)) ?? { kind: "unknown" };
		if (observed.kind !== "present" || observed.generation === unit.generation)
			continue;
		switch (observed.connection) {
			case "connected":
				return finish("back_connected", observed);
			case "registered":
			case "connecting":
				return finish("back_registered", observed);
		}
	}

	switch (observed.kind) {
		case "unknown":
			return finish("unconfirmed");
		case "absent":
			return finish("not_back");
		case "present":
			return observed.generation === unit.generation
				? finish("unchanged")
				: finish("back_not_connected", observed);
	}
}

function logModemRestartOutcome(
	family: string,
	stableKey: string,
	oldId: number,
	result: RestartModemOutput,
): void {
	const meta = {
		module: "modems",
		restartFamily: family,
		stableKey,
		restartMethod: result.method,
		restartOutcome: result.outcome,
		oldDevice: oldId,
		...(result.device !== undefined
			? { newDevice: Number(result.device) }
			: {}),
		...(result.connection !== undefined
			? { connection: result.connection }
			: {}),
		elapsedSeconds: result.elapsedSeconds,
	};
	if (
		result.outcome === "back_connected" ||
		result.outcome === "back_registered"
	)
		logger.info("modem restart finished", meta);
	else
		logger.warn("modem restart finished without confirmed registration", meta);
}
