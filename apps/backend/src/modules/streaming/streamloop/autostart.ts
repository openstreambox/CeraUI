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

// Autostart lifecycle: the boot-time "resume stream if configured" path with its
// retry/backoff (no network links yet, transient resolver failures) plus the
// `setAutostart` config toggle.

import fs from "node:fs";
import { logger } from "../../../helpers/logger.ts";
import { AUTOSTART_RETRY_DELAY } from "../../../helpers/timing-constants.ts";
import { broadcastConfigFields } from "../../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../../config.ts";
import { emitEvent, storeEventsBefore } from "../../events/emit.ts";
import {
	modemLinksWait,
	whileModemLinksWait,
} from "../../network/modem-listing-hold.ts";
import { isUpdating } from "../../system/software-updates.ts";
import {
	type NotificationOptions,
	notificationBroadcast,
} from "../../ui/notifications.ts";
import { closeAdapterLeases } from "../adapter-leases.ts";
import { RESTORATION_BOUND_MS } from "../armed-stream-marker.ts";
import { audioCardScanInFlight } from "../audio.ts";
import { captureOperatorStopIntent } from "../operator-stop-intent.ts";
import { awaitRecoveryBarrier } from "../recovery-barrier.ts";
import { genSrtlaIpList, resolveSrtla } from "../srtla.ts";
import { acceptStartAudio } from "../start-audio.ts";
import { isLocalStartFailure } from "../start-failure-cause.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	type EndedStart,
	startWaitsForNetworkInput,
} from "../start-without-input.ts";
import { assertStreamLaunchOwnership } from "../stream-launch-ownership.ts";
import type { NetworkInputKind } from "../stream-reconnect.ts";
import {
	type BootInputCheck,
	reconnectAfterBootStartFailure,
	reconnectAfterStartWithoutInput,
} from "../stream-reconnect-wiring.ts";
import { streamRestorationInFlight } from "../stream-restoration-flight.ts";
import {
	getStreamSessionSnapshot,
	startStreamSession,
} from "../stream-session-orchestrator.ts";
import { getIsStreaming, validateConfig } from "../streaming.ts";
import { AUTOSTART_FAILED_NOTICE } from "./autostart-failed-notice.ts";
import {
	currentSessionGeneration,
	prepareLaunchNetworks,
	stopFollowingNetworkChanges,
} from "./session.ts";
import { type StartStreamResult, startStream } from "./start-stream.ts";

export const AUTOSTART_CHECK_FILE = "/tmp/ceralive_restarted";
export const AUTOSTART_MAX_LINK_ATTEMPTS = 5;
/**
 * How long the Start at boot waits for a stream restoration run in flight: the
 * time that run records as its target for bringing a stream back. The run
 * itself may take longer; the Start at boot then goes on without it.
 */
const AUTOSTART_RESTORATION_WAIT_MS = RESTORATION_BOUND_MS;

export function setAutostart(value: boolean): boolean {
	const config = getConfig();
	config.autostart = value;
	saveConfig();

	// The toggle changes one setting; the whole config is not the tab's to see.
	broadcastConfigFields(config, ["autostart"]);
	return config.autostart;
}

export async function checkAutoStartStream(current: () => boolean) {
	// Don't autostart when restarting CeraLive after a software update or after a crash
	if (getConfig().autostart && !fs.existsSync(AUTOSTART_CHECK_FILE)) {
		void autoStartStream(1, current);
	}
	// Sticky: the system's daily clean-up of /tmp skips such a file. It removes
	// others after ten days, and on a device without a clock battery a long
	// power-off makes everything written during the boot look that old.
	fs.writeFileSync(AUTOSTART_CHECK_FILE, "", { mode: 0o1600 });
}

/**
 * The box started before its camera: the Start at boot failed in the engine
 * with nothing publishing to the network input. The reconnect window waits for
 * the camera, as after the Start button (start-without-input.ts); the input it
 * waits for, or `undefined` when the result stands.
 *
 * `current` is the boot intent this autostart carries from before the control
 * server bound. An operator Stop since then cancelled the autostart: no wait
 * opens for it, whichever way its Start ended.
 */
export async function autostartWaitsForInput(
	result: EndedStart,
	waits: typeof startWaitsForNetworkInput = startWaitsForNetworkInput,
	current: () => boolean = () => true,
	bootInput?: BootInputCheck,
): Promise<"rtmp" | "srt" | undefined> {
	if (!current()) return undefined;
	const input = await waits(
		result,
		{
			waitForNetworkInput: (current, by) =>
				reconnectAfterStartWithoutInput(current, by, bootInput),
		},
		current,
		"boot",
	);
	if (input !== undefined)
		logger.info("autostart waits for the network input", { input });
	return input;
}

