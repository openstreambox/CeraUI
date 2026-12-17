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

/*
 * ONE-SHOT STREAM RESTORATION — the production wiring around the pure gate table
 * in `armed-stream-marker.ts`.
 *
 * It owns four things the gate deliberately does not: WHERE the marker's config
 * snapshot comes from, WHEN a run is triggered, HOW the single restart attempt
 * is launched, and WHAT the operator is told about it.
 *
 * ONE-SHOT IS THE FEATURE, NOT A LIMITATION. Every outcome (recovered, failed,
 * cancelled) writes a terminal attempted-state onto the marker before anything
 * else, so the answer to "what happens if the backend restarts again" is always
 * "nothing". The run itself never retries.
 *
 * A FAILED ATTEMPT GOES ON IN THE RECONNECT WINDOW. When the launch did not
 * start the stream (it failed, or found no link) and no operator Stop came in
 * between, the reconnect window (stream-reconnect.ts) takes it over before
 * anything is published: the same maximum retry time, "Keep trying" and Stop as
 * after every link was lost, retrying this launch with the marker's snapshot.
 * The engine most often restarted because the receiver stopped taking data, so
 * one attempt seconds later usually meets the same outage. With reconnecting
 * switched off, the window's end state (with "Keep trying") stands at once.
 * A cause on the box itself (a capture or audio input gone, an unusable
 * config, a modem switching mode), and a launch refused as busy, keep the
 * one-shot failure notice, as a connection restart does: waiting for a link
 * does not fix a cause on the box, so the streamer sees it at once.
 *
 * A LAUNCH REFUSED BECAUSE ANOTHER START HAS THE STREAM IS NOT A FAILURE. The
 * session is starting, streaming or being reconfigured: the run ends as
 * adopted, its attempt spent, and nothing is published.
 *
 * A CANCELLED LAUNCH IS NOT A FAILURE. A Stop, another Start or the streaming
 * engine itself ended it (also when the launch deadline ran out first): the
 * attempt is spent as `cancelled`, nothing is published and no window opens,
 * since a retry would override whoever ended it. The reconnect window treats
 * its own cancelled attempts the same way and spends the marker it would
 * restore.
 *
 * WHILE A WINDOW IS OPEN, THE RUN STANDS DOWN. The window owns the retries, so
 * a run that a heal or an engine loss starts meanwhile launches nothing and
 * leaves the marker as it is, and the run's own launch is fenced the same way
 * up to the session's admission.
 *
 * THE ONE EXCEPTION TO ONE-SHOT: "Keep trying" after the window ran out is the
 * streamer asking for this stream again, so it rearms the marker, unspent, with
 * the window's own snapshot. A backend restart after that may restore once
 * more; the window itself is in memory and does not survive it.
 *
 * A RUNNING ENGINE ALWAYS BEATS RESTORATION. The runtime-state check runs first
 * and short-circuits, so a backend-only restart against a still-streaming engine
 * never launches a second session. Reconciliation retains such a session only
 * with this process's own sender and Start evidence; a predecessor's session
 * stays unconfirmed (`unknown`). When the boot poll expires while that session
 * is still protected, the marker waits for reconciliation to confirm idle.
 * The deadline ends polling without spending a Start. An operator Stop can
 * clear the marker throughout that wait.
 *
 * THE RUN IS SELF-SERIALISING. Engine-loss retirement, backend boot, the
 * engine-reconnect boot heal and a later idle settlement can overlap. A second
 * caller JOINS the in-flight run instead of racing it.
 */

import { isDeepStrictEqual } from "node:util";
import type { LifecycleState, StartFailureClass } from "@ceraui/rpc/schemas";
import { logger as defaultLogger } from "../../helpers/logger.ts";
import { getConfig } from "../config.ts";
import { emitEvent } from "../events/emit.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	closeAdapterLeases,
	recaptureAdapterLeases,
} from "./adapter-leases.ts";
import {
	ARMED_STREAM_FIELDS,
	type ArmedStreamConfig,
	type ArmedStreamMarker,
	type ArmedStreamMarkerDeps,
	buildRestorationAttempt,
	clearArmedStreamMarker,
	decideStreamRestoration,
	defaultArmedStreamMarkerDeps,
	LAUNCHED_CAPTURE_KEYS,
	pinnedLaunchedAudio,
	pinnedLaunchedCapture,
	pinnedPreparedCapture,
	RESTORATION_BOUND_MS,
	RESTORATION_POLL_MS,
	RESTORATION_UNKNOWN_DEADLINE_MS,
	type RecoveryFailureReason,
	type RestorationAttempt,
	readArmedStreamMarker,
	writeArmedStreamMarker,
} from "./armed-stream-marker.ts";
import { captureOperatorStopIntent } from "./operator-stop-intent.ts";
import { otaStreamMarkerWrittenAt } from "./ota-streaming-marker.ts";
import { awaitRecoveryBarrier } from "./recovery-barrier.ts";
import type { RestorationFailure } from "./stream-reconnect.ts";
import {
	getStreamReconnectStatus,
	type RestorationHandOver,
} from "./stream-reconnect-wiring.ts";
import {
	setStreamRestorationInFlight,
	streamRestorationInFlight,
} from "./stream-restoration-flight.ts";
import {
	getStreamSessionSnapshot,
	reconcileStreamSession,
	streamLiveness,
} from "./stream-session-orchestrator.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

