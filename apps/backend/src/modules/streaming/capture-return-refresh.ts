/*
  THE HDMI SOURCE CAME BACK, ITS AUDIO DID NOT.

  When the HDMI source goes away under a running stream (the camera sleeps, a
  cable is pulled, the source switches modes) and comes back, the engine
  renegotiates the capture and the picture returns within a few seconds. Its
  audio does not: the HDMI card's audio stays silent in the program until the
  stream is stopped and started again, even though the card itself delivers
  sound. Re-sending the running pipeline as a live change (`change-config`
  with the same value) makes the engine rebuild the graph, which brings the
  audio back in about the time the rebuild takes, with a shorter picture hole
  than a Stop and Start.

  WHEN. The engine marks a return with a capture error whose cause is
  `source-changed`, followed by the restore of the active source. A loss is
  `no_signal`. After a return, once no capture event arrived for SETTLE_MS,
  the running pipeline is re-sent.

  ONLY WHERE IT HELPS. The stream's audio must come from the HDMI card: the
  pick on air (live switches included, or what Auto resolved to) or a leg of
  the mix, the launch did not pick No audio, and the operator has not silenced
  it live. When the program level
  shows audio flowing (at least LEVEL_MIN_FRAMES frames in the window, every
  one at or above LEVEL_LIVE_DB) nothing happens, so an engine that keeps its
  audio across a return is left alone while its level meter reports. A mix
  whose other leg still carries sound reads as flowing. Without level frames
  the refresh runs.

  BOUNDED. At most SESSION_REFRESH_CAP refreshes per stream session, and at
  least REFRESH_FLOOR_MS between two changes the engine took (a busy answer
  does not count); a return during the floor waits
  for both the floor and its own settle time. One refresh runs at a time; a
  return seen meanwhile is kept for after it. An engine busy with another
  change is asked again up to BUSY_RETRIES times, each time only while the
  same stream, pipeline and audio still call for it and no loss came since.

  WHEN THE REFRESH FAILS. Both fallbacks start from the saved settings, so
  they run only when those would launch the stream that runs, audio included,
  as read before the refresh, and when neither the saved launch nor the live
  mute changed since. A refused or reverted change leaves the stream as it
  was, still silent: one supervised connection restart (Stop, then Start). A
  change whose rollback failed ended the stream: once the session committed
  Idle (the release confirmed it), a supervised Start, then the reconnect
  window when it failed. When the saved settings would launch another stream,
  nothing starts and the ended stream's restoration marker is spent with that
  Idle commit, however long the session takes to settle, including an Idle
  committed while the change's verdict was still on its way. The session
  hands the refresh its verdict before it acts on it, so an Idle that follows
  any other verdict spends nothing. The marker stays when the engine's own
  answer to this change arrives after a local deadline or a lost reply and
  says the change took or was undone, or when another stream took over. A
  read that the stream runs may reuse a sample from before the change, and
  program frames carry no attempt, so neither confirms it. An operator Stop
  ends the wait at once. The session's own state changes and the change's
  answers decide this, nothing polls. A Start the release came too late for is not sent, and
  the marker follows the same outcome. A
  failed Start after the launch changed spends it too. An engine cancellation
  is final.

  The launch check (operator Stop, saved launch, live mute) goes with each
  Start these fallbacks cause: it is read before the fallback asks, after the
  restart's Stop, at the Start's admission (after any modem wait), right
  before the launch reads the saved settings, and before every attempt of the
  reconnect window a failed Start opens. A no there keeps the stream off air
  and spends its restoration marker, so a backend restart on the same boot
  does not bring the old stream back. Keep trying in that window is the
  operator's own Start and no longer asks, also for an attempt already on its
  way.

  THE PAGE. The refresh and its recovery raise the connection-restarting flag:
  while live the page keeps showing the stream as live, and an operator Stop
  still reaches the device. The flag is down while the refresh waits on
  another change, whose own banner then shows.
*/

import type { LifecycleState } from "@ceraui/rpc/schemas";

