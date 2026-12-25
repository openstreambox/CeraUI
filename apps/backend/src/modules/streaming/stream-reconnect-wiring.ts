/*
  The production reconnect window (stream-reconnect.ts), built on first use.

  Its dependencies sit across the streaming and network graph, so they are
  resolved lazily, like the connection restart's own; the status snapshot only
  needs `getStreamReconnectStatus`, which answers `null` until a window opened.
*/

import { randomUUID } from "node:crypto";

import { logger } from "../../helpers/logger.ts";
import { onConfigSaved } from "../config-save-listeners.ts";
import { onOperatorStopIntent } from "./operator-stop-intent.ts";
import { relayRefusals } from "./recent-relay-session.ts";
import {
	createStreamReconnect,
	type InputReturnResult,
	type KeepTryingResult,
	type NetworkInputKind,
	type ProfileStartFailure,
	type ProfileTakeover,
	type ReconnectStart,
	type RestartFailure,
	type RestorationFailure,
	reconnectSettings,
	type StartWithoutInputBy,
	type StreamReconnect,
	type StreamReconnectExpiry,
	type StreamReconnectStatus,
} from "./stream-reconnect.ts";
import {
	receiverOf,
	type StreamResolutionInput,
} from "./transport/resolve-endpoint.ts";

let instance: StreamReconnect | undefined;
let building: Promise<StreamReconnect> | undefined;
/** The links a launch would bond for `receiver`; set by `build`. */
let linkSourcesFor: (receiver: string | undefined) => readonly string[] =
	() => [];
/** How long the receiver `selection` names has to be left alone; set by `build`. */
let refusalPauseFor: (selection: StreamResolutionInput) => number = () => 0;

onConfigSaved(() => instance?.savedLaunchChanged());

/** The window's state for every status snapshot; `null` without one. */
export function getStreamReconnectStatus(): StreamReconnectStatus | null {
	return instance?.status() ?? null;
}

/** Internal recovery evidence, independent of the status sent to clients. */
export function lostStream(): boolean {
	return instance?.lostStream() ?? false;
}

const EXPIRED_MESSAGES: Record<
	StreamReconnectExpiry,
	{ readonly key: string; readonly msg: string }
> = {
	no_link: {
		key: "notifications.reconnectExpiredNoLink",
		msg: "Couldn't reconnect: no network link came back. Nothing is retrying now.",
	},
	start_failed: {
		key: "notifications.reconnectExpiredStartFailed",
		msg: "Couldn't reconnect: the stream didn't start again on the links that are up. Nothing is retrying now.",
	},
	no_input: {
		key: "notifications.reconnectExpiredNoInputEnded",
		msg: "Couldn't reconnect: no video is arriving on the {protocol} input. Nothing is retrying now.",
	},
};

/** `no_input` while the camera's return still starts the stream again. */
const EXPIRED_NO_INPUT_RESUMES = {
	key: "notifications.reconnectExpiredNoInput",
	msg: "Couldn't reconnect: no video is arriving on the {protocol} input. The stream starts again when your camera or encoder sends to it.",
} as const;

/**
 * The same ends for a window that began with a Start, with no stream before
 * it: nothing was reconnected, and nothing starts "again".
 */
const FIRST_START_EXPIRED_MESSAGES: typeof EXPIRED_MESSAGES = {
	no_link: {
		key: "notifications.startWaitExpiredNoLink",
		msg: "Couldn't start the stream: no network link came back. Nothing is retrying now.",
	},
	start_failed: {
		key: "notifications.startWaitExpiredStartFailed",
		msg: "Couldn't start the stream on the links that are up. Nothing is retrying now.",
	},
	no_input: {
		key: "notifications.startWaitExpiredNoInputEnded",
		msg: "No video arrived on the {protocol} input. Nothing is retrying now.",
	},
};

const FIRST_START_NO_INPUT_RESUMES = {
	key: "notifications.startWaitExpiredNoInput",
	msg: "No video arrived on the {protocol} input. The stream starts when your camera or encoder sends to it.",
} as const;

const INPUT_LABELS = { rtmp: "RTMP", srt: "SRT" } as const;

/**
 * The window's end is told with the notice of the Start at boot, which the
 * window then takes away where it takes away its own.
 */
