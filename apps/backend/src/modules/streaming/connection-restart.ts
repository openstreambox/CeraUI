/*
  RESTARTING THE CONNECTION: THE OPERATOR'S TAP, OR ON ITS OWN WHEN NOTHING IS
  CARRYING THE STREAM.

  Both are a full, supervised session restart through the same Stop then Start
  the profile reconnect uses: Stop keeps the sender up for the engine's own SRT
  shutdown (the 250 ms hold in session.ts), and Start runs under the start
  supervisor, whose bounded busy-session retry covers the relay still holding
  the old session (reason 1000).

  The tap must carry the token of the offer on screen for the session running
  now, and the token is spent on first use; its Start is the operator's, origin
  "ui". The automatic restart runs only when no other link carried the stream,
  at most once per cooldown, starts with its own origin "link-recovery", and is
  announced only after the new session has started. While either runs, the
  status says the connection is restarting (connection-restarting.ts), so no
  surface reads the gap between Stop and Start as "Not streaming".

  A restart whose Start does not start the new session hands it to the
  reconnect window (stream-reconnect.ts) before the restarting status drops, so
  no surface sees a gap: the window keeps the stream reconnecting until a link
  or the receiver is back, the streamer presses Stop, or the box's maximum
  retry time ran out, and then leaves the notice with "Keep trying". A cause on
  the box itself (a capture device gone) leaves that notice at once. A restart
  whose Stop did not complete says so to every client, once the restarting
  status has dropped. An operator Stop during the restart says nothing; the
  operator chose it.

  A restart after every link was lost (`totalLoss`) is not the stale-address
  case the cooldown guards: its Start cannot loop on an address that keeps
  going stale, and the reconnect window bounds it. With reconnecting on, it
  neither waits for nor starts the cooldown.

  A restart because the network input's publisher came back
  (`inputReturned`, network-input-recovery.ts) is bounded by its caller, once
  per return of the camera, so the cooldown neither holds it nor starts from
  it either. Its Start failing with the camera there opens the reconnect window
  like a total loss does, and its success says "Stream reconnected".

  A stop because the network input is empty (`inputLost`) is the first half of
  a restart only: a Start could not read anything, so the session stops and
  goes straight to the reconnect window, which waits for the camera. Its
  caller asks once per stream session, and the cooldown does not apply.

  Only the restart whose own Stop settled the session starts it again, the
  same restart claim a profile push takes (`stopForProfileRestart`). A
  restart that joined someone else's Stop, whose parked Stop found the engine
  already idle, or that lost the claim before its Start was admitted, stands
  down: no Start, no reconnect window, no notice, and restoration's marker
  stays as it is. A profile push that settled the Stop starts the stream
  itself with the pushed profile, on the addresses up now. A session the
  engine ended under the Stop stays ended, as a launch the engine cancelled
  does: a restart would override whoever ended it.

  A Stop during a reconcile grants no claim, so no restart begins while the
  session is reconciling: its Stop would end the stream and could not start
  it again. An automatic restart is held then, so its caller asks again once
  the session settled; a tap is refused.

  An engine can deadlock while it drains a pipeline whose input was just
  reattached: the Stop never settles and ends in its deadline, and only a
  restart of the engine process releases the session. When that happens to
  the automatic restart's own Stop, the restart has the engine restarted once
  (`recoverWedge`), takes the claim from the Idle that follows, and starts the
  stream itself: the engine restart closes the session no restoration would
  bring back. An operator Stop that arrives meanwhile takes that recovery over:
  the engine is still restarted once, the press is answered after it, and this
  restart ends without a Start. A tap, a joined Stop, a Stop that settled late
  and an engine a restart already replaced never restart it. The session
  allows one such restart per hold-off, shared with an operator Stop's own
  recovery; a wedge inside it waits for it to end.
*/

