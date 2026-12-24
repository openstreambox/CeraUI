/*
  A STREAM WHOSE CAMERA LEFT THE NETWORK INPUT, AND CAME BACK.

  A camera or encoder publishing RTMP or SRT to the box can drop off (Wi-Fi,
  battery, a restart) and come back. The engine reads both on the gateway's SRT
  side (camera-feed-read.ts). While the input is empty its reader asks for the
  stream again about five times a second, so it finds a camera that is back
  sooner than a new session would. It cannot wait for ever: a stalled pipeline
  no longer answers the service watchdog, which ends it a minute and a half
  later. This module watches the gateway for the publisher
  (ingest-publisher.ts) and does four things:

  - THE CAMERA IS AWAY, as soon as the log says so: only said, on the page, in
    the standing notice and so to a remote (health.ts). Nothing is stopped.

  - THE CAMERA IS GONE. The stream runs, the leg on air is the network input,
    its frames have stood still for GONE_CONFIRM_MS and the gateway's log says
    nothing publishes: the stream is stopped into the reconnect window
    (stream-reconnect.ts), which waits for the camera instead of the engine.
    Until then the engine waits, and the receiver keeps its connection.
  - THE CAMERA IS ALREADY BACK under a stalled stream (a short drop): one
    supervised connection restart (Stop, then Start) for that return, when the
    frames still stand still RETURN_GRACE_MS after it.
  - THE WINDOW WAITS and the camera comes back: an attempt now, or, after a
    window that ran out for the empty input, a new automatic window.

  ONLY THE LEG ON AIR. A running stream is judged by what it was launched
  with, not by the saved pick, and only while the engine says its network leg
  is on air: never a capture input, the test pattern, or a status that does not
  say. A waiting window is judged by what its next attempt would start.

  SAVED SETTINGS CHANGED WHILE THE STREAM RAN. The stop and the restart bring
  the stream back with a Start from the saved settings. When those would launch
  another stream than the one on air (another input, format or receiver saved
  for the next start), neither happens and the stream is left to the engine.

  THE AUTOMATIC WINDOW SWITCHED OFF: no stop, no restart and no reopening on
  its own. The watch still reads, so the end state can name the empty input.

  A RETURN is a publisher session the stream was not already reading: one
  that began after the frames last advanced (less READ_PROOF_MS, the time the
  frame verdict can lag). A publisher that was there all along is not one, so
  a stream stalled for another reason is left to the watchdog, and a window
  that runs for the links keeps its own pace.

  UNKNOWN IS NOT GONE. When the gateway's log may have lost lines, the watch
  has no answer and nothing here acts on one; the window falls back to its
  slow probe.

  BOUNDED. One action per publisher session, named by the time of its first
  log line; restarts at least RESTART_FLOOR_MS apart; one stop per stream
  session. A Stop ends the window, so nothing starts after one.

  CLOCKS. Every instant kept here is monotonic. A log line's wall-clock time
  is placed on that clock once, when the session is first seen, so a clock
  step later cannot make an old publisher look new or a new one old.

  CHEAP. Each tick reads a few cached values. The gateway's journal is read
  only while a stream has its network leg on air, LINGER_MS after one that
  stalled, and while a window retries or waits for the camera.
*/

import { getConfig } from "../config.ts";
import type {
	IngestPublisher,
	IngestPublisherWatch,
} from "../network/ingest-publisher.ts";
import {
	type ArmedStreamConfig,
	pinnedLaunchedAudio,
	pinnedLaunchedCapture,
	readArmedStreamMarker,
} from "./armed-stream-marker.ts";
import type {
	InputReturnResult,
	NetworkInputKind,
} from "./stream-reconnect.ts";
import { getStreamReconnectStatus } from "./stream-reconnect-wiring.ts";

/**
 * How long the frames must have stood still before the stream is stopped for
 * an empty input. A camera that is back before that is read at the engine's
 * next dial; a stop and a new session cost the picture seconds more. It has to
 * stay well below the engine's 90 s service watchdog.
 */