let endToldAsAutostart = false;

async function build(): Promise<StreamReconnect> {
	const [
		{ getConfig },
		{ genSrtlaIpList },
		{ receiverLinkSources },
		{ onNetworkInterfaceSourcesChange },
		{ onUsbNetScanCommitted },
		{ getIsStreaming },
		{ beginConnectionRestart, keepBoxUp },
		{ restartStart, CONNECTION_RESTART_FAILED },
		{ broadcastMsg },
		{ notificationBroadcast, notificationRemove },
		{ tellAutostartWaitEnded },
		{ clearAutostartFailureNotice },
		{
			clearArmedStreamMarker,
			holdArmedStreamMarker,
			matchesArmedStreamConfig,
			readArmedStreamMarker,
		},
		{ armStreamRestoration, captureArmedStreamConfig },
		{
			networkInputOfPipeline,
			networkInputPublisherAway,
			networkInputLikelyEmpty,
		},
		{ getRelays },
	] = await Promise.all([
		import("../config.ts"),
		import("./srtla.ts"),
		import("./streamloop/srtla-ip-preparation.ts"),
		import("../network/network-interfaces.ts"),
		import("../network/router-cellular-scan.ts"),
		import("./streaming.ts"),
		import("./connection-restarting.ts"),
		import("./connection-restart.ts"),
		import("../ui/websocket-server.ts"),
		import("../ui/notifications.ts"),
		import("./streamloop/autostart.ts"),
		import("./streamloop/autostart-failed-notice.ts"),
		import("./armed-stream-marker.ts"),
		import("./stream-restoration.ts"),
		import("./network-input-recovery.ts"),
		import("../remote/remote-relays.ts"),
	]);
	// The same list a launch would bond, by the launch's own selection: a
	// private receiver takes its subnet links, or the whole bond when none is
	// on its subnet; any other receiver the bond.
	linkSourcesFor = (receiver) =>
		receiver === undefined ? genSrtlaIpList() : receiverLinkSources(receiver);
	refusalPauseFor = (selection) =>
		relayRefusals.pauseMs(receiverOf(selection, getRelays()));
	return createStreamReconnect({
		// Not the wall clock: the link this window waits for also brings the
		// first time synchronization, which would end the window by days.
		now: () => performance.now(),
		schedule: (run, ms) => {
			const timer = setTimeout(run, ms);
			return () => clearTimeout(timer);
		},
		token: randomUUID,
		settings: () => reconnectSettings(getConfig()),
		refusalPauseMs: () => refusalPauseFor(getConfig()),
		linkSources: () => linkSourcesFor(getConfig().srtla_addr),
		onLinkChange: (listener) => {
			const removeNetif = onNetworkInterfaceSourcesChange(listener);
			const removeScan = onUsbNetScanCommitted(listener);
			return () => {
				removeNetif();
				removeScan();
			};
		},
		onOperatorStop: onOperatorStopIntent,
		isStreaming: getIsStreaming,
		beginRestart: () => beginConnectionRestart(),
		keepBoxUp,
		// Without `local`: a window that is open rides through a cause on the box
		// (a modem switching mode while the links are away) until its deadline.
		start: async (stillWanted, launchWanted) => ({
			result: (await restartStart(stillWanted, "link-recovery", launchWanted))
				.result,
		}),
		publish: (status) => broadcastMsg("status", { stream_reconnect: status }),
		// A window that began with a Start reconnected nothing: it started.
		announceReconnected: ({ firstStart }) =>
			notificationBroadcast(
				"connection_restarted",
				"info",
				firstStart ? "Stream started." : "Stream reconnected.",
				10,
				false,
				true,
				true,
				firstStart
					? "notifications.streamStarted"
					: "notifications.streamReconnected",
			),
		announceExpired: (reason, token, input, resumes, window) => {
			const firstStart = window?.firstStart === true;
			const { key, msg } =
				reason === "no_input" && resumes === true
					? firstStart
						? FIRST_START_NO_INPUT_RESUMES
						: EXPIRED_NO_INPUT_RESUMES
					: (firstStart ? FIRST_START_EXPIRED_MESSAGES : EXPIRED_MESSAGES)[
							reason
						];
			const protocol = input !== undefined ? INPUT_LABELS[input] : undefined;
			const message =
				protocol !== undefined ? msg.replace("{protocol}", protocol) : msg;
			const action = {
				schema: 1,
				kind: "command",
				command: "keep-reconnecting",
				token,
				labelKey: "notifications.keepTrying",
			} as const;
			if (window?.atBoot === true) {
				// The ending of the Start at boot, told once: its notice, not a
				// second one beside it.
				endToldAsAutostart = true;
				tellAutostartWaitEnded({
					missing: reason,
					message,
					...(protocol !== undefined ? { protocol } : {}),
					resumes: resumes === true,
					recorded: window.toldBefore,
					action,
				});
				return;
			}
			notificationBroadcast(
				CONNECTION_RESTART_FAILED,
				"error",
				message,
				0,
				true,
				true,
				true,
				key,
				protocol !== undefined ? { protocol } : undefined,
				{ action },
			);
		},
		clearExpired: () => {
			notificationRemove(CONNECTION_RESTART_FAILED);
			if (endToldAsAutostart) {
				endToldAsAutostart = false;
				clearAutostartFailureNotice();
			}
		},
		networkInput: () => networkInputOfPipeline(getConfig().pipeline),
		publisherAway: networkInputPublisherAway,
		inputLikelyEmpty: networkInputLikelyEmpty,
		disarmRestoration: () => clearArmedStreamMarker(),
		rearmRestoration: () => {
			const marker = readArmedStreamMarker();
			if (marker?.plannedShutdown !== undefined) return;
			const config = captureArmedStreamConfig("saved");
			if (
				marker !== undefined &&
				marker.attempt === undefined &&
				matchesArmedStreamConfig(marker.config, config)
			)
				return;
			armStreamRestoration({ captureConfig: () => config });
		},
		holdRestoration: () => holdArmedStreamMarker(),
		log: (event, meta) => logger.info("stream reconnect", { event, ...meta }),
	});
}