import type { RestartConnectionOutput } from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import { holdArmedStreamMarker } from "./armed-stream-marker.ts";
import { beginConnectionRestart } from "./connection-restarting.ts";
import type { StaleLinkOffer } from "./stale-link-notice.ts";
import { isLocalStartFailure } from "./start-failure-cause.ts";
import type { StreamLaunchOrigin } from "./stream-session-contract.ts";

type StopOutcome = { readonly result: string; readonly reason?: string };
type StartOutcome = {
	readonly result: string;
	/** It failed for a cause on the box itself: no window opens for it alone. */
	readonly local?: boolean;
};

/** The restart's Stop and its claim: `current` only while its own Stop settled the session. */
export type RestartStop = {
	readonly stopped: Promise<StopOutcome>;
	readonly current: () => boolean;
	/** Spends the release once this restart has ended, whatever it did. Absent
	 * when the restart joined a grant it did not open. */
	readonly retire?: () => void;
	/**
	 * After this restart's own Stop timed out on a wedged engine: restart the
	 * engine once and settle under this Stop. True once the session settled:
	 * `current` then holds unless an operator Stop took the recovery over.
	 * False when the session stays unreleased. Absent for a tap and on a
	 * joined grant.
	 */
	readonly recoverWedge?: () => Promise<boolean>;
};

export type ConnectionRestartDeps = {
	/** The running session's generation, or undefined when nothing runs. */
	readonly generation: () => number | undefined;
	readonly take: (
		token: string,
		generation: number | undefined,
	) => StaleLinkOffer | undefined;
	readonly isStreaming: () => boolean;
	/**
	 * The session is streaming, changing its config, or after a Stop that
	 * failed: a Stop now is one this restart can settle and take the claim
	 * from. False while it reconciles, starts or stops.
	 */
	readonly restartable: () => boolean;
	readonly captureStopIntent: () => () => boolean;
	/** Marks the restart as running for the status; the result ends it. */
	readonly beginRestart: () => () => void;
	readonly stop: () => RestartStop;
	/**
	 * Checks `stillWanted` after its last await, right before the session
	 * supervisor takes the Start, and again at admission, and does not start
	 * when it says no. `launchWanted`, when given, is asked right before the
	 * launch reads the saved settings: admission spent the claim `stillWanted`
	 * also asks, so it cannot be asked there.
	 */
	readonly start: (
		stillWanted: () => boolean,
		launchWanted?: () => boolean,
	) => Promise<StartOutcome>;
	/** After an automatic restart has started the new session. */
	readonly announce: (kind: RestartAnnouncement) => void;
	/**
	 * The old session stopped and the new one did not start, and no operator
	 * Stop came in between (`stillWanted`): the reconnect window takes over. It
	 * retries on its own unless the cause is on the box (`local`) with links up.
	 * Runs before the restarting status drops.
	 */
	readonly reconnect: (
		stillWanted: () => boolean,
		failure: {
			readonly totalLoss: boolean;
			readonly inputReturned?: boolean;
			readonly inputLost?: boolean;
			readonly local?: boolean;
			/** The caller's launch check; the window asks it before every attempt. */
			readonly launchCurrent?: () => boolean;
		},
	) => void | Promise<void>;
	/** The old session did not stop. Never for an operator Stop. */
	readonly announceFailure: (failed: RestartFailure) => void;
	/**
	 * Names restoration's marker armed now; the returned function spends that
	 * marker, and keeps a newer one (holdArmedStreamMarker).
	 */
	readonly holdRestoration: () => () => void;
	readonly log: (message: string, meta: Record<string, unknown>) => void;
};

export type ConnectionRestartRequest = {
	readonly output: RestartConnectionOutput;
	/** Settles when the restart has finished; never rejects. */
	readonly done: Promise<string>;
};

export type RestartFailure = "stop";

/** Results after which neither the reconnect window nor a failure notice follows. */
const ENDS_QUIETLY: ReadonlySet<string> = new Set([
	"started",
	"cancelled",
	"stood_down",
]);