/**
 * The stream-defining slice of the launched config, captured verbatim.
 *
 * It is the RUNNING configuration, which is not the same thing as `config.json`:
 * a save with no `apply_now` writes a restart-requiring field to disk while the
 * engine keeps encoding the previous one. Restoring from disk would therefore
 * apply an edit the operator explicitly deferred to their next start. The
 * snapshot is what makes restoration restore the stream that was interrupted.
 * The saved config stands in only when no launch of this process is pinned.
 *
 * `saved` is for the rearm of a window whose retries start from the saved
 * settings (a connection restart's): no stream runs then, and the pin holds the
 * request of an attempt that did not start one. That rearm records what the
 * window's next retry starts. It keeps the latest prepared capture and layout.
 * When those are newer than the last dispatched request, it takes saved audio
 * without identity evidence. Otherwise it keeps the dispatched audio and its
 * evidence. A running snapshot always uses the dispatched pins.
 */
export function captureArmedStreamConfig(
	from: "launched" | "saved" = "launched",
): ArmedStreamConfig {
	const prepared = from === "saved" ? pinnedPreparedCapture() : undefined;
	const launched = prepared === undefined ? pinnedLaunchedAudio() : undefined;
	const audio = launched ?? getConfig();
	const config = from === "saved" ? getConfig() : audio;
	const snapshot: Record<string, unknown> = {};
	const copy = (key: keyof ArmedStreamConfig): void => {
		const value = (config as unknown as Record<string, unknown>)[key];
		if (value !== undefined) snapshot[key] = value;
	};
	for (const key of ["delay", "acodec", "asrc", "audio_backend"] as const)
		if (audio[key] !== undefined) snapshot[key] = audio[key];
	snapshot.audio_inputs = audio.audio_inputs ?? null;
	if (launched?.audio_physical_ids !== undefined)
		snapshot.audio_physical_ids = launched.audio_physical_ids;
	if (launched?.audio_unverified_ids !== undefined)
		snapshot.audio_unverified_ids = launched.audio_unverified_ids;
	if (launched?.audio_silenced) snapshot.audio_silenced = true;
	copy("srt_latency");
	copy("pipeline");
	copy("relay_server");
	copy("relay_account");
	copy("relay_streamid_override");
	copy("relay_protocol");
	copy("srtla_addr");
	copy("srtla_port");
	copy("srt_streamid");
	copy("selected_ingest_endpoint");
	copy("max_br");
	copy("resolution");
	copy("framerate");
	copy("video_codec");
	copy("video_passthrough");
	copy("source");
	copy("source_stable_id");
	copy("selected_video_input");
	copy("input_mode");
	const composition =
		prepared === undefined ? audio.composition : prepared.composition;
	if (composition !== undefined) snapshot.composition = composition;
	copy("balancer");
	copy("failover_rate_policy");
	// A field the selected capture left automatic is omitted, so restoration
	// launches it unset.
	const capture = prepared?.capture ?? pinnedLaunchedCapture();
	if (capture !== undefined)
		for (const key of LAUNCHED_CAPTURE_KEYS)
			if (capture[key] !== undefined) snapshot[key] = capture[key];
			else delete snapshot[key];
	return snapshot as ArmedStreamConfig;
}

export type ArmRestorationOptions = {
	readonly marker?: ArmedStreamMarkerDeps;
	readonly captureConfig?: () => ArmedStreamConfig;
	readonly now?: () => number;
	readonly diagnostics?: ArmedStreamMarker["diagnostics"];
};

/**
 * The orchestrator arms the running snapshot when a Start commits. A reconnect
 * window may also arm the launch it will retry.
 *
 * A boot id we cannot read means we could not later PROVE the device had not
 * rebooted, so nothing is armed at all. Failing closed here costs a restoration;
 * failing open would auto-restart a stream across a power cycle.
 */
export function armStreamRestoration(
	options: ArmRestorationOptions = {},
): boolean {
	const deps = options.marker ?? defaultArmedStreamMarkerDeps;
	const bootId = deps.readBootId();
	if (bootId === undefined) {
		defaultLogger.warn(
			"stream restoration: no boot id available; the session is not armed",
		);
		return false;
	}
	const capture = options.captureConfig ?? captureArmedStreamConfig;
	const now = options.now ?? Date.now;
	const engineAttemptId =
		options.captureConfig === undefined
			? pinnedLaunchedAudio()?.engineAttemptId
			: undefined;
	const previous = readArmedStreamMarker(deps);
	// Each rearm needs its own compare-and-set token, even in the same ms.
	const armedAt =
		previous?.bootId === bootId ? Math.max(now(), previous.armedAt + 1) : now();
	writeArmedStreamMarker(
		{
			armedAt,
			bootId,
			config: capture(),
			...(engineAttemptId === undefined ? {} : { engineAttemptId }),
			...(options.diagnostics === undefined
				? {}
				: { diagnostics: options.diagnostics }),
		},
		deps,
	);
	return true;
}