/** Quiet time after the last capture event of a return before refreshing. */
export const SETTLE_MS = 1_500;
/** The least time between two refreshes. */
export const REFRESH_FLOOR_MS = 30_000;
/** Refreshes per stream session. */
export const SESSION_REFRESH_CAP = 10;
/** The program level window that can show audio flowing. */
export const LEVEL_WINDOW_MS = 1_500;
/** A frame at or above this level is live audio. */
export const LEVEL_LIVE_DB = -60;
/** Frames the window needs before it can show audio flowing. */
export const LEVEL_MIN_FRAMES = 5;
/** How often a refresh or a Start the engine was too busy for is asked again. */
export const BUSY_RETRIES = 3;
/** How long a Start may wait for a failed rollback to release the session. */
export const RELEASE_WAIT_MS = 20_000;

/** The capture causes the engine names; others pass through. */
const CAUSE_RETURN = "source-changed";
const CAUSE_LOSS = "no_signal";

/** Where a failed rollback's session went: Idle, live again, or another stream's. */
type RollbackOutcome = "released" | "live" | "replaced" | "stopped";

export type RefreshResult =
	| "applied"
	| "busy"
	| "rejected"
	| "reverted"
	| "rollback_failed";

/** What the session tells a refresh about its change before the answer returns. */
export type RefreshObserver = {
	/** The verdict, before the session commits anything for it. */
	readonly onVerdict: (verdict: { readonly result: RefreshResult }) => void;
	/** The engine's own phase for this change, after a local verdict closed it. */
	readonly onLateAnswer: (
		phase: "applied" | "reverted" | "rollback_failed",
	) => void;
};

export type CaptureReturnRefreshDeps = {
	/** Monotonic ms. */
	readonly now: () => number;
	readonly setTimer: (callback: () => void, ms: number) => unknown;
	readonly clearTimer: (timer: unknown) => void;
	readonly isStreaming: () => boolean;
	readonly generation: () => number | undefined;
	/**
	 * The pipeline to re-send: the running stream's, when its audio on air
	 * comes from the HDMI card; `undefined` otherwise, or when silenced live.
	 */
	readonly target: () => string | undefined;
	/** Re-sends the pipeline as a live change, telling `observe` its verdict and late answer. */
	readonly refresh: (
		pipeline: string,
		observe: RefreshObserver,
	) => Promise<RefreshResult>;
	/** Would a Start from the saved settings launch the stream that runs, audio included? */
	readonly savedIsRunning: () => boolean;
	/**
	 * What a Start would launch now: the saved launch settings and the live
	 * mute. Compared with its value before the refresh, before every Start.
	 */
	readonly relaunchIntent: () => string;
	/**
	 * One supervised Stop and Start of this session. `launchCurrent` goes with
	 * its Start and with the reconnect window a failed Start opens.
	 */
	readonly restart: (
		generation: number,
		launchCurrent: () => boolean,
	) => "restarting" | "held" | "not_current";
	/** The operator's Stop intent as it is now: false once they stopped. */
	readonly captureStopIntent: () => () => boolean;
	/** Has the engine released the session a failed rollback ended? */
	readonly released: () => boolean;
	/**
	 * Is the session confirmed streaming, not reconciling or ending? A local
	 * deadline or a lost reply leaves it so once the read of the engine finds
	 * the stream; a failed rollback the engine reported never does.
	 */
	readonly sessionLive: () => boolean;
	/**
	 * Calls `listener` with each lifecycle state the session commits, as it
	 * commits it: Idle once the session confirmed the stream released.
	 * Returns its end.
	 */
	readonly onSessionTransition: (
		listener: (state: LifecycleState) => void,
	) => () => void;
	/** Calls `listener` on every operator Stop, as it is noted. Returns its end. */
	readonly onOperatorStop: (listener: () => void) => () => void;
	/**
	 * A supervised Start from the saved settings, asking `stillWanted` at
	 * admission and right before the launch. Never rejects.
	 */
	readonly startAgain: (stillWanted: () => boolean) => Promise<string>;
	/** The reconnect window after a failed Start, asking `stillWanted` before every attempt. Never rejects. */
	readonly reconnect: (stillWanted: () => boolean) => Promise<void>;
	/**
	 * Names restoration's marker armed now; the returned function spends that
	 * marker, and keeps a newer one (holdArmedStreamMarker).
	 */
	readonly holdRestoration: () => () => void;
	/** Raises the connection-restarting flag; returns its end. */
	readonly begin: () => () => void;
	readonly log: (event: string, meta: Record<string, unknown>) => void;
};