/** The production window, built once. */
export function streamReconnect(): Promise<StreamReconnect> {
	if (instance !== undefined) return Promise.resolve(instance);
	building ??= build().then((built) => {
		instance = built;
		return built;
	});
	return building;
}

/** A restart's Start failed after its Stop: open the window (or its end). */
export async function reconnectAfterRestartFailure(
	failure: RestartFailure,
	stillWanted: () => boolean,
): Promise<void> {
	const reconnect = await streamReconnect();
	// An operator Stop while the window was being built: nothing opens.
	if (stillWanted()) reconnect.afterRestartStartFailed(failure);
}

/**
 * Taken before a profile push cuts the stream: did the streamer ask the window
 * running then to keep trying?
 */
export function captureKeepTrying(): () => boolean {
	return instance?.captureKeepTrying() ?? (() => false);
}

/**
 * A profile push's Start failed after its Stop. `not_taken` leaves the failure
 * to the push.
 */
export async function reconnectAfterProfileFailure(
	failure: ProfileStartFailure,
	stillWanted: () => boolean,
): Promise<ProfileTakeover> {
	const reconnect = await streamReconnect();
	return stillWanted()
		? reconnect.afterProfileStartFailed(failure)
		: "not_taken";
}

/** What restoration hands the window: its launch and its snapshot's receiver. */
export type RestorationHandOver = {
	readonly start: ReconnectStart;
	/** The receiver the latest launch dialled, as resolved from the snapshot. */
	readonly receiver: () => string | undefined;
	/** Rearms restoration with the same snapshot. */
	readonly rearm: () => void;
	/** The pipeline the snapshot launches. */
	readonly pipeline?: () => string | undefined;
	/** The settings the snapshot launches, for the receiver they name now. */
	readonly selection?: () => StreamResolutionInput;
};

/**
 * Stream restoration's attempt failed: the window retries its launch. False
 * when an operator Stop came first, the stream runs again, or a cause on the
 * box leaves nothing to retry on its own.
 */