/**
 * The stream restoration goes first. Its run waits for the same barrier and
 * was started earlier in boot, so it is reading the engine, or bringing back
 * the stream this boot was interrupted in, when the Start at boot gets here.
 * Asking beside it would be refused as busy, or would take the session from
 * the run's own launch. The wait has a limit: past it the Start at boot goes
 * on, and the session's admission decides.
 */
async function afterStreamRestoration(run: Promise<unknown>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const elapsed = new Promise<"elapsed">((resolve) => {
		timer = setTimeout(() => resolve("elapsed"), AUTOSTART_RESTORATION_WAIT_MS);
	});
	const waited = await Promise.race([run, elapsed]).finally(() =>
		clearTimeout(timer),
	);
	if (waited === "elapsed")
		logger.warn("autostart stopped waiting for the stream restoration", {
			waitedMs: AUTOSTART_RESTORATION_WAIT_MS,
		});
}

/**
 * A Start at boot refused as busy has still done its job when a stream runs
 * or is on its way: a read of the engine adopted one, the stream restoration
 * launched its own, or a running one is being changed. Every other state the
 * session can be refused in (still reading the engine, stopping, a stop that
 * failed) leaves the box without the stream it was set to start.
 */
function streamRunningOrStarting(): boolean {
	if (getIsStreaming()) return true;
	const { state } = getStreamSessionSnapshot();
	return (
		state === "starting" || state === "streaming" || state === "reconfiguring"
	);
}

/**
 * The failure codes the page has a sentence for. A code is otherwise whatever
 * the failing step gave, an engine's number or its text, and stays in the log.
 */
const TOLD_BY_CODE: ReadonlySet<unknown> = new Set([
	"srt_encryption_unavailable",
]);

/**
 * A Start at boot that ends without a stream says so where it is found later:
 * nobody is at the page when a box boots. One event in the device log, and one
 * notice that stays until a stream runs or it is dismissed. The notice of a
 * later ending takes the place of an earlier one.
 *
 * The ending is known after waits (the camera check reads the journal), and
 * another Start may have brought the stream up by then. The event still says
 * what happened; the notice would tell a streaming box to start, so it is
 * left out.
 */
function tellAutostartFailed(ending: {
	/** The event's reason, as the device log keeps it. */
	readonly reason: string;
	/** English, for a page that does not know `key`. */
	readonly message: string;
	readonly key: string;
	readonly params: Record<string, unknown>;
	/** What the notice offers to do, if anything. */
	readonly action?: NonNullable<NotificationOptions["action"]>;
	/** The ending is in the device log already: only the notice changes. */
	readonly recorded?: true;
}): void {
	if (ending.recorded !== true)
		try {
			emitEvent("stream_autostart_failed", { reason: ending.reason });
		} catch {
			// Event history must not alter stream control.
		}
	if (getIsStreaming()) return;
	notificationBroadcast(
		AUTOSTART_FAILED_NOTICE,
		"error",
		ending.message,
		0,
		true,
		true,
		true,
		ending.key,
		ending.params,
		ending.action !== undefined ? { action: ending.action } : undefined,
	);
}

/** What the device log keeps for each way the wait for the camera ran out. */
const WAIT_ENDED = {
	no_link: { reason: "wait_ended_no_link" },
	start_failed: { reason: "wait_ended_start_failed" },
	no_input: { reason: "wait_ended_no_input" },
} as const;

/**
 * The Start at boot found the network input empty, and the reconnect window
 * waited for the camera (start-without-input.ts). Now the window has run out
 * without a stream. That is this Start's ending: it is told like the others,
 * in place of the window's own notice and not beside it.
 *
 * `recorded`: this Start's ending is in the device log already, and only
 * the notice changes. Either it said the stream starts when the camera
 * sends and that no longer holds, or the camera came, the wait opened again
 * and ran out a second time.
 */
export function tellAutostartWaitEnded(ending: {
	readonly missing: keyof typeof WAIT_ENDED;
	/** The window's own sentence, in English. */
	readonly message: string;
	/** With a missing input: the input, as the source list names it. */
	readonly protocol?: string;
	readonly resumes: boolean;
	readonly recorded: boolean;
	readonly action: NonNullable<NotificationOptions["action"]>;
}): void {
	tellAutostartFailed({
		...WAIT_ENDED[ending.missing],
		message: `Automatic stream start failed. ${ending.message}`,
		key: "notifications.streamAutostartFailed",
		params: {
			wait: ending.missing,
			...(ending.protocol !== undefined ? { protocol: ending.protocol } : {}),
			...(ending.resumes ? { resumes: true } : {}),
		},
		action: ending.action,
		...(ending.recorded ? { recorded: true as const } : {}),
	});
}

