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

// Core stream launch: spawns srtla_send under the process-runner supervisor,
// wires srtla per-uplink telemetry, then starts the engine session over the
// StreamingBackend seam.

import { AUDIO_SOURCE_AUTO, type StartFailureClass } from "@ceraui/rpc/schemas";
import { buildSrtlaSendArgs } from "@ceraui/srtla-send/sender";
import type { RuntimeConfig } from "../../../helpers/config-schemas.ts";
import { logger } from "../../../helpers/logger.ts";
import { getConfig } from "../../config.ts";
import { InterfaceReplacedError } from "../../network/interface-effect.ts";
import { getRelays } from "../../remote/remote-relays.ts";
import { setup } from "../../setup.ts";
import { notificationBroadcast } from "../../ui/notifications.ts";
import {
	resetActiveEncodeLiveness,
	resetActivePassthrough,
} from "../active-passthrough.ts";
import {
	LAUNCHED_CAPTURE_KEYS,
	pinLaunchedAudio,
	pinPreparedCapture,
} from "../armed-stream-marker.ts";
import {
	type AudioIdentityEvidence,
	asrcProbe,
	audioAddressForEvidence,
	audioIdentitySuccessor,
	getAudioDevices,
	isPseudoAudioSource,
	liveAudioIdentityEvidence,
	NO_AUDIO_ID,
	refreshBluetoothAudioDevices,
} from "../audio.ts";
import {
	defaultBindMapSpawnDeps,
	resolveBindMapArgs,
} from "../bind-map-spawn.ts";
import { getLastCapabilities } from "../capabilities.ts";
import { SRTLA_LISTEN_PORT } from "../constants.ts";
import {
	observeSafely,
	recordSenderIntent,
	recordSenderStarted,
	senderPaths,
} from "../continuity-observer.ts";
import type { Lifetime } from "../continuity-records.ts";

import { deviceRegistry } from "../devices.ts";
import {
	embeddedAudioActive,
	isEmbeddedAudioPipeline,
} from "../embedded-audio.ts";
import {
	ensureHdmiAudioCard,
	type HdmiAudioCardState,
	isHdmiAudioCardKey,
} from "../hdmi-audio-reprobe.ts";
import {
	isOnboardHdmiInput,
	readHdmiVideoSignal,
} from "../hdmi-audio-signal.ts";
import { clearStreamProcessExit } from "../health.ts";
import { createLaunchTransaction } from "../launch-transaction.ts";
import { startLinkTelemetry, stopLinkTelemetry } from "../link-telemetry.ts";
import type { Pipeline } from "../pipelines.ts";
import { replayPreviewEncodeMode } from "../preview-encode-replay.ts";
import {
	type RelayRefusals,
	recentRelaySession,
	relayRefusals,
	relaySessionKey,
} from "../recent-relay-session.ts";
import {
	getLastPublishedBond,
	IpListNotReadyError,
	runWithCurrentBond,
} from "../srtla.ts";
import { resolvePinnedLaunchAudio, type StartAudio } from "../start-audio.ts";
import {
	IP_LIST_WRITE_FAILED,
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	assertStreamLaunchOwnership,
	currentLaunchContinuesStream,
	currentProfileRestart,
	currentStreamLaunchOwner,
	noteConfirmedLaunchSource,
	recordAcceptedStreamProfile,
} from "../stream-launch-ownership.ts";
import { streamProfileOf } from "../stream-profile.ts";
import { getStreamingBackend } from "../streaming-engine.ts";
import {
	receiverOf,
	type StreamReceiverSelection,
} from "../transport/resolve-endpoint.ts";
import { srtlaSendExec } from "./exec-paths.ts";
import { resolveLaunchConfig } from "./launch-config.ts";
import { resolveProcessError } from "./process-error-patterns.ts";
import { spawnStreamingLoop, stopProcessAndWait } from "./process-runner.ts";