/** `new_address`: a link kept an old address; `reconnected`: every link was lost. */
export type RestartAnnouncement = "new_address" | "reconnected";

/** The persistent notice a restart that did not finish leaves on screen. */
export const CONNECTION_RESTART_FAILED = "connection_restart_failed";

/**
 * Stop, then Start, unless an operator Stop intervenes or the Stop was not
 * this restart's own (`stood_down`). With `inputLost`, Stop only: the result
 * is `waiting_for_input`. Never rejects.
 */
function runRestart(
	deps: ConnectionRestartDeps,
	generation: number,
	origin: "tap" | "automatic",
	totalLoss = false,
	inputReturned = false,
	inputLost = false,
	launchCurrent?: () => boolean,
): Promise<string> {
	const end = deps.beginRestart();
	let stoppedOld = false;
	let local = false;
	// `reconfigure`, not `operator`: this Stop is the first half of a restart,
	// so restoration stays armed. An operator Stop during it still wins.
	const intent = deps.captureStopIntent();
	// The marker of the session this restart stops: a cancelled Start spends it.
	const spendRestoration = deps.holdRestoration();
	return (async () => {
		const restartStop = deps.stop();
		try {
			const stopped = await restartStop.stopped;
			// A device restart whose own Stop wedged the engine brings it back
			// itself: nothing else restores a session after the engine restarts.
			const recovered =
				stopped.result !== "stopped" &&
				origin === "automatic" &&
				stopped.result === "stop_failed" &&
				stopped.reason === "stop_timeout" &&
				restartStop.recoverWedge !== undefined &&
				(await restartStop.recoverWedge());
			if (stopped.result !== "stopped" && !recovered) {
				deps.log("stop did not complete", { origin, stopped });
				return "stop_failed";
			}
			if (recovered) deps.log("recovered a wedged engine", { origin });
			stoppedOld = true;
			if (!intent()) {
				deps.log("Stop during restart; not starting", { origin });
				return "cancelled";
			}
			const standDown = (message: string): "stood_down" => {
				deps.log(message, { origin, generation });
				return "stood_down";
			};
			if (!restartStop.current())
				return standDown(
					"the session did not settle under this restart's Stop",
				);
			if (launchCurrent && !launchCurrent()) {
				deps.log("the launch changed during the restart; not starting", {
					origin,
					generation,
				});
				// The stream stays stopped: a later heal must not bring it back.
				spendRestoration();
				return "cancelled";
			}
			if (inputLost) {
				deps.log("stopped for the empty input", { origin, generation });
				return "waiting_for_input";
			}
			let claimLost = false;
			// Only a caller's launch check is asked again at the launch itself.
			const launchWanted = launchCurrent
				? () => intent() && launchCurrent()
				: undefined;
			const started = await deps.start(() => {
				if (!intent()) return false;
				// The caller's launch check fails without losing the claim.
				if (launchCurrent && !launchCurrent()) return false;
				if (restartStop.current()) return true;
				claimLost = true;
				return false;
			}, launchWanted);
			local = started.local === true;
			deps.log("finished", { origin, generation, started: started.result });
			// The claim went before admission (another Start, or a reconcile): the
			// stream is no longer this restart's to bring back or to give up.
			if (started.result === "cancelled" && claimLost)
				return standDown("the restart lost its claim before its Start");
			// A Stop, another Start or the engine ended the new Start: nothing may
			// bring back the stream this restart stopped, a later heal included.
			if (started.result === "cancelled") spendRestoration();
			// The launch changed after the Start had read it: a window would only
			// retry what nobody wants any more.
			if (
				!ENDS_QUIETLY.has(started.result) &&
				launchCurrent &&
				!launchCurrent()
			) {
				deps.log("the launch changed during the restart; not reconnecting", {
					origin,
					generation,
				});
				spendRestoration();
				return "cancelled";
			}
			return started.result;
		} finally {
			// Whatever this restart did, its release is spent: a later profile
			// switch decides afresh and never starts from it.
			restartStop.retire?.();
		}
	})()
		.catch((error: unknown) => {
			deps.log("failed", { origin, error: String(error) });
			// Broke on the box, before any answer from the receiver.
			local = true;
			return "failed";
		})
		.then(async (result) => {
			// Before `end`: the window raises its own restarting status first, so
			// the stream never reads as stopped between the two.
			if (stoppedOld && !ENDS_QUIETLY.has(result))
				await (async () =>
					deps.reconnect(intent, {
						totalLoss,
						...(inputReturned ? { inputReturned: true } : {}),
						...(inputLost ? { inputLost: true } : {}),
						...(local ? { local: true } : {}),
						...(launchCurrent ? { launchCurrent } : {}),
					}))().catch((error: unknown) =>
					deps.log("reconnect failed to open", { error: String(error) }),
				);
			return result;
		})
		.finally(end)
		.then((result) => {
			// After `end`, so no surface still says "Restarting connection" beside
			// a notice that the restart did not finish.
			if (!stoppedOld && !ENDS_QUIETLY.has(result))
				deps.announceFailure("stop");
			return result;
		});
}