export const GONE_CONFIRM_MS = 20_000;
/** How long the frames must have stood still before a restart. */
export const STALL_CONFIRM_MS = 3_000;
/**
 * How long a returning publisher has, before a restart, to be read anyway.
 * The engine's reader connects again by itself. It can miss the first keyframe
 * and wait for the next, and the engine status that shows the frames advancing
 * comes every 2 s: a shorter grace restarts a stream whose picture is about to
 * be back. The restart is for a reader that does not come back, such as the
 * engine's RTMP reader behind a gateway that does not serve SRT.
 */
export const RETURN_GRACE_MS = 10_000;
/** A stream still advancing this long into a publisher session reads it. */
export const READ_PROOF_MS = 10_000;
/**
 * For how long after the camera left frames that still count as advancing say
 * nothing: the engine reports them every 2 s and two reports make a verdict.
 */
export const AWAY_SETTLE_MS = 5_000;
/** The least time between two restarts for a returning publisher. */
export const RESTART_FLOOR_MS = 30_000;
/**
 * How long the watch keeps reading after a stalled stream, so the window that
 * opens once the engine has ended knows whether the input is empty.
 */
export const LINGER_MS = 60_000;
export const TICK_MS = 1_000;

/**
 * The saved settings that decide which stream a Start launches: what it reads
 * and where it sends. The bitrate is not one of them, it changes live.
 */
const RELAUNCH_KEYS = [
	"pipeline",
	"source",
	"source_stable_id",
	"selected_video_input",
	"input_mode",
	"resolution",
	"framerate",
	"video_codec",
	"video_passthrough",
	"relay_server",
	"relay_account",
	"relay_streamid_override",
	"relay_protocol",
	"srtla_addr",
	"srtla_port",
	"srt_streamid",
	"selected_ingest_endpoint",
	"srt_latency",
] as const satisfies readonly (keyof ArmedStreamConfig)[];

/**
 * Would a Start from the saved settings launch the stream that runs? `running`
 * is what the stream's launch recorded; with nothing recorded there is nothing
 * to differ from.
 */
export function savedLaunchesRunning(
	running: ArmedStreamConfig | undefined,
	saved: Readonly<Record<string, unknown>>,
): boolean {
	if (running === undefined) return true;
	return RELAUNCH_KEYS.every(
		(key) =>
			JSON.stringify(running[key] ?? null) ===
			JSON.stringify(saved[key] ?? null),
	);
}

/** Called for a stream the engine reports running. */
export function savedSettingsMatchActiveStream(): boolean {
	// Before a reconnecting Start commits, the marker still describes the
	// window's next retry. A save after dispatch can change that intent.
	const request =
		getStreamReconnectStatus()?.state === "reconnecting"
			? pinnedLaunchedAudio()
			: undefined;
	return savedLaunchesRunning(
		request ?? readArmedStreamMarker()?.config,
		getConfig(),
	);
}

/** What the reconnect window asks: is the input it waits on empty? */
export type PublisherAway = "empty" | "unsure";

export type NetworkInputRecoveryDeps = {
	/** Monotonic ms. */
	readonly now: () => number;
	/** Wall-clock ms, the clock of the gateway's log lines. */
	readonly wall: () => number;
	/** The network input the running stream was launched with, if it was. */
	readonly runningInput: () => NetworkInputKind | undefined;
	/** The kind of the leg the engine says is on air; `undefined` when it does not say. */
	readonly onAirLeg: () => string | undefined;
	readonly isStreaming: () => boolean;
	readonly generation: () => number | undefined;
	/** `null` when unknown or idle. */
	readonly framesAdvancing: () => boolean | null;
	/** Is the automatic reconnect window switched on? */
	readonly automatic: () => boolean;
	/** Would a Start from the saved settings launch the stream that runs? */
	readonly savedIsRunning: () => boolean;
	/** The network input an open reconnect window retries or waits for. */
	readonly windowInput: () => NetworkInputKind | undefined;
	readonly watch: Pick<IngestPublisherWatch, "poll" | "publisher" | "forget">;
	/** Requests the restart; `restarting` when it runs. */
	readonly restart: (
		generation: number,
	) => "restarting" | "held" | "not_current";
	/** Requests the stop into the reconnect window; `restarting` when it runs. */
	readonly stop: (generation: number) => "restarting" | "held" | "not_current";
	readonly inputReturned: () => InputReturnResult;
	/** The camera of the running stream went away, or is read again. */
	readonly cameraAway: (away: boolean) => void;
	/** The answer the window shows changed: publish it again. */
	readonly windowChanged: () => void;
	readonly log: (event: string, meta: Record<string, unknown>) => void;
};