export type RestorationLaunchOutcome =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason: RecoveryFailureReason;
			/** The start's own failure class, when the start ran and failed. */
			readonly failureClass?: StartFailureClass;
			/** The start's own failure code, when the start ran and failed. */
			readonly failureCode?: number | string;
			/** Refused before the start because no link was left to bond. */
			readonly noLink?: true;
			/** The receiver the launch resolved from the snapshot, once it did. */
			readonly receiver?: string;
	  };

export type RestorationRunOutcome =
	| { readonly result: "adopted" }
	| { readonly result: "blocked"; readonly reason: string }
	| { readonly result: "recovered"; readonly elapsedMs: number }
	| {
			/** `reconnecting`: the attempt failed and the reconnect window took over. */
			readonly result: "failed" | "reconnecting";
			readonly reason: RecoveryFailureReason;
			readonly elapsedMs: number;
	  };

export type RestorationLaunchOptions = {
	/**
	 * The reconnect window's attempts: a failure raises no start-failure
	 * notice, since the window's status and end state say what happened.
	 */
	readonly quiet?: boolean;
	/**
	 * The config the launch may still start, read again at admission and after
	 * validation; undefined cancels the start. Defaults to the snapshot itself.
	 */
	readonly readEligibleConfig?: () => ArmedStreamConfig | undefined;
};

/**
 * The reconnect window's Start: `started`, or why not, and `local` for a cause
 * on the box. Never rejects.
 */
export type RestorationRetry = RestorationHandOver["start"];

/**
 * What started the run, for operator copy only. Only the engine-loss seam knows
 * the streaming engine restarted; boot and the reconnect heal follow a restart of
 * this backend or of the engine, so their copy names neither.
 */
export type RestorationTrigger = "engine_restart" | "service_restart";

export interface RestorationLogger {
	info(message: string, meta?: Record<string, unknown>): void;
	warn(message: string, meta?: Record<string, unknown>): void;
}

export interface StreamRestorationDeps {
	readonly marker: ArmedStreamMarkerDeps;
	/** A late idle witness resumes only the marker it found at settlement. */
	readonly expectedArmedAt?: number;
	readonly runtimeState: () => Promise<EngineRuntimeState>;
	readonly lifecycleState: () => LifecycleState;
	readonly launch: (
		config: ArmedStreamConfig,
		current: () => boolean,
		options?: RestorationLaunchOptions,
	) => Promise<RestorationLaunchOutcome>;
	/**
	 * The attempt failed: hand the retry to the reconnect window. True when
	 * the window took over (or already runs); false when an operator Stop came
	 * first, the stream runs again, or the cause is on the box.
	 */
	readonly reconnect: (
		handOver: RestorationHandOver,
		current: () => boolean,
		failure: RestorationFailure,
	) => Promise<boolean>;
	/** A reconnect window is open: it owns the retries, so the run stands down. */
	readonly reconnectWindowOpen: () => boolean;
	readonly publish: (
		outcome: RestorationRunOutcome,
		trigger: RestorationTrigger,
	) => void;
	readonly wait: (ms: number) => Promise<void>;
	readonly now: () => number;
	readonly logger: RestorationLogger;
	readonly pollIntervalMs: number;
	readonly unknownDeadlineMs: number;
	/**
	 * Resolves once modem-mutation replay has finished. It is awaited BEFORE the
	 * marker is read, not merely before the launch: this path terminalizes its
	 * one-shot marker on an unhandled refusal, so judging a marker against a
	 * half-recovered device would spend the single restoration attempt on a
	 * verdict the recovery was about to change.
	 */
	readonly awaitRecovery: () => Promise<void>;
}

// A newer start has left idle before it publishes, and owns the holders from then.
async function releaseUnownedHolders(): Promise<void> {
	if (getStreamSessionSnapshot().state === "idle") await closeAdapterLeases();
}

/**
 * Launch a restart with the marker's snapshot: the run's one attempt, and each
 * of the reconnect window's after it (`quiet`).
 *
 * Every collaborator is imported lazily for the module-ordering reason the rest
 * of this graph documents: the launch path reaches `sources.ts`, which is
 * upstream of the orchestrator that imports this module.
 */