export function requestConnectionRestart(
	token: string,
	deps: ConnectionRestartDeps,
): ConnectionRestartRequest {
	const offer =
		deps.isStreaming() && deps.restartable()
			? deps.take(token, deps.generation())
			: undefined;
	if (offer === undefined) {
		deps.log("refused: the offer is no longer current", {});
		return {
			output: { success: false, result: "refused", error: "offer_not_current" },
			done: Promise.resolve("refused"),
		};
	}
	return {
		output: { success: true, result: "restarting" },
		done: runRestart(deps, offer.generation, "tap"),
	};
}

/** An automatic restart cannot repeat within this long. */
export const AUTO_RESTART_COOLDOWN_MS = 5 * 60_000;

export type AutoRestartRequest = {
	/**
	 * `held`: cooldown, a restart already running, or a session still settling
	 * (a reconcile); the caller may ask again. `not_current`: the session moved on.
	 */
	readonly result: "restarting" | "held" | "not_current";
	readonly done: Promise<string>;
};

export type AutoRestartOptions = {
	/**
	 * Every link was lost and reconnecting is on: the cooldown neither holds
	 * this restart nor starts from it.
	 */
	readonly totalLoss?: boolean;
	/**
	 * The network input's publisher came back under a stalled session; the
	 * caller bounds it to once per return, so the cooldown does not apply.
	 */
	readonly inputReturned?: boolean;
	/**
	 * Nothing publishes to the network input a stalled session reads: Stop
	 * only, then the reconnect window. Asked once per session by its caller.
	 */
	readonly inputLost?: boolean;
	/**
	 * The caller's own check that the stream it restarts is still the one to
	 * launch (saved settings and live mute unchanged). Asked after the Stop, at
	 * the Start's admission, right before its launch, and by the reconnect
	 * window a failed Start opens. A no ends the restart as `cancelled`.
	 */
	readonly launchCurrent?: () => boolean;
};