export function createCaptureReturnRefresh(deps: CaptureReturnRefreshDeps) {
	/** The session a return was seen for, until it is acted on or lost. */
	let armed: number | undefined;
	/** The last capture event of the armed return. */
	let lastEventAt = Number.NEGATIVE_INFINITY;
	let timer: unknown;
	let running = false;
	/** Counts losses, so a refresh asked again knows one came meanwhile. */
	let losses = 0;
	let lastRefreshAt = Number.NEGATIVE_INFINITY;
	let counted: number | undefined;
	let count = 0;
	let capped: number | undefined;
	const levels: { at: number; db: number | undefined }[] = [];

	const cancel = () => {
		if (timer === undefined) return;
		deps.clearTimer(timer);
		timer = undefined;
	};

	const disarm = () => {
		cancel();
		armed = undefined;
	};

	const schedule = (ms: number) => {
		cancel();
		timer = deps.setTimer(
			() => {
				timer = undefined;
				fire();
			},
			Math.max(0, ms),
		);
	};

	/** Both the return's settle time and the floor must have passed. */
	const dueIn = () =>
		Math.max(lastEventAt + SETTLE_MS, lastRefreshAt + REFRESH_FLOOR_MS) -
		deps.now();

	const sleep = (ms: number) =>
		new Promise<void>((resolve) => {
			deps.setTimer(resolve, ms);
		});

	const pruneLevels = () => {
		const since = deps.now() - LEVEL_WINDOW_MS;
		while (levels.length > 0 && (levels[0]?.at ?? 0) < since) levels.shift();
	};

	/** Real, recent program frames, none of them silent. */
	const audioFlowing = (): boolean => {
		pruneLevels();
		return (
			levels.length >= LEVEL_MIN_FRAMES &&
			levels.every(({ db }) => db !== undefined && db >= LEVEL_LIVE_DB)
		);
	};

	/**
	 * Has another stream taken over from this one? A missing generation is
	 * not one: cleanup clears it while the old session still ends.
	 */
	const replaced = (generation: number): boolean => {
		const current = deps.generation();
		return (
			current !== undefined &&
			current !== generation &&
			(deps.isStreaming() || deps.sessionLive())
		);
	};

	/**
	 * Watches the session a change may end, from before the change goes out,
	 * so a state the session commits while the change's verdict is still on
	 * its way is seen too. While the change is in doubt (sent, or answered
	 * with a failed rollback), an Idle commit spends the restoration at once
	 * when `launchBarred` says no Start will bring the stream back.
	 *
	 * The watch settles once: "live" when the engine's late answer to this
	 * change says it took or was undone while the session has not released
	 * the stream, and, once `follow` is called (the rollback failed),
	 * "released" when the session commits Idle, "replaced" when another
	 * stream took over, and "stopped" on an operator Stop. A session that
	 * reads streaming is not enough: its read may reuse a sample from before
	 * the change. Program frames carry no attempt, so frames queued before
	 * the change could not be told apart: only the change's own answer
	 * confirms it. A stream this process launches commits Idle first, so a
	 * live session without Idle in between is the same stream back, with or
	 * without its local generation, unless another generation is on air.
	 * Nothing polls; settling ends every listener.
	 */
	const watchSession = (
		generation: number,
		stillWanted: () => boolean,
		launchBarred: () => boolean,
		spendRestoration: () => void,
	) => {
		let outcome: RollbackOutcome | undefined;
		let settled: ((outcome: RollbackOutcome) => void) | undefined;
		let following = false;
		let barred = false;
		let spent = false;
		const spend = () => {
			if (spent) return;
			spent = true;
			spendRestoration();
			deps.log("restoration spent", { generation });
		};
		const ends: (() => void)[] = [];
		const finish = (next: RollbackOutcome) => {
			if (outcome !== undefined) return;
			outcome = next;
			for (const end of ends.splice(0)) end();
			if (next === "live" || next === "replaced")
				deps.log("restoration kept", { generation, why: next });
			settled?.(next);
		};
		ends.push(
			deps.onSessionTransition((state) => {
				if (outcome !== undefined) return;
				if (!stillWanted()) {
					finish("stopped");
					return;
				}
				if (state === "idle") {
					// Before anything that runs after the commit.
					if (barred || launchBarred()) spend();
					if (following) finish("released");
					return;
				}
				if (following && state === "streaming" && replaced(generation))
					finish("replaced");
			}),
			deps.onOperatorStop(() => finish("stopped")),
		);
		return {
			/** The change was answered without a failed rollback: nothing to follow. */
			end: () => {
				if (outcome === undefined) finish("stopped");
			},
			/** The rollback failed: calls `then` with the session's outcome, once. */
			follow: (then: (outcome: RollbackOutcome) => void) => {
				settled = then;
				following = true;
				if (outcome !== undefined) {
					then(outcome);
					return;
				}
				if (!stillWanted()) finish("stopped");
				else if (deps.released()) {
					if (launchBarred()) spend();
					finish("released");
				} else if (replaced(generation)) finish("replaced");
			},
			/**
			 * The engine's own answer after a local verdict: a change it took or
			 * undid left the stream running. Its failed rollback leaves the wait
			 * on Idle as it is.
			 */
			answered: (phase: "applied" | "reverted" | "rollback_failed") => {
				if (outcome !== undefined || phase === "rollback_failed") return;
				if (deps.released()) return;
				finish(replaced(generation) ? "replaced" : "live");
			},
			/** No Start follows any more: a later Idle spends. */
			bar: () => {
				barred = true;
			},
			spend,
		};
	};
	type SessionWatch = ReturnType<typeof watchSession>;

	/**
	 * True once the session a failed rollback reported commits Idle within
	 * the time a Start may wait for it. A local deadline or a lost reply reads
	 * as a failed rollback too, while the stream may still run: only the
	 * release confirms that it ended. Past the wait, no Start, and the same
	 * watch spends the restoration once the release comes, however late.
	 */
	const awaitRelease = (
		generation: number,
		watch: SessionWatch,
	): Promise<boolean> =>
		new Promise((resolve) => {
			let waiting = true;
			const timer = deps.setTimer(() => {
				if (!waiting) return;
				waiting = false;
				watch.bar();
				deps.log("release not confirmed", { generation });
				resolve(false);
			}, RELEASE_WAIT_MS);
			watch.follow((outcome) => {
				if (!waiting) return;
				waiting = false;
				deps.clearTimer(timer);
				resolve(outcome === "released");
			});
		});

	/** The stream a failed rollback ended: wait for its release, then start it. */
	const startEnded = async (
		generation: number,
		stillWanted: () => boolean,
		unchanged: () => boolean,
		watch: SessionWatch,
	) => {
		// A Start this refresh declines, that is cancelled or that fails once
		// the launch changed spends the ended stream's marker, so no later heal
		// brings back a stream the launch check kept off.
		const spendRestoration = watch.spend;
		// No Start without the release; the restoration follows the outcome.
		if (!(await awaitRelease(generation, watch))) return;
		// The Start and the window ask both, up to the launch itself.
		const launchWanted = () => stillWanted() && unchanged();
		let started = "cancelled";
		for (let attempt = 0; attempt <= BUSY_RETRIES; attempt++) {
			if (!stillWanted()) return;
			if (!unchanged()) {
				deps.log("launch changed since the refresh", { generation });
				spendRestoration();
				return;
			}
			started = await deps.startAgain(launchWanted);
			if (started !== "busy") break;
			if (attempt < BUSY_RETRIES) await sleep(SETTLE_MS);
		}
		deps.log("started again", { generation, result: started });
		if (started === "cancelled") spendRestoration();
		if (started === "started" || started === "cancelled" || started === "busy")
			return;
		if (launchWanted()) await deps.reconnect(launchWanted);
		else spendRestoration();
	};

	const run = async (generation: number, pipeline: string) => {
		running = true;
		const stillWanted = deps.captureStopIntent();
		const loss = losses;
		// Read before the refresh: a failed rollback leaves no stream to compare.
		const relaunchable = deps.savedIsRunning();
		const intent = deps.relaunchIntent();
		const unchanged = () => deps.relaunchIntent() === intent;
		// The marker of the stream this refresh may end: spent once a failed
		// rollback's release confirms it ended and nothing here starts it again.
		const spendRestoration = deps.holdRestoration();
		const launchBarred = () => !relaunchable || !unchanged();
		const startedAt = deps.now();
		let watch: SessionWatch | undefined;
		/** The floor runs from a change the engine took; a busy one leaves it. */
		const dispatch = async () => {
			const before = lastRefreshAt;
			lastRefreshAt = deps.now();
			// Watching before the change goes out: the session may commit Idle
			// while its verdict is still on the way.
			const current = watchSession(
				generation,
				stillWanted,
				launchBarred,
				spendRestoration,
			);
			watch = current;
			const answer = await deps.refresh(pipeline, {
				// Before the session commits anything for it.
				onVerdict: ({ result }) => {
					if (result !== "rollback_failed") current.end();
				},
				onLateAnswer: (phase) => current.answered(phase),
			});
			if (answer === "busy") lastRefreshAt = before;
			if (answer !== "rollback_failed") watch.end();
			return answer;
		};
		let end = deps.begin();
		try {
			let result = await dispatch();
			for (let retry = 0; result === "busy" && retry < BUSY_RETRIES; retry++) {
				// Another change holds the engine: its banner, not ours.
				end();
				end = () => {
					// Lowered already; raised again before the next try.
				};
				await sleep(SETTLE_MS);
				const why = !stillWanted()
					? "stopped"
					: !deps.isStreaming() || deps.generation() !== generation
						? "stream changed"
						: losses !== loss
							? "source lost"
							: deps.target() !== pipeline
								? "pipeline or audio changed"
								: audioFlowing()
									? "audio flowing"
									: undefined;
				if (why !== undefined) {
					deps.log("not asked again", { generation, why });
					return;
				}
				end = deps.begin();
				result = await dispatch();
			}
			deps.log("refreshed", {
				generation,
				pipeline,
				result,
				ms: Math.round(deps.now() - startedAt),
			});
			if (result === "applied" || result === "busy") return;
			if (result === "rollback_failed" && watch !== undefined) {
				if (!stillWanted()) {
					watch.end();
					return;
				}
				// A local deadline or a lost reply reads as a failed rollback too,
				// and the stream may still run: the watch tells which.
				if (!relaunchable) {
					deps.log("saved settings differ from the stream that ran", {
						generation,
					});
					watch.follow(() => {
						// The watch spends the restoration at Idle; nothing starts.
					});
					return;
				}
				await startEnded(generation, stillWanted, unchanged, watch);
				return;
			}
			// Refused or reverted: the stream runs as it was, still silent.
			if (!deps.isStreaming() || deps.generation() !== generation) return;
			if (!relaunchable || !deps.savedIsRunning()) {
				deps.log("saved settings differ from the running stream", {
					generation,
				});
				return;
			}
			if (!unchanged()) {
				deps.log("launch changed since the refresh", { generation });
				return;
			}
			deps.log("restart", {
				generation,
				result: deps.restart(generation, unchanged),
			});
		} catch (error) {
			watch?.end();
			deps.log("refresh failed", { generation, error: String(error) });
		} finally {
			end();
			running = false;
			// A return seen while this one ran.
			if (armed !== undefined) schedule(dueIn());
		}
	};

	function fire(): void {
		const generation = deps.isStreaming() ? deps.generation() : undefined;
		if (generation === undefined || generation !== armed) {
			disarm();
			return;
		}
		// Kept for after the running refresh.
		if (running) return;
		const wait = dueIn();
		if (wait > 0) {
			schedule(wait);
			return;
		}
		const pipeline = deps.target();
		if (pipeline === undefined) {
			deps.log("skipped", {
				generation,
				why: "audio not from the HDMI card, or silenced",
			});
			disarm();
			return;
		}
		if (audioFlowing()) {
			deps.log("skipped", { generation, why: "audio flowing" });
			disarm();
			return;
		}
		if (counted !== generation) {
			counted = generation;
			count = 0;
		}
		if (count >= SESSION_REFRESH_CAP) {
			if (capped !== generation)
				deps.log("skipped", { generation, why: "session cap reached" });
			capped = generation;
			disarm();
			return;
		}
		disarm();
		count++;
		void run(generation, pipeline);
	}

	return {
		/** A capture error from the engine, with its cause when it names one. */
		captureError(cause: string | undefined): void {
			const generation = deps.isStreaming() ? deps.generation() : undefined;
			if (generation === undefined || cause === CAUSE_LOSS) {
				losses++;
				disarm();
				return;
			}
			if (cause === CAUSE_RETURN) {
				if (armed !== generation) deps.log("source returned", { generation });
				armed = generation;
			}
			if (armed !== generation) return;
			// Wait out the return: each capture event of it moves the refresh on.
			lastEventAt = deps.now();
			if (!running) schedule(dueIn());
		},
		/** A program audio level; `undefined` for an unavailable frame. */
		audioLevel(rmsDb: number | undefined): void {
			levels.push({ at: deps.now(), db: rmsDb });
			pruneLevels();
		},
	};
}