async function defaultLaunch(
	config: ArmedStreamConfig,
	current: () => boolean,
	options: RestorationLaunchOptions = {},
): Promise<RestorationLaunchOutcome> {
	const [
		{ validateConfig },
		{ landedIpList, resolveSrtla },
		{
			followNetworkChanges,
			prepareSrtlaIpAddresses,
			stopFollowingNetworkChanges,
		},
		{ startStream },
		{ restoredStartAudio },
		{ startStreamSession },
		{
			IP_LIST_WRITE_FAILED,
			StreamStartFailure,
			classifyStartFailure,
			typedStartFailure,
		},
	] = await Promise.all([
		import("./streaming.ts"),
		import("./srtla.ts"),
		import("./streamloop/session.ts"),
		import("./streamloop/start-stream.ts"),
		import("./start-audio.ts"),
		import("./stream-session-orchestrator.ts"),
		import("./start-failure-taxonomy.ts"),
	]);

	const readEligibleConfig = options.readEligibleConfig ?? (() => config);
	let invalidConfig = false;
	let noLink = false;
	let cancelled = false;
	let preparedAddress: string | undefined;
	let receiver: string | undefined;
	// The engine ended the launch after its deadline: still a cancellation here.
	let engineCancelled = false;
	const starting = startStreamSession({
		origin: "restoration",
		admissionCurrent: () => current() && readEligibleConfig() !== undefined,
		// Asked again at admission, after any wait for a link teardown.
		stillWanted: current,
		onEngineCancelled: () => {
			engineCancelled = true;
		},
		...(options.quiet === true ? { quietTerminalFailure: true } : {}),
		launch: async ({ attemptId, generation }) => {
			const admittedConfig = current() ? readEligibleConfig() : undefined;
			if (admittedConfig === undefined) {
				cancelled = true;
				throw new StreamStartFailure(
					typedStartFailure(
						attemptId,
						"params",
						"start_invalid",
						"start_cancelled",
					),
					"idle",
				);
			}
			const startAudio = restoredStartAudio(admittedConfig);
			const unset = Object.fromEntries(
				ARMED_STREAM_FIELDS.map((field) => [field, undefined]),
			) as Partial<ArmedStreamConfig>;
			const launchConfig = {
				...unset,
				...admittedConfig,
				...startAudio.config,
			};
			const resolved = await validateConfig(launchConfig, startAudio).catch(
				(error: unknown) => {
					invalidConfig = true;
					throw new StreamStartFailure(
						typedStartFailure(
							attemptId,
							"params",
							"start_invalid",
							String(error),
						),
					);
				},
			);
			receiver = resolved.srtlaAddr;
			if (preparedAddress !== resolved.srtlaAddr) {
				const publication = await prepareSrtlaIpAddresses(
					resolved.srtlaAddr,
				).catch((error: unknown) => {
					if (
						!(error instanceof Error) ||
						error.message !== "no_available_network_connections"
					)
						throw error;
					defaultLogger.warn("stream restoration: no link left to bond");
					invalidConfig = true;
					noLink = true;
					throw new StreamStartFailure(
						typedStartFailure(
							attemptId,
							"params",
							"start_invalid",
							error.message,
						),
					);
				});
				// An unlanded list is refused before spawning and prepared again on
				// the next attempt.
				if (!landedIpList(publication))
					throw new StreamStartFailure(
						typedStartFailure(
							attemptId,
							"params",
							"start_invalid",
							IP_LIST_WRITE_FAILED,
						),
					);
				preparedAddress = resolved.srtlaAddr;
			}
			if (!current() || readEligibleConfig() === undefined) {
				cancelled = true;
				throw new StreamStartFailure(
					typedStartFailure(
						attemptId,
						"params",
						"start_invalid",
						"start_cancelled",
					),
					"idle",
				);
			}
			return startAudio.whileInFlight(
				(async () => {
					// A refused attempt rolls link telemetry back, releasing the holders.
					// Reopened without rewriting the map: labels must not risk the bond.
					await recaptureAdapterLeases();
					const srtlaAddr = await resolveSrtla(resolved.srtlaAddr);
					// Without this a restored stream never adds a network plugged in later.
					// It follows the endpoint the sender is given, as Start's follower does.
					followNetworkChanges(srtlaAddr, generation);
					const send = (config: typeof launchConfig) =>
						startStream(
							resolved.pipeline,
							srtlaAddr,
							resolved.srtlaPort,
							resolved.streamid,
							{},
							attemptId,
							config,
							startAudio,
							undefined,
							resolved.relaySelectionCurrent,
							resolved.receiver,
							resolved.srtlaAddr,
						);
					const launched = await send(launchConfig)
						.catch((error: unknown) => {
							// Never lose the primary: a layout the engine refuses (its second
							// camera unplugged meanwhile) restores the primary input alone.
							const cause =
								error instanceof StreamStartFailure
									? error.failure.captureCause
									: undefined;
							if (
								launchConfig.composition === undefined ||
								(cause !== "secondary-unavailable" &&
									cause !== "composition-unsupported")
							)
								throw error;
							return send({ ...launchConfig, composition: undefined });
						})
						.catch((error: unknown) => {
							stopFollowingNetworkChanges(generation);
							throw error;
						});
					if (!launched.success) {
						stopFollowingNetworkChanges(generation);
						throw new StreamStartFailure(
							launched.failureClass !== undefined
								? typedStartFailure(
										attemptId,
										launched.phase,
										launched.failureClass,
										launched.error,
									)
								: classifyStartFailure(
										launched.phase,
										launched.error,
										attemptId,
									),
						);
					}
				})(),
			);
		},
	});

	const result = await starting;
	if (result.result === "started") return { ok: true };
	// Busy means another session owns the holders.
	if (result.result === "busy") return { ok: false, reason: "start_busy" };
	await releaseUnownedHolders();
	if (result.result === "cancelled" || cancelled || engineCancelled)
		return { ok: false, reason: "start_cancelled" };
	if (invalidConfig)
		return {
			ok: false,
			reason: "config_invalid",
			...(noLink ? { noLink: true } : {}),
			...(receiver === undefined ? {} : { receiver }),
		};
	return {
		ok: false,
		reason: "start_failed",
		...(receiver === undefined ? {} : { receiver }),
		failureClass: result.failure.class,
		...(result.failure.code === undefined
			? {}
			: { failureCode: result.failure.code }),
	};
}