type Seen = {
	readonly streaming: boolean;
	readonly generation: number | undefined;
	/** The input to judge: the stalled stream's, or the window's. */
	readonly input: NetworkInputKind | undefined;
	/** The running stream's network leg is on air. */
	readonly onAir: boolean;
	readonly stalled: boolean;
	readonly window: boolean;
};

export function createNetworkInputRecovery(deps: NetworkInputRecoveryDeps) {
	let generation: number | undefined;
	let generationSince = 0;
	let stalledSince: number | undefined;
	/** When this module first saw the stream down. */
	let downSince: number | undefined;
	/** When a network-input stream's frames last advanced. */
	let healthyAt: number | undefined;
	let lingerUntil = Number.NEGATIVE_INFINITY;
	let lingerInput: NetworkInputKind | undefined;
	/**
	 * What the gateway's log is read for: to tell the operator about a stream
	 * whose frames advance, or to act on one that stalled and on a window.
	 */
	let watching: "tell" | "act" | undefined;
	/** The publisher session already acted on, by the time it started. */
	let acted: number | undefined;
	/** The session last seen, with its start on the monotonic clock. */
	let session: { since: number; at: number } | undefined;
	let lastRestartAt = Number.NEGATIVE_INFINITY;
	/** The stream session already stopped for its empty input. */
	let stopped: number | undefined;
	/** The stream session left alone because the saved settings changed. */
	let leftAlone: number | undefined;
	let shown: string | undefined;
	let ticking = false;
	/** When the running stream's camera was first seen gone, and back again. */
	let goneAt: number | undefined;
	let backAt: number | undefined;
	let away = false;

	/**
	 * A stall is judged by what the log's tail says, never by an answer kept
	 * from the healthy stream before it: a line lost in between would leave a
	 * camera that left on record as publishing.
	 */
	const watchFor = (next: typeof watching) => {
		if (next === watching) return;
		if (watching !== undefined) {
			session = undefined;
			deps.watch.forget();
		}
		watching = next;
	};

	const sayAway = (next: boolean) => {
		if (!next) goneAt = backAt = undefined;
		if (next === away) return;
		away = next;
		deps.cameraAway(next);
	};

	/**
	 * Is the camera away, as far as the operator is told? From the moment the
	 * log is sure it left until the frames advance again, so one short drop is
	 * one message. Frames that go on advancing without a publisher prove the
	 * log wrong, and a camera that is back but not read is another fault.
	 */
	const judgeAway = (publisher: IngestPublisher) => {
		const now = deps.now();
		if (publisher.present === false) {
			// Gone again after a return: a new absence.
			if (backAt !== undefined) goneAt = backAt = undefined;
			goneAt ??= now;
		} else if (publisher.present === true && goneAt !== undefined)
			backAt ??= now;
		else return sayAway(false);
		const settling = now - goneAt < AWAY_SETTLE_MS;
		if (deps.framesAdvancing() === true && !settling) {
			// Kept while the log still says gone, so this is not said again.
			if (away) {
				away = false;
				deps.cameraAway(false);
			}
			if (backAt !== undefined) goneAt = backAt = undefined;
			return;
		}
		if (backAt !== undefined && now - backAt >= RETURN_GRACE_MS)
			return sayAway(false);
		sayAway(true);
	};

	/** Reads the stream's state now and keeps this module's instants. */
	const observe = (): Seen => {
		const now = deps.now();
		const streaming = deps.isStreaming();
		const gen = streaming ? deps.generation() : undefined;
		if (gen !== generation) {
			generation = gen;
			stalledSince = undefined;
			sayAway(false);
			if (gen !== undefined) {
				generationSince = now;
				healthyAt = undefined;
			}
		}
		if (streaming) downSince = undefined;
		else downSince ??= now;
		const running = streaming ? deps.runningInput() : undefined;
		const frames = running !== undefined ? deps.framesAdvancing() : null;
		if (frames === true) healthyAt = now;
		// Only the leg the engine says is on air; a status that does not say
		// which is not judged.
		const onAir = running !== undefined && deps.onAirLeg() === "network";
		const stalled = frames === false && onAir;
		if (stalled) {
			stalledSince ??= now;
			lingerUntil = now + LINGER_MS;
			lingerInput = running;
		} else stalledSince = undefined;
		const windowInput = streaming ? undefined : deps.windowInput();
		const input = stalled
			? running
			: (windowInput ??
				(!streaming && now < lingerUntil ? lingerInput : undefined));
		return {
			streaming,
			generation: gen,
			input,
			onAir,
			stalled,
			window: windowInput !== undefined,
		};
	};

	/** The publisher session's start on the monotonic clock. */
	const sessionAt = (since: number): number => {
		if (session?.since !== since)
			session = {
				since,
				at: deps.now() - Math.max(0, deps.wall() - since),
			};
		return session.at;
	};

	/** Was this session not yet read by a stream whose frames advanced? */
	const isReturn = (at: number, streaming: boolean): boolean => {
		if (healthyAt !== undefined) return at > healthyAt - READ_PROOF_MS;
		// No frames since this module watched: the publisher a session started
		// with, or one from before the stream went down, is not a return.
		return at >= (streaming ? generationSince : (downSince ?? 0));
	};

	/**
	 * Both the stop and the restart bring the stream back with a Start from the
	 * saved settings. When those were changed while it ran, that Start would
	 * launch another stream than the one on air, so this one is left alone.
	 */
	const relaunchable = (input: NetworkInputKind, gen: number): boolean => {
		if (deps.savedIsRunning()) return true;
		if (leftAlone !== gen) {
			leftAlone = gen;
			deps.log("saved settings differ from the running stream", {
				input,
				generation: gen,
			});
		}
		return false;
	};

	const underStalledStream = (
		publisher: IngestPublisher,
		input: NetworkInputKind,
		gen: number,
	) => {
		const now = deps.now();
		if (stalledSince === undefined || !deps.automatic()) return;
		if (publisher.present === false) {
			if (stopped === gen || now - stalledSince < GONE_CONFIRM_MS) return;
			if (!relaunchable(input, gen)) return;
			const result = deps.stop(gen);
			deps.log("input empty under a stalled stream", {
				input,
				generation: gen,
				stalledMs: now - stalledSince,
				result,
			});
			// Held (another restart runs): the next tick asks again.
			if (result !== "held") stopped = gen;
			return;
		}
		const since = publisher.since;
		if (publisher.present !== true || since === undefined || since === acted)
			return;
		const at = sessionAt(since);
		if (!isReturn(at, true)) return;
		if (now - stalledSince < STALL_CONFIRM_MS) return;
		if (now - at < RETURN_GRACE_MS) return;
		if (now - lastRestartAt < RESTART_FLOOR_MS) return;
		if (!relaunchable(input, gen)) return;
		const result = deps.restart(gen);
		deps.log("publisher back under a stalled stream", {
			input,
			publisherSince: new Date(since).toISOString(),
			generation: gen,
			stalledMs: now - stalledSince,
			result,
		});
		if (result === "held") return;
		acted = since;
		if (result === "restarting") lastRestartAt = now;
	};

	const underWindow = (publisher: IngestPublisher, input: NetworkInputKind) => {
		const since = publisher.since;
		if (publisher.present !== true || since === undefined || since === acted)
			return;
		if (!isReturn(sessionAt(since), false)) return;
		acted = since;
		const result = deps.inputReturned();
		deps.log("publisher back while the stream is down", {
			input,
			publisherSince: new Date(since).toISOString(),
			result,
		});
	};

	const tick = async (): Promise<void> => {
		const before = observe();
		if (!before.onAir) sayAway(false);
		if (before.input === undefined) {
			shown = undefined;
			if (!before.onAir) return watchFor(undefined);
			watchFor("tell");
			await deps.watch.poll();
			// Only tells: a stall that began during the read is dated by the
			// next tick, as it is without this read.
			if (
				deps.isStreaming() &&
				deps.generation() === before.generation &&
				deps.runningInput() !== undefined &&
				deps.onAirLeg() === "network"
			)
				judgeAway(deps.watch.publisher());
			else sayAway(false);
			return;
		}
		watchFor("act");
		await deps.watch.poll();
		// The read takes time: judge the stream as it is now, not as it was.
		const seen = observe();
		const publisher = deps.watch.publisher();
		if (seen.onAir) judgeAway(publisher);
		else sayAway(false);
		if (seen.input === undefined) return;
		if (seen.window) {
			const answer = `${seen.input}:${publisher.present}:${publisher.lossy === true}`;
			if (shown !== answer) deps.windowChanged();
			shown = answer;
		} else shown = undefined;
		if (seen.stalled && seen.generation !== undefined)
			underStalledStream(publisher, seen.input, seen.generation);
		else if (seen.window) underWindow(publisher, seen.input);
	};

	return {
		/** One step; overlapping calls are skipped. Never rejects. */
		async tick(): Promise<void> {
			if (ticking) return;
			ticking = true;
			try {
				await tick();
			} catch (error) {
				deps.log("tick failed", { error: String(error) });
			} finally {
				ticking = false;
			}
		},
		/**
		 * For the reconnect window, while this module watches: `empty` when the
		 * gateway's log says nothing publishes, `unsure` when the log may have
		 * lost lines; `undefined` for a publisher there, or nothing known.
		 */
		publisherAway(): PublisherAway | undefined {
			if (watching !== "act") return undefined;
			const publisher = deps.watch.publisher();
			if (publisher.present === false) return "empty";
			return publisher.present === undefined && publisher.lossy === true
				? "unsure"
				: undefined;
		},
		/**
		 * While the answer above is `unsure`: did the last line the log did
		 * show say nothing publishes? For what an end state says, not for acting.
		 */
		publisherLikelyAway(): boolean {
			if (watching !== "act") return false;
			const publisher = deps.watch.publisher();
			return (
				publisher.present === undefined &&
				publisher.lossy === true &&
				publisher.last === false
			);
		},
		/**
		 * One read now, for a caller that cannot wait for the next tick: is the
		 * gateway's log sure that nothing publishes?
		 */
		async emptyNow(input: NetworkInputKind): Promise<boolean> {
			// Keep reading for the window this answer may open.
			watchFor("act");
			lingerUntil = deps.now() + LINGER_MS;
			lingerInput = input;
			await deps.watch.poll();
			return deps.watch.publisher().present === false;
		},
	};
}

