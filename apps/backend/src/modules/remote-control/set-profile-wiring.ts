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

/**
 * Production wiring for the `device.setProfile` handler (Todo 28). Kept out of
 * `set-profile.ts` so the lazily-imported handler module never pulls the streaming
 * graph onto the command-router's load path. `main.ts` calls {@link wireSetProfile}
 * once at boot to bind the inert default deps to the real config / capabilities /
 * streaming session.
 *
 * `reconnect` is the apply-on-(re)connect side-effect: a Start still launching or
 * a running stream is cut once by a `reconfigure` Stop, and after its release is
 * proven one restart re-enters connect with the persisted config (the only way to
 * change latency — the engine reload-config has no latency arm). A newer switch
 * takes over that one restart; a person's Stop or an unproven release leaves the
 * saved config for the next Start, and an idle device only saves.
 *
 * When that one restart fails between the box and the receiver, the reconnect
 * window (streaming/stream-reconnect.ts) keeps trying with the saved profile.
 * The push does not wait for it: it answers `saved_for_next_start` at once, as
 * the profile is saved and the next Start that succeeds runs it. A cause on the
 * box, or automatic reconnect switched off, is a failed restart as before,
 * unless the streamer had pressed "Keep trying" in the window the push cut.
 */

import {
	resolverDecidedBySchema,
	type StartFailure,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import { getLastCapabilities } from "../streaming/capabilities.ts";
import { captureOperatorStopIntent } from "../streaming/operator-stop-intent.ts";
import { acceptStartAudio, type StartAudio } from "../streaming/start-audio.ts";
import { isLocalStartFailure } from "../streaming/start-failure-cause.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../streaming/start-failure-taxonomy.ts";
import {
	type StreamProfile,
	sameStreamProfile,
} from "../streaming/stream-profile.ts";
import type {
	ProfileStartFailure,
	ProfileTakeover,
} from "../streaming/stream-reconnect.ts";
import {
	captureKeepTrying,
	reconnectAfterProfileFailure,
} from "../streaming/stream-reconnect-wiring.ts";
import {
	type ProfileRestart,
	startStreamSession,
	stopForProfileRestart,
} from "../streaming/stream-session-orchestrator.ts";
import { reportStartTerminalFailure } from "../streaming/stream-start-retry-reporting.ts";
import { start as startStream } from "../streaming/streamloop.ts";
import { hasStreamRuntimeObservation } from "../system/stream-reconciliation-latch.ts";
import { reportActiveProfile } from "./active-profile-reporter.ts";
import { readActiveProfile } from "./active-profile-wiring.ts";
import {
	configureSetProfile,
	type ProfileReconnect,
	type SetProfileCaps,
} from "./set-profile.ts";

function projectCaps(): SetProfileCaps {
	const caps = getLastCapabilities();
	return {
		supportedProfiles: caps?.supported_profiles,
		supportsFec: caps?.fec_capable ?? false,
		latencyRange: caps?.latency_range
			? { min: caps.latency_range.min, max: caps.latency_range.max }
			: undefined,
	};
}

/** Each switch's turn: only the newest may restart; the rest are superseded. */
let turns = 0;
type Started = Awaited<ReturnType<typeof startStreamSession>>;
/**
 * The Start failed and the reconnect window took it: `reconnecting` keeps
 * trying, `window_expired` ended the window, which told the streamer itself.
 */
type RestartOutcome =
	| Started
	| { readonly result: "reconnecting" | "window_expired" };
type RestartFlight = {
	readonly raw: Promise<RestartOutcome>;
	readonly operatorIntent: () => boolean;
	readonly launched: () => boolean;
};
let admittedRestart: RestartFlight | undefined;
/**
 * The streamer had asked the window to keep trying when a switch cut it. Kept
 * over the switches that overtake each other until the newest has its answer.
 */
let keepTryingCut: (() => boolean) | undefined;
/** Captures that for a new switch, with what the one it overtakes had cut. */
function captureCutKeepTrying(): () => boolean {
	const earlier = keepTryingCut;
	const running = captureKeepTrying();
	const operatorIntent = captureOperatorStopIntent();
	keepTryingCut = () => earlier?.() === true || (operatorIntent() && running());
	return keepTryingCut;
}

async function reconnect(expected: StreamProfile): Promise<ProfileReconnect> {
	const turn = ++turns;
	const latest = () => turn === turns;
	try {
		return await reconnectInTurn(latest, expected);
	} finally {
		if (latest()) keepTryingCut = undefined;
	}
}

async function reconnectInTurn(
	latest: () => boolean,
	expected: StreamProfile,
): Promise<ProfileReconnect> {
	// Admission moves the lifecycle generation, not the dashboard's one restart.
	if (admittedRestart !== undefined)
		return answerRestart(admittedRestart, { latest, expected });
	const startAudio = acceptStartAudio();
	const keepTrying = captureCutKeepTrying();
	const restart = stopForProfileRestart();
	if (restart === undefined) {
		if (!hasStreamRuntimeObservation()) return "restart_unconfirmed";
		reportActiveProfile();
		return "idle";
	}
	if (restart === "unconfirmed") return "restart_unconfirmed";
	try {
		return await restartOnSavedProfile(restart, {
			latest,
			expected,
			startAudio,
			keepTrying,
		});
	} finally {
		// Whatever the newest switch's restart did, the release is spent: a later
		// switch decides afresh and never starts from it.
		if (latest()) restart.retire();
	}
}

/** One restart on the saved profile after a proven release, unless overtaken. */
async function restartOnSavedProfile(
	restart: ProfileRestart,
	{
		latest,
		expected,
		startAudio,
		keepTrying,
	}: {
		readonly latest: () => boolean;
		readonly expected: StreamProfile;
		readonly startAudio: StartAudio;
		readonly keepTrying: () => boolean;
	},
): Promise<ProfileReconnect> {
	const stopped = await restart.stopped;
	if (!latest()) return "superseded";
	if (stopped.result !== "stopped") {
		logger.warn(
			"set-profile: stream stop failed; persisted config applies on next start",
		);
		return "restart_unconfirmed";
	}
	if (!restart.current()) return "saved_for_next_start";
	const outcome = Promise.withResolvers<RestartOutcome>();
	// The control channel has no UI socket; a no-op stub satisfies the session's
	// status/error sends. Empty params → the start reads the just-persisted config.
	const stubConn = {
		send: () => {
			/* no-op: control channel has no UI socket */
		},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as import("ws").default;
	let launched = false;
	// The engine ended this Start itself: nothing retries it.
	let engineCancelled = false;
	// The launch refused a saved setting, which its failure class does not say.
	let refusedLocally = false;
	// The start notice, held until it is known whether the window takes over.
	let raiseHeldNotice: (() => void) | undefined;
	const flight: RestartFlight = {
		raw: outcome.promise,
		operatorIntent: captureOperatorStopIntent(),
		launched: () => launched,
	};
	const starting = startStreamSession({
		origin: "set-profile",
		admissionCurrent: () => latest() && restart.current(),
		onAdmitted: () => {
			admittedRestart = flight;
		},
		onEngineCancelled: () => {
			engineCancelled = true;
		},
		holdTerminalNotice: (_failure, raise) => {
			raiseHeldNotice = raise;
			return true;
		},
		launch: async ({ attemptId, generation }) => {
			launched = true;
			const result = await startStream(
				stubConn,
				{},
				generation,
				attemptId,
				startAudio,
			);
			if (!result.success) {
				refusedLocally = result.local === true;
				throw new StreamStartFailure(
					result.failureClass !== undefined
						? typedStartFailure(
								attemptId,
								result.phase,
								result.failureClass,
								result.error,
							)
						: classifyStartFailure(result.phase, result.error, attemptId),
				);
			}
		},
	});
	const retireRaw = () => {
		// No cleanup await may retain the right to inherit this release.
		if (admittedRestart === flight) {
			admittedRestart = undefined;
			restart.retire();
		} else if (latest()) restart.retire();
	};
	void starting.then(
		async (started) => {
			retireRaw();
			// The stream is back, which ends Keep trying: a switch that comes while
			// this one still cleans up must not inherit it.
			if (started.result === "started") keepTryingCut = undefined;
			// Decided once for the Start, whichever switch answers for it: a newer
			// one that finds the box idle meanwhile must not drop the stream.
			if (started.result === "failed" && !engineCancelled) {
				const takeover = await handToReconnect(
					{
						local: refusedLocally || isLocalStartFailure(started.failure),
						keepTrying: keepTrying(),
					},
					flight.operatorIntent,
				);
				if (takeover !== "not_taken") {
					outcome.resolve({
						result: takeover === "expired" ? "window_expired" : takeover,
					});
					return;
				}
			}
			// An operator Stop meanwhile leaves nothing to report.
			if (flight.operatorIntent()) raiseHeldNotice?.();
			outcome.resolve(started);
		},
		(error: unknown) => {
			retireRaw();
			if (flight.operatorIntent()) raiseHeldNotice?.();
			outcome.reject(error);
		},
	);
	return startAudio.whileInFlight(answerRestart(flight, { latest, expected }));
}

/** Never rejects: a window that could not open leaves the failed restart. */
async function handToReconnect(
	failure: ProfileStartFailure,
	stillWanted: () => boolean,
): Promise<ProfileTakeover> {
	try {
		return await reconnectAfterProfileFailure(failure, stillWanted);
	} catch (error) {
		logger.warn("set-profile: reconnect failed to open", { error });
		return "not_taken";
	}
}

function answerRestart(
	flight: RestartFlight,
	{
		latest,
		expected,
	}: { readonly latest: () => boolean; readonly expected: StreamProfile },
): Promise<ProfileReconnect> {
	return flight.raw
		.then((started): ProfileReconnect => {
			if (!latest()) return "superseded";
			if (!flight.operatorIntent()) return "saved_for_next_start";
			switch (started.result) {
				case "started":
					reportActiveProfile();
					return started.acceptedProfile !== undefined &&
						sameStreamProfile(started.acceptedProfile, expected)
						? "restarted"
						: "saved_for_next_start";
				case "reconnecting":
				case "cancelled":
					return "saved_for_next_start";
				case "busy":
				case "window_expired":
					return "restart_failed";
				case "failed":
					logger.warn("set-profile: stream restart did not complete", {
						started,
					});
					if (!flight.launched()) reportUnlaunchedRestart(started.failure);
					return "restart_failed";
			}
		})
		.catch((error: unknown) => {
			if (!latest()) return "superseded" as const;
			if (!flight.operatorIntent()) return "saved_for_next_start" as const;
			if (!flight.launched())
				reportUnlaunchedRestart(
					classifyStartFailure("params", error, crypto.randomUUID()),
				);
			throw error;
		});
}

/**
 * A restart refused or thrown before any launch: no Start reply or retry runner
 * reports it, and the person whose Start was cut must learn why nothing restarted.
 */
function reportUnlaunchedRestart(failure: StartFailure): void {
	reportStartTerminalFailure({
		attemptId: failure.attemptId,
		phase: failure.phase,
		class: failure.class,
		...(failure.code === undefined ? {} : { code: failure.code }),
		...(failure.message === undefined ? {} : { message: failure.message }),
		retry: {
			state: "not_retriable",
			attempt: 1,
			maxAttempts: 1,
			suppressed: false,
		},
	});
}

export function wireSetProfile(): void {
	configureSetProfile({
		getCaps: projectCaps,
		readActive: () => {
			const active = readActiveProfile();
			return active === undefined
				? undefined
				: {
						profile: active.presetId,
						latencyMs: active.latencyMs,
					};
		},
		persist: (resolved) => {
			const config = getConfig();
			config.stream_profile = resolved.presetId;
			config.srt_latency = resolved.latencyMs;
			config.fec_enabled = resolved.fecEnabled;
			config.recovery_mode = resolved.recoveryMode;
			const decidedBy = resolverDecidedBySchema.safeParse(resolved.decidedBy);
			if (decidedBy.success) config.profile_decided_by = decidedBy.data;
			saveConfig();
			broadcastConfig(config);
		},
		reconnect,
	});
}
