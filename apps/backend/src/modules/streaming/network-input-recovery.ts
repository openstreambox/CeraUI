/*
  BRINGING THE STREAM BACK WHEN THE CAMERA RETURNS TO THE NETWORK INPUT.

  A camera or encoder publishing RTMP or SRT to the box can drop off (Wi-Fi,
  battery, a restart) and come back. The engine does not read a returning
  publisher on its own: its pipeline stays stalled until the service watchdog
  ends it, a minute and a half later, and a camera away for longer than the
  reconnect window needs a manual Start. This module watches the gateway for
  the publisher (ingest-publisher.ts) and acts when it is back:

  - The stream runs, its source is the network input, its frames have not
    advanced for STALL_CONFIRM_MS, and the publisher session now on the gateway
    started during this stream session and has been there RETURN_GRACE_MS:
    one supervised connection restart (Stop, then Start) for that session.
  - The reconnect window runs and the publisher came after the stream went
    down: an attempt now (`inputReturned`).
  - The window ran out because nothing published to the input: a new
    automatic window, unless the automatic window is switched off.

  A publisher that was there all along is not a return: a window that runs for
  another reason (the links, the receiver) keeps its own pace.

  BOUNDED. At most one action per publisher session, which the time of its
  first log line names: a camera that keeps dropping off gets one restart per
  return, and a restart that does not bring the frames back leaves the watchdog
  and the window to do what they did before. A publisher the log shows but
  does not date is never acted on. A Stop ends the window, so nothing starts
  after one. A stream from any other source is never touched, and neither is
  one whose frames advance.

  CHEAP. Each tick reads a few cached values; the gateway's journal is read only
  while the network input's stream is stalled or the window is open, and the
  watch forgets its state when neither holds. Everything it does is logged.
*/

import type {
	IngestPublisher,
	IngestPublisherWatch,
} from "../network/ingest-publisher.ts";
import type {
	InputReturnResult,
	NetworkInputKind,
	StreamReconnectStatus,
} from "./stream-reconnect.ts";

/** How long the frames must have stood still before a restart. */
export const STALL_CONFIRM_MS = 3_000;
/** How long a returning publisher has, before a restart, to be read anyway. */
export const RETURN_GRACE_MS = 2_000;
export const TICK_MS = 1_000;

export type NetworkInputRecoveryDeps = {
	readonly now: () => number;
	/** The stream's source when it is a network input, else `undefined`. */
	readonly networkInput: () => NetworkInputKind | undefined;
	readonly isStreaming: () => boolean;
	readonly generation: () => number | undefined;
	/** `null` when unknown or idle. */
	readonly framesAdvancing: () => boolean | null;
	readonly windowStatus: () => StreamReconnectStatus | null;
	readonly watch: Pick<IngestPublisherWatch, "poll" | "publisher" | "forget">;
	/** Requests the restart; `restarting` when it runs. */
	readonly restart: (
		generation: number,
	) => "restarting" | "held" | "not_current";
	readonly inputReturned: () => InputReturnResult;
	readonly log: (event: string, meta: Record<string, unknown>) => void;
};