export type NetworkInputRecovery = ReturnType<
	typeof createNetworkInputRecovery
>;

let instance: NetworkInputRecovery | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let networkInputOf: (
	pipeline: string | undefined,
) => NetworkInputKind | undefined = () => undefined;

/** For the reconnect window: is the network input it waits on empty? */
export function networkInputPublisherAway(): PublisherAway | undefined {
	return instance?.publisherAway();
}

/** For the window's end state: unsure, and the last line shown said empty. */
export function networkInputLikelyEmpty(): boolean {
	return instance?.publisherLikelyAway() ?? false;
}

/**
 * The network input a pipeline reads, where the gateway whose log the watch
 * reads serves it; `undefined` for any other pipeline, and before the watch
 * started.
 */
export function networkInputOfPipeline(
	pipeline: string | undefined,
): NetworkInputKind | undefined {
	return networkInputOf(pipeline);
}

/**
 * A Start just failed in the engine: the network input the saved pipeline
 * reads, when the gateway's log is sure nothing publishes to it.
 */
export async function emptyNetworkInputAfterStart(
	pipeline: string | undefined,
): Promise<NetworkInputKind | undefined> {
	const input = networkInputOf(pipeline);
	if (input === undefined || instance === undefined) return undefined;
	return (await instance.emptyNow(input)) ? input : undefined;
}