export type CaptureReturnRefresh = ReturnType<
	typeof createCaptureReturnRefresh
>;

let instance: CaptureReturnRefresh | undefined;
let starting: Promise<CaptureReturnRefresh | undefined> | undefined;

/** The loudest channel of a program level frame. */
function loudest(rmsDb: readonly number[] | undefined): number | undefined {
	if (rmsDb === undefined || rmsDb.length === 0) return undefined;
	return Math.max(...rmsDb);
}

/** For the engine's capture errors. Never throws. */
export function noteCaptureErrorForRefresh(cause: string | undefined): void {
	if (instance !== undefined) {
		instance.captureError(cause);
		return;
	}
	void startCaptureReturnRefresh().then((built) => built?.captureError(cause));
}

/** For the program level feed: a streaming-owned frame. Never throws. */
export function noteProgramAudioLevel(
	rmsDb: readonly number[] | undefined,
	unavailable: boolean,
): void {
	instance?.audioLevel(unavailable ? undefined : loudest(rmsDb));
}

/** The audio a running stream carries, as its launch recorded it and live changes moved it. */
export type RunningAudio = {
	readonly asrc?: string | undefined;
	readonly audio_inputs?: readonly { readonly id: string }[] | null | undefined;
	readonly audio_silenced?: boolean | undefined;
};

