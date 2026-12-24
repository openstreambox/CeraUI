import { logger } from "../../helpers/logger.ts";
import { isShuttingDown } from "../../helpers/shutdown.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { emitEvent, emitEventOnce } from "../events/emit.ts";
import { reportActiveProfile } from "../remote-control/active-profile-reporter.ts";
import { ensureEncoderShutdownProtection } from "../system/shutdown-protection.ts";
import {
	hasStreamRuntimeObservation,
	noteStreamRuntimeObserved,
} from "../system/stream-reconciliation-latch.ts";
import { admitAndPrepareStreamStart } from "../system/update-orchestrator/runtime.ts";
import { notificationBroadcast } from "../ui/notifications.ts";
import { notifyWifiAdapterModeEdge } from "../wifi/wifi-adapter-mode-events.ts";
import { closeAdapterLeases } from "./adapter-leases.ts";
import {
	holdArmedStreamMarker,
	noteStreamStopped,
	readArmedStreamMarker,
} from "./armed-stream-marker.ts";
import { asrcProbeRemainingMs } from "./audio.ts";
import { noteAudioSourceStatus } from "./audio-source-silence.ts";
import { getLastCapabilities } from "./capabilities.ts";
import {
	broadcastConfigChangePhase,
	changeEngineRuntimeConfig,
} from "./config-change-bridge.ts";
import { onInputSwitchEnd } from "./config-change-staging.ts";
import { requestEngineReachabilityCheck } from "./engine-control-loss.ts";
import { currentRuntimeObservationUncertainty } from "./engine-runtime-observation.ts";
import { queryEngineRuntimeStreaming } from "./engine-runtime-state.ts";
import {
	engineMainStartedAt,
	engineStartedAfterMarker,
	engineUnitStopped,
	restartWedgedEngine,
	runningEngine,
} from "./engine-unit-state.ts";
import {
	createWedgeRecovery,
	WEDGE_PROBE_ASK_MS,
} from "./engine-wedge-recovery.ts";
import {
	beginLinkTeardownWait,
	countStartedStream,
	globalStreamHold,
	hasStreamingMutation,
	linkTeardownSettled,
	onModemHoldRelease,
	START_MODEM_ADMISSION_WAIT_MS,
	tryAcquireLifecycle,
} from "./lifecycle-admission.ts";
import { manualUpdateBlocksLaunch } from "./manual-update-gate.ts";
import {
	adoptOtaStreamingMarker,
	claimOtaMarkerForLaunch,
	clearOtaStreamingMarker,
	encoderOtaStreamLiveness,
	otaMarkerAwaitsIdleWitness,
	otaStreamMarkerWrittenAt,
	setOtaStreamingMarker,
} from "./ota-streaming-marker.ts";
import { relayRefusals } from "./recent-relay-session.ts";
import { awaitRecoveryBarrier, isRecoveryPending } from "./recovery-barrier.ts";
import {
	ownedSessionProcessesRemain,
	ownsSessionSender,
	unownedSenderCensus,
} from "./sender-ownership.ts";
import { newAttemptId } from "./start-failure-taxonomy.ts";
import {
	clearStreamStopOutcome,
	getStreamLifecycleState,
	noteStreamStopHandback,
	seedStreamLifecycleState,
	setStreamStopRestartRequired,
	updateStreamLifecycleState,
} from "./stream-lifecycle-status.ts";
import { publishStreamSessionUnconfirmed } from "./stream-liveness.ts";
import {
	type StreamSessionOrchestratorDeps,
	streamLiveness,
} from "./stream-session-orchestrator.ts";
import {
	getStartSuppressionContext,
	raiseStartTerminalNotice,
	reportStartRetry,
	reportStartTerminalFailure,
} from "./stream-start-retry-reporting.ts";
import { getIsStreaming, updateStatus } from "./streaming.ts";
import { getStreamingBackend } from "./streaming-engine.ts";
import { clearAutostartFailureNotice } from "./streamloop/autostart-failed-notice.ts";
import {
	retireGenerationResources,
	stopGeneration,
} from "./streamloop/session.ts";

const wedgeRecovery = createWedgeRecovery({
	running: runningEngine,
	ask: (onLateReply, current) =>
		getStreamingBackend().askEngineSessionOnce(
			WEDGE_PROBE_ASK_MS,
			onLateReply,
			current,
		),
	restart: restartWedgedEngine,
	senderCleared: () =>
		!ownedSessionProcessesRemain() && unownedSenderCensus() === "absent",
});

function recordEvent(publish: () => void): void {
	try {
		publish();
	} catch {
		// A record of the transition must not alter stream control or later hooks.
	}
}

function reportStreamEnded(
	cause: Parameters<typeof noteStreamStopped>[0],
	durationSec?: number,
): void {
	recordEvent(() =>
		emitEvent("stream_stopped", {
			cause,
			...(durationSec === undefined ? {} : { durationSec }),
		}),
	);
}

/**
 * Resume a restoration that was deferred, once the session is idle and no input
 * switch is running. A session that is not idle yet leaves the marker as it is.
 */