/**
 * Starts the production watch. Never on a mocked host. Idempotent.
 */
export async function startNetworkInputRecovery(): Promise<void> {
	if (timer !== undefined) return;
	const [
		{ logger },
		{ shouldUseMocks },
		{ createIngestPublisherWatch, readGatewayJournal },
		{ getNetworkIngestInfo },
		{ getIsStreaming },
		{ currentSessionGeneration },
		{ framesAdvancingNow, reportNetworkCameraAway },
		{ getActiveEncodeLiveness },
		{
			getStreamReconnectInput,
			noteInputReturnedForReconnect,
			republishStreamReconnect,
		},
		{ reconnectSettings },
		{ autoRestart, connectionRestartDeps },
	] = await Promise.all([
		import("../../helpers/logger.ts"),
		import("../../mocks/mock-service.ts"),
		import("../network/ingest-publisher.ts"),
		import("../network/network-ingest.ts"),
		import("./streaming.ts"),
		import("./streamloop/session.ts"),
		import("./health.ts"),
		import("./active-passthrough.ts"),
		import("./stream-reconnect-wiring.ts"),
		import("./stream-reconnect.ts"),
		import("./connection-restart.ts"),
	]);
	// Only a network-input pipeline makes a tick read anything, and those exist
	// only where the board offers the gateways.
	if (shouldUseMocks() || timer !== undefined) return;
	const log = (event: string, meta: Record<string, unknown>) =>
		logger.info("network input recovery", { event, ...meta });
	networkInputOf = (pipeline) => {
		if (pipeline === "rtmp") return "rtmp";
		// SRT reaches the gateway whose log this reads only on the one-gateway
		// layout; behind the older SRT relay that log never names a publisher.
		if (pipeline === "srt")
			return getNetworkIngestInfo().srt?.gateway === "mediamtx"
				? "srt"
				: undefined;
		return undefined;
	};
	const restartDeps = await connectionRestartDeps("link-recovery");
	const request =
		(options: { inputReturned: true } | { inputLost: true }) =>
		(gen: number) => {
			const asked = autoRestart.request(gen, restartDeps, options);
			void asked.done;
			return asked.result;
		};
	const recovery = createNetworkInputRecovery({
		now: () => performance.now(),
		wall: Date.now,
		runningInput: () => networkInputOf(pinnedLaunchedCapture()?.pipeline),
		onAirLeg: () => getActiveEncodeLiveness()?.onAirLeg,
		isStreaming: getIsStreaming,
		generation: currentSessionGeneration,
		framesAdvancing: framesAdvancingNow,
		automatic: () => reconnectSettings(getConfig()).enabled,
		savedIsRunning: savedSettingsMatchActiveStream,
		windowInput: getStreamReconnectInput,
		watch: createIngestPublisherWatch({
			read: (cursor) => readGatewayJournal(cursor),
			log,
		}),
		restart: request({ inputReturned: true }),
		stop: request({ inputLost: true }),
		inputReturned: noteInputReturnedForReconnect,
		cameraAway: reportNetworkCameraAway,
		windowChanged: republishStreamReconnect,
		log,
	});
	instance = recovery;
	timer = setInterval(() => {
		void recovery.tick();
	}, TICK_MS);
	timer.unref?.();
	log("watching", {});
}