/**
 * Does the HDMI card's audio go on air? Not for a launch that picked No audio,
 * which keeps the saved mix but sends none of it, and not once silenced live.
 * A mix counts its legs; an embedded-audio input does not use the single pick.
 */
export function hdmiAudioOnAir(
	running: RunningAudio | undefined,
	{
		embedded,
		resolvedAuto,
		isHdmi,
		auto,
		none,
	}: {
		readonly embedded: boolean;
		readonly resolvedAuto: string | undefined;
		readonly isHdmi: (key: string | undefined) => boolean;
		readonly auto: string;
		readonly none: string;
	},
): boolean {
	if (running === undefined || running.audio_silenced === true) return false;
	if (running.asrc === none) return false;
	if (running.audio_inputs?.some(({ id }) => isHdmi(id)) === true) return true;
	if (embedded) return false;
	return isHdmi(running.asrc === auto ? resolvedAuto : running.asrc);
}

/** The saved settings that decide which audio a Start sends. */
const RELAUNCH_AUDIO_KEYS = [
	"asrc",
	"audio_inputs",
	"acodec",
	"audio_backend",
] as const;

const audioValue = (value: unknown) =>
	JSON.stringify(
		value === undefined || (Array.isArray(value) && value.length === 0)
			? null
			: value,
	);