const RESTORATION_COPY = {
	engine_restart: {
		recovered: [
			"The stream was restored after the streaming engine restarted.",
			"notifications.streamRecovered",
		],
		failed: [
			"The stream could not be restored after the streaming engine restarted. Open Settings → System Logs for details.",
			"notifications.streamRecoveryFailed",
		],
	},
	service_restart: {
		recovered: [
			"The stream was restored automatically after a service restart.",
			"notifications.streamRecoveredAfterRestart",
		],
		failed: [
			"The stream could not be restored after a service restart. Open Settings → System Logs for details.",
			"notifications.streamRecoveryFailedAfterRestart",
		],
	},
} as const;

function defaultPublish(
	outcome: RestorationRunOutcome,
	trigger: RestorationTrigger,
): void {
	const copy = RESTORATION_COPY[trigger];
	if (outcome.result === "recovered") {
		try {
			emitEvent("stream_restored", {});
		} catch {
			// Event history must not alter stream control.
		}
		notificationRemove("stream_recovery_failed");
		notificationBroadcast(
			"stream_recovered",
			"success",
			copy.recovered[0],
			10,
			false,
			true,
			true,
			copy.recovered[1],
			{ elapsedMs: outcome.elapsedMs },
		);
		return;
	}
	if (outcome.result !== "failed" && outcome.result !== "reconnecting") return;
	try {
		emitEvent("stream_restore_failed", { reason: outcome.reason });
	} catch {
		// Event history must not alter stream control.
	}
	// The reconnect window's status and end state say the rest.
	if (outcome.result === "reconnecting") return;
	notificationBroadcast(
		"stream_recovery_failed",
		"error",
		copy.failed[0],
		0,
		true,
		true,
		true,
		copy.failed[1],
		{ reason: outcome.reason },
	);
}

function defaultDeps(): StreamRestorationDeps {
	return {
		marker: defaultArmedStreamMarkerDeps,
		runtimeState: async () => {
			const state = await reconcileStreamSession();
			return state === "idle" || state === "streaming" ? state : "unknown";
		},
		lifecycleState: () => getStreamSessionSnapshot().state,
		launch: defaultLaunch,
		reconnect: async (handOver, current, failure) => {
			const { reconnectAfterRestorationFailure } = await import(
				"./stream-reconnect-wiring.ts"
			);
			return reconnectAfterRestorationFailure(handOver, current, failure);
		},
		reconnectWindowOpen: () => getStreamReconnectStatus() !== null,
		publish: defaultPublish,
		wait: (ms) =>
			new Promise((resolve) => {
				setTimeout(resolve, ms);
			}),
		now: Date.now,
		logger: defaultLogger,
		pollIntervalMs: RESTORATION_POLL_MS,
		unknownDeadlineMs: RESTORATION_UNKNOWN_DEADLINE_MS,
		awaitRecovery: awaitRecoveryBarrier,
	};
}

/**
 * Retire the marker we JUDGED — and only that one.
 *
 * A successful restoration commits a new session, and that commit arms a FRESH
 * marker through the ordinary outcome gate. Stamping the terminal attempt on top
 * of it would retire a marker describing a stream that is live right now, so the
 * NEXT engine death would find an already-attempted marker and give up. Measured
 * on a board: SIGKILL #1 restored in 11.5 s, #2 and #3 did nothing at all.
 *
 * `armedAt` is the compare-and-set token — same shape as the source-selection
 * write token. A failed attempt commits nothing, so nothing re-arms, so the
 * terminal state lands exactly as before.
 */
function recordAttempt(
	deps: StreamRestorationDeps,
	judged: ArmedStreamMarker,
	outcome: RestorationAttempt["outcome"],
	elapsedMs: number,
	reason?: RecoveryFailureReason,
): void {
	const current = readArmedStreamMarker(deps.marker);
	if (current === undefined || current.armedAt !== judged.armedAt) return;
	writeArmedStreamMarker(
		{
			...current,
			attempt: buildRestorationAttempt({
				outcome,
				...(reason === undefined ? {} : { reason }),
				at: deps.now(),
				elapsedMs,
			}),
		},
		deps.marker,
	);
}

