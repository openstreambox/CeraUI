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

// User-driven stream session control: the WebSocket-triggered `start` (validate
// config, refresh the srtla link list, launch) and the public `stop`
// orchestration that brings the engine down first, then the rest.

import type WebSocket from "ws";
import { logger } from "../../../helpers/logger.ts";
import { getConfig } from "../../config.ts";
import { InterfaceReplacedError } from "../../network/interface-effect.ts";
import { onNetworkInterfaceSourcesChange } from "../../network/network-interfaces.ts";
import {
	beginListSession,
	endListSession,
	listSequence,
	noteListAdopted,
	noteListDelivered,
	noteListQueued,
} from "../../network/roaming-list-adoption.ts";
import {
	beginRoamingMoveSession,
	endRoamingMoveSession,
	noteRoamingListAdopted,
	roamingMoveCarriedBy,
	roamingMoveListsHold,
	roamingMoveReloads,
	tickRoamingMoveMarks,
} from "../../network/roaming-move-mark.ts";
import { onUsbNetScanCommitted } from "../../network/router-cellular-scan.ts";
import { wifiCarrierReadmissions } from "../../network/wifi-carrier-lost.ts";
import { isUpdating } from "../../system/software-updates.ts";
import { sendStatus } from "../../ui/status.ts";
import { getSocketSenderId } from "../../ui/websocket-server.ts";
import { closeAdapterLeases } from "../adapter-leases.ts";
import {
	clearAsrcProbeReject,
	followMovedUsbChoice,
	isAsrcProbeRejectResolved,
} from "../audio.ts";
import { LocalStopCleanupFailed, type StopRequest } from "../authority-stop.ts";
import { setPendingAudioFollowAsrc } from "../auto-audio.ts";
import { clearBindMapReport } from "../bind-map-disposition.ts";
import { announceBindMapReport } from "../bind-map-notification.ts";
import { autoRestart, connectionRestartDeps } from "../connection-restart.ts";
import {
	CARRY_WINDOW_MS,
	type CarryVerdict,
	createCarryTracker,
} from "../link-carrying.ts";
import { resolveLinkLabel } from "../link-label.ts";
import { buildLinkTelemetry, stopLinkTelemetry } from "../link-telemetry.ts";
import { recentRelaySession } from "../recent-relay-session.ts";
import {
	createObservationFailureLog,
	createReloadQueue,
	SENDER_RELOAD_POLL_MS,
	SENDER_RELOAD_WINDOW_MS,
	SENDER_STOP_HOLD_MS,
	verifySenderReload,
	waitForReload,
} from "../sender-reload.ts";
import { senderSocketSources } from "../sender-sockets.ts";
import {
	getLastPublishedBond,
	landedIpList,
	observeSenderReload,
	restartSrtla,
	runWithPublishedBond,
} from "../srtla.ts";
import { staleLinkNotice, staleSourceResponse } from "../stale-link-notice.ts";
import { acceptStartAudio } from "../start-audio.ts";
import {
	classifyStartFailure,
	IP_LIST_WRITE_FAILED,
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import type { StopRequestDeadline } from "../stop-request-deadline.ts";
import {
	assertStreamLaunchOwnership,
	currentStreamLaunchOwner,
} from "../stream-launch-ownership.ts";
import { reconnectSettings } from "../stream-reconnect.ts";
import {
	type ConfigParameters,
	getIsStreaming,
	type StartVideo,
	startError,
	updateConfig,
	updateStatus,
} from "../streaming.ts";
import { getStreamingBackend } from "../streaming-engine.ts";
import { srtlaSendExec } from "./exec-paths.ts";
import { getStreamingProcesses, stopProcessAndWait } from "./process-runner.ts";
import { reportSessionInvariant } from "./resource-invariant.ts";
import { prepareSrtlaIpAddresses } from "./srtla-ip-preparation.ts";
import { type StartStreamResult, startStream } from "./start-stream.ts";
import { confirmUnownedEngineStop } from "./stop-evidence.ts";

export {
	prepareSrtlaIpAddresses,
	type SrtlaIpPreparationDeps,
} from "./srtla-ip-preparation.ts";

type SessionResources = {
	readonly generation: number;
	/** Closes the address-adoption check and withdraws its offer. Idempotent. */
	readonly closeReloadCheck: () => void;
	readonly removeNetworkInterfacesChangeListener: () => void;
};

let sessionResources: SessionResources | undefined;

/** The generation whose session resources are live, for the restart offer. */
export function currentSessionGeneration(): number | undefined {
	return sessionResources?.generation;
}

export { SENDER_STOP_HOLD_MS };

const DEFAULT_RELOAD_TIMING = {
	windowMs: SENDER_RELOAD_WINDOW_MS,
	pollMs: SENDER_RELOAD_POLL_MS,
	carryWindowMs: CARRY_WINDOW_MS,
};
let reloadTiming = DEFAULT_RELOAD_TIMING;
export function setSenderReloadTimingForTest(
	timing: typeof DEFAULT_RELOAD_TIMING | null,
): void {
	reloadTiming = timing ?? DEFAULT_RELOAD_TIMING;
}

// Process-wide, so an unreadable /proc logs once a minute, not once a poll.
const observationFailures = createObservationFailureLog();

async function respondToStaleSource(
	generation: number,
	stale: readonly string[],
	ifaceFor: (ip: string) => string | undefined,
	verdict: CarryVerdict,
	current: () => boolean,
	totalLoss: boolean,
): Promise<void> {
	const ifaces = stale.map(ifaceFor);
	const known = ifaces.every((iface) => iface !== undefined);
	const links = known ? new Set(ifaces).size : stale.length;
	// Name the link only when there is exactly one and its interface is known.
	const [only] = ifaces;
	const name =
		known && links === 1 && only !== undefined
			? await resolveLinkLabel(only)
			: undefined;
	// Stop, or a newer publication, can land during any await here.
	if (!current()) return;
	const offer = (options?: { readonly pastCooldown?: boolean }) =>
		staleLinkNotice.offer(
			generation,
			{
				count: Math.max(links, 1),
				...(name === undefined ? {} : { name }),
				othersCarrying: verdict === "others_carrying",
			},
			options,
		);
	const response = staleSourceResponse(verdict);
	switch (response) {
		case "offer":
			offer();
			return;
		case "restart": {
			const deps = await connectionRestartDeps("link-recovery");
			if (!current()) return;
			// The stream is already down: a restart costs nothing extra. Held by the
			// cooldown (or one already running), the operator gets the offer
			// instead, even inside the notice's own cooldown: nothing else is
			// carrying, so silence would leave the operator with no word at all.
			// Every link gone is not the stale-address loop the cooldown guards;
			// with reconnecting on, the reconnect window bounds it instead.
			const request = autoRestart.request(generation, deps, {
				totalLoss: totalLoss && reconnectSettings(getConfig()).enabled,
			});
			if (request.result === "held") offer({ pastCooldown: true });
			void request.done;
			return;
		}
		default: {
			const exhaustive: never = response;
			return exhaustive;
		}
	}
}

/**
 * Check that the sender adopts each published link list, and answer a source
 * it keeps using after the list dropped it (an offer, or a restart when
 * nothing else carries). Returns the check's close, which is idempotent.
 *
 * `markedOnly`: check only lists that leave a link out for a roaming move,
 * and only report adoption (a restored session; see `followNetworkChanges`).
 */
function checkSenderReloads(
	generation: number,
	ownsLaunch: () => boolean,
	{ markedOnly = false }: { readonly markedOnly?: boolean } = {},
): () => void {
	let sessionOpen = true;
	const reloads = createReloadQueue();
	const ownsSession = () =>
		sessionOpen && sessionResources?.generation === generation && ownsLaunch();
	// Which interface each source belonged to in this session, so a stale (no
	// longer published) source can still be named by its link.
	const ifaceBySource = new Map<string, string>();
	const rememberBond = () => {
		for (const entry of getLastPublishedBond()?.entries ?? [])
			ifaceBySource.set(entry.ip, entry.iface);
	};
	rememberBond();
	const removeReloadObserver = observeSenderReload((delivery) => {
		const deliveredPromise = delivery;
		// Which list this reload is about, for the coordinator's send fence.
		const listSeq = listSequence();
		void deliveredPromise.then(
			(ok) => {
				if (ok && ownsSession()) noteListDelivered(listSeq);
			},
			() => undefined,
		);
		const bond = getLastPublishedBond();
		const publication = bond?.publication;
		if (!bond || !publication) return;
		if (
			markedOnly &&
			!(publication.ok && roamingMoveCarriedBy(publication.generation))
		)
			return;
		rememberBond();
		const sources = bond.entries.map((entry) => entry.ip);
		reloads.enqueue(JSON.stringify([publication, sources]), async (signal) => {
			const delivered = await deliveredPromise;
			let first = true;
			const sender = () =>
				getStreamingProcesses().find((p) => p.spawnfile === srtlaSendExec);
			const log = (_event: string, meta: Record<string, unknown>) =>
				logger.info("sender reload", meta);
			// Watches the other links over the same ~20 s, so a stuck link's cost
			// is judged on what was actually carried.
			const carrying = createCarryTracker(Date.now, reloadTiming.carryWindowMs);
			const result = await verifySenderReload(
				publication.ok ? publication.generation : undefined,
				sources,
				{
					signal,
					now: Date.now,
					wait: (ms) => waitForReload(ms, signal),
					windowMs: reloadTiming.windowMs,
					pollMs: reloadTiming.pollMs,
					hup: async () => {
						if (first) {
							first = false;
							return delivered;
						}
						const owned = sender();
						if (!owned || !ownsSession()) return false;
						// A list that leaves a link out for a roaming move can be on disk
						// before its publication is recorded: never signal while such a
						// mark no longer holds. Its end queues the list that puts the link
						// back, which supersedes this check.
						if (!roamingMoveListsHold()) {
							tickRoamingMoveMarks();
							return false;
						}
						// The re-signal follows the same bond check as every reload.
						try {
							runWithPublishedBond(() => owned.proc.kill("SIGHUP"));
						} catch (error) {
							if (error instanceof InterfaceReplacedError) return false;
							throw error;
						}
						logger.info("sender reload signal delivered", {
							pid: owned.proc.pid,
						});
						return true;
					},
					read: async () => {
						carrying.sample(buildLinkTelemetry());
						const owned = sender();
						if (!owned || !ownsSession()) return undefined;
						return { sources: await senderSocketSources(owned.proc.pid) };
					},
					log,
					observationFailed: (error) => observationFailures.report(error, log),
				},
			);
			if (signal.aborted || !ownsSession()) return;
			if (result.outcome === "adopted") noteListAdopted(listSeq);
			// The withdrawal receipt of a roaming move starts here.
			if (result.outcome === "adopted" && publication.ok)
				noteRoamingListAdopted(publication.generation);
			if (markedOnly) return;
			if (result.outcome === "adopted") staleLinkNotice.retract(generation);
			if (result.outcome === "stale")
				await respondToStaleSource(
					generation,
					result.stale,
					(ip) => ifaceBySource.get(ip),
					carrying.judge(
						result.stale.map((ip) => ifaceBySource.get(ip)),
						bond.entries.map((entry) => entry.iface),
					),
					() => !signal.aborted && ownsSession(),
					// The publication being checked withdrew the last link.
					sources.length === 0,
				);
		});
	});

	const closeReloadCheck = () => {
		sessionOpen = false;
		reloads.close();
		removeReloadObserver();
		staleLinkNotice.retract(generation);
	};
	return closeReloadCheck;
}

/**
 * Republish the link list, and reload the sender, when the networks change.
 * Lasts until `generation` is retired or its launch fails. Start also checks
 * that the sender adopts each list (`checkAdoption`); a restored stream only
 * follows the networks, because the check's automatic restart would relaunch
 * from the saved settings rather than from the restored snapshot. A restored
 * stream still checks the lists that leave a link out for a roaming move, and
 * only reports their adoption: a move needs that receipt, and a list the
 * sender never adopts ends the mark, which puts the link back.
 */
export function followNetworkChanges(
	srtlaAddr: string,
	generation: number,
	{ checkAdoption = false }: { readonly checkAdoption?: boolean } = {},
): void {
	const ownsLaunch = currentStreamLaunchOwner();
	sessionResources?.removeNetworkInterfacesChangeListener();
	const closeReloadCheck = checkSenderReloads(generation, ownsLaunch, {
		markedOnly: !checkAdoption,
	});
	beginRoamingMoveSession(generation);
	beginListSession(generation, {
		checked: checkAdoption,
		rows: getLastPublishedBond()?.entries,
	});

	let refreshing = Promise.resolve();
	// A Wi-Fi link readmitted since the last refresh is reloaded even when
	// the list comes out unchanged (`wifiCarrierReadmissions`).
	let readmissionsSeen = wifiCarrierReadmissions();
	// The same for a roaming-move mark cleared or a readmission retried.
	let moveReloadsSeen = roamingMoveReloads();
	const refreshSrtlaIpAddresses = () => {
		const done = noteListQueued();
		refreshing = refreshing.then(refreshBond).finally(done);
		return refreshing;
	};
	const refreshBond = async () => {
		if (sessionResources?.generation !== generation || !ownsLaunch()) return;
		try {
			// `changed` is true for a MAPPING-ONLY republication too — moving a link
			// from one interface to another leaves the IP bytes byte-identical, so a
			// SIGHUP keyed on the list alone would skip the very reload that carries
			// the new mapping.
			const readmissions = wifiCarrierReadmissions();
			const moveReloads = roamingMoveReloads();
			const publication = await prepareSrtlaIpAddresses(
				srtlaAddr,
				undefined,
				"refresh",
				// The Wi-Fi carrier rule: this sender is reloaded right after the write.
				{ carrierRule: true },
			);
			if (sessionResources?.generation !== generation || !ownsLaunch()) return;
			const readmitted =
				readmissions !== readmissionsSeen || moveReloads !== moveReloadsSeen;
			readmissionsSeen = readmissions;
			moveReloadsSeen = moveReloads;
			if ((publication.changed || readmitted) && getIsStreaming())
				void restartSrtla();
		} catch (error) {
			logger.warn("Failed to refresh SRTLA IP addresses", { error });
		}
	};
	const removeNetifListener = onNetworkInterfaceSourcesChange(
		refreshSrtlaIpAddresses,
	);
	const removeScanListener = onUsbNetScanCommitted(refreshSrtlaIpAddresses);
	sessionResources = {
		generation,
		closeReloadCheck,
		removeNetworkInterfacesChangeListener: () => {
			closeReloadCheck();
			removeNetifListener();
			removeScanListener();
		},
	};
}

export function stopFollowingNetworkChanges(generation: number): void {
	if (sessionResources?.generation !== generation) return;
	sessionResources.removeNetworkInterfacesChangeListener();
	sessionResources = undefined;
	endRoamingMoveSession(generation);
	endListSession(generation);
}

/** Require this launch's IP list before installing the follower or spawning. */
export async function prepareLaunchNetworks(
	address: string,
	attemptId: string,
	generation: number,
): Promise<void> {
	try {
		const publication = await prepareSrtlaIpAddresses(address);
		assertStreamLaunchOwnership();
		if (!landedIpList(publication))
			throw new StreamStartFailure(
				typedStartFailure(
					attemptId,
					"params",
					"start_invalid",
					IP_LIST_WRITE_FAILED,
				),
			);
	} catch (error) {
		// Publication may have opened adapter holders that no sender will use.
		await closeAdapterLeases();
		if (error instanceof StreamStartFailure) throw error;
		throw new StreamStartFailure(
			classifyStartFailure("params", error, attemptId, {
				warn: (message, meta) => logger.warn(message, meta),
			}),
		);
	}
	followNetworkChanges(address, generation, { checkAdoption: true });
}

export async function start(
	conn: WebSocket,
	params: ConfigParameters,
	generation = 0,
	attemptId = "legacy-start",
	startAudio = acceptStartAudio(params),
	video?: StartVideo,
): Promise<StartStreamResult> {
	assertStreamLaunchOwnership();
	if (getIsStreaming()) {
		sendStatus(conn);
		return {
			success: false,
			error: "stream_start_unavailable",
			reason: "stream_start_unavailable",
			phase: "params",
		};
	}
	if (isUpdating()) {
		sendStatus(conn);
		throw new StreamStartFailure({
			attemptId,
			phase: "connect",
			class: "engine_restarting",
			code: "stream_start_suppressed_update",
			retriable: true,
		});
	}

	const senderId = getSocketSenderId(conn);

	let c: Awaited<ReturnType<typeof updateConfig>>;
	try {
		c = await updateConfig(params, startAudio, video);
		assertStreamLaunchOwnership();
	} catch (err) {
		// A cut launch reports the cut, never the lookup or save it interrupted.
		assertStreamLaunchOwnership();
		if (typeof err === "string") {
			startError(conn, err, senderId);
		} else {
			startError(conn, "Failed to save the config, unknown error", senderId);
			logger.error("Failed to save config", { err });
		}
		return {
			success: false,
			error: typeof err === "string" ? err : "start_invalid",
			reason: typeof err === "string" ? err : "start_invalid",
			phase: "params",
			// A string is a receiver name that did not resolve, which a retry may
			// fix. Anything else is a setting or a save refused here.
			...(typeof err === "string" ? {} : { local: true as const }),
		};
	}

	if (sessionResources !== undefined) {
		reportSessionInvariant(
			generation,
			`start found resources owned by generation ${sessionResources.generation}`,
		);
		sessionResources.removeNetworkInterfacesChangeListener();
	}

	await prepareLaunchNetworks(c.srtlaAddr, attemptId, generation);

	let result: StartStreamResult;
	try {
		result = await startStream(
			c.pipeline,
			c.srtlaAddr,
			c.srtlaPort,
			c.streamid,
			{},
			attemptId,
			undefined,
			startAudio,
			c.snapshot,
			c.relaySelectionCurrent,
			c.receiver,
		);
	} catch (err) {
		if (sessionResources?.generation === generation) {
			stopFollowingNetworkChanges(generation);
			await closeAdapterLeases();
		}
		if (err instanceof StreamStartFailure) throw err;
		if (typeof err === "string") {
			startError(conn, err, senderId);
		} else {
			startError(conn, "Failed to start, unknown error", senderId);
			logger.error("Failed to start stream", { err });
		}
		return {
			success: false,
			error: typeof err === "string" ? err : "engine_internal",
			reason: typeof err === "string" ? err : "engine_internal",
			phase: "spawn-sender",
		};
	}

	if (!result.success && sessionResources?.generation === generation) {
		stopFollowingNetworkChanges(generation);
		await closeAdapterLeases();
	}
	return result;
}

export async function retireGenerationResources(
	generation: number,
): Promise<void> {
	// Only the adoption check closes before the engine stops. The interface and
	// USB listeners stay until the stop has finished, so a Stop that does not
	// complete keeps publishing address changes to a stream that is still up.
	if (sessionResources?.generation === generation) {
		sessionResources.closeReloadCheck();
	}
	// A deferred auto-audio follow (T7) only applies at the NEXT start; a stop
	// cancels it so the picker never keeps a stale "follows on restart" hint.
	setPendingAudioFollowAsrc(null);
	stopFollowingNetworkChanges(generation);
	await Promise.all(getStreamingProcesses().map(stopProcessAndWait));
	// An overlapping retirement can outlive the stopped sender, not its successor.
	if (sessionResources !== undefined) return;
	// A USB sound card that got another name during the stream: no scan follows.
	followMovedUsbChoice();
	stopLinkTelemetry();
	clearBindMapReport();
	announceBindMapReport();
}

export function stopGeneration(
	generation: number,
	confirmUnknown = false,
	request: StopRequest = {},
	deadline?: StopRequestDeadline,
): Promise<void> {
	// The adoption check closes before the engine stops (the retirement after
	// the stop repeats it harmlessly); the interface and USB listeners stay
	// until the stop has finished.
	if (sessionResources?.generation === generation) {
		sessionResources.closeReloadCheck();
	}
	setPendingAudioFollowAsrc(null);
	const backend = getStreamingBackend();
	// Authority settlement owns the sweep and publishes nothing itself. Only when
	// the engine released the stream does it stamp the relay's end and give a
	// running sender its hold, as the legacy route's engine-stopped callback
	// does; quarantine or lost authority is no evidence the sender ended.
	const sweep = async (released: boolean) => {
		if (released) {
			recentRelaySession.stopped();
			if (
				getStreamingProcesses().some(
					(process) => process.spawnfile === srtlaSendExec,
				)
			)
				await new Promise<void>((resolve) =>
					setTimeout(resolve, SENDER_STOP_HOLD_MS),
				);
		}
		await retireGenerationResources(generation);
	};
	const settled = backend.settleStop(request, sweep, deadline);
	if (settled !== undefined) return settled;
	return new Promise((resolve, reject) => {
		let finishPromise: Promise<void> | undefined;
		const finish = (
			outcome: { ok: true } | { ok: false; error: unknown } = { ok: true },
		) => {
			if (finishPromise !== undefined) return finishPromise;
			finishPromise = (async () => {
				// A still unproved live retirement does not surrender its local sender.
				if (
					!outcome.ok &&
					request.facts?.legacy?.retirement !== undefined &&
					request.facts.legacy.settlement !== "released" &&
					!request.facts.replacement
				)
					throw outcome.error;
				try {
					// The confirmed callback below already stamped the relay's end and,
					// after an engine Stop, held the sender, so the sweep only retires
					// local resources.
					await sweep(false);
					if (request.facts !== undefined) request.facts.swept = true;
				} catch (error) {
					logger.warn("legacy stop: local sweep failed", { error });
					throw new LocalStopCleanupFailed(error);
				}
				if (!outcome.ok) throw outcome.error;
				if (
					request.facts !== undefined &&
					(await backend.verifyLegacyStopAdmission(request.facts)) ===
						"handback"
				) {
					request.noteAdmissionHandback?.();
					return;
				}
				updateStatus(false);
			})();
			void finishPromise.then(resolve, reject);
			return finishPromise;
		};

		if (isAsrcProbeRejectResolved()) {
			clearAsrcProbeReject();

			if (getStreamingProcesses().length === 0) {
				void finish();
				return;
			}

			reportSessionInvariant(
				generation,
				"audio probe cancellation overlapped running processes",
			);
		}

		// The Stop is confirmed, whichever route sent it. Without an engine that
		// stopped (an out-of-band confirmation) there is nothing to forward.
		const confirmed = (hold: boolean) => {
			recentRelaySession.stopped();
			// Keep forwarding alive briefly after the engine has emitted its real SRT
			// shutdown. Never synthesize a packet or infer shutdown from link loss.
			if (
				hold &&
				getStreamingProcesses().some(
					(process) => process.spawnfile === srtlaSendExec,
				)
			) {
				setTimeout(() => {
					void finish();
				}, SENDER_STOP_HOLD_MS);
			} else {
				void finish();
			}
		};

		// Bring the engine down first (it owns the engine-first shutdown ordering),
		// then sweep the rest once it has exited.
		const foundEngine = backend.stop(
			() => confirmed(true),
			(error) => {
				void finish({ ok: false, error });
			},
			request.noteRetiring,
			request.facts,
			deadline,
		);

		if (!foundEngine) {
			if (
				sessionResources?.generation === generation ||
				getStreamingProcesses().length > 0
			) {
				reportSessionInvariant(
					generation,
					"engine session missing while generation-owned resources remained",
				);
			}
			// The Stop's own facts decide when the probe answers, not a copy made before it.
			confirmUnownedEngineStop(
				finish,
				undefined,
				() => confirmUnknown || request.facts?.cause === "operator",
				request,
				deadline,
				confirmed,
			);
		}
	});
}

export function stop(): void {
	setPendingAudioFollowAsrc(null);
	if (isAsrcProbeRejectResolved()) clearAsrcProbeReject();
	void import("../stream-session-orchestrator.ts").then(
		({ stopStreamSession }) => stopStreamSession("operator"),
	);
}
