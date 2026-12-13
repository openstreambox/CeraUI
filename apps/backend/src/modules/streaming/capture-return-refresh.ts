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

  ONLY WHERE IT HELPS. The stream's audio must come from the HDMI card (the
  launched pick, or what Auto resolved to). When the program level shows
  audio flowing (enough real frames, none of them silent) nothing happens, so
  an engine that keeps its audio across a return is left alone while its
  level meter reports. Without level frames the refresh runs.

  BOUNDED. At most SESSION_REFRESH_CAP refreshes per stream session, and at
  least REFRESH_FLOOR_MS between two of them; a return during the floor waits
  for it. One refresh runs at a time.

  WHEN THE REFRESH FAILS. A refused or reverted change leaves the stream as it
  was, still silent: one supervised connection restart (Stop, then Start),
  when the saved settings would launch the stream that runs. A change whose
  rollback failed ended the stream: a supervised Start from the saved
  settings, then the reconnect window.

  THE PAGE. The refresh raises the connection-restarting flag: while live the
  page keeps showing the stream as live, and an operator Stop during the
  refresh still reaches the device.
*/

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
/** How often a refresh the engine was too busy for is asked again. */
export const BUSY_RETRIES = 3;

/** The capture causes the engine names; others pass through. */
const CAUSE_RETURN = "source-changed";
const CAUSE_LOSS = "no_signal";

export type RefreshResult =
	| "applied"
	| "busy"
	| "rejected"
	| "reverted"
	| "rollback_failed";

export type CaptureReturnRefreshDeps = {
	/** Monotonic ms. */
	readonly now: () => number;
	readonly setTimer: (callback: () => void, ms: number) => unknown;
	readonly clearTimer: (timer: unknown) => void;
	readonly isStreaming: () => boolean;
	readonly generation: () => number | undefined;
	/**
	 * The pipeline to re-send: the running stream's, when its audio comes from
	 * the HDMI card; `undefined` otherwise.
	 */
	readonly target: () => string | undefined;
	/** Re-sends the pipeline as a live change. */
	readonly refresh: (pipeline: string) => Promise<RefreshResult>;
	/** Would a Start from the saved settings launch the stream that runs? */
	readonly savedIsRunning: () => boolean;
	/** One supervised Stop and Start of this session. */
	readonly restart: (
		generation: number,
	) => "restarting" | "held" | "not_current";
	/** The operator's Stop intent as it is now: false once they stopped. */
	readonly captureStopIntent: () => () => boolean;
	/** The refresh ended the stream: start it again. Never rejects. */
	readonly startAgain: (stillWanted: () => boolean) => Promise<string>;
	/** Raises the connection-restarting flag; returns its end. */
	readonly begin: () => () => void;
	readonly log: (event: string, meta: Record<string, unknown>) => void;
};

export function createCaptureReturnRefresh(deps: CaptureReturnRefreshDeps) {
	/** The session a return was seen for, until it is acted on or lost. */
	let armed: number | undefined;
	let timer: unknown;
	let running = false;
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
		timer = deps.setTimer(() => {
			timer = undefined;
			fire();
		}, ms);
	};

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

	const run = async (generation: number, pipeline: string) => {
		running = true;
		const end = deps.begin();
		const stillWanted = deps.captureStopIntent();
		const startedAt = deps.now();
		try {
			let result = await deps.refresh(pipeline);
			for (let retry = 0; result === "busy" && retry < BUSY_RETRIES; retry++) {
				await new Promise<void>((resolve) => {
					deps.setTimer(resolve, SETTLE_MS);
				});
				if (!stillWanted() || deps.generation() !== generation) return;
				result = await deps.refresh(pipeline);
			}
			deps.log("refreshed", {
				generation,
				pipeline,
				result,
				ms: Math.round(deps.now() - startedAt),
			});
			if (result === "applied" || result === "busy") return;
			if (result === "rollback_failed") {
				if (!stillWanted()) return;
				const started = await deps.startAgain(stillWanted);
				deps.log("started again", { generation, result: started });
				return;
			}
			// Refused or reverted: the stream runs as it was, still silent.
			if (!deps.isStreaming() || deps.generation() !== generation) return;
			if (!deps.savedIsRunning()) {
				deps.log("saved settings differ from the running stream", {
					generation,
				});
				return;
			}
			deps.log("restart", { generation, result: deps.restart(generation) });
		} catch (error) {
			deps.log("refresh failed", { generation, error: String(error) });
		} finally {
			end();
			running = false;
		}
	};

	function fire(): void {
		const generation = deps.isStreaming() ? deps.generation() : undefined;
		if (generation === undefined || generation !== armed || running) {
			disarm();
			return;
		}
		const pipeline = deps.target();
		if (pipeline === undefined) {
			deps.log("skipped", { generation, why: "audio not from the HDMI card" });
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
		const wait = lastRefreshAt + REFRESH_FLOOR_MS - deps.now();
		if (wait > 0) {
			schedule(wait);
			return;
		}
		disarm();
		count++;
		lastRefreshAt = deps.now();
		void run(generation, pipeline);
	}

	return {
		/** A capture error from the engine, with its cause when it names one. */
		captureError(cause: string | undefined): void {
			const generation = deps.isStreaming() ? deps.generation() : undefined;
			if (generation === undefined || cause === CAUSE_LOSS) {
				disarm();
				return;
			}
			if (cause === CAUSE_RETURN) {
				if (armed !== generation) deps.log("source returned", { generation });
				armed = generation;
			}
			if (armed !== generation) return;
			// Wait out the return: each capture event of it moves the refresh on.
			if (lastRefreshAt + REFRESH_FLOOR_MS <= deps.now() || timer === undefined)
				schedule(SETTLE_MS);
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

async function build(): Promise<CaptureReturnRefresh | undefined> {
	const [
		{ logger },
		{ shouldUseMocks },
		{ getIsStreaming },
		{ currentSessionGeneration },
		{ pinnedLaunchedAudio, pinnedLaunchedCapture },
		{ getResolvedAsrc },
		{ isHdmiAudioCardKey },
		{ getAudioDevices },
		{ changeStreamSessionConfig },
		{ savedSettingsMatchActiveStream },
		{ autoRestart, connectionRestartDeps, restartStart },
		{ captureOperatorStopIntent },
		{ beginConnectionRestart },
		{ reconnectAfterRestartFailure },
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
		import("./network-input-recovery.ts"),
		import("./connection-restart.ts"),
		import("./operator-stop-intent.ts"),
		import("./connection-restarting.ts"),
		import("./stream-reconnect-wiring.ts"),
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
			const picked = pinnedLaunchedAudio()?.asrc;
			const asrc =
				picked === AUDIO_SOURCE_AUTO
					? (getResolvedAsrc() ?? undefined)
					: picked;
			return pipeline !== undefined &&
				isHdmiAudioCardKey(asrc, getAudioDevices())
				? pipeline
				: undefined;
		},
		refresh: async (pipeline) =>
			(await changeStreamSessionConfig({ pipeline })).result,
		savedIsRunning: savedSettingsMatchActiveStream,
		restart: (generation) => {
			const asked = autoRestart.request(generation, restartDeps, {
				inputReturned: true,
			});
			void asked.done;
			return asked.result;
		},
		captureStopIntent: captureOperatorStopIntent,
		startAgain: async (stillWanted) => {
			const started = await restartStart(stillWanted, "link-recovery");
			if (started.result !== "started" && stillWanted())
				await reconnectAfterRestartFailure(
					{ totalLoss: false, inputReturned: true },
					stillWanted,
				);
			return started.result;
		},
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