/**
 * The launch failures the reconnect window may take: the start failed, or the
 * launch was refused before it, which includes "no link left"
 * (`no_available_network_connections` from the link preparation). A busy or
 * cancelled launch means another start or a Stop owns the session now.
 */
const RETRIED_FAILURES: ReadonlySet<RecoveryFailureReason> = new Set([
	"start_failed",
	"config_invalid",
]);

/**
 * The session states in which a stream runs or is on its way. A launch refused
 * as busy in one of them lost the session to another Start, not to a fault.
 */
const STREAM_HELD_STATES: ReadonlySet<LifecycleState> = new Set([
	"starting",
	"streaming",
	"reconfiguring",
]);

/**
 * Start failures whose cause is on the box, not between it and the receiver: a
 * capture or audio input gone, a refused or incompatible request, an update, a
 * modem switching mode or still replaying its recovery. As after a connection
 * restart, they do not retry on their own: a returning link cannot fix them.
 */
const LOCAL_START_FAILURES: ReadonlySet<StartFailureClass> = new Set([
	"audio_source_unavailable",
	"capture_source_unavailable",
	"start_invalid",
	"protocol_incompatible",
	"update_in_progress",
	"mutation_blocked",
	"modem_transition_active",
	"recovery_pending",
]);

/**
 * The engine refused the operator's preview encoder mode before the start
 * (`PREVIEW_ENCODE_REPLAY_FAILED` in streamloop/start-stream.ts, which this
 * module may not import eagerly). It is reported as `engine_internal`, but no
 * retry changes the answer.
 */
const PREVIEW_MODE_REFUSED = "preview_encode_replay_failed";

function failureCause(
	launched: Extract<RestorationLaunchOutcome, { ok: false }>,
): RestorationFailure["cause"] {
	if (launched.noLink === true) return "no_link";
	// Refused before the start for any other reason: the snapshot itself.
	if (launched.reason === "config_invalid") return "local";
	if (
		// The same code also stands for an engine it could not reach, which a
		// retry may well find back (`engine_unavailable`).
		(launched.failureCode === PREVIEW_MODE_REFUSED &&
			launched.failureClass === "engine_internal") ||
		(launched.failureClass !== undefined &&
			LOCAL_START_FAILURES.has(launched.failureClass))
	)
		return "local";
	return "remote";
}

/** Never rejects: a window that could not open leaves the one-shot failure. */
async function handToReconnect(
	deps: StreamRestorationDeps,
	config: ArmedStreamConfig,
	receiver: string | undefined,
	current: () => boolean,
	failure: RestorationFailure,
): Promise<boolean> {
	// Each retry resolves the snapshot again (a relay can move); the window
	// judges links for what the latest launch dialled.
	let dialled = receiver;
	const start: RestorationRetry = async (stillWanted) => {
		try {
			const launched = await deps.launch(
				config,
				() => current() && stillWanted(),
				{ quiet: true },
			);
			if (launched.ok) return { result: "started" };
			if (launched.receiver !== undefined) dialled = launched.receiver;
			return failureCause(launched) === "local"
				? { result: launched.reason, local: true }
				: { result: launched.reason };
		} catch {
			return { result: "failed" };
		}
	};
	try {
		return await deps.reconnect(
			{
				start,
				receiver: () => dialled,
				pipeline: () => config.pipeline,
				// "Keep trying" asks for this stream again: the same snapshot.
				rearm: () => {
					armStreamRestoration({
						marker: deps.marker,
						captureConfig: () => config,
						now: deps.now,
					});
				},
			},
			current,
			failure,
		);
	} catch (err) {
		deps.logger.warn("stream restoration: the reconnect window did not open", {
			module: "streaming",
			err,
		});
		return false;
	}
}

