/*
  The production reconnect window (stream-reconnect.ts), built on first use.

  Its dependencies sit across the streaming and network graph, so they are
  resolved lazily, like the connection restart's own; the status snapshot only
  needs `getStreamReconnectStatus`, which answers `null` until a window opened.
*/

import { randomUUID } from "node:crypto";

import { logger } from "../../helpers/logger.ts";
import {
	createStreamReconnect,
	type InputReturnResult,
	type KeepTryingResult,
	type ReconnectStart,
	type RestartFailure,
	type RestorationFailure,
	reconnectSettings,
	type StreamReconnect,
	type StreamReconnectExpiry,
	type StreamReconnectStatus,
} from "./stream-reconnect.ts";

let instance: StreamReconnect | undefined;
let building: Promise<StreamReconnect> | undefined;
/** The links a launch would bond for `receiver`; set by `build`. */
let linkSourcesFor: (receiver: string | undefined) => readonly string[] =
	() => [];

/** The window's state for every status snapshot; `null` without one. */
export function getStreamReconnectStatus(): StreamReconnectStatus | null {
	return instance?.status() ?? null;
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
		key: "notifications.reconnectExpiredNoInput",
		msg: "Couldn't reconnect: no video is arriving on the {protocol} input. The stream starts again when your camera or encoder sends to it.",
	},
};

const INPUT_LABELS = { rtmp: "RTMP", srt: "SRT" } as const;

async function build(): Promise<StreamReconnect> {
	const [
		{ getConfig },
		{ genSrtlaIpList },
		{ receiverLinkSources },
		{ onNetworkInterfaceSourcesChange },
		{ onUsbNetScanCommitted },
		{ onOperatorStopIntent },
		{ getIsStreaming },
		{ beginConnectionRestart },
		{ restartStart, CONNECTION_RESTART_FAILED },
		{ broadcastMsg },
		{ notificationBroadcast, notificationRemove },
		{ clearArmedStreamMarker, holdArmedStreamMarker },
		{ armStreamRestoration },
		{ missingNetworkInput },
	] = await Promise.all([
		import("../config.ts"),
		import("./srtla.ts"),
		import("./streamloop/srtla-ip-preparation.ts"),
		import("../network/network-interfaces.ts"),
		import("../network/router-cellular-scan.ts"),
		import("./operator-stop-intent.ts"),
		import("./streaming.ts"),
		import("./connection-restarting.ts"),
		import("./connection-restart.ts"),
		import("../ui/websocket-server.ts"),
		import("../ui/notifications.ts"),
		import("./armed-stream-marker.ts"),
		import("./stream-restoration.ts"),
		import("./network-input-recovery.ts"),
	]);
	// The same list a launch would bond, by the launch's own selection: a
	// private receiver takes its subnet links, or the whole bond when none is
	// on its subnet; any other receiver the bond.
	linkSourcesFor = (receiver) =>
		receiver === undefined ? genSrtlaIpList() : receiverLinkSources(receiver);
	return createStreamReconnect({
		now: Date.now,
		schedule: (run, ms) => {
			const timer = setTimeout(run, ms);
			return () => clearTimeout(timer);
		},
		token: randomUUID,
		settings: () => reconnectSettings(getConfig()),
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
		start: (stillWanted) => restartStart(stillWanted, "link-recovery"),
		publish: (status) => broadcastMsg("status", { stream_reconnect: status }),
		announceReconnected: () =>
			notificationBroadcast(
				"connection_restarted",
				"info",
				"Stream reconnected.",
				10,
				false,
				true,
				true,
				"notifications.streamReconnected",
			),
		announceExpired: (reason, token, input) => {
			const { key, msg } = EXPIRED_MESSAGES[reason];
			const protocol = input !== undefined ? INPUT_LABELS[input] : undefined;
			notificationBroadcast(
				CONNECTION_RESTART_FAILED,
				"error",
				protocol !== undefined ? msg.replace("{protocol}", protocol) : msg,
				0,
				true,
				true,
				true,
				key,
				protocol !== undefined ? { protocol } : undefined,
				{
					action: {
						schema: 1,
						kind: "command",
						command: "keep-reconnecting",
						token,
						labelKey: "notifications.keepTrying",
					},
				},
			);
		},
		clearExpired: () => {
			notificationRemove(CONNECTION_RESTART_FAILED);
		},
		missingInput: missingNetworkInput,
		disarmRestoration: () => clearArmedStreamMarker(),
		rearmRestoration: () => {
			armStreamRestoration();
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

/** What restoration hands the window: its launch and its snapshot's receiver. */
export type RestorationHandOver = {
	readonly start: ReconnectStart;
	/** The receiver the latest launch dialled, as resolved from the snapshot. */
	readonly receiver: () => string | undefined;
	/** Rearms restoration with the same snapshot. */
	readonly rearm: () => void;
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
	return reconnect.afterRestorationFailed(
		{
			start: handOver.start,
			linkSources: () => linkSourcesFor(handOver.receiver()),
			rearm: handOver.rearm,
		},
		failure,
	);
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

/** A session committed: a running window has done its job. */
export function noteStreamCommittedForReconnect(): void {
	instance?.noteStreamStarted();
}

/** Tests only: drop the window and rebuild it with the current modules. */
export function resetStreamReconnectForTest(): void {
	instance?.resetForTest();
	instance = undefined;
	building = undefined;
}