function resumeDeferredRestoration(): void {
	const pending = readArmedStreamMarker();
	if (pending?.deferredUntilIdle !== true || pending.attempt !== undefined)
		return;
	void import("./stream-restoration.ts")
		.then(async ({ runStreamRestoration, settleStreamRestoration }) => {
			// An engine-loss run may still be unwinding. Wait for it before
			// checking whether this witness still has an attempt to resume.
			await settleStreamRestoration();
			const armed = readArmedStreamMarker();
			if (
				armed?.armedAt !== pending.armedAt ||
				armed.deferredUntilIdle !== true ||
				armed.attempt !== undefined
			)
				return;
			// Re-use the confirmed observation. A silent engine cannot supply
			// the same witness again after reconciliation cleared the sentinel.
			await runStreamRestoration({
				expectedArmedAt: pending.armedAt,
				runtimeState: async () => streamLiveness(),
			});
		})
		.catch((error) =>
			logger.warn("deferred stream restoration failed", { error }),
		);
}
onInputSwitchEnd(resumeDeferredRestoration);

export const streamSessionProductionDeps: StreamSessionOrchestratorDeps = {
	initialLiveness: encoderOtaStreamLiveness,
	createAttemptId: newAttemptId,
	setStreamingStatus: (streaming) => {
		updateStatus(streaming);
		// Every commit to streaming comes through here, a launch of any origin
		// and a stream a read of the engine adopted alike. "The automatic start
		// failed" is out of date either way: the box has its stream now.
		// In the same turn: a later one would take the notice of an ending that
		// came after this stream.
		if (streaming) clearAutostartFailureNotice();
		// Its text says the picture keeps streaming, so it ends with the stream.
		else noteAudioSourceStatus(undefined);
	},
	noteStopHandback: noteStreamStopHandback,
	clearStopOutcome: clearStreamStopOutcome,
	setStopRestartRequired: setStreamStopRestartRequired,
	getStreamingStatus: getIsStreaming,
	stopRuntime: async (generation, confirmUnknown, request, deadline) => {
		await stopGeneration(generation, confirmUnknown, request, deadline);
		if (!shouldUseMocks() && unownedSenderCensus() !== "absent")
			throw new Error("sender_ownership_unproven");
	},
	queryRuntime: async () => {
		const runtime = await queryEngineRuntimeStreaming();
		if (
			!shouldUseMocks() &&
			runtime === "idle" &&
			unownedSenderCensus() !== "absent"
		) {
			currentRuntimeObservationUncertainty()();
			return "unknown";
		}
		return runtime;
	},
	onRuntimeObserved: noteStreamRuntimeObserved,
	hasRuntimeObservation: hasStreamRuntimeObservation,
	streamAuthority: () => getStreamingBackend().authorityPeer(),
	latestEngineInstance: () => getStreamingBackend().latestEngineInstance(),
	engineSessionsSeen: () => getStreamingBackend().engineSessionsSeen(),
	stopTarget: () => getStreamingBackend().stopTarget(),
	upgradeStop: (deadline) => getStreamingBackend().upgradeBoundStop(deadline),
	onEngineUnavailable: () => requestEngineReachabilityCheck("start"),
	canReconcileIdle: () =>
		shouldUseMocks() || unownedSenderCensus() === "absent",
	ownedSessionRemains: () => !shouldUseMocks() && ownedSessionProcessesRemain(),
	setLivenessUnconfirmed: (unconfirmed) => {
		// Clearing reopens the Wi-Fi mode restore that `is_streaming` alone gates.
		if (
			publishStreamSessionUnconfirmed(unconfirmed) &&
			!unconfirmed &&
			!getIsStreaming()
		)
			void notifyWifiAdapterModeEdge();
	},
	protectUnownedEngineSession: () => {
		// A running engine is enough to retire the carrying-only explanation,
		// but is not enough to establish successful data-path adoption.
		claimOtaMarkerForLaunch();
	},
	// Evidence from this process only: an attempt it launched is retained, a
	// live sender child with the configured executable runs, and the engine client
	// that acknowledged this process's Start is unchanged. The three are not bound
	// to one generation number; together they rule out a predecessor's session.
	canReconcileStreaming: (generation) =>
		shouldUseMocks() ||
		(generation !== undefined &&
			ownsSessionSender() &&
			getStreamingBackend().ownsLaunchedSession?.() === true),
	// A lost control connection retires this process's local resources only;
	// no Stop is sent, so the engine's session is settled by fresh evidence.
	retireRuntime: retireGenerationResources,
	seedLifecycleState: seedStreamLifecycleState,
	setLifecycleState: (state, profile) => {
		const previous = getStreamLifecycleState();
		updateStreamLifecycleState(
			state,
			getStreamingBackend().authorityPeer(),
			profile,
		);
		if (previous === "starting" && state === "streaming") {
			recordEvent(() => emitEvent("stream_started", {}));
		}
		if (
			previous === "reconfiguring" &&
			(state === "streaming" || state === "idle" || state === "reconciling")
		)
			recordEvent(() => emitEvent("stream_reconfigured", { outcome: state }));
		// Settled again: a hub that reconnected meanwhile hears the profile now.
		if (state === "idle" || state === "streaming")
			recordEvent(() => reportActiveProfile());
	},
	invariantViolation: (from, to) => {
		logger.error("stream-session illegal lifecycle transition", { from, to });
		notificationBroadcast(
			"stream_session_recovered",
			"warning",
			"The stream session entered an invalid lifecycle state and was recovered.",
			10,
			false,
			true,
		);
	},
	pendingGateRemainingMs: () => asrcProbeRemainingMs(),
	suppressionContext: getStartSuppressionContext,
	relayRefusals,
	// A reported loss sets this until the engine answers again.
	engineUnreachable: () => getLastCapabilities()?.engineUnavailable === true,
	reportRetry: reportStartRetry,
	reportTerminalFailure: reportStartTerminalFailure,
	raiseTerminalNotice: raiseStartTerminalNotice,
	changeRuntimeConfig: changeEngineRuntimeConfig,
	publishConfigChangePhase: broadcastConfigChangePhase,
	// Lazy graph edges retain initialization order; ownership is checked after import.
	onStreamCommitted: (current, source) => {
		countStartedStream();
		// Only the source bookkeeping needs a confirmed source; the rest runs anyway.
		if (source !== undefined)
			void import("./sources.ts")
				.then(({ noteStreamedSourceCommitted }) => {
					if (current()) noteStreamedSourceCommitted(source);
				})
				.catch((error) =>
					logger.warn("stream commit bookkeeping failed", { error }),
				);
		// A session runs again, so a "restart didn't finish" notice is out of date,
		// and a reconnect window has done its job.
		void import("./connection-restart.ts")
			.then(({ clearRestartFailureNotice }) => clearRestartFailureNotice())
			.catch((error) =>
				logger.warn("restart failure notice cleanup failed", { error }),
			);
		void import("./stream-reconnect-wiring.ts")
			.then(({ noteStreamCommittedForReconnect }) => {
				if (current()) noteStreamCommittedForReconnect();
			})
			.catch((error) =>
				logger.warn("reconnect window cleanup failed", { error }),
			);
		// A bond published between the spawn and this commit skipped its reload,
		// because nothing was marked streaming yet; deliver it now.
		void import("./srtla.ts")
			.then((srtla) => srtla.reloadOwedAtLaunchCommit(current))
			.catch((error) =>
				logger.warn("owed sender reload after commit failed", { error }),
			);
	},
	onStreamArmed: (current) => {
		void import("./stream-restoration.ts")
			.then(({ armStreamRestoration }) => {
				if (current()) armStreamRestoration();
			})
			.catch((error) =>
				logger.warn("stream restoration arming failed", { error }),
			);
	},
	ensureShutdownProtection: ensureEncoderShutdownProtection,
	claimLaunchMarker: () => claimOtaMarkerForLaunch(manualUpdateBlocksLaunch),
	admitLifecycle: () => tryAcquireLifecycle("streaming"),
	modemAdmissionWait: {
		held: () => linkTeardownSettled() !== undefined || hasStreamingMutation(),
		onRelease: onModemHoldRelease,
		beginWait: beginLinkTeardownWait,
		budgetMs: START_MODEM_ADMISSION_WAIT_MS,
	},
	awaitRecovery: awaitRecoveryBarrier,
	recoveryPending: isRecoveryPending,
	blockingMutation: globalStreamHold,
	senderAdmissionSafe: () =>
		shouldUseMocks() || unownedSenderCensus() === "absent",
	admitUpdate: admitAndPrepareStreamStart,
	onUpdateAdmissionTimeout: () => {
		void closeAdapterLeases();
	},
	markStreamingForOta: setOtaStreamingMarker,
	unmarkStreamingForOta: clearOtaStreamingMarker,
	confirmStreamingForOta: adoptOtaStreamingMarker,
	awaitsIdleWitness: otaMarkerAwaitsIdleWitness,
	silenceSettlesUnconfirmed: async () => {
		if (shouldUseMocks()) return false;
		// Without the stream's marker there is nothing to compare: no spawn.
		const written = otaStreamMarkerWrittenAt();
		if (written === undefined) return false;
		return engineStartedAfterMarker(await engineMainStartedAt(), written);
	},
	onReconciledIdle: resumeDeferredRestoration,
	engineStopped: () => engineUnitStopped(),
	shuttingDown: isShuttingDown,
	probeWedgedStop: async (stop) =>
		shouldUseMocks() ? "unknown" : wedgeRecovery.probe(stop),
	restartWedgedEngine: async (stop) => {
		if (shouldUseMocks()) throw new Error("engine_restart_unavailable");
		await wedgeRecovery.restart(stop);
	},
	onStreamStopped: (cause) => {
		noteStreamStopped(cause);
	},
	holdRestoration: () => holdArmedStreamMarker(),
	onStopConfirmed: reportStreamEnded,
	onStopFailed: () => recordEvent(() => emitEvent("stream_stop_failed", {})),
	onFailedApplyStreamEnd: (stream) => {
		let stored = false;
		recordEvent(() => {
			stored = emitEventOnce("stream_config_change_ended", {}, stream);
		});
		return stored;
	},
};