async function runOnce(
	deps: StreamRestorationDeps,
	trigger: RestorationTrigger,
): Promise<RestorationRunOutcome> {
	const current = captureOperatorStopIntent();
	await deps.awaitRecovery();
	const { captureRecoveryPending, inputSwitchPending } = await import(
		"./config-change-staging.ts"
	);
	const startedAt = deps.now();
	let protectedInRun = false;
	for (;;) {
		// The window owns the retries: nothing here may launch beside it, and
		// the marker stays as the window left it.
		if (deps.reconnectWindowOpen())
			return { result: "blocked", reason: "reconnect_window" };
		protectedInRun ||=
			trigger === "service_restart" && otaStreamMarkerWrittenAt() !== undefined;
		const observed = await deps.runtimeState();
		// A probe can yield to another reconciliation. If it released the
		// stream's protection, prefer that committed idle to the stale sample, and
		// to every later one: a silent engine never repeats the witness.
		const runtimeState =
			observed === "unknown" && protectedInRun && streamLiveness() === "idle"
				? "idle"
				: observed;
		// A window may have opened during that read: it owns the retries, and
		// a give-up here would spend the marker beside it.
		if (deps.reconnectWindowOpen())
			return { result: "blocked", reason: "reconnect_window" };
		const marker = readArmedStreamMarker(deps.marker);
		if (
			deps.expectedArmedAt !== undefined &&
			(marker?.armedAt !== deps.expectedArmedAt ||
				marker.deferredUntilIdle !== true)
		)
			return { result: "blocked", reason: "marker_changed" };
		if (marker !== undefined && !current())
			return { result: "blocked", reason: "start_cancelled" };
		const lifecycleState = deps.lifecycleState();
		const decision = decideStreamRestoration({
			marker,
			runtimeState,
			lifecycleState,
			currentBootId: deps.marker.readBootId(),
			elapsedMs: deps.now() - startedAt,
			unknownDeadlineMs: deps.unknownDeadlineMs,
		});

		if (decision.action === "adopt") {
			deps.logger.info(
				"stream restoration: the engine is already streaming — adopted, not restored",
			);
			return { result: "adopted" };
		}

		if (decision.action === "blocked") {
			// A marker from a previous boot can never become eligible again, so it
			// is retired rather than left to be re-judged on every reconnect.
			if (decision.reason === "boot_id_mismatch") {
				clearArmedStreamMarker(deps.marker);
			}
			if (decision.reason !== "no_marker") {
				deps.logger.warn("stream restoration blocked", {
					module: "streaming",
					reason: decision.reason,
				});
			}
			return { result: "blocked", reason: decision.reason };
		}

		if (
			(decision.action === "wait" || decision.action === "give_up") &&
			marker?.deferredUntilIdle === true
		)
			return { result: "blocked", reason: "awaiting_idle" };
		// Ahead of the settling check below: that one ends without spending the
		// marker either, but nothing would resume it once the session is idle.
		if (
			decision.action === "give_up" &&
			marker !== undefined &&
			trigger === "service_restart" &&
			decision.reason === "runtime_state_unknown" &&
			lifecycleState === "reconciling" &&
			otaStreamMarkerWrittenAt() !== undefined
		) {
			writeArmedStreamMarker(
				{ ...marker, deferredUntilIdle: true },
				deps.marker,
			);
			deps.logger.info("stream restoration deferred until idle", {
				module: "streaming",
				elapsedMs: deps.now() - startedAt,
			});
			return { result: "blocked", reason: "awaiting_idle" };
		}

		// Keep the one-shot owner through the readiness window. A disconnected
		// engine cannot settle an Apply, and reconnect may retire it independently.
		if (captureRecoveryPending() || inputSwitchPending()) {
			if (decision.action === "restore" && captureRecoveryPending()) {
				const { runInflightConfigChangeReconciliation } = await import(
					"./config-change-reconcile-wiring.ts"
				);
				await runInflightConfigChangeReconciliation();
				// Settlement can update the armed config or race an operator Stop.
				if (!captureRecoveryPending()) continue;
			}
			if (deps.now() - startedAt >= deps.unknownDeadlineMs) {
				// The session is already idle, so no later idle resumes this run: the
				// end of the input switch does (`onInputSwitchEnd`).
				if (
					decision.action === "restore" &&
					marker !== undefined &&
					marker.deferredUntilIdle !== true &&
					trigger === "service_restart" &&
					inputSwitchPending()
				)
					writeArmedStreamMarker(
						{ ...marker, deferredUntilIdle: true },
						deps.marker,
					);
				return { result: "blocked", reason: "change_settling" };
			}
			await deps.wait(deps.pollIntervalMs);
			continue;
		}
		if (decision.action === "wait") {
			await deps.wait(deps.pollIntervalMs);
			continue;
		}

		const elapsedMs = deps.now() - startedAt;
		if (decision.action === "give_up") {
			if (marker !== undefined)
				recordAttempt(deps, marker, "failed", elapsedMs, decision.reason);
			deps.logger.warn("stream restoration gave up", {
				module: "streaming",
				reason: decision.reason,
				elapsedMs,
			});
			const outcome = {
				result: "failed",
				reason: decision.reason,
				elapsedMs,
			} as const;
			deps.publish(outcome, trigger);
			return outcome;
		}

		if (marker === undefined) return { result: "blocked", reason: "no_marker" };
		let claim: RestorationAttempt | undefined;
		if (marker.deferredUntilIdle === true) {
			// Claim the late attempt before launch so a second backend restart
			// cannot repeat it. A failed write retires the marker and refuses launch.
			recordAttempt(deps, marker, "started", elapsedMs);
			const claimed = readArmedStreamMarker(deps.marker);
			if (
				claimed?.armedAt !== marker.armedAt ||
				claimed.attempt?.outcome !== "started"
			)
				return { result: "blocked", reason: "marker_changed" };
			claim = claimed.attempt;
		}

		// Fenced to the session's admission: the launch checks this after its
		// last await, so a window that opened meanwhile (a connection restart's)
		// stays the only one starting the stream.
		const launched = await deps.launch(
			marker.config,
			() =>
				current() &&
				!deps.reconnectWindowOpen() &&
				(deps.expectedArmedAt === undefined ||
					readArmedStreamMarker(deps.marker)?.armedAt === deps.expectedArmedAt),
			{
				readEligibleConfig: () => {
					const latest = readArmedStreamMarker(deps.marker);
					if (latest?.armedAt !== marker.armedAt) return undefined;
					// Session admission independently owns the engine/lifecycle gate.
					const eligible = decideStreamRestoration({
						// This run's own claim does not count against its launch.
						marker: isDeepStrictEqual(latest.attempt, claim)
							? { ...latest, attempt: undefined }
							: latest,
						currentBootId: deps.marker.readBootId(),
						runtimeState: "idle",
						lifecycleState: "idle",
						elapsedMs: deps.now() - startedAt,
					});
					return eligible.action === "restore" ? latest.config : undefined;
				},
			},
		);
		if (!current()) return { result: "blocked", reason: "start_cancelled" };
		if (!launched.ok && deps.reconnectWindowOpen())
			return { result: "blocked", reason: "reconnect_window" };
		// A launch the engine itself cancelled is not returned here: it spends
		// the attempt below, so no later trigger starts it again.
		const attemptElapsedMs = deps.now() - startedAt;
		if (launched.ok) {
			recordAttempt(deps, marker, "recovered", attemptElapsedMs);
			deps.logger.warn("stream restored after an engine restart", {
				module: "streaming",
				elapsedMs: attemptElapsedMs,
				boundMs: RESTORATION_BOUND_MS,
				withinBound: attemptElapsedMs <= RESTORATION_BOUND_MS,
			});
			const outcome = {
				result: "recovered",
				elapsedMs: attemptElapsedMs,
			} as const;
			deps.publish(outcome, trigger);
			return outcome;
		}

		if (launched.reason === "start_cancelled") {
			// A Stop, another Start or the streaming engine itself ended the
			// launch. The one attempt is spent, so no later trigger starts it
			// again, but nothing failed: no notice, and no window retries it.
			recordAttempt(deps, marker, "cancelled", attemptElapsedMs);
			deps.logger.warn("stream restoration attempt cancelled", {
				module: "streaming",
				elapsedMs: attemptElapsedMs,
			});
			return { result: "blocked", reason: "start_cancelled" };
		}
		if (
			launched.reason === "start_busy" &&
			STREAM_HELD_STATES.has(deps.lifecycleState())
		) {
			// Another Start took the session after this run judged it idle, and
			// has the stream running or on its way: nothing is left to restore
			// and nothing failed. The attempt is spent as after a cancelled
			// launch; the stream's own commit arms a fresh marker.
			recordAttempt(deps, marker, "cancelled", attemptElapsedMs);
			deps.logger.info(
				"stream restoration: another start holds the session, adopted, not restored",
			);
			return { result: "adopted" };
		}
		recordAttempt(deps, marker, "failed", attemptElapsedMs, launched.reason);
		const reconnecting =
			RETRIED_FAILURES.has(launched.reason) &&
			(await handToReconnect(
				deps,
				marker.config,
				launched.receiver ?? marker.config.srtla_addr,
				current,
				{ cause: failureCause(launched) },
			));
		if (!current()) return { result: "blocked", reason: "start_cancelled" };
		deps.logger.warn("stream restoration attempt failed", {
			module: "streaming",
			reason: launched.reason,
			...(launched.failureCode === undefined
				? {}
				: { code: launched.failureCode }),
			elapsedMs: attemptElapsedMs,
			reconnecting,
		});
		const outcome = {
			result: reconnecting ? "reconnecting" : "failed",
			reason: launched.reason,
			elapsedMs: attemptElapsedMs,
		} as const;
		deps.publish(outcome, trigger);
		return outcome;
	}
}