/**
 * Would a Start from the saved settings send the audio that runs? Never for a
 * stream silenced live, nor one with nothing recorded to compare.
 */
export function savedAudioIsRunning(
	running: (RunningAudio & Readonly<Record<string, unknown>>) | undefined,
	saved: Readonly<Record<string, unknown>>,
): boolean {
	if (running === undefined || running.audio_silenced === true) return false;
	return RELAUNCH_AUDIO_KEYS.every(
		(key) => audioValue(running[key]) === audioValue(saved[key]),
	);
}

async function build(): Promise<CaptureReturnRefresh | undefined> {
	const [
		{ logger },
		{ shouldUseMocks },
		{ getIsStreaming },
		{ currentSessionGeneration },
		{
			ARMED_STREAM_FIELDS,
			holdArmedStreamMarker,
			pinnedLaunchedAudio,
			pinnedLaunchedCapture,
			readArmedStreamMarker,
		},
		{ getResolvedAsrc },
		{ isHdmiAudioCardKey },
		{ getAudioDevices, NO_AUDIO_ID },
		{ changeStreamSessionConfig, getStreamSessionSnapshot, streamLiveness },
		{ onStreamLifecycleState },
		{ savedSettingsMatchActiveStream },
		{ autoRestart, connectionRestartDeps, restartStart },
		{ captureOperatorStopIntent, onOperatorStopIntent },
		{ beginConnectionRestart },
		{ reconnectAfterRestartFailure },
		{ isEmbeddedAudioPipeline },
		{ getConfig },
		{ AUDIO_SOURCE_AUTO },
	] = await Promise.all([
		import("../../helpers/logger.ts"),
		import("../../mocks/mock-service.ts"),
		import("./streaming.ts"),
		import("./streamloop/session.ts"),
		import("./armed-stream-marker.ts"),
		import("./auto-audio.ts"),
		import("./hdmi-audio-reprobe.ts"),
		import("./audio.ts"),
		import("./stream-session-orchestrator.ts"),
		import("./stream-lifecycle-status.ts"),
		import("./network-input-recovery.ts"),
		import("./connection-restart.ts"),
		import("./operator-stop-intent.ts"),
		import("./connection-restarting.ts"),
		import("./stream-reconnect-wiring.ts"),
		import("./embedded-audio.ts"),
		import("../config.ts"),
		import("@ceraui/rpc/schemas"),
	]);
	if (shouldUseMocks()) return undefined;
	const log = (event: string, meta: Record<string, unknown>) =>
		logger.info("capture return refresh", { event, ...meta });
	const restartDeps = await connectionRestartDeps("link-recovery");
	return createCaptureReturnRefresh({
		now: () => performance.now(),
		setTimer: (callback, ms) => {
			const timer = setTimeout(callback, ms);
			timer.unref?.();
			return timer;
		},
		clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
		isStreaming: getIsStreaming,
		generation: currentSessionGeneration,
		target: () => {
			const pipeline = pinnedLaunchedCapture()?.pipeline;
			if (pipeline === undefined) return undefined;
			const devices = getAudioDevices();
			return hdmiAudioOnAir(pinnedLaunchedAudio(), {
				embedded: isEmbeddedAudioPipeline(pipeline),
				resolvedAuto: getResolvedAsrc() ?? undefined,
				isHdmi: (key) => isHdmiAudioCardKey(key, devices),
				auto: AUDIO_SOURCE_AUTO,
				none: NO_AUDIO_ID,
			})
				? pipeline
				: undefined;
		},
		refresh: async (pipeline, observe) =>
			(await changeStreamSessionConfig({ pipeline }, undefined, observe))
				.result,
		savedIsRunning: () =>
			savedSettingsMatchActiveStream() &&
			savedAudioIsRunning(
				pinnedLaunchedAudio()?.audio_silenced === true
					? { audio_silenced: true }
					: (readArmedStreamMarker()?.config ?? pinnedLaunchedAudio()),
				getConfig(),
			),
		relaunchIntent: () => {
			const saved: Record<string, unknown> = getConfig();
			return JSON.stringify({
				saved: ARMED_STREAM_FIELDS.map((key) => saved[key] ?? null),
				silenced:
					pinnedLaunchedAudio()?.audio_silenced === true ||
					readArmedStreamMarker()?.config.audio_silenced === true,
			});
		},
		restart: (generation, launchCurrent) => {
			const asked = autoRestart.request(generation, restartDeps, {
				inputReturned: true,
				launchCurrent,
			});
			void asked.done;
			return asked.result;
		},
		captureStopIntent: captureOperatorStopIntent,
		sessionLive: () => getStreamSessionSnapshot().state === "streaming",
		released: () =>
			!getIsStreaming() &&
			getStreamSessionSnapshot().state === "idle" &&
			streamLiveness() === "idle",
		onSessionTransition: onStreamLifecycleState,
		onOperatorStop: onOperatorStopIntent,
		startAgain: async (stillWanted) =>
			(await restartStart(stillWanted, "link-recovery", stillWanted)).result,
		reconnect: (stillWanted) =>
			reconnectAfterRestartFailure(
				{ totalLoss: false, inputReturned: true, launchCurrent: stillWanted },
				stillWanted,
			),
		holdRestoration: () => holdArmedStreamMarker(),
		begin: () => beginConnectionRestart(),
		log,
	});
}

/** Builds the production instance once. Never on a mocked host. */
export function startCaptureReturnRefresh(): Promise<
	CaptureReturnRefresh | undefined
> {
	starting ??= build()
		.then((built) => {
			instance = built;
			return built;
		})
		.catch(() => undefined);
	return starting;
}

/** Tests only. */
export function resetCaptureReturnRefreshForTest(): void {
	instance = undefined;
	starting = undefined;
}