interface StartStreamBackend {
	start: ReturnType<typeof getStreamingBackend>["start"];
}

/**
 * How often one launch reads the published bond before it gives up: the first
 * read and two more. Reading again costs a read of the IP list and a write of
 * the launch record; the sender's capabilities are asked once per launch. A
 * publication that writes the same list and bind map again keeps the bond; one
 * that changes them, owes a reload or did not reach disk replaces it
 * (`publishSrtlaBond`). Publications run one at a time, and a link coming up or
 * going down is one or two of them. A bond replaced three times while one
 * launch was reading it is still moving, and the launch fails as it did before
 * rather than chase it.
 */
export const LAUNCH_BOND_TRIES = 3;

/** The spawn would be refused: every bond this launch read was replaced. */
export class BondKeptChangingError extends InterfaceReplacedError {
	constructor(readonly tries: number) {
		super();
		this.message = `The bond's IP list kept changing while the sender was prepared (read ${tries} times)`;
	}
}

export interface StartStreamDeps {
	readonly recordSenderIntent: typeof recordSenderIntent;
	readonly getStreamingBackend: () => StartStreamBackend;
	readonly spawnStreamingLoop: typeof spawnStreamingLoop;
	readonly startLinkTelemetry: typeof startLinkTelemetry;
	readonly stopLinkTelemetry: typeof stopLinkTelemetry;
	readonly stopProcessAndWait: typeof stopProcessAndWait;
	/** Told every refusal, and asked how long an automatic retry has to wait. */
	readonly relayRefusals: RelayRefusals;
}

const defaultStartStreamDeps: StartStreamDeps = {
	recordSenderIntent,
	getStreamingBackend,
	spawnStreamingLoop,
	startLinkTelemetry,
	stopLinkTelemetry,
	stopProcessAndWait,
	relayRefusals,
};

let startStreamDeps = defaultStartStreamDeps;

export function setStartStreamDepsForTest(
	overrides: Partial<StartStreamDeps> | null,
): void {
	startStreamDeps =
		overrides === null
			? defaultStartStreamDeps
			: { ...defaultStartStreamDeps, ...overrides };
}

export interface AudioProbeDeps {
	hdmiVideoSignal?: () => Promise<boolean | undefined>;
	ensureHdmiAudio?: (origin: "start") => Promise<HdmiAudioCardState>;
	probe?: (asrc: string) => Promise<string>;
	networkEmbeddedAudio?: boolean;
}

export const AUDIO_SOURCE_PROBE_FAILED = "audio_source_probe_failed";
/** The `code` of an explicit HDMI audio pick the engine does not list. */
export const HDMI_AUDIO_NOT_DETECTED = "hdmi_audio_not_detected";
export const IP_LIST_READ_FAILED = "ip_list_read_failed";
export const PREVIEW_ENCODE_REPLAY_FAILED = "preview_encode_replay_failed";

export type StartStreamResult =
	| { success: true }
	| {
			success: false;
			error: string;
			reason: string;
			/**
			 * `connect` is reachable from the preview-encode fence alone: it is the
			 * only gate here that actually dials the engine, and it does so before
			 * any start is accepted — which is precisely the phase's meaning, and
			 * what makes a mid-restart engine a retriable boot race rather than a
			 * hard refusal.
			 */
			phase: "params" | "connect" | "spawn-sender";
			/**
			 * Set when this site already knows the taxonomy class. The launch
			 * wrappers use it verbatim instead of re-deriving a class from the
			 * opaque `error` string.
			 */
			failureClass?: StartFailureClass;
			/**
			 * The cause is on the box (a saved setting the Start refused), so a
			 * restart does not retry it. Kept apart from `failureClass`, which
			 * also decides what the streamer is told.
			 */
			local?: true;
	  };