/**
 * Judge an armed-stream marker against the engine's current truth and, when
 * every gate holds, launch exactly one restart.
 *
 * Fail-soft by contract: it never throws, so a boot/reconnect/engine-loss hook
 * can call it without a guard of its own.
 */
export function runStreamRestoration(
	overrides: Partial<StreamRestorationDeps> = {},
	trigger: RestorationTrigger = "service_restart",
): Promise<RestorationRunOutcome> {
	const inflight = streamRestorationInFlight();
	if (inflight !== undefined) return inflight;
	const deps: StreamRestorationDeps = { ...defaultDeps(), ...overrides };

	const run = runOnce(deps, trigger)
		.catch((err: unknown): RestorationRunOutcome => {
			// Leaving the marker untouched is the safe end state: an un-judged
			// marker is re-judged on the next reconnect, whereas a half-written
			// terminal state would silently forfeit the one attempt.
			deps.logger.warn("stream restoration run failed", {
				module: "streaming",
				err,
			});
			return { result: "blocked", reason: "run_failed" };
		})
		.finally(() => {
			setStreamRestorationInFlight(undefined);
		});

	setStreamRestorationInFlight(run);
	return run;
}

/** Test/teardown seam: resolve once the in-flight run has settled. */
export function settleStreamRestoration(): Promise<unknown> {
	return streamRestorationInFlight() ?? Promise.resolve();
}