export async function reconnectAfterRestorationFailure(
	handOver: RestorationHandOver,
	stillWanted: () => boolean,
	failure: RestorationFailure,
): Promise<boolean> {
	const reconnect = await streamReconnect();
	if (!stillWanted()) return false;
	const { networkInputOfPipeline } = await import(
		"./network-input-recovery.ts"
	);
	if (!stillWanted()) return false;
	const { pipeline, selection } = handOver;
	return reconnect.afterRestorationFailed(
		{
			start: handOver.start,
			linkSources: () => linkSourcesFor(handOver.receiver()),
			rearm: handOver.rearm,
			...(pipeline !== undefined
				? { networkInput: () => networkInputOfPipeline(pipeline()) }
				: {}),
			...(selection !== undefined
				? { refusalPauseMs: () => refusalPauseFor(selection()) }
				: {}),
		},
		failure,
	);
}

export type BootInputCheck = {
	readonly pipeline: string | undefined;
	readonly onReconnectDisabled: (input: NetworkInputKind) => void;
};

/**
 * A Start the streamer asked for just failed in the engine. When the saved
 * pipeline reads a network input and the gateway's log is sure nothing
 * publishes to it, the window opens and waits for the camera; the input it
 * waits for, or `undefined` when the Start's own failure stands. `current` is
 * that Start's fence, taken before it began, and `by` who asked for it. The
 * boot caller also receives a confirmed empty input when reconnect is disabled
 * at the end of the read.
 */
export async function reconnectAfterStartWithoutInput(
	current?: () => boolean,
	by: StartWithoutInputBy = "operator",
	bootInput?: BootInputCheck,
): Promise<NetworkInputKind | undefined> {
	// A Stop that came before this was called is one the listener below never
	// hears; only the Start's own fence can still tell. It is asked in the same
	// turn the listener is added, so no Stop falls between the two.
	if (current?.() === false) return undefined;
	// Reading the gateway's log takes a moment. A Stop in that moment is for
	// the Start that just failed: no window opens after it.
	let stopped = false;
	const removeStopListener = onOperatorStopIntent(() => {
		stopped = true;
	});
	try {
		const [{ getConfig }, { emptyNetworkInputAfterStart }] = await Promise.all([
			import("../config.ts"),
			import("./network-input-recovery.ts"),
		]);
		const pipeline =
			bootInput === undefined ? getConfig().pipeline : bootInput.pipeline;
		const input = await emptyNetworkInputAfterStart(pipeline);
		if (input === undefined || stopped) return undefined;
		const reconnect = await streamReconnect();
		if (stopped || current?.() === false) return undefined;
		if (bootInput !== undefined) {
			// Decide from the same observation and the current settings. The
			// settings can change while the gateway journal is being read.
			const config = getConfig();
			if (config.pipeline !== pipeline) return undefined;
			if (!reconnectSettings(config).enabled) {
				bootInput.onReconnectDisabled(input);
				return undefined;
			}
		}
		return reconnect.afterStartWithoutInput(by) ? input : undefined;
	} finally {
		removeStopListener();
	}
}

/**
 * The Start at boot found no link, or its receiver did not answer: the window
 * retries it. `current` is that Start's fence, asked in the same turn the
 * window opens, so no operator Stop falls between the two. False when nothing
 * retries and the failure is told.
 */
export async function reconnectAfterBootStartFailure(
	current: () => boolean,
): Promise<boolean> {
	const reconnect = await streamReconnect();
	return current() && reconnect.afterBootStartFailed();
}

/** The reconnect settings were saved: an end state may say something else now. */
export function noteReconnectSettingsChanged(): void {
	instance?.settingsChanged();
}

export async function keepReconnecting(
	token: string,
): Promise<KeepTryingResult> {
	return (await streamReconnect()).keepTrying(token);
}

/** The network input's publisher came back; `ignored` without a window. */
export function noteInputReturnedForReconnect(): InputReturnResult {
	return instance?.inputReturned() ?? "ignored";
}

/** The network input an open window retries on or waits for. */
export function getStreamReconnectInput(): NetworkInputKind | undefined {
	return instance?.networkInput();
}

/** The publisher's answer changed: the window publishes its status again. */
export function republishStreamReconnect(): void {
	instance?.republish();
}

/** A session committed: a running window has done its job. */
export function noteStreamCommittedForReconnect(): void {
	instance?.noteStreamStarted();
}

/** Tests only: drop the window and rebuild it with the current modules. */
export function resetStreamReconnectForTest(): void {
	endToldAsAutostart = false;
	instance?.resetForTest();
	instance = undefined;
	building = undefined;
}