export function createAutoRestart(
	now: () => number = Date.now,
	cooldownMs = AUTO_RESTART_COOLDOWN_MS,
) {
	let lastAt = Number.NEGATIVE_INFINITY;
	let inFlight = false;
	return {
		request(
			generation: number,
			deps: ConnectionRestartDeps,
			options: AutoRestartOptions = {},
		): AutoRestartRequest {
			const totalLoss = options.totalLoss === true;
			const inputReturned = options.inputReturned === true;
			const inputLost = options.inputLost === true;
			const exempt = totalLoss || inputReturned || inputLost;
			if (inFlight || (!exempt && now() - lastAt < cooldownMs)) {
				deps.log("automatic restart held", { generation, inFlight });
				return { result: "held", done: Promise.resolve("held") };
			}
			if (!deps.isStreaming() || deps.generation() !== generation)
				return { result: "not_current", done: Promise.resolve("not_current") };
			// Not settled yet (a reconcile): the caller asks again, as for the
			// cooldown, and keeps its one stop or restart for this session.
			if (!deps.restartable()) {
				deps.log("automatic restart held", { generation, settling: true });
				return { result: "held", done: Promise.resolve("held") };
			}
			if (!exempt) lastAt = now();
			inFlight = true;
			const done = runRestart(
				deps,
				generation,
				"automatic",
				totalLoss,
				inputReturned,
				inputLost,
				options.launchCurrent,
			).then((result) => {
				inFlight = false;
				if (result === "started")
					deps.announce(exempt ? "reconnected" : "new_address");
				return result;
			});
			return { result: "restarting", done };
		},
		/** Tests only. */
		resetForTest(): void {
			lastAt = Number.NEGATIVE_INFINITY;
			inFlight = false;
		},
	};
}

export const autoRestart = createAutoRestart();

/** The Start origin of each restart: the operator's tap, or the device's own. */
export type ConnectionRestartOrigin = Extract<
	StreamLaunchOrigin,
	"ui" | "link-recovery"
>;

/** Production wiring, resolved lazily for the streaming graph's load order. */
export async function connectionRestartDeps(
	origin: ConnectionRestartOrigin,
): Promise<ConnectionRestartDeps> {
	const [
		{ captureOperatorStopIntent },
		{ getStreamSessionSnapshot, stopForProfileRestart },
		{ getIsStreaming },
		{ currentSessionGeneration },
		{ staleLinkNotice },
	] = await Promise.all([
		import("./operator-stop-intent.ts"),
		import("./stream-session-orchestrator.ts"),
		import("./streaming.ts"),
		import("./streamloop/session.ts"),
		import("./stale-link-notice.ts"),
	]);
	return {
		generation: currentSessionGeneration,
		take: staleLinkNotice.take,
		isStreaming: getIsStreaming,
		restartable: () => {
			const { state } = getStreamSessionSnapshot();
			return (
				state === "streaming" ||
				state === "reconfiguring" ||
				state === "stop_failed"
			);
		},
		captureStopIntent: captureOperatorStopIntent,
		beginRestart: () => beginConnectionRestart(),
		// The profile push's restart claim: a `reconfigure` Stop that grants the
		// right to start again only to the caller whose own Stop settled it.
		// Upstream answers without a Stop when nothing runs or the stop stayed
		// unconfirmed; neither grants a restart.
		stop: () => {
			const restart = stopForProfileRestart();
			if (typeof restart !== "object")
				return {
					stopped: Promise.resolve({ result: restart ?? "idle" }),
					current: () => false,
				};
			// A joined grant stays its opener's to spend: this restart ending
			// (an input-loss Stop never starts) must not retire a profile Start
			// that still awaits admission on it.
			if (restart.joined === true)
				return { stopped: restart.stopped, current: restart.current };
			// Only the device's own restart restarts a wedged engine; a tap
			// reports the failed Stop to the operator who asked for it.
			if (origin === "ui") {
				const { recoverWedge: _device, ...tap } = restart;
				return tap;
			}
			return restart;
		},
		start: (stillWanted, launchWanted) =>
			restartStart(stillWanted, origin, launchWanted),
		announce: (kind) =>
			kind === "reconnected"
				? notificationBroadcast(
						"connection_restarted",
						"info",
						"Stream reconnected.",
						10,
						false,
						true,
						true,
						"notifications.streamReconnected",
					)
				: notificationBroadcast(
						"connection_restarted",
						"info",
						"Restarted the connection to use the new address.",
						10,
						false,
						true,
						true,
						"notifications.connectionRestartedNewAddress",
					),
		reconnect: async (stillWanted, failure) => {
			const { reconnectAfterRestartFailure } = await import(
				"./stream-reconnect-wiring.ts"
			);
			if (stillWanted())
				await reconnectAfterRestartFailure(failure, stillWanted);
		},
		announceFailure: announceRestartFailure,
		holdRestoration: () => holdArmedStreamMarker(),
		log: (event, meta) => logger.info("connection restart", { event, ...meta }),
	};
}