export async function maybeProbeAudioSource(
	pipeline: Pipeline,
	config: RuntimeConfig,
	deps: AudioProbeDeps = {},
	evidence?: AudioIdentityEvidence,
): Promise<boolean> {
	if (!pipeline.supportsAudio || !config.asrc) return true;
	// A pipeline pseudo-source is not a device — never probe (nor probe-fail) it.
	if (isPseudoAudioSource(config.asrc)) return true;
	const networkEmbeddedAudio =
		deps.networkEmbeddedAudio ?? getLastCapabilities()?.network_embedded_audio;
	if (embeddedAudioActive(pipeline.audio_kind, networkEmbeddedAudio)) {
		return true;
	}
	try {
		if (deps.probe !== undefined) await deps.probe(config.asrc);
		else if (evidence === undefined) await asrcProbe(config.asrc);
		else await asrcProbe(config.asrc, evidence);
		return true;
	} catch (_err) {
		// asrcProbe rejects when the operator stops the stream before the audio
		// interface is found; the stream is already stopped, so signal abort.
		return false;
	}
}

/**
 * `configOverride` exists for ONE caller: the engine-death restoration, which
 * must relaunch the configuration the engine was actually RUNNING. `config.json`
 * is not that — a save with no `apply_now` persists a restart-requiring field
 * while the live session keeps encoding the previous one, so restoring from disk
 * would apply an edit the operator deferred to their next start. Absent (every
 * other caller), the live capture config is read here. When a caller has
 * selected a receiver, that selection travels with the destination used by
 * the sender.
 *
 * Restoration prepares the bond for the saved receiver before the DNS lookup;
 * its follower uses the resolved address. Either can publish this launch's list.
 *
 * `startAudio` is the audio configuration the Start was pressed with. Nothing here
 * reads the saved one: a save made meanwhile counts for the next Start. It has no
 * default, so no caller can launch without taking one.
 */