export function createNetworkInputRecovery(deps: NetworkInputRecoveryDeps) {
	let generation: number | undefined;
	let generationSince = 0;
	let stalledSince: number | undefined;
	/** When this module first saw the stream down. */
	let downSince: number | undefined;
	let watching = false;
	/** The publisher session already acted on, by the time it started. */
	let acted: number | undefined;
	let ticking = false;

	const stopWatching = () => {
		if (!watching) return;
		watching = false;
		deps.watch.forget();
	};

	const act = (
		since: number,
		input: NetworkInputKind,
		streaming: boolean,
		stalled: boolean,
	) => {
		const now = deps.now();
		if (streaming) {
			if (!stalled || stalledSince === undefined) return;
			if (now - stalledSince < STALL_CONFIRM_MS) return;
			// The publisher the session started with is not a return.
			if (since < generationSince) return;
			if (now - since < RETURN_GRACE_MS) return;
			const gen = generation;
			if (gen === undefined) return;
			const result = deps.restart(gen);
			deps.log("publisher back under a stalled stream", {
				input,
				publisherSince: new Date(since).toISOString(),
				generation: gen,
				stalledMs: now - stalledSince,
				result,
			});
			// Held (another restart runs): the next tick asks again.
			if (result !== "held") acted = since;
			return;
		}
		// A publisher from before the stream went down is not a return.
		if (downSince === undefined || since < downSince) return;
		acted = since;
		const result = deps.inputReturned();
		deps.log("publisher back while the stream is down", {
			input,
			publisherSince: new Date(since).toISOString(),
			result,
		});
	};

	const tick = async (): Promise<void> => {
		const now = deps.now();
		const streaming = deps.isStreaming();
		const gen = streaming ? deps.generation() : undefined;
		if (gen !== undefined && gen !== generation) {
			generation = gen;
			generationSince = now;
			stalledSince = undefined;
		}
		if (streaming) downSince = undefined;
		else downSince ??= now;
		const stalled = streaming && deps.framesAdvancing() === false;
		if (stalled) stalledSince ??= now;
		else stalledSince = undefined;

		const input = deps.networkInput();
		const window = deps.windowStatus();
		if (input === undefined || !(stalled || window !== null)) {
			stopWatching();
			return;
		}
		watching = true;
		await deps.watch.poll();
		const publisher: IngestPublisher = deps.watch.publisher();
		const since = publisher.since;
		if (publisher.present !== true || since === undefined || since === acted)
			return;
		act(since, input, streaming, stalled);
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
		 * The network input the stream reads, when the watch knows nothing
		 * publishes to it; for the reconnect window's end state.
		 */
		missingInput(): NetworkInputKind | undefined {
			const input = deps.networkInput();
			if (input === undefined) return undefined;
			return deps.watch.publisher().present === false ? input : undefined;
		},
	};
}

export type NetworkInputRecovery = ReturnType<
	typeof createNetworkInputRecovery
>;

let instance: NetworkInputRecovery | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

/** For the reconnect window: the empty network input, if the watch knows. */
export function missingNetworkInput(): NetworkInputKind | undefined {
	return instance?.missingInput();
}

/**
 * Starts the production watch. Never on a mocked host. Idempotent.
 */
export async function startNetworkInputRecovery(): Promise<void> {
	if (timer !== undefined) return;
	const [
		{ logger },
		{ shouldUseMocks },
		{ getConfig },
		{ createIngestPublisherWatch, readGatewayJournal },
		{ getIsStreaming },
		{ currentSessionGeneration },
		{ framesAdvancingNow },
		{ getStreamReconnectStatus, noteInputReturnedForReconnect },
		{ autoRestart, connectionRestartDeps },
	] = await Promise.all([
		import("../../helpers/logger.ts"),
		import("../../mocks/mock-service.ts"),
		import("../config.ts"),
		import("../network/ingest-publisher.ts"),
		import("./streaming.ts"),
		import("./streamloop/session.ts"),
		import("./health.ts"),
		import("./stream-reconnect-wiring.ts"),
		import("./connection-restart.ts"),
	]);
	// Only a network-input pipeline makes a tick read anything, and those exist
	// only where the board offers the gateways.
	if (shouldUseMocks() || timer !== undefined) return;
	const log = (event: string, meta: Record<string, unknown>) =>
		logger.info("network input recovery", { event, ...meta });
	const restartDeps = await connectionRestartDeps("link-recovery");
	instance = createNetworkInputRecovery({
		now: Date.now,
		networkInput: () => {
			const pipeline = getConfig().pipeline;
			return pipeline === "rtmp" || pipeline === "srt" ? pipeline : undefined;
		},
		isStreaming: getIsStreaming,
		generation: currentSessionGeneration,
		framesAdvancing: framesAdvancingNow,
		windowStatus: getStreamReconnectStatus,
		watch: createIngestPublisherWatch({
			read: (cursor) => readGatewayJournal(cursor),
			log,
		}),
		restart: (gen) => {
			const request = autoRestart.request(gen, restartDeps, {
				inputReturned: true,
			});
			void request.done;
			return request.result;
		},
		inputReturned: noteInputReturnedForReconnect,
		log,
	});
	const recovery = instance;
	timer = setInterval(() => {
		void recovery.tick();
	}, TICK_MS);
	timer.unref?.();
	log("watching", {});
}