/**
 * The Start's own socket: a restart and the reconnect window have no operator
 * socket to answer, and say what happened through their own notices, so a
 * start error the session raises reaches nobody.
 */
const restartSocket = {
	send: () => {
		/* no socket: the restart and the window report for themselves */
	},
	data: { isAuthenticated: true, lastActive: Date.now() },
} as unknown as import("ws").default;

/**
 * A full, supervised Start of the session that just stopped, for a restart and
 * for the reconnect window. Its failures stay off the start-failure notice:
 * the restart and the window say what happened instead. `stillWanted` is
 * checked after the last await, so an operator Stop that landed while the
 * modules loaded is not overtaken: the supervisor takes the Start in the same
 * turn and captures the Stop intent as it is now. It is asked again at
 * admission. `launchWanted`, when given, is asked right before the launch
 * reads the saved settings, where a no ends the Start as `cancelled` without
 * launching. Never rejects.
 */
export async function restartStart(
	stillWanted: () => boolean,
	origin: ConnectionRestartOrigin,
	launchWanted?: () => boolean,
): Promise<StartOutcome> {
	const [
		{ startStreamSession },
		{ start: startStream },
		{ classifyStartFailure, StreamStartFailure, typedStartFailure },
	] = await Promise.all([
		import("./stream-session-orchestrator.ts"),
		import("./streamloop/session.ts"),
		import("./start-failure-taxonomy.ts"),
	]);
	if (!stillWanted()) return { result: "cancelled" };
	// The engine ended this Start after the launch deadline: the session keeps
	// the deadline's failure, but for the restart and the window it is a
	// cancellation, which nothing retries.
	let engineCancelled = false;
	// `launchWanted` said no right before the launch: nothing went on air.
	let launchRefused = false;
	// The launch refused a saved setting, which its failure class does not say.
	let refusedLocally = false;
	try {
		const started = await startStreamSession({
			origin,
			quietTerminalFailure: true,
			// Asked again at admission, after any wait for a link teardown.
			stillWanted,
			onEngineCancelled: () => {
				engineCancelled = true;
			},
			launch: async ({ attemptId, generation }) => {
				// The last turn before the start reads the saved settings: a save or
				// a live mute since admission (a caller's `launchWanted`) keeps this
				// launch off air. A params failure is idle and never retried.
				if (launchWanted !== undefined && !launchWanted()) {
					launchRefused = true;
					throw new StreamStartFailure({
						attemptId,
						phase: "params",
						class: "start_invalid",
						code: "cancelled_launch",
						retriable: false,
					});
				}
				// Empty params: the start reads the persisted config of the session
				// that just stopped.
				const result = await startStream(
					restartSocket,
					{},
					generation,
					attemptId,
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
		if (engineCancelled || launchRefused) return { result: "cancelled" };
		// Busy: another Start holds the session, so there is nothing to retry.
		const local =
			started.result === "busy" ||
			(started.result === "failed" &&
				(refusedLocally || isLocalStartFailure(started.failure)));
		return { result: started.result, ...(local ? { local: true } : {}) };
	} catch (error) {
		logger.warn("connection restart start threw", { error });
		return { result: "failed", local: true };
	}
}

function announceRestartFailure(_failed: RestartFailure): void {
	notificationBroadcast(
		CONNECTION_RESTART_FAILED,
		"warning",
		"Couldn't restart the connection because the stream didn't stop cleanly. It may still be running, so check Live before trying again.",
		0,
		true,
		true,
		true,
		"notifications.connectionRestartStopFailed",
	);
}

/** A new session runs again, so a restart failure notice is out of date. */
export function clearRestartFailureNotice(): void {
	notificationRemove(CONNECTION_RESTART_FAILED);
}