export async function startStream(
	pipeline: Pipeline,
	srtlaAddr: string,
	srtlaPort: number,
	streamid: string,
	audioDeps: AudioProbeDeps = {},
	attemptId = "legacy-start",
	configOverride: Partial<RuntimeConfig> | undefined,
	startAudio: StartAudio,
	snapshot?: RuntimeConfig,
	relaySelectionCurrent?: () => boolean,
	receiver?: StreamReceiverSelection,
	preparedBondReceiver = srtlaAddr,
): Promise<StartStreamResult> {
	assertStreamLaunchOwnership();
	// The press's own snapshot when it pinned one, else the saved config.
	const configNow = (): RuntimeConfig => ({
		...(snapshot ?? getConfig()),
		...(configOverride && {
			...configOverride,
			composition: configOverride.composition,
		}),
		...receiver,
		...startAudio.config,
	});
	// The capture this Start checks below is the one it launches.
	const checked = configNow();
	const selectedInput =
		checked.selected_video_input ?? deviceRegistry.getActiveInput();
	// The fixed receiver node cannot establish signal on a different input.
	if (
		pipeline.source === "hdmi" &&
		(await isOnboardHdmiInput(selectedInput)) &&
		(await (audioDeps.hdmiVideoSignal ?? readHdmiVideoSignal)()) === false
	) {
		throw new StreamStartFailure({
			attemptId,
			phase: "params",
			class: "capture_source_unavailable",
			captureCause: "no_signal",
			retriable: false,
		});
	}

	// The preview-encoder fence, and the reason it lives HERE. The engine fixes
	// the preview encoder when it builds the main graph, so the operator's mode
	// has to be in the engine's config BEFORE the `start` below — not racing it.
	// This function is the single point every start origin funnels through (UI,
	// autostart, set-profile, and all three restoration sites), and the engine
	// `start` has exactly one dispatch site, further down this same function. So
	// awaiting the replay here is what makes "no start of any origin outruns the
	// replay" true for ALL of them, instead of four call-site checks that the
	// fifth origin would silently miss.
	//
	// It runs before every other side effect on purpose: a refused mode must cost
	// nothing — no sender spawned and no audio probed.
	const previewEncode = await replayPreviewEncodeMode();
	assertStreamLaunchOwnership();
	if (!previewEncode.ok) {
		return {
			success: false,
			error: PREVIEW_ENCODE_REPLAY_FAILED,
			reason: PREVIEW_ENCODE_REPLAY_FAILED,
			phase: "connect",
			failureClass:
				previewEncode.failure === "unreachable"
					? "engine_unavailable"
					: "engine_internal",
		};
	}

	const saved = getConfig();
	if (saved.audio_backend !== startAudio.config.audio_backend) {
		// The Bluetooth microphones may be listed for the backend saved since.
		await refreshBluetoothAudioDevices();
		assertStreamLaunchOwnership();
	}
	// Only the bitrate is read after the awaits above: a change made live
	// meanwhile is the one written below. A capture save made meanwhile counts
	// for the next Start, as its signal check has not run. A pinned snapshot is
	// fixed, and the dispatch below reads the live bitrate itself.
	const config: RuntimeConfig = { ...checked, max_br: configNow().max_br };
	// An embedded pipeline doesn't use the single capture pick, but a mix can
	// still route a separate HDMI capture leg alongside the embedded track.
	const capabilities = getLastCapabilities();
	const audioOff = config.asrc === NO_AUDIO_ID;
	const capturesAudio =
		pipeline.supportsAudio &&
		!embeddedAudioActive(
			pipeline.audio_kind,
			audioDeps.networkEmbeddedAudio ?? capabilities?.network_embedded_audio,
		);
	const audioDevices = getAudioDevices();
	const hdmiAudioPick =
		capturesAudio && isHdmiAudioCardKey(config.asrc, audioDevices);
	const hdmiMixLegs =
		!audioOff && pipeline.supportsAudio && capabilities?.audio_mix !== undefined
			? config.audio_inputs?.filter(({ id }) => {
					const evidence = startAudio.audioEvidence.get(id);
					const address =
						evidence === undefined || evidence.kind === "unavailable"
							? id
							: audioAddressForEvidence(id, evidence);
					return isHdmiAudioCardKey(address, audioDevices);
				})
			: undefined;
	let audioEvidence = startAudio.audioEvidence;
	if (
		hdmiAudioPick ||
		hdmiMixLegs?.length ||
		(capturesAudio &&
			pipeline.source === "hdmi" &&
			config.asrc === AUDIO_SOURCE_AUTO)
	) {
		const hdmiAudio = await (audioDeps.ensureHdmiAudio ?? ensureHdmiAudioCard)(
			"start",
		);
		assertStreamLaunchOwnership();
		// A secondary leg still follows the mix's normal availability and
		// track-routing checks if re-probing didn't recover it.
		if (hdmiAudioPick && hdmiAudio === "absent")
			throw new StreamStartFailure(
				typedStartFailure(
					attemptId,
					"params",
					"audio_source_unavailable",
					HDMI_AUDIO_NOT_DETECTED,
				),
			);
		if (hdmiAudio === "listed" && hdmiMixLegs?.length) {
			// The engine didn't know the parked card when Start was pressed. The
			// fixed HDMI-RX port can recover its evidence after a fresh listing of
			// the same kernel card. Leave all other frozen identities alone.
			const refreshed = liveAudioIdentityEvidence();
			const currentDevices = getAudioDevices();
			const verifiedMix = new Map(audioEvidence);
			for (const { id } of hdmiMixLegs) {
				const cardId = audioDevices[id];
				if (
					audioEvidence.get(id)?.kind !== "unavailable" ||
					cardId === undefined ||
					currentDevices[id] !== cardId
				)
					continue;
				verifiedMix.set(
					id,
					refreshed.get(id) ?? { kind: "fixed-hdmi-card", cardId },
				);
			}
			audioEvidence = verifiedMix;
		}
	}
	const launchConfig = resolveLaunchConfig(config);
	const chosen = launchConfig.asrc;
	const wasAuto = config.asrc === AUDIO_SOURCE_AUTO;
	const autoEvidence =
		wasAuto && chosen !== undefined && configOverride === undefined
			? liveAudioIdentityEvidence().get(chosen)
			: undefined;
	// Auto's lookup cannot clear uncertainty left after the targeted re-probe.
	if (
		autoEvidence !== undefined &&
		chosen !== undefined &&
		audioEvidence.get(chosen)?.kind !== "unavailable"
	)
		audioEvidence = new Map(audioEvidence).set(chosen, autoEvidence);

	// A fresh stream start clears any prior unexpected-exit health flag so the
	// health rollup tracks this new session (ADR-0005 observe-and-notify). The
	// raw-bridge caches are dropped for the same reason: they describe the
	// PREVIOUS session, and the bridge holds its connection across a stop/start,
	// so nothing else would retire them. A new session must read as a genuine
	// cold start until its own first heartbeat lands.
	clearStreamProcessExit();
	resetActiveEncodeLiveness();
	resetActivePassthrough();

	const audioReady = await maybeProbeAudioSource(
		pipeline,
		launchConfig,
		audioDeps,
		chosen === undefined ? undefined : audioEvidence.get(chosen),
	);
	assertStreamLaunchOwnership();
	if (!audioReady) {
		logger.warn("startStream: audio source probe failed; aborting start", {
			asrc: launchConfig.asrc,
		});
		return {
			success: false,
			error: AUDIO_SOURCE_PROBE_FAILED,
			reason: AUDIO_SOURCE_PROBE_FAILED,
			phase: "params",
			failureClass: "audio_source_unavailable",
		};
	}
	const { statsFile, controlSocket } = senderPaths();
	// ADR-001 control socket: telemetry rides the JSON-RPC subscription when the
	// sender advertises it, with --stats-file as the airtight fallback poll.
	//
	// Everything the sender is spawned with is read from ONE published bond. The
	// reads below take a few awaits, and the bond can be republished meanwhile
	// (a link came up, an address changed). The spawn is refused on a replaced
	// bond, so the launch takes the new one and reads again instead: the sender
	// is still only ever spawned from the bond that is published at that moment.
	let admittedBond: ReturnType<typeof getLastPublishedBond>;
	let ipsContent: string;
	let senderArgs: string[];
	let lifetime: Lifetime | null | undefined;
	// The sender binary is the same for every read: its capability probe (a
	// process with a timeout of its own) runs once per launch.
	const bondSpawnDeps = defaultBindMapSpawnDeps(() => admittedBond);
	let senderCapabilities: ReturnType<typeof bondSpawnDeps.probe> | undefined;
	const launchSpawnDeps: typeof bondSpawnDeps = {
		...bondSpawnDeps,
		probe: (execPath) => {
			senderCapabilities ??= bondSpawnDeps.probe(execPath);
			return senderCapabilities;
		},
	};
	const assertRelaySelection = () => {
		if (relaySelectionCurrent?.() === false)
			throw new StreamStartFailure(
				typedStartFailure(attemptId, "params", "start_invalid"),
			);
	};
	for (let tries = 1; ; tries++) {
		admittedBond = getLastPublishedBond();
		lifetime = undefined;
		try {
			ipsContent = await Bun.file(setup.ips_file ?? "").text();
			assertStreamLaunchOwnership();
		} catch (error) {
			logger.warn("startStream: IP list read failed; aborting start", {
				error,
			});
			return {
				success: false,
				error: IP_LIST_READ_FAILED,
				reason: IP_LIST_READ_FAILED,
				phase: "params",
				local: true,
			};
		}
		// ADR-003 §7: the capability probe runs BEFORE the argument vector is built,
		// so a new CeraUI against an OLD sender emits the byte-identical legacy vector.
		const bindMapArgs = await resolveBindMapArgs(
			srtlaSendExec,
			launchSpawnDeps,
		);
		assertStreamLaunchOwnership();
		senderArgs = [
			...buildSrtlaSendArgs({
				listenPort: SRTLA_LISTEN_PORT,
				srtlaHost: srtlaAddr,
				srtlaPort,
				ipsFile: setup.ips_file,
				statsFile,
				controlSocket,
				execPath: setup.srtla_path,
			}),
			...bindMapArgs,
		];
		await observeSafely(async () => {
			lifetime = await startStreamDeps.recordSenderIntent(
				[srtlaSendExec, ...senderArgs],
				{ statsFile, controlSocket },
				setup.ips_file ?? "",
			);
		});
		assertStreamLaunchOwnership();
		assertRelaySelection();
		// Nothing awaits between these checks and the guarded spawn below.
		if (getLastPublishedBond() === admittedBond) break;
		if (tries >= LAUNCH_BOND_TRIES) {
			logger.warn(
				"startStream: the bond's IP list kept changing while the sender was prepared; giving up",
				{ attemptId, tries },
			);
			throw new BondKeptChangingError(tries);
		}
		logger.info(
			"startStream: the bond was republished while the sender was prepared; reading its IP list again",
			{ attemptId, tries },
		);
	}
	const transaction = createLaunchTransaction(attemptId, {
		warn: (message, meta) => logger.warn(message, meta),
	});
	// The receiver by the name it was picked with: `srtlaAddr` can be a cached address.
	const dialled =
		receiver === undefined
			? `${srtlaAddr}:${srtlaPort}`
			: receiverOf(receiver, getRelays());
	try {
		if (
			admittedBond?.receiver !== undefined &&
			admittedBond.receiver !== srtlaAddr &&
			admittedBond.receiver !== preparedBondReceiver
		)
			throw new IpListNotReadyError();
		const sender = runWithCurrentBond(admittedBond, () =>
			startStreamDeps.spawnStreamingLoop(
				{ command: srtlaSendExec, role: "srtla_send" },
				senderArgs,
				(err) => {
					const resolved = resolveProcessError("srtla", err);
					if (resolved) {
						notificationBroadcast(
							"srtla",
							"error",
							resolved.message,
							5,
							true,
							false,
						);
					}
				},
			),
		);
		transaction.register(() => startStreamDeps.stopProcessAndWait(sender));

		// Begin ingesting srtla_send's per-uplink telemetry. Seed the conn_id->iface
		// registry from the exact file srtla_send reads at spawn so tlm_id (file
		// order) maps back to interface names.
		startStreamDeps.startLinkTelemetry(statsFile, ipsContent.split("\n"), {
			controlSocket,
			senderPid: sender.proc.pid,
			senderExecutable: srtlaSendExec,
			sameStream: currentLaunchContinuesStream(),
		});
		transaction.register(() => startStreamDeps.stopLinkTelemetry());
		await observeSafely(async () => {
			if (lifetime) await recordSenderStarted(lifetime, sender.proc.pid);
		});
		assertStreamLaunchOwnership();

		const capture = Object.fromEntries(
			LAUNCHED_CAPTURE_KEYS.map((key) => [key, launchConfig[key]]),
		);
		// A rearm can use this capture and layout even if Start fails before
		// dispatch. Until then, the preceding request and its capture stay paired.
		const pinDispatchedCapture = pinPreparedCapture(
			capture,
			launchConfig.composition,
		);
		const ownsLaunch = currentStreamLaunchOwner();
		// Live bitrate is read for ordinary dispatch; restoration uses the marker.
		const dispatched =
			configOverride === undefined
				? { ...launchConfig, max_br: getConfig().max_br }
				: launchConfig;
		const profileRestart = currentProfileRestart();
		let dispatchedProfile = streamProfileOf(dispatched);
		await startStreamDeps.getStreamingBackend().start(
			dispatched,
			{
				pipeline: pipeline.source,
				host: "127.0.0.1",
				port: SRTLA_LISTEN_PORT,
				streamid,
				// Auto's launch copy can read "No audio" without the operator picking it.
				audioOff,
				pinVideoInput: snapshot !== undefined || configOverride !== undefined,
				...(relaySelectionCurrent !== undefined && { assertRelaySelection }),
				...(profileRestart !== undefined && {
					latencyAtDispatch: () => {
						dispatchedProfile =
							profileRestart.firstWritten ?? streamProfileOf(getConfig());
						return dispatchedProfile.latencyMs;
					},
					onStartWritten: () => {
						profileRestart.firstWritten ??= dispatchedProfile;
					},
				}),
				audioAtDispatch: () => {
					const audio = startAudio.config;
					const asrc = wasAuto
						? chosen &&
							(audioEvidence.has(chosen)
								? chosen
								: (audioIdentitySuccessor(chosen) ?? chosen))
						: audio.asrc;
					const resolved = resolvePinnedLaunchAudio(
						{ ...launchConfig, ...audio, asrc },
						audioEvidence,
						{
							audioOff,
							embedded: isEmbeddedAudioPipeline(
								launchConfig.pipeline ?? pipeline.source,
							),
						},
					);
					if (!resolved.ok)
						throw new StreamStartFailure(
							typedStartFailure(
								attemptId,
								"params",
								"audio_source_unavailable",
								AUDIO_SOURCE_PROBE_FAILED,
							),
						);
					// The request actually sent, never a value saved since.
					pinLaunchedAudio({
						...dispatched,
						...(profileRestart !== undefined && {
							srt_latency: dispatchedProfile.latencyMs,
						}),
						...audio,
						asrc:
							wasAuto && autoEvidence === undefined
								? audio.asrc
								: resolved.asrc,
						audio_inputs: resolved.audio_inputs,
						audio_physical_ids: resolved.audio_physical_ids,
						audio_unverified_ids: resolved.audio_unverified_ids,
					});
					pinDispatchedCapture();
					return { asrc: resolved.asrc, audio_inputs: resolved.audio_inputs };
				},
			},
			transaction,
		);
		noteConfirmedLaunchSource(dispatched);
		recordAcceptedStreamProfile(dispatchedProfile);
		// Adapters without a dispatch callback can pin on success. A cancellation
		// leaves the outcome and cleanup to the session supervisor.
		if (ownsLaunch()) pinDispatchedCapture();
	} catch (error) {
		await transaction.rollback();
		if (error instanceof IpListNotReadyError)
			throw new StreamStartFailure(
				typedStartFailure(
					attemptId,
					"params",
					"start_invalid",
					IP_LIST_WRITE_FAILED,
				),
			);
		if (error instanceof StreamStartFailure) {
			// Whatever failed: a retry would ask the receiver again.
			startStreamDeps.relayRefusals.note(dialled, error.failure.message);
			error.retryPauseMs = startStreamDeps.relayRefusals.pauseMs(dialled);
		}
		if (
			error instanceof StreamStartFailure &&
			(error.liveness === "idle" || error.attemptReleased) &&
			recentRelaySession.possiblyBusy(
				relaySessionKey(srtlaAddr, srtlaPort, streamid),
				error.failure.message,
			)
		) {
			// The relay may still hold the session that just ended. The original
			// engine code stays in the log; the wire code drives the busy retry.
			logger.info("relay session possibly busy after a quick restart", {
				attemptId,
				originalCode: error.failure.code,
			});
			throw new StreamStartFailure(
				{
					...error.failure,
					code: "relay_session_busy",
					retriable: true,
				},
				error.liveness,
				error.observeRuntime,
				error.attemptReleased,
				error.retryPauseMs,
			);
		}
		throw error;
	}

	recentRelaySession.valid(relaySessionKey(srtlaAddr, srtlaPort, streamid));
	return { success: true };
}