export async function autoStartStream(
	linkAttempt = 1,
	current = captureOperatorStopIntent(),
	waitedForModemList = false,
): Promise<void> {
	// Autostart records a failed result and never retries, so it is invoked only
	// once modem-mutation replay has finished — a refusal here is not a deferral,
	// it is the whole boot intent being discarded.
	await awaitRecoveryBarrier();
	// No run in flight: no wait at all, not even a tick.
	const restoration = streamRestorationInFlight();
	if (restoration !== undefined) await afterStreamRestoration(restoration);
	// The audio below is frozen from the saved choice. The first card scan is
	// what gives that choice the name its USB device has since this boot, and
	// without the engine's answer to it a present microphone counts as unproven.
	for (;;) {
		const cardScan = audioCardScanInFlight();
		if (cardScan === undefined) break;
		await cardScan;
	}

	if (!current() || getIsStreaming() || isUpdating()) {
		logger.info("autostart aborted");
		return;
	}

	/* If no interfaces are available, retry later as we won't be able to stream yet.
       The launch below writes the list of them for srtla_send. */
	if (genSrtlaIpList().length < 1) {
		// A modem's link that waits for the modem list is not "no link": the wait
		// has a bound, and this check runs again when it ends, once per attempt.
		// With no link waiting nothing is awaited, so the retry below is set
		// before this call returns to its caller.
		if (
			!waitedForModemList &&
			modemLinksWait() &&
			(await whileModemLinksWait(() => genSrtlaIpList().length > 0))
		)
			return autoStartStream(linkAttempt, current, true);
		if (linkAttempt < AUTOSTART_MAX_LINK_ATTEMPTS) {
			setTimeout(
				() => void autoStartStream(linkAttempt + 1, current),
				AUTOSTART_RETRY_DELAY,
			);
			return;
		}
		// A modem gets its address long after this backend is up, so a box with
		// modems only has no link yet at the last check. The reconnect window
		// waits for the link and starts the stream then.
		if (await reconnectAfterBootStartFailure(current)) {
			logger.info("autostart waits for a network link");
			return;
		}
		// An operator Stop while the window was asked ended the Start at boot.
		if (!current()) return;
		logger.error("autostart failed", {
			class: "network_links_unavailable",
			attempt: linkAttempt,
			maxAttempts: AUTOSTART_MAX_LINK_ATTEMPTS,
			retryState: "exhausted",
		});
		tellAutostartFailed({
			reason: "network_links_unavailable",
			message: `Automatic stream start failed: no network links became available after ${linkAttempt}/${AUTOSTART_MAX_LINK_ATTEMPTS} checks. Open Settings → System Logs for details.`,
			key: "notifications.streamAutostartNoLinksFailed",
			params: {
				attempt: linkAttempt,
				maxAttempts: AUTOSTART_MAX_LINK_ATTEMPTS,
				class: "network_links_unavailable",
				retryState: "exhausted",
			},
		});
		return;
	}

	const startAudio = acceptStartAudio();
	let prepared:
		| {
				readonly config: ReturnType<typeof getConfig>;
				readonly endpoint: Awaited<ReturnType<typeof validateConfig>>;
		  }
		| undefined;
	const starting = startStreamSession({
		origin: "autostart",
		admissionCurrent: current,
		prepare: async (attemptId) => {
			const config = { ...structuredClone(getConfig()), ...startAudio.config };
			try {
				prepared = {
					config,
					endpoint: await validateConfig(config, startAudio),
				};
			} catch {
				return typedStartFailure(attemptId, "params", "start_invalid");
			}
			return undefined;
		},
		// A failed Start at boot is told once, by the notice below that stays.
		// The session's own start notice is gone in seconds and would stand
		// beside it; its retries and its failure are still logged and recorded.
		quietTerminalFailure: true,
		launch: async ({ attemptId, generation }) => {
			if (prepared === undefined)
				throw new Error("Autostart launched without validated config");
			const { config, endpoint: c } = prepared;
			const srtlaAddr: string = await resolveSrtla(c.srtlaAddr);
			// An operator Stop while the receiver was looked up: nothing is
			// written and nothing follows the networks for a launch that is over.
			assertStreamLaunchOwnership();
			// The sender reads the list of links from a file, and after a boot
			// nothing has written it yet. As the Start button does: write it for
			// this receiver, then keep it current while the stream runs.
			await prepareLaunchNetworks(srtlaAddr, attemptId, generation);
			// A launch that ends without a stream gives back what it took, while
			// it is still this launch's: a Stop that retired the session already
			// did, and the holders open by then belong to whatever came next.
			const giveBackLinks = async () => {
				if (currentSessionGeneration() !== generation) return;
				stopFollowingNetworkChanges(generation);
				await closeAdapterLeases();
			};
			let launched: StartStreamResult;
			try {
				launched = await startStream(
					c.pipeline,
					srtlaAddr,
					c.srtlaPort,
					c.streamid,
					{},
					attemptId,
					undefined,
					startAudio,
					config,
					c.relaySelectionCurrent,
					c.receiver,
				);
			} catch (error) {
				await giveBackLinks();
				throw error;
			}
			if (!launched.success) {
				await giveBackLinks();
				throw new StreamStartFailure(
					launched.failureClass !== undefined
						? typedStartFailure(
								attemptId,
								launched.phase,
								launched.failureClass,
								launched.error,
							)
						: classifyStartFailure(launched.phase, launched.error, attemptId),
				);
			}
		},
	});
	const result = await startAudio.whileInFlight(starting);
	// What the failed start means for this boot is known after the camera
	// check below. The failure itself is in the device log before that: after
	// a retry it is still held back, and a Start that commits during the check
	// would take its place.
	if (result.result === "failed")
		storeEventsBefore("stream_autostart_failed", {
			reason: result.failure.class,
		});
	if (result.result === "failed") {
		let missingInput: NetworkInputKind | undefined;
		if (
			(await autostartWaitsForInput(
				result,
				startWaitsForNetworkInput,
				current,
				{
					// The pipeline the admitted Start launched, whose camera the
					// wait after a failed start reads.
					pipeline: prepared?.config.pipeline,
					onReconnectDisabled: (input) => {
						missingInput = input;
					},
				},
			)) !== undefined
		)
			return;
		// A link can have an address before anything is behind it (a modem in
		// router mode, a travel router), and a receiver can come up after the
		// box: the window tries again. A cause on the box is told now.
		if (
			!isLocalStartFailure(result.failure) &&
			(await reconnectAfterBootStartFailure(current))
		) {
			logger.info("autostart keeps trying", {
				attemptId: result.attemptId,
				class: result.failure.class,
			});
			return;
		}
		logger.error("autostart failed", {
			attemptId: result.attemptId,
			phase: result.failure.phase,
			class: result.failure.class,
			...(result.failure.code !== undefined
				? { code: result.failure.code }
				: {}),
			retryState: result.failure.retriable ? "exhausted" : "not_retriable",
		});
		// An operator Stop that came with the failure ended the Start at boot.
		if (!current()) return;
		if (missingInput !== undefined) {
			const protocol = missingInput.toUpperCase();
			tellAutostartFailed({
				reason: "network_input_empty",
				message: `Automatic stream start failed. No video arrived on the ${protocol} input. Start your camera or encoder, then press Start Stream.`,
				key: "notifications.streamAutostartNoInput",
				params: { protocol },
			});
		} else {
			tellAutostartFailed({
				reason: result.failure.class,
				message:
					result.failure.class === "start_invalid"
						? "Automatic stream start failed: configuration or device is invalid. Open Settings → System Logs for details."
						: "Automatic stream start failed. Open Settings → System Logs for details.",
				// The failure's own sentence, after the words that say the box tried
				// by itself: the key of a Start from the page does not say that.
				key: "notifications.streamAutostartFailed",
				params: {
					phase: result.failure.phase,
					class: result.failure.class,
					...(result.failure.captureCause !== undefined
						? { captureCause: result.failure.captureCause }
						: {}),
					...(TOLD_BY_CODE.has(result.failure.code)
						? { code: result.failure.code }
						: {}),
					retryState: result.failure.retriable ? "exhausted" : "not_retriable",
				},
			});
		}
		return;
	}
	if (result.result === "busy") {
		logger.info("autostart aborted", { result });
		if (current() && !streamRunningOrStarting())
			tellAutostartFailed({
				reason: "session_busy",
				message:
					"Automatic stream start failed because the device was busy. Try Start Stream when the device is ready. If it stays busy, open Settings → System Logs.",
				key: "notifications.streamAutostartBusyFailed",
				params: {
					phase: "params",
					class: "session_busy",
					retryState: "not_retriable",
				},
			});
		return;
	}
	if (result.result === "cancelled") {
		logger.info("autostart cancelled", { result });
		return;
	}

	logger.info("autostart complete");
}
