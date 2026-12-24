// allow: SIZE_OK — the lifecycle state machine shares one ownership boundary.
import {
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
} from "@ceraui/cerastream";
import {
	CONFIG_CHANGE_REASON_DEADLINE,
	CONFIG_CHANGE_REASON_ENGINE_LOST,
	type ConfigChangePhase,
	type ConfigChangeResult,
	type ConfigChangeState,
	type LifecycleState,
	type StartFailure,
	type StartFailureClass,
	type StartFailurePhase,
	type StartResult,
	type StopResult,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import type { StreamStartUpdateAdmission } from "../system/update-orchestrator/runtime.ts";
import {
	RESTORATION_UNKNOWN_DEADLINE_MS,
	type StreamStopCause,
} from "./armed-stream-marker.ts";
import {
	AUTHORITY_STOP_BACKSTOP_MS,
	answerStopWithin,
	type BoundStream,
	needsMatchingStopRelease,
	peerChanged,
	STOP_CALLER_WAIT_MS,
	type StopFacts,
	StopPeerReplaced,
	type StopRequest,
	StreamReplacedDuringStop,
	StreamStopQuarantined,
	StreamStopUnconfirmed,
} from "./authority-stop.ts";
import { classifyConfigChangeDispatchError as classifyDispatchError } from "./config-change-bridge.ts";
import {
	captureRecoveryPending,
	getStagedConfigChange,
	inputSwitchPending,
	stagedChangeSettled,
} from "./config-change-staging.ts";
import { isEngineControlLoss } from "./engine-control-loss.ts";
import { withRuntimeObservationOwner } from "./engine-runtime-observation.ts";
import { createFailedApplyEnds } from "./failed-apply-end.ts";
import {
	type LifecycleAdmission,
	type LifecycleLease,
	MODEM_TRANSITION_ACTIVE,
} from "./lifecycle-admission.ts";
import {
	captureOperatorStopIntent,
	noteOperatorStopIntent,
	onOperatorStopIntent,
} from "./operator-stop-intent.ts";
import type { LaunchMarkerClaim } from "./ota-streaming-marker.ts";
import type { RelayRefusals } from "./recent-relay-session.ts";
import { onRecoveryBarrierRaised } from "./recovery-barrier.ts";
import {
	classifyStartFailure,
	type RetryPolicy,
	type SuppressionContext,
	typedManualUpdateFailure,
	typedStartFailure,
	typedUpdateInProgressFailure,
} from "./start-failure-taxonomy.ts";
import {
	ENGINE_TRANSITION_STOP_DEADLINE_MS,
	LOSS_HANDOFF_BOUND_MS,
	RECONFIGURE_DEADLINE_MS,
	RESTORATION_START_DEADLINE_MARGIN_MS,
	RESTORATION_START_DEADLINE_MS,
	STOP_DEADLINE_MS,
} from "./start-lifecycle-timing.ts";
import {
	type StopRequestDeadline,
	stopRequestDeadline,
} from "./stop-request-deadline.ts";
import { retirementState, retirementStep } from "./stop-retirement-state.ts";
import {
	type ConfirmedLaunchSource,
	type LaunchRollback,
	type StartPeer,
	type StartRequestEnd,
	withStreamLaunchOwnership,
} from "./stream-launch-ownership.ts";
import {
	bindStreamLaunchPending,
	bindStreamLiveness,
} from "./stream-liveness.ts";
import type { StreamProfile } from "./stream-profile.ts";
import {
	type CleanupDeadline,
	cleanupDeadline,
	createSessionCleanup,
	type SessionCleanupOptions,
} from "./stream-session-cleanup.ts";
import {
	createSessionOwnership,
	type SessionOwner,
} from "./stream-session-ownership.ts";
import { streamSessionProductionDeps } from "./stream-session-production.ts";
import {
	runStartWithRetry,
	type StartRetryDiagnostic,
} from "./stream-start-retry.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

export {
	RECONFIGURE_STOP_TIMEOUT_REASON,
	STREAM_LAUNCH_ORIGINS,
	type StreamLaunchOrigin,
} from "./stream-session-contract.ts";

import {
	INTERNAL_LAUNCH_ORIGINS,
	RECONFIGURE_STOP_TIMEOUT_REASON,
	type StreamLaunchOrigin,
} from "./stream-session-contract.ts";

export type StreamLaunchContext = {
	readonly attemptId: string;
	readonly generation: number;
	readonly origin: StreamLaunchOrigin;
	readonly cancelled: () => boolean;
	/** A Stop waits for this launch and settles what it leaves. */
	readonly stopSettlesLaunch?: () => boolean;
	readonly registerRollback?: (rollback: LaunchRollback) => void;
	/** The Start request is on the wire; `ended` settles as it ends. */
	readonly noteStartSent?: (
		ended: Promise<StartRequestEnd>,
		stopPreceded: () => boolean,
		peer: StartPeer,
	) => void;
	readonly confirmSource?: (source: ConfirmedLaunchSource) => void;
	readonly acceptProfile?: (profile: StreamProfile) => void;
	/** Shared by every launch retry of an admitted profile restart. */
	readonly profileRestart?: { firstWritten?: StreamProfile };
	/** The engine cancelled this launch's Start (`start_cancelled`). */
	readonly noteEngineCancelled?: () => void;
	/** This launch may write a Start to the engine from here on. */
	readonly noteStartMayBeWritten?: () => void;
};

type SessionStartResult = StartResult & {
	readonly acceptedProfile?: StreamProfile;
};

export type StreamStartRequest = {
	readonly origin: StreamLaunchOrigin;
	readonly launch: (context: StreamLaunchContext) => Promise<void>;
	/** Validate an admitted automatic start before arming any launch deadline. */
	readonly prepare?: (attemptId: string) => Promise<StartFailure | undefined>;
	/** Fence for intent accepted before the request reaches this owner. */
	readonly admissionCurrent?: () => boolean;
	readonly onAdmitted?: () => void;
	/**
	 * The caller says what a failed start means (the connection restart and
	 * the reconnect window): its retries and terminal failure are logged and
	 * recorded, but raise no start notice.
	 */
	readonly quietTerminalFailure?: boolean;
	/**
	 * Asked with a terminal failure before its start notice is raised. True:
	 * the caller holds the notice. It raises it with `raise` once it knows the
	 * failure stands, or lets it go when it says something else in its place
	 * (a Start that turns into a wait for its camera). The failure is logged
	 * and recorded either way.
	 */
	readonly holdTerminalNotice?: (
		failure: StartRetryDiagnostic,
		raise: () => void,
	) => boolean;
	/**
	 * Asked once more at the admission point, after any wait for a link
	 * teardown: false refuses the start as cancelled. For a caller whose start
	 * stops being wanted for its own reasons (restoration, when a reconnect
	 * window took over meanwhile).
	 */
	readonly stillWanted?: () => boolean;
	/**
	 * The launch deadline ended this Start, and the engine had cancelled it
	 * before the deadline answered (its rollback may still be draining). The
	 * result stays the deadline's failure, a cleanup timeout included;
	 * this tells an automatic caller (a restart, the reconnect window,
	 * restoration) that someone else ended the Start, so it does not retry.
	 */
	readonly onEngineCancelled?: () => void;
};

export type StreamSessionSnapshot = {
	readonly state: LifecycleState;
	readonly generation: number;
};

/**
 * The apply-now delta. Deliberately the fields that are baked into the graph at
 * build time — everything else is a live `reload-config`, not a transaction.
 */
export type StreamConfigChangeDelta = {
	readonly composition?:
		| import("@ceraui/cerastream").ChangeConfigParams["composition"]
		| null;
	readonly resolution?: string;
	readonly framerate?: number;
	readonly video_codec?: import("@ceraui/cerastream").ChangeConfigParams["codec"];
	readonly input_id?: import("@ceraui/cerastream").ChangeConfigParams["input_id"];
	readonly pipeline?: string;
	// The ENGINE owns the libuvc-release → re-enumeration-barrier → open
	// transaction a live mode switch needs, and rolls it back honestly. This
	// field is only how the operator's choice reaches it — never a second
	// transaction of CeraUI's own.
	readonly input_mode?: import("@ceraui/cerastream").ChangeConfigParams["input_mode"];
};

export type EngineConfigChangeOutcome =
	| {
			readonly phase: Exclude<ConfigChangePhase, "applying">;
			readonly reason?: string;
			readonly legacyReply?: true;
	  }
	| {
			readonly phase: "rejected";
			readonly reason: string;
	  };

export type ConfigChangePhaseEvent = {
	readonly attemptId: string;
	readonly phase: ConfigChangePhase;
	readonly reason?: string;
	/** An unscoped producer phase, not evidence for a CeraUI save. */
	readonly legacyEpoch?: number;
};

export type { StartRetryDiagnostic } from "./stream-start-retry.ts";

export type StreamSessionOrchestratorDeps = {
	readonly initialLiveness?: "idle" | "unknown" | (() => "idle" | "unknown");
	readonly createAttemptId: () => string;
	readonly setStreamingStatus: (streaming: boolean) => void;
	readonly setStopRestartRequired?: (required: boolean) => void;
	readonly noteStopHandback?: () => void;
	readonly clearStopOutcome?: () => void;
	readonly getStreamingStatus?: () => boolean;
	/**
	 * `deadline`: what is left of a queued explicit Stop's own deadline. It
	 * bounds only this Stop's engine request, and none is sent once it has
	 * expired.
	 */
	readonly stopRuntime: (
		generation: number,
		confirmUnknown?: boolean,
		request?: StopRequest,
		deadline?: StopRequestDeadline,
	) => Promise<void>;
	/** True while the backend holds a stream negotiated with `lifecycle-authority`. */
	readonly streamAuthority?: () => boolean;
	/**
	 * The instance id of the engine the box last connected to, undefined when
	 * that hello named none. A different named instance proves the engine a
	 * legacy Start was written to is gone.
	 */
	readonly latestEngineInstance?: () => string | undefined;
	/**
	 * How many status frames so far reported a session, leaving out those of
	 * connections older than the last Start's. A count past the one taken when a
	 * legacy Start was written means the engine reported a session since: no
	 * owed Start can open one beside it.
	 */
	readonly engineSessionsSeen?: () => number;
	/** The stream a Stop admitted now may write to. */
	readonly stopTarget?: () => BoundStream | undefined;
	/** A person's press joined the running Stop: its flight writes `operator`. */
	readonly upgradeStop?: (deadline: StopRequestDeadline) => void;
	readonly retireRuntime?: (generation: number) => Promise<void>;
	readonly queryRuntime: () => Promise<EngineRuntimeState>;
	readonly onRuntimeObserved?: () => void;
	readonly hasRuntimeObservation?: () => boolean;
	/** Reconciliation may retain only a session whose sender we still own. */
	readonly canReconcileStreaming?: (generation: number | undefined) => boolean;
	/** False while a sender this backend does not own is, or may be, present. */
	readonly senderAdmissionSafe?: () => boolean;
	readonly canReconcileIdle?: () => boolean;
	/**
	 * True while a child of this backend's stream session is still running. An
	 * authoritative engine idle then retires it through the session cleanup
	 * before the lifecycle may read idle, so no owned sender is orphaned and no
	 * later Start runs beside it.
	 */
	readonly ownedSessionRemains?: () => boolean;
	/** Mirrors `streamLiveness() === "unknown"` for interlocks outside the session. */
	readonly setLivenessUnconfirmed?: (unconfirmed: boolean) => void;
	/** Engine-session evidence protects the marker, without claiming media adoption. */
	readonly protectUnownedEngineSession?: () => void;
	readonly seedLifecycleState?: (state: LifecycleState) => void;
	readonly setLifecycleState?: (
		state: LifecycleState,
		profile?: StreamProfile,
	) => void;
	readonly invariantViolation?: (
		from: LifecycleState,
		to: LifecycleState,
	) => void;
	readonly stopDeadlineMs?: number;
	readonly reconfigureDeadlineMs?: number;
	readonly changeRuntimeConfig?: (
		delta: StreamConfigChangeDelta,
		attemptId: string,
		/** The attempt is still CeraUI's: false once its verdict was given up. */
		current: () => boolean,
		stageId?: string,
	) => Promise<EngineConfigChangeOutcome | undefined>;
	readonly publishConfigChangePhase?: (event: ConfigChangeState) => void;
	readonly scheduleTimeout?: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof globalThis.setTimeout> | number;
	readonly cancelTimeout?: (
		timer: ReturnType<typeof globalThis.setTimeout> | number,
	) => void;
	readonly scheduleLaunchDeadline?: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof globalThis.setTimeout> | number;
	readonly cancelLaunchDeadline?: (
		timer: ReturnType<typeof globalThis.setTimeout> | number,
	) => void;
	readonly pendingGateRemainingMs?: () => number;
	readonly retryPolicy?: RetryPolicy;
	readonly relayRefusals?: RelayRefusals;
	readonly now?: () => number;
	/**
	 * How long after a control-connection loss the lost generation's own
	 * session may still be Stopped automatically; defaults to the one-shot
	 * restoration window.
	 */
	readonly lossStopWindowMs?: number;
	readonly suppressionContext?: () => SuppressionContext;
	/**
	 * Whether the engine is known not to answer right now (gone, or coming
	 * back). Only words a refusal; it never admits a Start.
	 */
	readonly engineUnreachable?: () => boolean;
	readonly reportRetry?: (
		diagnostic: StartRetryDiagnostic,
		options?: { readonly notify?: boolean },
	) => void;
	readonly reportTerminalFailure?: (
		diagnostic: StartRetryDiagnostic,
		options?: { readonly notify?: boolean },
	) => void;
	/** The start notice `reportTerminalFailure` raises, by itself. */
	readonly raiseTerminalNotice?: (diagnostic: StartRetryDiagnostic) => void;
	/** A launch could not reach the engine (see `runStartWithRetry`). */
	readonly onEngineUnavailable?: () => void;
	/**
	 * Called once a launch has cleared the engine's outcome gate — the single
	 * moment a start is known to have really delivered, for every origin. It is
	 * deliberately NOT called from `reconcile()`: adopting a session the engine
	 * was already running is not a new commitment to anything.
	 */
	readonly onStreamCommitted?: (
		current: () => boolean,
		source: ConfirmedLaunchSource | undefined,
	) => void;
	/**
	 * Called at that same commit point to ARM the restoration marker. It is a
	 * second hook rather than more work inside `onStreamCommitted` because the
	 * two answer different questions — one remembers which DEVICE went live, the
	 * other remembers that a stream WAS live — and each has to be provable on its
	 * own.
	 */
	readonly onStreamArmed?: (current: () => boolean) => void;
	/**
	 * Called with the operator-or-machine CAUSE of every stop, before the stop
	 * itself runs. Without an explicit cause the marker cannot tell "the operator
	 * is done" from "the engine died" — and would either forget every crash or
	 * restart a stream the operator deliberately ended.
	 */
	readonly onStreamStopped?: (cause: StreamStopCause) => void;
	/**
	 * Names restoration's marker armed when an explicit Stop is admitted; the
	 * returned function spends that marker and keeps a newer one
	 * (holdArmedStreamMarker). Spent when a successor's Idle hands the Stop's
	 * admission back: that handback starts nothing, so the stream it displaced
	 * stays ended, and a later restoration must not bring it back.
	 */
	readonly holdRestoration?: () => () => void;
	readonly onStopConfirmed?: (
		cause: StreamStopCause,
		durationSec?: number,
	) => void;
	readonly onStopFailed?: () => void;
	/** Stores the Events row for a failed live settings change; `true` once stored. */
	readonly onFailedApplyStreamEnd?: (stream: string) => boolean;
	/**
	 * The LifecycleInterlock acquisition (`lifecycle-admission.ts`). ABSENT means
	 * "no interlock" — the lease is PROCESS-WIDE and `bun test` runs one process,
	 * so defaulting it on here would let any unit test that leaves a start
	 * pending strand every later test's admission. It is wired at the production
	 * singleton and proven through the real `streaming.start` procedure instead.
	 */
	readonly admitLifecycle?: () => LifecycleAdmission;
	/**
	 * Every origin waits for dead-bearer teardown and for active per-device
	 * mutations, within one budget. The box starts such mutations itself (it sets
	 * up the profile of a SIM that became readable late), and a refused restart
	 * leaves the stream it stopped down. Admission still refuses with
	 * `modem_transition_active` if a hold outlasts the budget.
	 */
	readonly modemAdmissionWait?: {
		readonly held: () => boolean;
		readonly onRelease: (listener: () => void) => () => void;
		/** Blocks new teardowns until the returned function runs. */
		readonly beginWait: () => () => void;
		readonly budgetMs: number;
	};
	/** Confirm the shutdown block before any media launch effect. */
	/** Last admission step, in the same tick as the launch. `carrying_only`
	 * when the OTA marker would still read carrying-only beside it; the Start is
	 * then refused like unavailable shutdown protection and gives that owner
	 * back. `manual_update` when, with the marker written, the image's manual OS
	 * updater holds its flag and the update lock; the Start is refused as an
	 * update in progress and the marker is put back. `unmarked` when no marker
	 * could be written where that updater is installed, or while it runs
	 * from anywhere; refused like `carrying_only`. */
	readonly claimLaunchMarker?: () => LaunchMarkerClaim;
	readonly ensureShutdownProtection?: (
		current: () => boolean,
		signal?: AbortSignal,
	) => boolean | Promise<boolean>;
	/**
	 * The modem-mutation replay barrier, wired at the production singleton for
	 * the same process-wide-state reason as `admitLifecycle`.
	 *
	 * `awaitRecovery` is what an INTERNAL boot origin does instead of failing:
	 * restoration converts an unhandled refusal into a terminal `start_failed`
	 * and retires its one-shot marker, and autostart records a failed result with
	 * no retry — so refusing either of them during replay does not defer the boot
	 * intent, it destroys it. EXTERNAL arrivals get the typed `recovery_pending`
	 * refusal instead, which costs the caller only a retry.
	 */
	readonly awaitRecovery?: () => Promise<void>;
	readonly recoveryPending?: () => boolean;
	/**
	 * A modem whose failed rollback holds GLOBAL stream autostart. Fail-closed:
	 * the device cannot say what state that modem is in, so it does not bond it.
	 */
	readonly blockingMutation?: (
		deferActiveMutation?: boolean,
	) => { readonly stableKey: string } | undefined;
	/**
	 * The update orchestrator's D8 admission check (Todo 37), consulted once
	 * every prior admission gate above has already passed — see the ordering
	 * note on `admittedStart` below for why. ABSENT means "no update
	 * orchestrator wired" (test default), matching every other admission dep
	 * on this type.
	 */
	readonly admitUpdate?: () => Promise<StreamStartUpdateAdmission>;
	/** Discard preparation for a timed-out Start that still owns admission. */
	readonly onUpdateAdmissionTimeout?: () => void;
	/**
	 * Sets/clears `/run/ceralive/streaming` — the same sentinel the image-side
	 * `ceralive-rauc-activate.sh` (Todo 28) checks before staging an OTA
	 * activation. Set once this launch is genuinely proceeding (past every
	 * admission gate); retained through parked, failed and unknown stops.
	 * Cleared only after confirmed idle/cleanup or a failed launch that never
	 * went live; reconciliation synchronizes it with authoritative engine truth.
	 */
	readonly markStreamingForOta?: (() => boolean) | (() => void);
	readonly unmarkStreamingForOta?: (() => boolean) | (() => void);
	/**
	 * Every commit to streaming, launched or adopted: the sentinel becomes the
	 * stream's whatever it said before. `markStreamingForOta` alone runs once
	 * per protection and may already have run for an unknown answer.
	 */
	readonly confirmStreamingForOta?: (() => boolean) | (() => void);
	/**
	 * True while the sentinel holds a carrying line an earlier backend process
	 * left and nothing here has confirmed it. Engine silence is not idle on its
	 * own; with that line it is, once heard on {@link SILENT_WITNESS_QUERIES}
	 * separate queries, because a running engine session reports its status.
	 */
	readonly awaitsIdleWitness?: () => boolean;
	/**
	 * True when a session left unconfirmed (`reconciling` or `stop_failed`,
	 * after a lost engine connection, a Stop the engine did not confirm, or a
	 * boot that found the stream's marker) ran on an engine process that is
	 * gone: production reads that the engine running now started after the
	 * stream's marker was last dated (every Start dispatch and every commit to
	 * streaming touch it). A restarted cerastream sends no status while idle,
	 * so without this every query stays `unknown` and the device shows a dead
	 * stream as live until an operator Stop. With it, a stricter form of the
	 * carrying-line witness applies: asked again for each of the two queries,
	 * each query silent and followed by the engine's valid answer naming no
	 * session (an answer that reports nothing, or a stopped unit, does not
	 * count); the idle commit still needs no unsupervised `srtla_send` and
	 * none of this process's encoder-session processes left.
	 */
	readonly silenceSettlesUnconfirmed?: () => Promise<boolean>;
	/** A previously unconfirmed session has reconciled to authoritative idle. */
	readonly onReconciledIdle?: () => void;
	/**
	 * True only when the engine provably has no process (its unit is stopped,
	 * failed or waiting to restart, with no main process). Asked only while an
	 * inherited line waits and the engine could not be heard, so an engine
	 * that stays down does not hold the line, and every update, until reboot.
	 */
	readonly engineStopped?: () => Promise<boolean>;
	/**
	 * After an operator Stop or a connection restart's own Stop timed out on a
	 * legacy engine: whether the engine process that took the Stop still holds
	 * its session (`wedged`), reports none (`released`, a late settle, or
	 * `sender_remains` while a sender is left), was replaced since the Stop
	 * (`replaced`, a restart is under way or done), or could not tell.
	 */
	readonly probeWedgedStop?: (stop: WedgedStop) => Promise<WedgeProbe>;
	/**
	 * Restarts that engine process; rejects unless a new one runs, with
	 * `WEDGE_RELEASED_LATE` when the engine proved idle before it was ended,
	 * which then was not touched, or `WEDGE_RELEASED_SENDER_REMAINS` when a
	 * sender was left over as well.
	 */
	readonly restartWedgedEngine?: (stop: WedgedStop) => Promise<void>;
	/** True once this process is terminating: no wedge restart and no restart's Start from then on. */
	readonly shuttingDown?: () => boolean;
	/** How long a timed-out Stop may still settle before the probe asks. */
	readonly wedgeSettleGraceMs?: number;
	/** Wall clock, which the engine unit's start time is read in. */
	readonly wallNow?: () => number;
};

/** What a wedge probe knows of the Stop that timed out. */
export type WedgedStop = {
	/** When the Stop was admitted, in epoch milliseconds. */
	readonly admittedAtMs: number;
	/**
	 * Whether this is still the wedge to end: false once a Start, an engine
	 * loss, a settle or this backend's shutdown took over. An operator Stop
	 * leaves it true: the recovery then runs for that Stop. Read right before
	 * the engine process is ended.
	 */
	readonly current: () => boolean;
};

export type WedgeProbe =
	| "wedged"
	| "released"
	| "sender_remains"
	| "replaced"
	| "unknown";

/**
 * Wedge restarts back off short, then long. After the only restart in the
 * budget window, the next one waits this long after it, so a second wedge
 * soon after a restart is back on air quickly.
 */
export const WEDGE_RESTART_SHORT_HOLD_OFF_MS = 20_000;

/**
 * After two or more restarts in the budget window, the next one waits this
 * long after the last. A wedge inside a hold-off waits for it to end rather
 * than staying off air.
 */
export const WEDGE_RESTART_HOLD_OFF_MS = 60_000;

/**
 * At most this many wedge restarts, failed ones included, within
 * `WEDGE_RESTART_BUDGET_WINDOW_MS`. A wedge past the budget is left failed
 * for the operator: no probe and no restart, so a wedge that keeps coming
 * back cannot loop. Five leaves room for a burst of wedges that each come
 * back on air (one every link restart or two on a flapping input) and still
 * stops a loop after five restarts, a few minutes at the long hold-off.
 */
export const WEDGE_RESTART_BUDGET = 5;

/** The sliding window the restart budget counts in. */
export const WEDGE_RESTART_BUDGET_WINDOW_MS = 10 * 60_000;

/**
 * A Stop whose sender cleanup still runs when its deadline ends is examined
 * once the cleanup frees the device, within this long.
 */
export const WEDGE_CLEANUP_WAIT_MS = 10_000;

/** A Stop that ended in its deadline gets this long to settle before the probe. */
export const WEDGE_SETTLE_GRACE_MS = 2_000;

/** A restart called off because the engine proved idle after the probe. */
export const WEDGE_RELEASED_LATE = "engine_released_late";

/** Called off the same way, but a sender is left, so the Stop is not proved. */
export const WEDGE_RELEASED_SENDER_REMAINS =
	"engine_released_late_sender_remains";

/**
 * Separate engine queries, each silent or finding no engine process, that
 * confirm an inherited carrying line. One query waits 2.5 s and a running
 * session reports status about every 2 s, so two give more than two of its
 * periods.
 */
export const SILENT_WITNESS_QUERIES = 2;

/**
 * How long a Start at boot waits for a read of the engine that is under way.
 * One read waits 2.5 s for the engine and an inherited line takes
 * {@link SILENT_WITNESS_QUERIES} of them, so this leaves room for both and for
 * an engine that answers late.
 */
export const RECONCILE_WAIT_MS = 10_000;

type ActiveAttempt = {
	readonly attemptId: string;
	readonly generation: number;
	cancelled: boolean;
	launchAdmitted: boolean;
	/** Some launch of this Start reached the point of writing a Start. */
	startMayBeWritten?: true;
	/** This Start failed with the engine's state left unknown. */
	failedUnresolved?: true;
	/** The engine reported a session during this Start that is not its own. */
	otherSessionSeen?: true;
	/** The facts of the Stop that cancelled this Start. */
	cancelFacts?: StopFacts;
	shutdownAdmission?: AbortController | undefined;
	cancelStop?: Promise<boolean>;
	cancelRetryWait?: () => void;
	/**
	 * Settles with the newest launch, kept only while the engine owes its answer.
	 * It tells whether the box gave up on that answer.
	 */
	unansweredStart?: Promise<StartRequestEnd> | undefined;
	/** A Stop waits for that launch and owns all cleanup after it. */
	stopSettlesLaunch?: true;
	/** The cancelling Stop's restart claim, granted at this Start's Idle. */
	claimRestart?: ClaimRestart | undefined;
	/** Settles once this Start returned and released its lifecycle lease. */
	readonly retired: Promise<void>;
};

type ActiveConfigChange = {
	readonly attemptId: string;
	admitted: boolean;
	settled: boolean;
	readonly settle: (outcome: EngineConfigChangeOutcome) => void;
};

type ClaimRestart = (owner: SessionOwner) => void;

type QueuedStop = {
	readonly promise: Promise<StopResult>;
	readonly facts: StopFacts;
	readonly claimRestart: ClaimRestart | undefined;
	readonly release: (result: StopResult | Promise<StopResult>) => void;
	readonly cancelDeadline: () => void;
};

/** A profile switch's Stop, and whether its release still grants the one restart. */
export type ProfileRestart = {
	readonly stopped: Promise<StopResult>;
	readonly current: () => boolean;
	/** The newest switch's restart returned: this release grants nothing more. */
	readonly retire: () => void;
	/** This call joined a grant another caller opened. */
	readonly joined?: true;
	/**
	 * After this call's own Stop timed out on a wedged legacy engine: restart
	 * the engine once and settle idle under this Stop. True once it settled:
	 * `current` then holds unless an operator Stop took the recovery over.
	 * Absent on a joined grant; once per grant, and inside the hold-off only
	 * once it has run out.
	 */
	readonly recoverWedge?: () => Promise<boolean>;
};

export type StreamSessionOrchestrator = {
	readonly streamLiveness: () => "streaming" | "idle" | "unknown";
	/** True while a Start's launch has not settled. */
	readonly launchPending: () => boolean;
	readonly start: (request: StreamStartRequest) => Promise<SessionStartResult>;
	readonly stop: (cause: StreamStopCause) => Promise<StopResult>;
	/** A press, and whether the Stop it joined was admitted on an authority peer. */
	readonly stopForCaller: (cause: StreamStopCause) => {
		readonly flight: Promise<StopResult>;
		readonly authority: boolean;
	};
	/** Undefined means confirmed idle. Unknown is not permission to retry a Stop. */
	readonly stopForProfileRestart: () =>
		| ProfileRestart
		| "unconfirmed"
		| undefined;
	readonly retireLostSession: () => Promise<void>;
	readonly reconcileLostSession: (current: () => boolean) => Promise<void>;
	readonly reconcile: (current?: () => boolean) => Promise<LifecycleState>;
	readonly snapshot: () => StreamSessionSnapshot;
	readonly captureLiveWriteFence: (requirement?: "settled") => () => boolean;
	readonly changeConfig: (
		delta: StreamConfigChangeDelta,
		stageId?: string,
	) => Promise<ConfigChangeResult>;
	/**
	 * Terminal-phase events observed on the ENGINE EVENT BUS, fed in so a
	 * transaction whose RPC never answers (the engine escalated and exited) still
	 * settles. Without this the `rollback_failed{teardown_timeout}` → engine-exit
	 * chain leaves the RPC rejecting on a dead socket and the UI stuck in
	 * `applying` until the outer deadline.
	 */
	readonly noteConfigChangePhase: (event: ConfigChangePhaseEvent) => void;
	readonly noteEngineStatus: (
		event: Extract<EventParams, { type: "status" }>,
	) => void;
};

const START_DEADLINE_ELAPSED = Symbol("start deadline elapsed");

function waitForModemHoldChange(
	onRelease: (listener: () => void) => () => void,
	ms: number,
): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const removeRelease = onRelease(resolve);
	const removeStop = onOperatorStopIntent(resolve);
	const removeRecovery = onRecoveryBarrierRaised(resolve);
	const timer = setTimeout(resolve, ms);
	return promise.finally(() => {
		clearTimeout(timer);
		removeRecovery();
		removeStop();
		removeRelease();
	});
}

/** A legacy Start on the wire, keyed to the engine it was written to. */
type OwedStart = {
	readonly instance: string | undefined;
	readonly ended: Promise<StartRequestEnd>;
	/** `engineSessionsSeen` when it was written. */
	readonly seen: number;
};

export function createStreamSessionOrchestrator(
	deps: StreamSessionOrchestratorDeps,
): StreamSessionOrchestrator {
	/**
	 * Legacy Starts whose answer the box does not have. The engine each was
	 * written to may still open its session, so no Idle that engine reports
	 * proves the device free. Each is set when the Start is written and outlives
	 * its launch and every Stop; only its answer, a session the engine reports
	 * or a replaced engine ends it.
	 */
	const owedStarts = new Set<OwedStart>();
	const sessionsSeen = () => deps.engineSessionsSeen?.() ?? 0;
	/**
	 * Drops the owed Starts a replacement, or a session the engine reported
	 * since, ended. True when one was dropped and none is left.
	 *
	 * The one proof of a replacement, for every path: the instance id of the
	 * engine the Start was written to and the id of the engine met last are both
	 * known and differ. An id missing on either side proves nothing, and neither
	 * does the process's age beside the stream's marker, which a stepped clock
	 * or a failed touch makes wrong. Such a Start stays owed until it is
	 * answered, a session shows or the backend restarts.
	 */
	const pruneOwedStarts = (): boolean => {
		const latest = deps.latestEngineInstance?.();
		const seen = sessionsSeen();
		let pruned = false;
		for (const owed of owedStarts)
			if (
				(latest !== undefined &&
					owed.instance !== undefined &&
					latest !== owed.instance) ||
				seen > owed.seen
			) {
				owedStarts.delete(owed);
				pruned = true;
			}
		return pruned && owedStarts.size === 0;
	};
	/** A state only a read of the engine moves on from. */
	const unsettled = () =>
		ownership.state === "reconciling" || ownership.state === "stop_failed";
	/**
	 * Whether an owed Start still holds idle. When this check is the one that
	 * ends the debt and the box is unsettled, the engine is read again, so a
	 * state the debt held settles whichever path saw the change.
	 */
	const startOwed = (): boolean => {
		if (pruneOwedStarts()) readOnceFree();
		return owedStarts.size > 0;
	};
	// The ownership's commit is the read that settles: it prunes without
	// scheduling another.
	const ownership = createSessionOwnership(deps, () => {
		pruneOwedStarts();
		return owedStarts.size > 0;
	});
	/**
	 * The debt just ended: an unsettled box reads the engine once no launch or
	 * cleanup blocks the read. A read attempted while one does would be spent,
	 * and nothing else reads the engine for a Start written and then lost.
	 */
	let readWanted = false;
	const readOnceFree = (): void => {
		if (readWanted || !unsettled()) return;
		readWanted = true;
		void (async () => {
			await Promise.resolve();
			for (;;) {
				const blocking = cleanup.settled() ?? ownership.launchesSettled();
				if (blocking === undefined || !unsettled()) break;
				await blocking.catch(() => undefined);
			}
			readWanted = false;
			if (unsettled()) void reconcile();
		})();
	};
	/** The answer came: the engine can be read again. */
	const answerOwedStart = (owed: OwedStart): void => {
		if (!owedStarts.delete(owed)) return;
		pruneOwedStarts();
		if (owedStarts.size === 0) readOnceFree();
	};
	/** The engine reports a session: no owed Start can open one beside it. */
	const sessionAnswersOwedStarts = (): void => {
		owedStarts.clear();
	};
	/** How the owed answers ended, once all have; undefined when none is owed. */
	const owedStartAnswers = (): Promise<StartRequestEnd> | undefined =>
		startOwed()
			? Promise.all([...owedStarts].map((owed) => owed.ended)).then((ends) =>
					ends.includes("lost") ? "lost" : "refused",
				)
			: undefined;
	let active: ActiveAttempt | undefined;
	let reconciliationEpoch = 0;
	let runtimeObservations = 0;
	/** Reads of the engine's state that it answered. */
	let runtimeAnswers = 0;
	/** Changes whenever the engine has answered, whichever check asked it. */
	const engineAnswers = () => runtimeAnswers + sessionsSeen();
	/** Retirements of the box's own session that hold it at `reconciling`. */
	let ownedRetirements = 0;
	/** Starts at boot waiting for a read of the engine to end. */
	const readEnded = new Set<() => void>();
	let currentObservation: (() => boolean) | undefined;
	let activeChange: ActiveConfigChange | undefined;
	type LiveStream = {
		readonly startedAt?: number;
		readonly binding?: Pick<BoundStream, "instance" | "id"> | undefined;
	};
	type StreamRun = {
		live?: LiveStream;
		legacyIndicator?: { readonly id: string; readonly cancel: () => void };
		queuedStop?: QueuedStop;
		capture?: {
			readonly timer: ReturnType<typeof globalThis.setTimeout> | number;
			parked?: QueuedStop;
		};
		loss?: {
			readonly ownsIntent: () => boolean;
			readonly live: LiveStream | undefined;
			retirement?: Promise<void>;
			cleaned: boolean;
		};
		/**
		 * A Stop of this stream found the engine gone: what the engine runs when
		 * it answers again settles that Stop, with nobody pressing Stop twice.
		 */
		stopLostEngine?: true;
	};
	let stream: StreamRun = {};
	const finishLegacyApply = (
		run: StreamRun,
		outcome: Omit<ConfigChangeState, "attemptId"> = { phase: "retired" },
	): void => {
		const ticket = run.legacyIndicator;
		if (ticket === undefined) return;
		delete run.legacyIndicator;
		ticket.cancel();
		deps.publishConfigChangePhase?.({ attemptId: ticket.id, ...outcome });
	};
	const newStream = () => {
		const retired = stream;
		stream = {};
		if (retired.capture !== undefined) cancelTimeout(retired.capture.timer);
		for (const parked of [retired.capture?.parked, retired.queuedStop]) {
			parked?.cancelDeadline();
			parked?.release({
				result: "stop_failed",
				reason: "release_unproven",
				confirmation: "unconfirmed",
			});
		}
		finishLegacyApply(retired);
	};
	type StopRecord = {
		readonly facts: StopFacts;
		readonly stream: StreamRun;
		flight?: Promise<StopResult>;
		held?: true;
		probing?: true;
		/** A background release check's probe, while it runs. */
		observing?: Promise<void>;
		reconcile?: true;
		/**
		 * This Stop's one wedge recovery, shared by the connection restart and
		 * every operator press that wants it; `recovering` while it runs.
		 */
		recovery?: Promise<SessionOwner | undefined>;
		recovering?: true;
		/**
		 * The Stop timed out and its caller is about to ask for the recovery: an
		 * operator press in between asks for the same one. Ends with that turn.
		 */
		recoveryDue?: true;
		/** When a person first joined this flight, which another Stop admitted. */
		operatorJoinedAt?: number;
	};
	let stopRecord: StopRecord | undefined;
	const flight = () => stopRecord?.flight;
	const hold = () => (stopRecord?.held === true ? stopRecord.facts : undefined);
	const ownStop = (facts: StopFacts): StopRecord => {
		if (stopRecord?.facts !== facts) stopRecord = { facts, stream };
		return stopRecord;
	};
	const quarantineResult = {
		result: "stop_failed",
		reason: "quarantined",
		confirmation: "restart_required",
	} as const satisfies StopResult;
	const lossRetirement = () => stream.loss?.retirement;
	// The generation this process launched and then retired locally after its
	// control connection was lost. Its engine session is this process's own,
	// even though the retirement ended the sender that carried it.
	let lossRetiredGeneration: number | undefined;
	// Whether that generation ran on an authority peer, and the engine instance
	// and stream it carried there: recovery may Stop only that same binding,
	// never one the engine has since bound, and never through the legacy route
	// once the peer no longer speaks authority.
	let lossRetiredAuthority = false;
	let lossRetiredBinding: { instance: string; id: string } | undefined;
	// When that loss was retired. The Stop it authorizes is bounded by the
	// one-shot restoration window: later evidence of a streaming session no
	// longer shows the same session, so it stays protected.
	// Set once the local retirement has settled: the Stop it guards can only run
	// after it, so a slow sender exit must not use up the window. Monotonic, so a
	// clock step at boot neither extends nor ends it.
	let lossRetiredAt: number | undefined;
	const now = deps.now ?? (() => performance.now());
	const wallNow = deps.wallNow ?? Date.now;
	const lossStopWindowMs =
		deps.lossStopWindowMs ?? RESTORATION_UNKNOWN_DEADLINE_MS;
	const stopDeadlineMs = deps.stopDeadlineMs ?? STOP_DEADLINE_MS;
	const reconfigureDeadlineMs =
		deps.reconfigureDeadlineMs ?? RECONFIGURE_DEADLINE_MS;
	const scheduleTimeout =
		deps.scheduleTimeout ??
		((callback: () => void, delayMs: number) =>
			globalThis.setTimeout(callback, delayMs));
	const cancelTimeout =
		deps.cancelTimeout ??
		((timer: ReturnType<typeof globalThis.setTimeout> | number) =>
			globalThis.clearTimeout(timer));
	const scheduleLaunchDeadline =
		deps.scheduleLaunchDeadline ??
		((callback: () => void, delayMs: number) =>
			globalThis.setTimeout(callback, delayMs));
	const cancelLaunchDeadline =
		deps.cancelLaunchDeadline ??
		((timer: ReturnType<typeof globalThis.setTimeout> | number) =>
			globalThis.clearTimeout(timer));
	const beforeStartDeadline = <T>(
		work: Promise<T>,
		deadline: number | undefined,
	): Promise<T | typeof START_DEADLINE_ELAPSED> => {
		if (deadline === undefined) return work;
		const expiry = Promise.withResolvers<typeof START_DEADLINE_ELAPSED>();
		const timer = scheduleLaunchDeadline(
			() => expiry.resolve(START_DEADLINE_ELAPSED),
			Math.max(0, deadline - now()),
		);
		return Promise.race([work, expiry.promise])
			.then((result) => (now() >= deadline ? START_DEADLINE_ELAPSED : result))
			.finally(() => cancelLaunchDeadline(timer));
	};

	const cleanup = createSessionCleanup(deps, {
		schedule: scheduleTimeout,
		cancel: cancelTimeout,
		deadlineMs: stopDeadlineMs,
		onRetired: () => {
			commitLateHandback();
			reconcileAfterStop();
		},
		now,
	});
	const applyEnds = createFailedApplyEnds(
		(id) => deps.onFailedApplyStreamEnd?.(id) ?? true,
	);
	const settledWithin = (
		pending: Promise<unknown>,
		ms: number,
	): Promise<void> => {
		const elapsed = Promise.withResolvers<void>();
		const timer = scheduleTimeout(elapsed.resolve, ms);
		return Promise.race([
			pending.then(() => undefined),
			elapsed.promise,
		]).finally(() => cancelTimeout(timer));
	};
	const stopWithinDeadline = (
		generation: number,
		options: SessionCleanupOptions = {},
		caller?: CleanupDeadline,
	) => {
		const request: StopRequest = options.request ?? {};
		const settled = cleanup.run(
			generation,
			{
				...options,
				request: {
					...request,
					noteQuarantined: () => {
						if (
							request.facts !== undefined &&
							stopRecord?.facts === request.facts &&
							stopRecord.stream === stream
						)
							retainQuarantine(request.facts);
					},
				},
				// Authority settlement bounds itself; this is only its backstop.
				...(request.facts?.authority === true
					? { deadlineMs: AUTHORITY_STOP_BACKSTOP_MS }
					: {}),
			},
			caller,
		);
		const { facts } = request;
		if (facts !== undefined) {
			// Registered before any caller's continuation, so reportStopRelease sees the claim.
			const read = () => {
				if (applyEnds.ended(facts)) facts.endClaimed = true;
			};
			void settled.then(read, read);
		}
		return settled;
	};
	const transition = ownership.transition;

	/** The marker each explicit Stop displaced, spent by its handback. */
	const restorationHolds = new WeakMap<StopFacts, () => void>();
	/** A Stop's facts, fixed at admission: everything later reads these, never the latest. */
	const admitStop = (cause: StreamStopCause | undefined): StopFacts => {
		const held = hold();
		if (held !== undefined) {
			held.cause = cause;
			return held;
		}
		const facts: StopFacts = {
			cause,
			authority: deps.streamAuthority?.() === true,
			target: deps.stopTarget?.(),
			retiringLive:
				deps.getStreamingStatus?.() === true ||
				ownership.state === "streaming" ||
				ownership.state === "reconfiguring",
		};
		// An explicit Stop names the stream it displaces; a retirement does not.
		const spend = cause === undefined ? undefined : deps.holdRestoration?.();
		if (spend !== undefined) restorationHolds.set(facts, spend);
		return facts;
	};
	const reportStopFailure = (facts: StopFacts): void => {
		if (facts.failureReported) return;
		facts.failureReported = true;
		deps.onStopFailed?.();
	};
	const reportEnd = (cause: StreamStopCause, stream: LiveStream): void => {
		const duration =
			stream.startedAt === undefined
				? undefined
				: Math.max(0, ((deps.now ?? Date.now)() - stream.startedAt) / 1000);
		deps.onStopConfirmed?.(cause, duration);
	};
	/** Stops whose release was proved, also after their own flight had failed. */
	const releasedStops = new WeakSet<StopFacts>();
	const reportStopRelease = ({ facts, stream: stopped }: StopRecord): void => {
		if (stream !== stopped) return;
		releasedStops.add(facts);
		newStream();
		if (!facts.retiringLive || facts.endClaimed) return;
		facts.retiringLive = false;
		reportEnd(facts.cause ?? "engine_loss", stopped.live ?? {});
	};
	/**
	 * Idle under a held retirement nobody asked for: the late witness a deferred
	 * restoration waits for. A Stop with a cause has its own follow-up.
	 */
	const noteRetirementIdle = ({ facts }: StopRecord): void => {
		if (facts.cause === undefined) deps.onReconciledIdle?.();
	};
	const commitStopHandback = (
		record: StopRecord,
		owner: SessionOwner,
	): boolean => {
		if (
			stopRecord !== record ||
			record.stream !== stream ||
			!ownership.owns(owner)
		)
			return false;
		reportStopFailure(record.facts);
		// Historical verdict first; Idle only reopens admission.
		deps.noteStopHandback?.();
		if (
			!ownership.commit(owner, "idle", "idle") ||
			ownership.streamLiveness() !== "idle"
		)
			return false;
		stopRecord = undefined;
		active = undefined;
		newStream();
		// Nothing restarts the stream this Stop displaced: neither may restoration.
		restorationHolds.get(record.facts)?.();
		deps.onRuntimeObserved?.();
		deps.setStopRestartRequired?.(false);
		noteRetirementIdle(record);
		return true;
	};
	/**
	 * A Stop found the engine gone, whether it went down before the Stop
	 * connected or while it stopped. Once the local sender is retired nothing of
	 * the stream leaves the box, so the streaming flag clears now. Liveness stays
	 * unknown, and the device protected, until the engine answers again.
	 */
	const noteStopEngineLoss = (record: StopRecord, error: unknown): void => {
		if (!isEngineControlLoss(error)) return;
		if (stopRecord !== record || record.stream !== stream) return;
		// A Start still owed its answer may yet open its session on this same
		// engine, so its Idle proves nothing: the debt settles that Stop.
		pruneOwedStarts();
		if (owedStarts.size > 0) return;
		stream.stopLostEngine = true;
		if (record.facts.swept === true) deps.setStreamingStatus(false);
	};
	const retainStopEvidence = (facts: StopFacts, error: unknown): void => {
		if (error instanceof StreamStopQuarantined) retainQuarantine(facts);
		if (error instanceof StopPeerReplaced) facts.replacement = true;
		if (
			needsMatchingStopRelease(error, facts.target) ||
			facts.legacy !== undefined
		)
			ownStop(facts).held = true;
		// Before the failure is reported: a press may answer that report.
		if (
			stopRecord?.facts === facts &&
			stopRecord.held === true &&
			facts.legacy !== undefined &&
			!facts.authority &&
			!facts.quarantined &&
			deps.probeWedgedStop !== undefined &&
			deps.restartWedgedEngine !== undefined &&
			error instanceof Error &&
			error.message === "stop_timeout" &&
			operatorMayRecover(stopRecord)
		)
			stopRecord.recoveryDue = true;
		reportStopFailure(facts);
	};
	const retainQuarantine = (facts: StopFacts): void => {
		facts.quarantined = true;
		ownStop(facts).held = true;
		deps.setStopRestartRequired?.(true);
		reportStopFailure(facts);
	};

	/** The Stop that cancelled a Start travels with its result. */
	const cancelledStart = (attempt: ActiveAttempt): StartResult => {
		const stopCause = attempt.cancelFacts?.cause;
		return {
			result: "cancelled",
			attemptId: attempt.attemptId,
			...(stopCause === undefined ? {} : { stopCause }),
		};
	};

	/** A cut Start's Idle is release proof: a profile switch's own Stop may restart from it. */
	const idleCancelled = (attempt: ActiveAttempt, owner: SessionOwner): void => {
		// A Stop that waits for this launch settles it.
		if (attempt.stopSettlesLaunch) return;
		if (active !== attempt || !ownership.commit(owner, "idle", "idle")) return;
		active = undefined;
		newStream();
		if (attempt.cancelFacts?.cause === "reconfigure")
			attempt.claimRestart?.(owner);
	};

	const finishCancelled = async (
		attempt: ActiveAttempt,
		liveness: "idle" | "unknown",
		byEngine = false,
	): Promise<StartResult> => {
		const cancelled = (): StartResult => cancelledStart(attempt);
		if (active !== attempt) return cancelled();
		// That Stop settles this launch once its runtime work has drained.
		if (attempt.stopSettlesLaunch) return cancelled();
		// Cancellation must not race the engine mutex that parked the operator Stop.
		const parked = stream.capture?.parked ?? stream.queuedStop;
		const parkedResult =
			parked === undefined ? undefined : await parked.promise;
		if (active !== attempt) return cancelled();
		const owner = ownership.capture();
		if (byEngine) {
			// The engine ended this Start: only a Stop already ours may settle it, never a second one.
			if (
				parkedResult?.result === "stopped" ||
				(await attempt.cancelStop) === true
			)
				idleCancelled(attempt, owner);
			else if (active === attempt && ownership.owns(owner)) {
				if (ownership.state === "stopping") transition("stop_failed");
				if (ownership.commit(owner, "reconciling", "unknown")) void reconcile();
			}
			return cancelled();
		}
		const cancelFacts = attempt.cancelFacts;
		try {
			if (cancelFacts?.authority === true && attempt.cancelStop !== undefined) {
				// The Stop that cancelled this Start owns its cleanup: never a second one.
				if ((await attempt.cancelStop) !== true)
					throw new Error("stop_unconfirmed");
			} else if (parkedResult?.result !== "stopped") {
				// An unsettled launch joins its already-running cleanup. Waiting for
				// that cleanup to leave first would turn the join into another Stop.
				const joining = liveness !== "idle" && cleanup.pending;
				const stopped = joining ? undefined : await attempt.cancelStop;
				if (active !== attempt || !ownership.owns(owner)) return cancelled();
				if (liveness !== "idle" || stopped !== true) {
					if (hold()?.legacy !== undefined)
						throw new StreamStopUnconfirmed("release_unproven");
					await stopWithinDeadline(attempt.generation, {
						confirmUnknown: cancelFacts?.cause === "operator",
						request: { facts: cancelFacts ?? admitStop(undefined) },
					});
				}
			}
			idleCancelled(attempt, owner);
		} catch (error) {
			if (active === attempt && ownership.owns(owner)) {
				if (ownership.state === "stopping") transition("stop_failed");
				ownership.commit(owner, "reconciling", "unknown");
			}
			logger.warn("cancelled stream cleanup remains unknown", {
				attemptId: attempt.attemptId,
				error,
			});
		}
		return cancelled();
	};

	const refuseStart = (
		attemptId: string,
		failureClass: StartFailureClass,
		code: string,
		phase: StartFailurePhase = "params",
	): StartResult => ({
		result: "failed",
		attemptId,
		failure: typedStartFailure(attemptId, phase, failureClass, code),
	});

	/**
	 * The device cannot say whether a stream still runs, and the engine that
	 * would know does not answer. That is no duplicate Start, so a person hears
	 * the reason instead of `busy`. A quarantined Stop waits for more than the
	 * engine's next answer and keeps `busy`. `engineUnreachable` is cached and
	 * can lag behind an engine that came back, so an answer since the Start was
	 * pressed (`answersBefore`) outweighs it.
	 */
	const heldByUnreachableEngine = (answersBefore: number): boolean =>
		unsettled() &&
		flight() === undefined &&
		!ownership.launchPending &&
		!cleanup.pending &&
		hold()?.quarantined !== true &&
		engineAnswers() === answersBefore &&
		deps.engineUnreachable?.() === true;

	// A read that still holds the session at `reconciling`, up to the end of
	// the cleanup of the box's own session that it may lead to. One that was
	// superseded and whose engine query is still open does not count once the
	// state has moved on.
	const engineReadUnderWay = (): boolean =>
		(runtimeObservations > 0 || ownedRetirements > 0) &&
		ownership.state === "reconciling";
	const wakeReadWaiters = (): void => {
		for (const wake of readEnded) wake();
		readEnded.clear();
	};
	/** Whether the read under way ended before `waitMs` had passed. */
	const engineReadEndedWithin = async (waitMs: number): Promise<boolean> => {
		let elapsed = false;
		let wake: (() => void) | undefined;
		const timer = setTimeout(() => {
			elapsed = true;
			wake?.();
		}, waitMs);
		try {
			while (engineReadUnderWay() && !elapsed)
				await new Promise<void>((resolve) => {
					wake = resolve;
					readEnded.add(resolve);
				});
		} finally {
			clearTimeout(timer);
			if (wake !== undefined) readEnded.delete(wake);
		}
		return !engineReadUnderWay();
	};

	const start = async (
		request: StreamStartRequest,
	): Promise<SessionStartResult> => {
		const currentIntent = captureOperatorStopIntent();
		const answersBefore = engineAnswers();
		const attemptId = deps.createAttemptId();
		const restoration = request.origin === "restoration";
		const launchDeadlineAt = restoration
			? now() +
				RESTORATION_START_DEADLINE_MS -
				stopDeadlineMs -
				RESTORATION_START_DEADLINE_MARGIN_MS
			: undefined;
		const admissionTimedOut = () =>
			currentIntent()
				? refuseStart(attemptId, "start_timeout", "start_admission_deadline")
				: ({ result: "cancelled", attemptId, stopCause: "operator" } as const);

		// The barrier is consulted BEFORE the duplicate-start check, because it is
		// the only gate whose internal answer is to WAIT: awaiting first means an
		// internal origin is judged against the state replay left behind rather
		// than the one it raced.
		if (INTERNAL_LAUNCH_ORIGINS.has(request.origin)) {
			const recovery = deps.awaitRecovery?.();
			if (
				recovery !== undefined &&
				(await beforeStartDeadline(recovery, launchDeadlineAt)) ===
					START_DEADLINE_ELAPSED
			)
				return admissionTimedOut();
		} else if (deps.recoveryPending?.() === true) {
			return refuseStart(attemptId, "recovery_pending", "recovery_pending");
		}

		// The Start at boot is asked once and nobody retries it, and a read of
		// the engine that is under way (the boot restoration's, a reconnect's)
		// holds the session at `reconciling` only until the engine answers. So
		// this origin waits for that answer, up to a limit, and is then judged
		// on the state it finds: a stream the read adopted still refuses it.
		if (
			request.origin === "autostart" &&
			engineReadUnderWay() &&
			!(await engineReadEndedWithin(RECONCILE_WAIT_MS))
		)
			logger.warn(
				"start at boot stopped waiting for the engine to say what it runs",
				{ attemptId, waitedMs: RECONCILE_WAIT_MS },
			);

		// Only an operator Stop moves this intent.
		if (!currentIntent())
			return { result: "cancelled", attemptId, stopCause: "operator" };
		// A change that is still running is left to the modem wait below.
		const wait = deps.modemAdmissionWait;
		const changeRunning = wait?.held() === true;
		const blocked = deps.blockingMutation?.(true);
		if (blocked !== undefined) {
			return refuseStart(attemptId, "mutation_blocked", blocked.stableKey);
		}
		if (
			ownership.generation === 0 &&
			ownership.state === "reconciling" &&
			runtimeObservations === 0 &&
			!cleanup.pending &&
			flight() === undefined
		) {
			if (
				(await beforeStartDeadline(reconcile(), launchDeadlineAt)) ===
				START_DEADLINE_ELAPSED
			)
				return admissionTimedOut();
		}
		if (
			!cleanup.pending &&
			flight() === undefined &&
			!ownership.launchPending &&
			ownership.state === "streaming" &&
			deps.getStreamingStatus?.() === false
		) {
			if (
				(await beforeStartDeadline(reconcile(), launchDeadlineAt)) ===
				START_DEADLINE_ELAPSED
			)
				return admissionTimedOut();
		}
		// A Stop that found the engine gone waits for the engine's next answer. A
		// Start asks for it now rather than wait for the reconnect loop, or joins
		// the reading already under way: an engine that came back with no stream
		// frees the device and this Start goes ahead; one that is still down, or
		// runs a stream, leaves the refusal below in place.
		const releaseCheck = stopRecord?.observing;
		if (
			stream.stopLostEngine === true &&
			unsettled() &&
			flight() === undefined &&
			!ownership.launchPending &&
			// A release check is itself the cleanup that is pending.
			(releaseCheck !== undefined || !cleanup.pending)
		) {
			const reading =
				releaseCheck ??
				(engineReadUnderWay()
					? engineReadEndedWithin(RECONCILE_WAIT_MS)
					: reconcile());
			if (
				(await beforeStartDeadline<unknown>(reading, launchDeadlineAt)) ===
				START_DEADLINE_ELAPSED
			)
				return admissionTimedOut();
		}
		// The cached outage can be older than the engine's last answer, for example
		// when the read above adopted a stream that is not this process's. A person
		// is told the engine does not answer only after it was asked for this Start.
		// A lost session keeps its own recovery.
		if (
			(request.origin === "ui" || request.origin === "remote-control") &&
			ownership.state === "reconciling" &&
			stream.loss === undefined &&
			stream.stopLostEngine !== true &&
			heldByUnreachableEngine(answersBefore)
		) {
			const reading = engineReadUnderWay()
				? engineReadEndedWithin(RECONCILE_WAIT_MS)
				: reconcile();
			if (
				(await beforeStartDeadline<unknown>(reading, launchDeadlineAt)) ===
				START_DEADLINE_ELAPSED
			)
				return admissionTimedOut();
		}
		// A Stop can leave a cut change's verdict owed, whichever path idled. A Start
		// that carries a person's values (Go Live, a dashboard Start, their retries)
		// is refused until it settles, never merged with it; an internal start sends
		// no values and reads the settled config after waiting. A restoration waits
		// only within its launch deadline.
		const changeSettled = stagedChangeSettled();
		if (changeSettled !== undefined && ownership.state === "idle") {
			if (request.origin === "ui" || request.origin === "remote-control")
				return { result: "busy", attemptId, reason: "change_settling" };
			if (
				(await beforeStartDeadline(changeSettled, launchDeadlineAt)) ===
				START_DEADLINE_ELAPSED
			)
				return admissionTimedOut();
		}
		if (captureRecoveryPending()) {
			const verdict = await beforeStartDeadline(
				import("./config-change-reconcile-wiring.ts").then(
					({ runInflightConfigChangeReconciliation }) =>
						runInflightConfigChangeReconciliation(),
				),
				launchDeadlineAt,
			);
			if (verdict === START_DEADLINE_ELAPSED) return admissionTimedOut();
			// A proved install can supersede the values a caller already
			// submitted. Only permanent uncertainty leaves that intent intact.
			if (
				captureRecoveryPending() ||
				((request.origin === "ui" || request.origin === "remote-control") &&
					verdict === "persisted_candidate")
			)
				return { result: "busy", attemptId, reason: "change_settling" };
		}

		// Modem holds share one wait budget. Check again after
		// every wake; the loop's last ask, the end of the wait and the admission
		// below run with no await between them, so a new teardown cannot slip in.
		// With no eligible hold there is no await.
		// A Start on a live stream is a duplicate and is answered at once.
		const firstHold = ownership.state !== "streaming" && wait?.held() === true;
		if (wait !== undefined && firstHold) {
			const endWait = wait.beginWait();
			// Monotonic: an NTP step at boot must not end the wait early.
			const deadline = Math.min(
				now() + wait.budgetMs,
				launchDeadlineAt ?? Infinity,
			);
			try {
				while (
					currentIntent() &&
					deps.recoveryPending?.() !== true &&
					now() < deadline &&
					wait.held()
				)
					await waitForModemHoldChange(wait.onRelease, deadline - now());
			} finally {
				endWait();
			}
		}

		if (!currentIntent())
			return { result: "cancelled", attemptId, stopCause: "operator" };
		if (inputSwitchPending())
			return { result: "busy", attemptId, reason: "change_settling" };
		// The caller's own fence is not necessarily a Stop.
		if (request.admissionCurrent?.() === false)
			return { result: "cancelled", attemptId };
		if (request.stillWanted?.() === false)
			return { result: "cancelled", attemptId };
		if (changeRunning || firstHold || restoration) {
			// Settlement may have raised the replay barrier or published a block. A
			// change that outlasted the wait is refused by the admission below.
			if (deps.recoveryPending?.() === true)
				return refuseStart(attemptId, "recovery_pending", "recovery_pending");
			const blocked = deps.blockingMutation?.(true);
			if (blocked !== undefined)
				return refuseStart(attemptId, "mutation_blocked", blocked.stableKey);
		}
		if (launchDeadlineAt !== undefined && now() >= launchDeadlineAt)
			return admissionTimedOut();
		// Read the debt first: a press is a read, and a debt it finds paid (a
		// named replacement, a sighting) kicks the reconcile that frees a box
		// held for it, even though this press still answers busy.
		const owed = startOwed();
		if (
			ownership.state !== "idle" ||
			ownership.streamLiveness() !== "idle" ||
			hold() !== undefined ||
			cleanup.pending ||
			flight() !== undefined ||
			ownership.launchPending ||
			owed
		) {
			// The device's own Starts act on `busy` and retry by themselves.
			if (
				(request.origin === "ui" || request.origin === "remote-control") &&
				heldByUnreachableEngine(answersBefore)
			)
				return refuseStart(
					attemptId,
					"engine_unavailable",
					"engine_unreachable",
					"connect",
				);
			return { result: "busy", attemptId };
		}

		// The interlock is consulted HERE and nowhere else: after the
		// duplicate-start rejection above (so a genuine duplicate keeps its own
		// `busy` → START_IN_PROGRESS rather than decaying into a generic
		// lease-busy answer) and before the attempt goes in-flight below, because
		// a modem re-enumeration admitted alongside it would tear a bond link out
		// from under a launch that has already spawned the sender.
		const admission = deps.admitLifecycle?.();
		if (admission?.admitted === false) {
			// `start_invalid` renders as "check your settings", which is wrong
			// advice for a modem that is re-enumerating — nothing is misconfigured.
			const failureClass =
				admission.refusal === MODEM_TRANSITION_ACTIVE
					? "modem_transition_active"
					: "start_invalid";
			return refuseStart(attemptId, failureClass, admission.refusal);
		}
		// A cut Start retires once its lease is free; a profile restart waits for that.
		const retirement = Promise.withResolvers<void>();
		const ticket = { attemptId, retired: retirement.promise };
		// An answer given at the deadline does not end the Start: the lease and the
		// retirement stay with it until it settles.
		const earlyResponse =
			launchDeadlineAt === undefined
				? undefined
				: Promise.withResolvers<SessionStartResult>();
		const admittedOrRefused = async (): Promise<SessionStartResult> =>
			refuseUnownedSender(attemptId) ??
			(await admittedStart(
				ticket,
				request,
				currentIntent,
				launchDeadlineAt,
				earlyResponse?.resolve,
			));
		const completion = (
			admission === undefined
				? admittedOrRefused()
				: releasingLease(admission.lease, admittedOrRefused)
		).finally(retirement.resolve);
		return await (earlyResponse === undefined
			? completion
			: Promise.race([completion, earlyResponse.promise]));
	};

	/**
	 * The census is an admission check, consulted after the lifecycle interlock so
	 * forwarding and modem transitions keep their own answers. It refuses only this
	 * Start: the lifecycle and shutdown protection are left as they are, because a
	 * name match is not evidence about this backend's session.
	 */
	const refuseUnownedSender = (attemptId: string): StartResult | undefined =>
		deps.senderAdmissionSafe?.() === false
			? refuseStart(attemptId, "start_invalid", "sender_ownership_unproven")
			: undefined;

	/**
	 * The lease is released on EVERY exit of the admission — including a throw —
	 * so a launch that blows up mid-flight can never leave a modem transition
	 * permanently refused.
	 */
	const releasingLease = async (
		lease: LifecycleLease,
		run: () => Promise<SessionStartResult>,
	): Promise<SessionStartResult> => {
		try {
			return await run();
		} finally {
			lease.release();
		}
	};

	const admittedStart = async (
		{
			attemptId,
			retired,
		}: { readonly attemptId: string; readonly retired: Promise<void> },
		request: StreamStartRequest,
		currentIntent: () => boolean,
		launchDeadlineAt: number | undefined,
		answerBeforeSettlement: ((result: StartResult) => void) | undefined,
	): Promise<SessionStartResult> => {
		const owner = ownership.begin();
		stopRecord = undefined;
		newStream();
		deps.clearStopOutcome?.();
		// Only an admitted Start replaces the lost session; a refused or busy one
		// leaves its recovery record alone.
		lossRetiredGeneration = undefined;
		const attempt: ActiveAttempt = {
			attemptId,
			generation: owner.generation,
			cancelled: false,
			launchAdmitted: false,
			retired,
		};
		active = attempt;
		request.onAdmitted?.();
		transition("starting");
		// D8 may yield even on an idle device. Stop must own this generation
		// before that await, and a cancelled admission must never mark or launch.
		try {
			const pendingUpdate = deps.admitUpdate?.();
			const updateAdmission =
				pendingUpdate === undefined
					? undefined
					: await beforeStartDeadline(pendingUpdate, launchDeadlineAt);
			const cancelled =
				attempt.cancelled || active !== attempt || !ownership.owns(owner);
			if (updateAdmission === START_DEADLINE_ELAPSED) {
				const result: StartResult = cancelled
					? cancelledStart(attempt)
					: refuseStart(attemptId, "start_timeout", "start_admission_deadline");
				answerBeforeSettlement?.(result);
				// D8 may already be terminating or restarting RAUC. The deadline
				// ends the caller's wait. Only D8 settlement releases the lease.
				try {
					if (!cancelled) deps.onUpdateAdmissionTimeout?.();
				} finally {
					await pendingUpdate?.catch(() => undefined);
				}
				return result;
			}
			if (cancelled) return cancelledStart(attempt);
			if (updateAdmission !== undefined && !updateAdmission.allowed) {
				return {
					result: "failed",
					attemptId,
					failure: typedUpdateInProgressFailure(attemptId, updateAdmission),
				};
			}
			if (request.prepare !== undefined) {
				const failure = await request.prepare(attemptId);
				if (attempt.cancelled || active !== attempt || !ownership.owns(owner))
					return cancelledStart(attempt);
				if (failure !== undefined)
					return { result: "failed", attemptId, failure };
			}
			attempt.shutdownAdmission = new AbortController();
			const protectionResult = deps.ensureShutdownProtection?.(
				() => !attempt.cancelled && active === attempt && ownership.owns(owner),
				attempt.shutdownAdmission.signal,
			);
			const shutdownProtected =
				typeof protectionResult === "object"
					? await beforeStartDeadline(protectionResult, launchDeadlineAt)
					: protectionResult;
			if (attempt.cancelled || active !== attempt || !ownership.owns(owner))
				return cancelledStart(attempt);
			if (
				shutdownProtected === START_DEADLINE_ELAPSED ||
				(launchDeadlineAt !== undefined && now() >= launchDeadlineAt)
			) {
				attempt.shutdownAdmission.abort();
				return refuseStart(
					attemptId,
					"start_timeout",
					"start_admission_deadline",
				);
			}
			const markerClaim =
				shutdownProtected === false ? undefined : deps.claimLaunchMarker?.();
			if (
				shutdownProtected === false ||
				(markerClaim !== undefined && markerClaim !== "claimed")
			) {
				// A refused marker claim gives back the owner this Start introduced.
				if (shutdownProtected !== false) attempt.shutdownAdmission.abort();
				return {
					result: "failed",
					attemptId,
					failure:
						markerClaim === "manual_update"
							? typedManualUpdateFailure(attemptId)
							: typedStartFailure(
									attemptId,
									"params",
									"start_invalid",
									"Shutdown protection is unavailable. Please try again.",
								),
				};
			}
			attempt.launchAdmitted = true;
			attempt.shutdownAdmission = undefined;
		} finally {
			if (
				!attempt.launchAdmitted &&
				active === attempt &&
				ownership.owns(owner)
			) {
				if (transition("idle")) active = undefined;
			}
		}
		ownership.protect();
		const deadlineCancelledLaunches = new Set<number>();
		const engineCancelledLaunches = new Set<number>();
		let launchRollback: LaunchRollback | undefined;
		let startRequest: Promise<StartRequestEnd> | undefined;
		let startEnd: StartRequestEnd | undefined;
		let stopPrecededAnswer = () => false;
		let launchRetired: Promise<void> = Promise.resolve();
		let confirmedSource: ConfirmedLaunchSource | undefined;
		let acceptedProfile: StreamProfile | undefined;
		const profileRestart: StreamLaunchContext["profileRestart"] =
			request.origin === "set-profile" ? {} : undefined;

		const launchResult = await runStartWithRetry({
			attemptId,
			launch: (launchNumber) => {
				launchRollback = undefined;
				startRequest = undefined;
				startEnd = undefined;
				stopPrecededAnswer = () => false;
				confirmedSource = undefined;
				acceptedProfile = undefined;
				const settled = Promise.withResolvers<StartRequestEnd>();
				let requestEnd: StartRequestEnd = "refused";
				const answered = () => {
					if (attempt.unansweredStart === settled.promise)
						attempt.unansweredStart = undefined;
				};
				const context: StreamLaunchContext = {
					attemptId,
					generation: attempt.generation,
					origin: request.origin,
					...(profileRestart !== undefined && { profileRestart }),
					cancelled: () =>
						attempt.cancelled ||
						active !== attempt ||
						deadlineCancelledLaunches.has(launchNumber),
					stopSettlesLaunch: () => attempt.stopSettlesLaunch === true,
					registerRollback: (rollback) => {
						if (!deadlineCancelledLaunches.has(launchNumber))
							launchRollback = rollback;
						// The Start goes on the wire: from here a Stop waits for its answer.
						if (rollback.kind === "legacy-dispatched")
							attempt.unansweredStart = settled.promise;
					},
					noteStartSent: (ended, stopPreceded, peer) => {
						attempt.unansweredStart = settled.promise;
						startRequest = ended;
						stopPrecededAnswer = stopPreceded;
						// An authority peer's Stop and a scoped Start's cancel name the
						// attempt; a legacy Start stays owed past this launch until its
						// answer or a replacement.
						if (!peer.authority && !peer.scoped) {
							const owed: OwedStart = {
								instance: peer.instance,
								ended,
								seen: sessionsSeen(),
							};
							owedStarts.add(owed);
							void ended.then((end) => {
								if (end !== "lost") answerOwedStart(owed);
							});
						}
						void ended.then((end) => {
							requestEnd = end;
							if (startRequest === ended) startEnd = end;
							// A lost answer stays owed until this launch is over.
							if (end !== "lost") answered();
						});
					},
					confirmSource: (source) => {
						confirmedSource = source;
					},
					acceptProfile: (profile) => {
						if (!context.cancelled()) acceptedProfile = profile;
					},
					noteEngineCancelled: () => {
						engineCancelledLaunches.add(launchNumber);
					},
					// Recorded even after the deadline cancelled the launch: a Start
					// written late still counts.
					noteStartMayBeWritten: () => {
						attempt.startMayBeWritten = true;
					},
				};
				// An automatic Start can outlive its caller before it is dispatched too.
				if (request.origin === "link-recovery")
					attempt.unansweredStart = settled.promise;
				const launching = ownership.trackLaunch(
					withStreamLaunchOwnership(context, () => request.launch(context)),
				);
				const retire = () => {
					answered();
					settled.resolve(requestEnd);
				};
				launchRetired = launching.then(retire, retire);
				return launching;
			},
			classifyUnknown: (error) =>
				classifyStartFailure("start-rpc", error, attemptId, {
					warn: (message, meta) => logger.warn(message, meta),
				}),
			cancelled: () => attempt.cancelled || active !== attempt,
			launchRollback: () => launchRollback,
			launchCancelledByEngine: (launchNumber) =>
				engineCancelledLaunches.has(launchNumber),
			launchAnswerLost: () => startEnd === "lost",
			onLaunchTimeout: async (launchNumber, rollback) => {
				deadlineCancelledLaunches.add(launchNumber);
				if (active !== attempt) return;
				try {
					switch (rollback?.kind) {
						case "legacy-dispatched": {
							// A Stop that waits for this Start's answer sends the only Stop.
							if (attempt.stopSettlesLaunch) break;
							// Only a flight of its own may leave the device alone: one it
							// joined is someone else's Stop.
							const own = !cleanup.pending;
							const request = startRequest;
							const deadline = cleanupDeadline(stopDeadlineMs, now);
							const stopAndSettle = async (): Promise<void> => {
								await stopWithinDeadline(attempt.generation, {
									mayWithhold: true,
								});
								// The engine can call itself idle and still open the session
								// of a Start it has not answered. Only that answer settles
								// this Stop, within the one bound the cleanup has.
								if (request === undefined || startEnd === "refused") return;
								const end =
									startEnd ??
									(await Promise.race([
										request,
										settledWithin(request, deadline.remainingMs()).then(
											() => undefined,
										),
									]));
								// A Stop that waits for this launch settles the rest.
								if (attempt.stopSettlesLaunch || active !== attempt) return;
								if (end === undefined || end === "lost")
									throw new Error("start_answer_lost");
								if (end === "opened" && stopPrecededAnswer())
									await stopWithinDeadline(
										attempt.generation,
										{ mayWithhold: true },
										deadline,
									);
							};
							const stopping = stopAndSettle();
							rollback.timeoutStop?.(stopping, own, deadline);
							await stopping;
							break;
						}
						case "transaction":
							await rollback.run();
							break;
						case undefined:
							break;
					}
				} catch (error) {
					logger.error("Timed-out stream launch cleanup failed", {
						attemptId,
						generation: attempt.generation,
						launchNumber,
						error,
					});
					throw error;
				}
			},
			setCancelWait: (cancel) => {
				if (cancel === undefined) delete attempt.cancelRetryWait;
				else attempt.cancelRetryWait = cancel;
			},
			schedule: scheduleTimeout,
			cancelTimer: cancelTimeout,
			scheduleDeadline: scheduleLaunchDeadline,
			cancelDeadline: cancelLaunchDeadline,
			cleanupDeadlineMs: stopDeadlineMs,
			...(deps.pendingGateRemainingMs !== undefined
				? { pendingGateRemainingMs: deps.pendingGateRemainingMs }
				: {}),
			...(deps.retryPolicy !== undefined
				? { retryPolicy: deps.retryPolicy }
				: {}),
			...(deps.relayRefusals !== undefined
				? { relayRefusals: deps.relayRefusals }
				: {}),
			...(launchDeadlineAt !== undefined
				? { launchDeadlineAt, now }
				: deps.now !== undefined
					? { now: deps.now }
					: {}),
			...(deps.suppressionContext !== undefined
				? { suppressionContext: deps.suppressionContext }
				: {}),
			...(deps.reportRetry !== undefined
				? {
						reportRetry:
							request.quietTerminalFailure === true
								? (diagnostic: StartRetryDiagnostic) =>
										deps.reportRetry?.(diagnostic, { notify: false })
								: deps.reportRetry,
					}
				: {}),
			...(deps.reportTerminalFailure !== undefined
				? {
						reportTerminalFailure: (
							diagnostic: StartRetryDiagnostic,
							outcome?: { readonly engineCancelled?: true },
						) =>
							// A Start the engine cancelled is no failure to announce, even
							// when the launch deadline ran out first.
							request.quietTerminalFailure === true ||
							outcome?.engineCancelled === true ||
							// Nor one whose notice the caller holds.
							request.holdTerminalNotice?.(diagnostic, () =>
								deps.raiseTerminalNotice?.(diagnostic),
							) === true
								? deps.reportTerminalFailure?.(diagnostic, { notify: false })
								: deps.reportTerminalFailure?.(diagnostic),
					}
				: {}),
			...(deps.onEngineUnavailable !== undefined
				? { onEngineUnavailable: deps.onEngineUnavailable }
				: {}),
		});
		if (!currentIntent() || launchResult.result === "cancelled") {
			const finished = await beforeStartDeadline(
				finishCancelled(
					attempt,
					launchResult.result === "cancelled"
						? launchResult.liveness
						: "unknown",
					launchResult.result === "cancelled" && launchResult.byEngine === true,
				),
				launchDeadlineAt === undefined
					? undefined
					: launchDeadlineAt + stopDeadlineMs,
			);
			return finished === START_DEADLINE_ELAPSED
				? cancelledStart(attempt)
				: finished;
		}
		if (launchResult.result === "failed") {
			if (active !== attempt || !ownership.owns(owner))
				return cancelledStart(attempt);
			if (launchResult.liveness === "unknown") {
				attempt.failedUnresolved = true;
				if (
					ownership.commit(owner, "reconciling", "unknown") &&
					launchResult.observeRuntime
				) {
					const observe = () => void reconcile(currentIntent);
					// The launch's own cleanup can outlast this answer, and nothing
					// observes the engine before that is over.
					if (ownership.launchPending)
						void launchRetired.then(() => {
							if (active === attempt && ownership.owns(owner)) observe();
						});
					else observe();
				}
			} else if (ownership.commit(owner, "idle", "idle")) active = undefined;
			if (launchResult.engineCancelled === true) {
				try {
					request.onEngineCancelled?.();
				} catch (error) {
					logger.warn("engine cancellation bookkeeping failed", {
						attemptId,
						error,
					});
				}
			}
			return {
				result: "failed",
				attemptId,
				failure: launchResult.failure,
			};
		}
		if (
			active !== attempt ||
			!ownership.commit(owner, "streaming", "streaming", acceptedProfile)
		)
			return cancelledStart(attempt);
		stream.live = {
			startedAt: (deps.now ?? Date.now)(),
			binding: deps.stopTarget?.(),
		};
		// Never let a bookkeeping failure turn a stream that IS live into a
		// reported start failure.
		try {
			deps.onStreamCommitted?.(
				() => currentIntent() && active === attempt && ownership.owns(owner),
				confirmedSource,
			);
		} catch (error) {
			logger.warn("stream commit bookkeeping failed", { attemptId, error });
		}
		try {
			deps.onStreamArmed?.(
				() => currentIntent() && active === attempt && ownership.owns(owner),
			);
		} catch (error) {
			logger.warn("stream restoration arming failed", { attemptId, error });
		}
		return {
			result: "started",
			attemptId,
			...(acceptedProfile === undefined ? {} : { acceptedProfile }),
		};
	};

	/**
	 * A parked stop is released by the settling transaction and by NOTHING else,
	 * so the wait is bounded by that transaction's own declared budget: its full
	 * bound, plus the one stop bound the released stop still gets afterwards.
	 * That is by construction the latest instant a healthy queued stop can
	 * answer, so this deadline can only ever fire on a transaction that broke
	 * its own contract — never on slow-but-working hardware.
	 *
	 * Measured on a live board (2026-07-31): an operator Stop parked here sat
	 * unanswered while the lifecycle stayed frozen on `reconfiguring` and the
	 * journal carried not one line about it. Unbounded and unlogged, that
	 * silence had no ceiling at all.
	 */
	const parkStop = (
		facts: StopFacts,
		claimRestart: ClaimRestart | undefined,
	): QueuedStop => {
		let release!: (result: StopResult | Promise<StopResult>) => void;
		const promise = new Promise<StopResult>((resolve) => {
			release = resolve;
		});
		const attemptId = activeChange?.attemptId;
		const parkedBy = stream;
		const owner = ownership.capture();
		const budgetMs = reconfigureDeadlineMs + stopDeadlineMs;

		const timer = scheduleTimeout(() => {
			// Settle the waiter even when its owner moved: it must never strand.
			if (stream !== parkedBy || parkedBy.queuedStop?.promise !== promise)
				return;
			delete parkedBy.queuedStop;
			logger.error(
				"stream stop parked behind a config change was never released",
				{
					attemptId,
					budgetMs,
					state: ownership.state,
				},
			);
			// The transaction outlived every bound it declared, so the engine's
			// real state is unknown to us — adopt its truth rather than assert one.
			if (ownership.commit(owner, "reconciling", "unknown")) void reconcile();
			release({
				result: "stop_failed",
				reason: RECONFIGURE_STOP_TIMEOUT_REASON,
			});
		}, budgetMs);

		logger.warn("stream stop parked behind an in-flight config change", {
			attemptId,
			budgetMs,
		});
		return {
			promise,
			facts,
			claimRestart,
			release,
			cancelDeadline: () => cancelTimeout(timer),
		};
	};

	const clearEngineTransition = (): void => {
		const capture = stream.capture;
		if (capture === undefined) return;
		delete stream.capture;
		cancelTimeout(capture.timer);
		if (capture.parked !== undefined) releaseParked(capture.parked);
	};

	/**
	 * An attempt that ends idle with no process left to Stop (the sender may have
	 * exited before) still owns its network listeners and sender reload check.
	 * Retire them as a Stop would, or the next Start finds them and reports a
	 * session invariant. Not awaited: with no owned child left, the retirement's
	 * process wait has nothing to wait for, so its unguarded tail (link
	 * telemetry, bind-map report) runs within microtasks, long before a new
	 * Start can launch. Mock mode reports no owned child even when mock children
	 * run, so there the tail may land later.
	 */
	const retireEndedAttempt = (generation: number | undefined): void => {
		if (generation === undefined) return;
		void deps
			.retireRuntime?.(generation)
			.catch((error: unknown) =>
				logger.warn("idle engine session cleanup failed", { error }),
			);
	};

	const sessionUnconfirmed = () =>
		ownership.state === "reconciling" || ownership.state === "stop_failed";

	const commitObservedIdle = (
		owner: SessionOwner,
		unconfirmed = sessionUnconfirmed(),
	): boolean => {
		if (!ownership.commit(owner, "idle", "idle")) return false;
		if (unconfirmed && ownership.streamLiveness() === "idle")
			deps.onReconciledIdle?.();
		return true;
	};

	/**
	 * The engine ended the session itself while our own session children still
	 * run. Retire them through the single cleanup owner (their handles, never a
	 * name), then settle idle. A failed retirement stays unknown and protected so
	 * an operator Stop remains the recovery.
	 */
	const retireOwnedSession = async (
		owner: SessionOwner,
		observeOnly = true,
	): Promise<LifecycleState> => {
		reconciliationEpoch += 1;
		// On an authority peer the retirement goes through release settlement:
		// passive once the engine is vacant, a targeted Stop for a lost session.
		const facts = admitStop(undefined);
		ownedRetirements++;
		try {
			await stopWithinDeadline(active?.generation ?? ownership.generation, {
				request: { facts, observeOnly },
			});
		} catch (error) {
			logger.warn("owned stream processes outlived an idle engine", {
				reason: error instanceof Error ? error.message : "stop_failed",
			});
			return ownership.state;
		} finally {
			ownedRetirements--;
			// A Start at boot that waited through this continues once the lines
			// below have committed how it ended.
			wakeReadWaiters();
		}
		if (
			!ownership.launchPending &&
			ownership.owns(owner) &&
			commitObservedIdle(owner)
		) {
			active = undefined;
			newStream();
		}
		return ownership.state;
	};

	const noteEngineStatus = (
		event: Extract<EventParams, { type: "status" }>,
	): void => {
		applyEnds.retry();
		if (event.state === "idle" && event.streaming === false) {
			// On an authority peer an Idle frame is not Idle evidence unless vacant.
			const authority = deps.streamAuthority?.() === true;
			// A confirmed idle engine has no lost session left to Stop.
			if (!authority || event.vacant === true)
				lossRetiredGeneration = undefined;
			if (deps.canReconcileIdle?.() === false) {
				ownership.protect();
				if (
					["idle", "streaming", "reconciling", "stop_failed"].includes(
						ownership.state,
					)
				)
					ownership.commit(ownership.capture(), "reconciling", "unknown");
				clearEngineTransition();
				return;
			}
			// On an authority peer an Idle frame starts release observation, not Idle.
			if (hold() !== undefined || authority) {
				if (hold() !== undefined) void reconcileStopHold(() => true);
				else observeRelease();
				clearEngineTransition();
				return;
			}
			if (
				(ownership.state === "streaming" ||
					ownership.state === "stop_failed" ||
					ownership.state === "idle" ||
					ownership.state === "reconciling") &&
				!cleanup.pending &&
				!ownership.launchPending
			) {
				const owner = ownership.invalidate();
				if (deps.ownedSessionRemains?.() === true) {
					if (ownership.commit(owner, "reconciling", "unknown"))
						void retireOwnedSession(owner);
				} else {
					const ended = active?.generation;
					const unconfirmed = sessionUnconfirmed();
					if (
						transition("reconciling") &&
						commitObservedIdle(owner, unconfirmed)
					) {
						// This current legacy frame settled the run; no Stop was sent.
						const capture = stream.capture;
						if (capture?.parked?.facts.authority === false) {
							capture.parked.cancelDeadline();
							capture.parked.release({ result: "stopped" });
							delete capture.parked;
						}
						active = undefined;
						retireEndedAttempt(ended);
						newStream();
					}
				}
			}
			clearEngineTransition();
			return;
		}
		noteOtherSession();
		if (
			event.state === "streaming" &&
			event.streaming &&
			ownership.state === "streaming"
		)
			ownership.protect();
		if (event.active_encode?.capture?.transition !== undefined) {
			if (stream.capture === undefined) {
				const observed = stream;
				const timer = scheduleTimeout(() => {
					if (stream === observed && observed.capture?.timer === timer)
						clearEngineTransition();
				}, INTERNAL_TRANSITION_WORST_CASE_BOUND_MS);
				observed.capture = { timer };
			}
		} else if (event.streaming && event.active_encode !== undefined) {
			clearEngineTransition();
		}
	};

	const parkEngineStop = (
		facts: StopFacts,
		claimRestart: ClaimRestart | undefined,
	): QueuedStop => {
		const observed = stream;
		let resolveStop:
			| ((result: StopResult | Promise<StopResult>) => void)
			| undefined;
		const promise = new Promise<StopResult>((resolve) => {
			resolveStop = resolve;
		});
		const timer = scheduleTimeout(() => {
			if (stream === observed && observed.capture?.parked?.promise === promise)
				clearEngineTransition();
		}, ENGINE_TRANSITION_STOP_DEADLINE_MS);
		logger.warn("stream stop parked behind an engine capture transition", {
			budgetMs: ENGINE_TRANSITION_STOP_DEADLINE_MS,
		});
		return {
			promise,
			facts,
			claimRestart,
			release: (result) => resolveStop?.(result),
			cancelDeadline: () => cancelTimeout(timer),
		};
	};

	const retireLostSession = async (): Promise<void> => {
		if (lossRetirement() !== undefined) return lossRetirement();
		if (flight() !== undefined || cleanup.pending || ownership.launchPending)
			return;
		const owner = ownership.invalidate();
		if (!ownership.commit(owner, "reconciling", "unknown")) return;
		const lost = stream;
		const loss: NonNullable<StreamRun["loss"]> = {
			ownsIntent: captureOperatorStopIntent(),
			live: lost.loss?.live ?? lost.live,
			cleaned: false,
		};
		lost.loss = loss;
		finishLegacyApply(lost);
		deps.onStreamStopped?.("engine_loss");
		// Only a session this process launched is its own to Stop later; a lost
		// observation-only socket proves no local session.
		lossRetiredGeneration =
			active?.launchAdmitted === true && active.generation === owner.generation
				? owner.generation
				: undefined;
		lossRetiredAuthority = deps.streamAuthority?.() === true;
		const lostTarget = lossRetiredAuthority ? deps.stopTarget?.() : undefined;
		lossRetiredBinding =
			lostTarget === undefined
				? undefined
				: { instance: lostTarget.instance, id: lostTarget.id };
		lossRetiredAt = undefined;
		const retirement = deps.retireRuntime?.(owner.generation);
		if (retirement !== undefined) loss.retirement = retirement;
		try {
			await retirement;
			loss.cleaned = true;
		} finally {
			delete loss.retirement;
			lossRetiredAt = now();
			if (stream === lost) {
				// A parked explicit Stop still belongs to the operator, not to recovery.
				clearEngineTransition();
				releaseQueuedStop();
			}
		}
	};

	/** A press's effects, before any await: every Stop already admitted becomes the person's. */
	const noteStop = (cause: StreamStopCause): void => {
		lossRetiredGeneration = undefined;
		if (cause === "operator") {
			noteOperatorStopIntent();
			for (const facts of [
				stopRecord?.facts,
				stream.queuedStop?.facts,
				stream.capture?.parked?.facts,
				active?.cancelFacts,
			])
				if (facts !== undefined) facts.cause = "operator";
		}
		deps.onStreamStopped?.(cause);
	};

	/** Join the running Stop; a person's press makes its flight write `operator`. */
	const joinFlight = (
		flight: Promise<StopResult>,
		cause: StreamStopCause | undefined,
	): Promise<StopResult> => {
		// The joining press is a new caller: its write runs on its own deadline.
		if (cause === "operator") {
			if (stopRecord !== undefined) stopRecord.operatorJoinedAt ??= now();
			deps.upgradeStop?.(stopRequestDeadline(STOP_CALLER_WAIT_MS));
		}
		return flight;
	};

	/** How a press admitted each Stop; `atMs` is wall time. */
	const admissions = new WeakMap<
		StopFacts,
		{ readonly cause: StreamStopCause; readonly atMs: number }
	>();
	/** Whether an operator Stop may recover the session this Stop left wedged. */
	const operatorMayRecover = ({ facts }: StopRecord): boolean => {
		const admitted = admissions.get(facts);
		if (admitted === undefined) return false;
		// The operator's own Stop is recovered only for a stream this process
		// launched. A restart's Stop the operator joined keeps the restart's
		// wider reach, which covers an adopted stream.
		if (active === undefined) return admitted.cause === "reconfigure";
		return (
			active.launchAdmitted &&
			!active.cancelled &&
			active.generation === ownership.generation
		);
	};
	/** The session whose Stop timed out, when an operator Stop may recover it. */
	const recoverableByOperator = (): StopRecord | undefined =>
		stopRecord?.facts.cause === "operator" && operatorMayRecover(stopRecord)
			? stopRecord
			: undefined;
	/** The operator's answer once this Stop's recovery is done. */
	const answerAfterRecovery = async (
		{ facts }: StopRecord,
		recovery: Promise<unknown>,
	): Promise<StopResult> => {
		await recovery;
		// Idle may also have been proved by a reader while the recovery waited.
		return releasedStops.has(facts)
			? { result: "stopped" }
			: { result: "stop_failed", reason: "stop_timeout" };
	};
	/**
	 * An operator Stop that ends in its deadline, its own or one it joined, asks
	 * for the wedge recovery once, and is answered after it. It starts nothing:
	 * the press already spent every restart's claim.
	 */
	const recoverOperatorStop = async (
		flight: Promise<StopResult>,
	): Promise<StopResult> => {
		const result = await flight;
		if (result.result !== "stop_failed" || result.reason !== "stop_timeout")
			return result;
		const record = recoverableByOperator();
		return record === undefined
			? result
			: answerAfterRecovery(
					record,
					recoverWedgedStop(record, () => true),
				);
	};

	const pressUnchecked = (
		cause: StreamStopCause,
		claimRestart?: ClaimRestart,
	): {
		readonly flight: Promise<StopResult>;
		readonly authority: boolean;
		/** The facts this press admitted itself, absent when it joined a Stop. */
		readonly admitted?: StopFacts;
	} => {
		const held = hold();
		if (held?.quarantined) {
			// The engine gets nothing from this press, but the person's wish to end
			// the stream holds: no later idle may restore it.
			if (cause === "operator") noteStop(cause);
			return {
				flight: Promise.resolve(quarantineResult),
				authority: held.authority,
			};
		}
		const recoveryDue =
			cause === "operator" && stopRecord?.recoveryDue === true;
		// The Stop's recovery goes on, now for the operator: the press ends only
		// what would have started the stream again.
		if (
			cause === "operator" &&
			stopRecord !== undefined &&
			(stopRecord.recovering === true ||
				(recoveryDue && stopRecord.flight === undefined))
		) {
			const record = stopRecord;
			noteStop(cause);
			return {
				flight: answerAfterRecovery(
					record,
					recoverWedgedStop(record, () => true),
				),
				authority: false,
			};
		}
		// A retry is another reader of the unresolved Stop, not another Stop
		// dispatch. Never reinterpret the original legacy reply as current Idle.
		// A Stop that is only now reporting its timeout is joined below instead.
		if (held?.legacy !== undefined && !recoveryDue) {
			noteStop(cause);
			const flight = reconcileStopHold(() => true).then(
				(kind): StopResult =>
					kind === "matched"
						? { result: "stopped" }
						: {
								result: "stop_failed",
								reason: "release_unproven",
								confirmation: "unconfirmed",
							},
			);
			return { flight, authority: false };
		}
		noteStop(cause);
		const pending = flight();
		const answer = (
			stopping: Promise<StopResult>,
			authority: boolean,
		): Promise<StopResult> =>
			cause !== "operator" ||
			authority ||
			deps.probeWedgedStop === undefined ||
			deps.restartWedgedEngine === undefined
				? stopping
				: recoverOperatorStop(stopping);
		if (pending !== undefined) {
			const authority = stopRecord?.facts.authority === true;
			return {
				flight: answer(joinFlight(pending, cause), authority),
				authority,
			};
		}
		const atMs = wallNow();
		const facts = admitStop(cause);
		admissions.set(facts, { cause, atMs });
		return {
			flight: answer(fly(facts, claimRestart), facts.authority),
			authority: facts.authority,
			admitted: facts,
		};
	};
	/**
	 * No press answers `stopped` while a legacy Start's answer is owed. Presses
	 * that join one flight share one answer, so the guarded flight is kept per
	 * flight.
	 */
	const guardedFlights = new WeakMap<
		Promise<StopResult>,
		Promise<StopResult>
	>();
	const press: typeof pressUnchecked = (cause, claimRestart) => {
		const pressed = pressUnchecked(cause, claimRestart);
		let guarded = guardedFlights.get(pressed.flight);
		if (guarded === undefined) {
			guarded = pressed.flight.then(
				(result): StopResult =>
					result.result === "stopped" && startOwed()
						? {
								result: "stop_failed",
								reason: "release_unproven",
								confirmation: "unconfirmed",
							}
						: result,
			);
			guardedFlights.set(pressed.flight, guarded);
		}
		return { ...pressed, flight: guarded };
	};
	const stop = (
		cause: StreamStopCause,
		claimRestart?: ClaimRestart,
	): Promise<StopResult> => press(cause, claimRestart).flight;

	/** The flight and its facts leave together. */
	const clearFlight = (): void => {
		if (stopRecord === undefined) return;
		delete stopRecord.flight;
		if (!stopRecord.held && !stopRecord.reconcile) stopRecord = undefined;
	};
	const fly = (
		facts: StopFacts,
		claimRestart: ClaimRestart | undefined,
	): Promise<StopResult> => {
		const reserved = Promise.withResolvers<StopResult>();
		const record = ownStop(facts);
		record.flight = reserved.promise;
		delete record.recovery;
		delete record.recoveryDue;
		const retire = () => {
			if (flight() === reserved.promise) clearFlight();
			// Whoever asks for the recovery does so as this flight settles; a
			// later press finds a Stop nobody recovers and only reads it.
			if (record.recoveryDue)
				setImmediate(() => {
					delete record.recoveryDue;
				});
		};
		void runStop(record, claimRestart, reserved.promise).then(
			(result) => {
				retire();
				reserved.resolve(result);
				reconcileAfterStop();
			},
			(error: unknown) => {
				retire();
				reserved.reject(error);
			},
		);
		return reserved.promise;
	};
	/** A parked Stop runs on the facts fixed at its press, never re-admitted. */
	const releaseParked = (pending: QueuedStop): void => {
		pending.cancelDeadline();
		const { cause } = pending.facts;
		if (cause !== undefined) noteStop(cause);
		const running = flight();
		pending.release(
			running === undefined
				? fly(pending.facts, pending.claimRestart)
				: joinFlight(running, cause),
		);
	};
	const runStop = async (
		record: StopRecord,
		claimRestart: ClaimRestart | undefined,
		/** This flight's settlement, which every Stop it takes over shares. */
		ownFlight: Promise<StopResult>,
	): Promise<StopResult> => {
		const { facts } = record;
		const ownsRun = () =>
			stopRecord === record &&
			record.flight === ownFlight &&
			stream === record.stream;
		const unconfirmed = {
			result: "stop_failed",
			reason: "release_unproven",
			confirmation: "unconfirmed",
		} as const satisfies StopResult;
		if (hold()?.quarantined) return quarantineResult;
		if (stopRecord?.probing) return unconfirmed;
		if (hold() === undefined) deps.clearStopOutcome?.();
		const retiring = lossRetirement();
		if (retiring !== undefined) {
			// A hung local retirement must not keep this Stop from the engine.
			let timer: ReturnType<typeof scheduleTimeout> | undefined;
			try {
				await Promise.race([
					retiring,
					new Promise<void>((resolve) => {
						timer = scheduleTimeout(() => {
							logger.warn("local retirement outlived its bound before Stop", {
								budgetMs: LOSS_HANDOFF_BOUND_MS,
							});
							resolve();
						}, LOSS_HANDOFF_BOUND_MS);
					}),
				]);
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				logger.warn("local retirement failed before explicit Stop", { error });
			} finally {
				if (timer !== undefined) cancelTimeout(timer);
			}
		}
		if (!ownsRun()) return unconfirmed;
		const intentOwner = ownership.capture();
		void import("./capture-resilience.ts").then(({ noteCaptureStatus }) => {
			if (ownership.owns(intentOwner)) noteCaptureStatus(undefined, false);
		});
		// Not bound to the owner: this Stop replaces it before the import resolves.
		void import("./audio-source-silence.ts").then(({ noteAudioSourceStatus }) =>
			noteAudioSourceStatus(undefined),
		);
		// The browser submits immediately. Only the scoped producer can cut
		// an admitted Apply; legacy gives it the full ordered transaction budget.
		const cutsIntoChange =
			facts.authority &&
			facts.target !== undefined &&
			(facts.cause === "operator" || facts.cause === "reconfigure");
		if (ownership.state === "reconfiguring" && !cutsIntoChange) {
			clearFlight();
			stream.queuedStop ??= parkStop(facts, claimRestart);
			return stream.queuedStop.promise;
		}
		const capture = stream.capture;
		if (capture !== undefined) {
			// Only an authority peer can arbitrate a Stop inside camera recovery.
			// A parked machine Stop shares the operator's answer, never a restart.
			if (facts.cause !== "operator" || !facts.authority) {
				clearFlight();
				capture.parked ??= parkEngineStop(facts, claimRestart);
				return capture.parked.promise;
			}
			const parked = capture.parked;
			delete capture.parked;
			parked?.cancelDeadline();
			parked?.release(ownFlight);
		}
		if (ownership.state === "reconfiguring") {
			// A Stop parked behind the change rides on this one; a person's makes it theirs.
			const parked = stream.queuedStop;
			delete stream.queuedStop;
			if (parked !== undefined) {
				parked.cancelDeadline();
				if (parked.facts.cause === "operator") facts.cause = "operator";
				parked.release(ownFlight);
			}
		}
		if (ownership.state === "idle" && ownership.streamLiveness() !== "idle")
			ownership.commit(ownership.capture(), "reconciling", "unknown");
		if (ownership.state === "idle") {
			ownership.commit(ownership.capture(), "idle", "idle");
			return { result: "stopped" };
		}
		let handback = false;
		const stopRequest: StopRequest = {
			facts,
			requireRelease: hold() !== undefined,
			noteAdmissionHandback: () => {
				handback = true;
			},
		};
		const settleHandback = (owner: SessionOwner): StopResult => {
			if (!commitStopHandback(record, owner) && ownsRun()) record.held = true;
			return unconfirmed;
		};
		/**
		 * A legacy engine answers a device-wide Stop "idle" before the session of
		 * an unanswered Start exists, and then still opens that session. Every
		 * Stop therefore lets the Start settle on its own socket first, whether it
		 * cut that Start or the Start had already failed on its deadline, then runs
		 * with what remains of its own deadline, which this returns. A person who
		 * joins meanwhile has a deadline of their own from the press. An authority
		 * peer's Stop names the attempt and needs no such wait. Undefined when
		 * there is nothing to wait for, so that Stop is sent in the same turn.
		 * When the box gave up on the answer, the Stop is still sent, but its
		 * "idle" proves nothing and `assertStartAnswered` fails it.
		 */
		delete facts.startAnswerLost;
		const assertStartAnswered = () => {
			if (facts.startAnswerLost === true || startOwed())
				throw new Error("stop_timeout");
		};
		const unansweredStartSettled = (): Promise<CleanupDeadline> | undefined => {
			// A retired launch leaves its owed answer behind: the Stop waits for it too.
			const launch = facts.authority
				? undefined
				: (active?.unansweredStart ?? owedStartAnswers());
			if (launch === undefined) return undefined;
			if (active !== undefined) active.stopSettlesLaunch = true;
			const admittedAt = now();
			const ended = launch.then((end) => {
				if (end === "lost") facts.startAnswerLost = true;
			});
			const settle = async (): Promise<CleanupDeadline> => {
				for (;;) {
					const from = record.operatorJoinedAt ?? admittedAt;
					const remainingMs = () =>
						Math.max(0, stopDeadlineMs - (now() - from));
					await settledWithin(ended, remainingMs());
					if ((record.operatorJoinedAt ?? admittedAt) !== from) continue;
					const deadline = cleanupDeadline(remainingMs(), now);
					if (ownsRun() && (ownership.launchPending || deadline.expired()))
						throw new Error("stop_timeout");
					return deadline;
				}
			};
			return settle();
		};
		if (ownership.state === "reconciling") {
			reconciliationEpoch += 1;
			const owner = ownership.invalidate();
			if (!facts.authority) finishLegacyApply(record.stream);
			try {
				const settling = unansweredStartSettled();
				const deadline = settling === undefined ? undefined : await settling;
				if (!ownsRun()) return unconfirmed;
				await stopWithinDeadline(
					active?.generation ?? ownership.generation,
					{
						confirmUnknown: facts.cause === "operator",
						explicit: true,
						request: stopRequest,
					},
					deadline,
				);
				if (!ownsRun()) return unconfirmed;
				assertStartAnswered();
			} catch (error) {
				if (!ownsRun()) return unconfirmed;
				retainStopEvidence(facts, error);
				if (
					error instanceof StreamReplacedDuringStop ||
					(peerChanged(error) && !facts.replacement)
				)
					record.reconcile = true;
				noteStopEngineLoss(record, error);
				const reason = error instanceof Error ? error.message : "stop_failed";
				logger.error("stream stop failed during reconciliation", { reason });
				if (facts.quarantined) return quarantineResult;
				return { result: "stop_failed", reason };
			}
			if (!ownsRun()) return unconfirmed;
			if (handback) return settleHandback(owner);
			delete record.held;
			if (
				!record.reconcile &&
				!ownership.launchPending &&
				ownership.commit(owner, "idle", "idle")
			) {
				active = undefined;
				reportStopRelease(record);
			}
			return { result: "stopped" };
		}

		const stoppedGeneration = active?.generation ?? ownership.generation;
		const cancellingStart = ownership.state === "starting";
		if (cancellingStart && active !== undefined) {
			active.cancelled = true;
			active.cancelFacts = facts;
			active.claimRestart = claimRestart;
			active.cancelRetryWait?.();
			if (!active.launchAdmitted) {
				active.shutdownAdmission?.abort();
				const idle = ownership.invalidate();
				if (transition("idle")) {
					active = undefined;
					newStream();
					// Nothing was dispatched: this Idle is the release.
					if (facts.cause === "reconfigure") claimRestart?.(idle);
				}
				return { result: "stopped" };
			}
		}
		if (!transition("stopping")) {
			return {
				result: "stop_failed",
				reason: "illegal_lifecycle_transition",
			};
		}
		const owner = ownership.invalidate();

		try {
			if (!facts.authority) finishLegacyApply(record.stream);
			const settling = unansweredStartSettled();
			const deadline = settling === undefined ? undefined : await settling;
			if (!ownsRun()) return unconfirmed;
			// An explicit Stop reaches the engine: it never settles on the
			// deadline's Stop, which the engine's cancellation may have withheld.
			const stopping = stopWithinDeadline(
				stoppedGeneration,
				{
					confirmUnknown: facts.cause === "operator",
					explicit: true,
					request: stopRequest,
				},
				deadline,
			);
			if (cancellingStart && active !== undefined)
				active.cancelStop = stopping.then(
					() => !handback && facts.startAnswerLost !== true && !startOwed(),
					() => false,
				);
			await stopping;
			if (!ownsRun()) return unconfirmed;
			assertStartAnswered();
			if (handback) return settleHandback(owner);
			delete record.held;
			if (
				(!cancellingStart || deadline !== undefined) &&
				ownership.commit(owner, "idle", "idle")
			) {
				active = undefined;
				reportStopRelease(record);
				if (facts.cause === "reconfigure") claimRestart?.(owner);
			}
			return { result: "stopped" };
		} catch (error) {
			if (!ownsRun()) return unconfirmed;
			retainStopEvidence(facts, error);
			if (error instanceof StreamReplacedDuringStop) {
				// The target ended but another stream holds the device: adopt it.
				ownership.commit(owner, "reconciling", "unknown");
				record.reconcile = true;
				return { result: "stop_failed", reason: error.message };
			}
			ownership.commit(owner, "stop_failed", "unknown");
			// Protection holds once; then the replacement peer's own state is learned.
			if (peerChanged(error) && !facts.replacement) record.reconcile = true;
			noteStopEngineLoss(record, error);
			const reason = error instanceof Error ? error.message : "stop_failed";
			logger.error(
				reason === "stop_timeout"
					? "stream stop did not settle within its deadline"
					: "stream stop failed",
				{
					generation: stoppedGeneration,
					deadlineMs: stopDeadlineMs,
					reason,
				},
			);
			if (facts.quarantined) return quarantineResult;
			return { result: "stop_failed", reason };
		}
	};

	// A failed Start that never got as far as writing its Start to the engine
	// (a deadline while connecting, say) left nothing there of its own. An
	// engine that reports no status while idle would otherwise never let this
	// state settle, and every disruptive action would stay refused. The same
	// holds for a Start the operator stopped meanwhile: a Stop that timed out on
	// that engine had no session of ours to end. Once the engine reported
	// another client's session, an answer naming none proves nothing anymore:
	// that client's Start may still be waiting for its own answer.
	const endedBeforeStartWritten = (): boolean =>
		(active?.failedUnresolved === true || active?.cancelled === true) &&
		active.startMayBeWritten !== true &&
		active.otherSessionSeen !== true;
	const noteOtherSession = (): void => {
		if (active !== undefined) active.otherSessionSeen = true;
	};

	const reconcile = async (
		current: () => boolean = () => true,
		preserveProjectedIdle = false,
	): Promise<LifecycleState> => {
		if (
			!current() ||
			currentObservation?.() === true ||
			flight() !== undefined ||
			lossRetirement() !== undefined ||
			cleanup.pending ||
			ownership.launchPending
		)
			return ownership.state;
		if (hold() !== undefined) {
			await reconcileStopHold(current);
			return ownership.state;
		}
		// `stop_failed` is included deliberately: a stop we could not confirm
		// leaves the engine's real state UNKNOWN to us, and adopting its truth is
		// the only way out. Without this the state latches — `start` refuses while
		// the stale streaming status stands, and every later cycle is lost.
		if (
			ownership.state !== "idle" &&
			ownership.state !== "streaming" &&
			ownership.state !== "reconciling" &&
			ownership.state !== "stop_failed"
		)
			return ownership.state;
		// Read before this reconcile commits `reconciling` itself: from a
		// confirmed `idle` or `streaming`, silence keeps proving nothing.
		const unconfirmed = sessionUnconfirmed();
		const owner = ownership.invalidate();
		if (
			!preserveProjectedIdle &&
			!ownership.commit(owner, "reconciling", "unknown")
		)
			return ownership.state;
		const epoch = ++reconciliationEpoch;
		const currentIntent = captureOperatorStopIntent();
		let adopted = false;
		const ownsObservation = () =>
			current() && currentIntent() && ownership.owns(owner);
		currentObservation = ownsObservation;
		const superseded = () =>
			epoch !== reconciliationEpoch ||
			!ownsObservation() ||
			cleanup.pending ||
			lossRetirement() !== undefined ||
			flight() !== undefined;
		runtimeObservations++;
		let runtimeState: EngineRuntimeState = "unknown";
		// Asked again for every query: each one must come from an engine that
		// started after the stream's marker was last dated.
		const engineReplaced = async (): Promise<boolean> =>
			unconfirmed &&
			deps.silenceSettlesUnconfirmed !== undefined &&
			(await deps.silenceSettlesUnconfirmed().catch(() => false)) &&
			!superseded();
		// Nothing observes here before the launch and its cleanup are over.
		const failedBeforeStartWritten = (): boolean =>
			unconfirmed && endedBeforeStartWritten() && !superseded();
		try {
			for (let silentQueries = 0; ; ) {
				let silent = false;
				let emptySnapshot = false;
				runtimeState = await withRuntimeObservationOwner(
					{
						current: ownsObservation,
						uncertainStatus: () => {
							runtimeAnswers++;
							noteOtherSession();
							ownership.protect();
						},
						quarantine: (target) =>
							retainQuarantine({ cause: undefined, authority: true, target }),
						adopt: (binding) => {
							if (
								binding !== undefined &&
								stream.live?.binding?.instance === binding.instance &&
								stream.live.binding.id === binding.id &&
								stream.loss === undefined
							)
								return;
							// Retire before delivering the new binding's first capture/Apply frame.
							active = undefined;
							newStream();
							stream.live = { binding };
							adopted = true;
						},
						silent: (proof) => {
							silent = true;
							emptySnapshot = proof === "empty_snapshot";
						},
					},
					deps.queryRuntime,
				).catch(() => "unknown" as const);
				if (runtimeState !== "unknown" || emptySnapshot) runtimeAnswers++;
				if (runtimeState !== "unknown" || superseded()) break;
				if (deps.awaitsIdleWitness?.() === true) {
					const noSession =
						silent ||
						((await deps.engineStopped?.().catch(() => false)) === true &&
							!superseded());
					if (!noSession) break;
				} else if (
					!emptySnapshot ||
					!(failedBeforeStartWritten() || (await engineReplaced()))
				) {
					// Beside the stream's own marker only a replaced engine's valid
					// answer naming no session counts, or one from an engine our failed
					// Start never wrote to: no stopped-unit shortcut and no answer that
					// reports nothing.
					break;
				}
				if (++silentQueries < SILENT_WITNESS_QUERIES) continue;
				runtimeState = "idle";
				break;
			}
		} finally {
			runtimeObservations--;
			if (currentObservation === ownsObservation)
				currentObservation = undefined;
			// Woken here, a waiting Start at boot continues after the lines
			// below have committed what this read found, or goes on waiting
			// when they retire the box's own session first.
			wakeReadWaiters();
		}
		if (superseded()) return ownership.state;
		if (runtimeState === "streaming") sessionAnswersOwedStarts();
		// A confirmed idle engine has no lost session left to Stop.
		if (runtimeState === "idle") lossRetiredGeneration = undefined;
		// A passive boot probe yields to Go Live, but a current engine answer
		// (including a frame that required protection) still settles normally.
		if (
			preserveProjectedIdle &&
			(runtimeState !== "unknown" || ownership.streamLiveness() !== "idle") &&
			!ownership.commit(owner, "reconciling", "unknown")
		)
			return ownership.state;
		if (runtimeState !== "unknown") deps.onRuntimeObserved?.();
		if (
			runtimeState === "streaming" &&
			deps.canReconcileStreaming?.(active?.generation) === false
		) {
			// A session this same process launched and retired after losing its
			// control connection is ours to Stop: the retirement ended its sender,
			// so it carries nothing. Stopping it (the cause stays engine_loss, so
			// an armed marker survives) lets restoration relaunch it, as before
			// the retirement existed. A restarted process has no such record and
			// still keeps the session protected below.
			if (
				lossRetiredAt !== undefined &&
				now() - lossRetiredAt > lossStopWindowMs
			)
				lossRetiredGeneration = undefined;
			const authority = deps.streamAuthority?.() === true;
			const target = authority ? deps.stopTarget?.() : undefined;
			const sameBinding = authority
				? target !== undefined &&
					lossRetiredBinding?.instance === target.instance &&
					lossRetiredBinding.id === target.id
				: !lossRetiredAuthority;
			if (
				lossRetiredGeneration !== undefined &&
				lossRetiredGeneration === owner.generation &&
				deps.canReconcileIdle?.() !== false &&
				sameBinding
			) {
				// The record stays until the Stop has settled the session.
				const state = await retireOwnedSession(owner, false);
				if (state === "idle") lossRetiredGeneration = undefined;
				return state;
			}
			// The engine can retain a session after its sender dies. Keep the
			// inhibitor and require an explicit Stop; never launch a replacement.
			noteOtherSession();
			ownership.protect();
			deps.protectUnownedEngineSession?.();
			deps.setStreamingStatus(false);
			return ownership.state;
		}
		if (runtimeState === "idle" && deps.canReconcileIdle?.() === false) {
			ownership.protect();
			return ownership.state;
		}
		if (runtimeState === "idle" && deps.ownedSessionRemains?.() === true)
			return await retireOwnedSession(owner);
		const ended = active?.generation;
		if (
			runtimeState !== "unknown" &&
			(runtimeState === "idle"
				? commitObservedIdle(owner, unconfirmed)
				: ownership.commit(owner, "streaming", "streaming"))
		) {
			if (runtimeState === "idle") {
				const loss = stream.loss;
				active = undefined;
				retireEndedAttempt(ended);
				newStream();
				if (
					ownership.streamLiveness() === "idle" &&
					loss?.cleaned &&
					loss.live !== undefined &&
					loss.ownsIntent()
				)
					reportEnd("engine_loss", loss.live);
			} else if (stream.live === undefined || stream.loss !== undefined) {
				active = undefined;
				newStream();
				stream.live = {};
				adopted = true;
			}
			if (adopted) deps.clearStopOutcome?.();
			// The engine answered: no Stop waits for that any more.
			delete stream.stopLostEngine;
		}
		if (runtimeState === "unknown") {
			if (hold() !== undefined) return ownership.state;
			ownership.settleUnprotectedObservation(owner);
			observeRelease();
		}
		return ownership.state;
	};

	/**
	 * A Stop that found another stream, or lost its peer, hands the truth to
	 * reconcile; the request is kept while a flight or a cleanup owns the device.
	 */
	const reconcileAfterStop = (): void => {
		if (!stopRecord?.reconcile || flight() !== undefined || cleanup.pending)
			return;
		delete stopRecord.reconcile;
		if (!stopRecord.held) stopRecord = undefined;
		void reconcile();
	};

	/** This retires an admission hold, not the outcome of the original Stop. */
	const reconcileStopHold = async (
		current: () => boolean,
	): Promise<"matched" | "handback" | undefined> => {
		const record = stopRecord;
		if (
			!current() ||
			!record?.held ||
			record.probing ||
			record.flight !== undefined ||
			lossRetirement() !== undefined ||
			cleanup.pending ||
			ownership.launchPending
		)
			return;
		const { facts } = record;
		if (
			!facts.quarantined &&
			facts.target === undefined &&
			facts.legacy === undefined
		) {
			observeRelease();
			return;
		}
		const owner = ownership.capture();
		let handback = false;
		record.probing = true;
		const observed = Promise.withResolvers<void>();
		record.observing = observed.promise;
		const seenBefore = sessionsSeen();
		try {
			await stopWithinDeadline(owner.generation, {
				request: {
					facts,
					observeOnly: true,
					requireRelease: true,
					recoverAdmission: true,
					noteAdmissionHandback: () => {
						handback = true;
					},
				},
			});
		} catch {
			if (current() && sessionsSeen() > seenBefore)
				releaseHoldToLateSession(record, owner);
			return;
		} finally {
			delete record.probing;
			delete record.observing;
			observed.resolve();
		}
		if (
			current() &&
			stopRecord === record &&
			record.stream === stream &&
			ownership.owns(owner)
		) {
			if (handback)
				return commitStopHandback(record, owner) ? "handback" : undefined;
			if (
				ownership.commit(owner, "idle", "idle") &&
				ownership.streamLiveness() === "idle"
			) {
				stopRecord = undefined;
				active = undefined;
				reportStopRelease(record);
				deps.onRuntimeObserved?.();
				deps.setStopRestartRequired?.(false);
				noteRetirementIdle(record);
				return "matched";
			}
		}
		return undefined;
	};

	/**
	 * A legacy Stop that ran beside a Start whose answer was lost, and whose
	 * release check now finds the engine reporting a session. This Stop never
	 * addressed that session, the Start's late one, so no reading under it can
	 * release it. The hold gives way: the engine is read again, the session is
	 * protected as one the box does not own, and the next press is a fresh Stop.
	 */
	const releaseHoldToLateSession = (
		record: StopRecord,
		owner: SessionOwner,
	): void => {
		const { facts } = record;
		if (
			stopRecord !== record ||
			record.held !== true ||
			record.stream !== stream ||
			!ownership.owns(owner) ||
			facts.legacy === undefined ||
			facts.authority ||
			facts.quarantined ||
			facts.startAnswerLost !== true
		)
			return;
		stopRecord = undefined;
		active = undefined;
		void Promise.resolve().then(() => reconcile());
	};

	/** Idle under a timed-out Stop whose session is gone. False: not ours. */
	const settleIdleUnder = (
		record: StopRecord,
		owner: SessionOwner,
	): boolean => {
		if (
			stopRecord !== record ||
			record.stream !== stream ||
			!ownership.owns(owner) ||
			!ownership.commit(owner, "idle", "idle") ||
			ownership.streamLiveness() !== "idle"
		)
			return false;
		stopRecord = undefined;
		active = undefined;
		reportStopRelease(record);
		deps.onRuntimeObserved?.();
		deps.setStopRestartRequired?.(false);
		return true;
	};

	/** When each wedge restart in the budget window began (`now`), oldest first. */
	const wedgeRestarts: number[] = [];
	/**
	 * The earliest time (`now`) the next wedge restart may begin, or undefined
	 * once the window's budget is spent. The back-off is short after the only
	 * restart in the window and long after more.
	 */
	const nextWedgeRestartAt = (): number | undefined => {
		const windowStart = now() - WEDGE_RESTART_BUDGET_WINDOW_MS;
		while (wedgeRestarts.length > 0 && (wedgeRestarts[0] ?? 0) <= windowStart)
			wedgeRestarts.shift();
		const count = wedgeRestarts.length;
		if (count >= WEDGE_RESTART_BUDGET) return undefined;
		const last = wedgeRestarts[count - 1];
		if (last === undefined) return Number.NEGATIVE_INFINITY;
		return (
			last +
			(count === 1
				? WEDGE_RESTART_SHORT_HOLD_OFF_MS
				: WEDGE_RESTART_HOLD_OFF_MS)
		);
	};
	/**
	 * A legacy engine that deadlocked while it drained the pipeline under an
	 * operator Stop or a connection restart's own Stop does not release the
	 * session until its process restarts. Restart it once, then settle idle
	 * under that Stop. An operator Stop that arrives meanwhile takes it over
	 * (`cause` turns `operator`) and the recovery goes on. A wedge inside the
	 * hold-off waits for it to run out, then is examined afresh. A wedge past
	 * the restart budget is left failed. A Stop the engine proves settled late
	 * (its cleanup confirms it, the probe or a late answer finds the engine
	 * idle) settles idle without a restart. Returns the owner that settled it,
	 * or undefined: not that wedge (an authority peer, a restart already under
	 * way, the budget spent), or the restart did not prove a new engine.
	 */
	const examineWedgedStop = async (
		record: StopRecord,
		intent: () => boolean,
		owner: SessionOwner,
	): Promise<SessionOwner | undefined> => {
		const probe = deps.probeWedgedStop;
		const restart = deps.restartWedgedEngine;
		const admittedAtMs = admissions.get(record.facts)?.atMs;
		if (
			probe === undefined ||
			restart === undefined ||
			admittedAtMs === undefined
		)
			return;
		const generation = ownership.generation;
		// A Stop pressed while a reconcile read the engine fails in `reconciling`.
		const failedIn = ownership.state;
		if (failedIn !== "stop_failed" && failedIn !== "reconciling") return;
		// The caller's own Stop, still held and failed, with nothing else under way.
		const heldBesideCleanup = () => {
			const { facts } = record;
			return (
				(facts.cause === "operator" || intent()) &&
				ownership.owns(owner) &&
				stopRecord === record &&
				record.held === true &&
				record.flight === undefined &&
				record.stream === stream &&
				!facts.authority &&
				facts.legacy !== undefined &&
				facts.legacy.retirement === undefined &&
				facts.legacy.settlement === undefined &&
				!facts.quarantined &&
				!facts.replacement &&
				ownership.state === failedIn &&
				lossRetirement() === undefined &&
				!ownership.launchPending &&
				deps.streamAuthority?.() !== true
			);
		};
		const wedgedBesideCleanup = () =>
			heldBesideCleanup() &&
			!cleanup.releasedUnder(record.facts) &&
			!cleanup.handedBackUnder(record.facts);
		const shuttingDown = () => deps.shuttingDown?.() === true;
		const wedged = () =>
			wedgedBesideCleanup() && !cleanup.pending && !shuttingDown();
		// The Stop's own cleanup confirmed it after its deadline: the engine is
		// idle, and nothing else ends this Stop.
		const releasedInCleanup = () =>
			!record.probing &&
			heldBesideCleanup() &&
			!cleanup.pending &&
			record.facts.startAnswerLost !== true &&
			!startOwed() &&
			cleanup.releasedUnder(record.facts);
		// A late release ends the Stop idle, so a connection restart goes on to its Start.
		const settleReleased = (verdict: string): SessionOwner | undefined => {
			logger.info("cerastream not restarted after a timed-out Stop", {
				generation,
				cause: record.facts.cause,
				verdict,
			});
			return settleIdleUnder(record, owner) ? owner : undefined;
		};
		const withinWait = async (
			pending: Promise<void>,
			waitMs: number,
		): Promise<void> => {
			let timer: ReturnType<typeof scheduleTimeout> | undefined;
			await Promise.race([
				pending,
				new Promise<void>((resolve) => {
					timer = scheduleTimeout(resolve, waitMs);
				}),
			]);
			if (timer !== undefined) cancelTimeout(timer);
		};
		// A background release check holds the record while it probes: its
		// answer comes first, then the wedge is examined afresh. The check began
		// earlier under the same deadline, so this wait outlasts it.
		const afterObservation = async (): Promise<void> => {
			const observing = record.observing;
			if (observing !== undefined) await withinWait(observing, stopDeadlineMs);
		};
		// A successor's Idle handed admission back after the Stop's deadline:
		// the engine answered, so nothing is wedged, and the Stop's own stream
		// was never proved released. As before the deadline, the handback only
		// reopens admission and grants no restart.
		const handedBack = (): boolean => {
			if (
				record.probing ||
				cleanup.pending ||
				!heldBesideCleanup() ||
				!cleanup.handedBackUnder(record.facts)
			)
				return false;
			logger.info("cerastream not restarted after a timed-out Stop", {
				generation,
				cause: record.facts.cause,
				verdict: "handed_back",
			});
			commitStopHandback(record, owner);
			return true;
		};
		/**
		 * Examines the Stop afresh once nothing holds it: a release check first,
		 * then the cleanup that check or the Stop itself left running. `ended`
		 * when no wedge is left to restart, with the owner a release settled.
		 */
		const examineAfresh = async (
			settledVerdict: string,
		): Promise<{ readonly ended: SessionOwner | undefined } | undefined> => {
			await afterObservation();
			const cleaning = record.probing ? undefined : cleanup.settled();
			if (cleaning !== undefined) {
				await withinWait(cleaning, WEDGE_CLEANUP_WAIT_MS);
				await afterObservation();
			}
			if (handedBack()) return { ended: undefined };
			if (releasedInCleanup())
				return { ended: settleReleased("settled_in_cleanup") };
			if (!record.probing && wedged()) return;
			logger.info("cerastream not restarted after a timed-out Stop", {
				generation,
				cause: record.facts.cause,
				verdict: record.probing
					? "observation_pending"
					: cleanup.pending
						? "cleanup_pending"
						: shuttingDown()
							? "shutting_down"
							: settledVerdict,
			});
			return { ended: undefined };
		};
		await afterObservation();
		if (handedBack()) return;
		if (releasedInCleanup()) return settleReleased("settled_in_cleanup");
		if (record.probing || !wedgedBesideCleanup()) {
			if (record.probing)
				logger.info("cerastream not restarted after a timed-out Stop", {
					generation,
					cause: record.facts.cause,
					verdict: "observation_pending",
				});
			return;
		}
		if (cleanup.pending) {
			// The Stop's deadline can end before its sender cleanup does, and a
			// cleanup that confirms the Stop after it proves no wedge.
			const examined = await examineAfresh("settled_in_cleanup");
			if (examined !== undefined) return examined.ended;
		}
		const stop: WedgedStop = {
			admittedAtMs,
			current: () => record.probing === true && wedged(),
		};
		// Past the budget: no probe and no restart, the Stop stays failed.
		const budgetSpent = (): boolean => {
			if (nextWedgeRestartAt() !== undefined) return false;
			logger.warn("cerastream not restarted after a timed-out Stop", {
				generation,
				cause: record.facts.cause,
				verdict: "restart_budget_spent",
				restarts: wedgeRestarts.length,
				windowMs: WEDGE_RESTART_BUDGET_WINDOW_MS,
			});
			return true;
		};
		for (;;) {
			if (budgetSpent()) return;
			const holdOffMs = (nextWedgeRestartAt() ?? 0) - now();
			if (holdOffMs <= 0) break;
			// The oldest restart leaving the window can shorten the hold-off:
			// wait no longer than that, then work it out again.
			const oldest = wedgeRestarts[0];
			const waitMs =
				wedgeRestarts.length > 1 && oldest !== undefined
					? Math.min(holdOffMs, oldest + WEDGE_RESTART_BUDGET_WINDOW_MS - now())
					: holdOffMs;
			// Nothing is held meanwhile: whatever else settles the session acts, and
			// the check below then finds the wedge gone.
			logger.warn(
				"cerastream restart after a timed-out Stop waits for its hold-off",
				{ generation, cause: record.facts.cause, waitMs },
			);
			await new Promise<void>((resolve) => {
				scheduleTimeout(resolve, waitMs);
			});
			const examined = await examineAfresh("settled_in_hold_off");
			if (examined !== undefined) return examined.ended;
		}
		// Presses, reconciliation and Stops wait while the engine is examined.
		record.probing = true;
		try {
			const graceMs = deps.wedgeSettleGraceMs ?? WEDGE_SETTLE_GRACE_MS;
			if (graceMs > 0)
				await new Promise<void>((resolve) => {
					scheduleTimeout(resolve, graceMs);
				});
			if (!wedged()) return;
			const verdict = await probe(stop).catch((): WedgeProbe => "unknown");
			// The engine released the session after the Stop's deadline: no wedge.
			if (verdict === "released" && wedged()) return settleReleased(verdict);
			if (verdict === "wedged" && wedged() && budgetSpent()) return;
			if (
				verdict !== "wedged" ||
				!wedged() ||
				now() < (nextWedgeRestartAt() ?? Number.POSITIVE_INFINITY)
			) {
				logger.info("cerastream not restarted after a timed-out Stop", {
					generation,
					cause: record.facts.cause,
					verdict,
				});
				return;
			}
			// Counted before the restart, so a failed one cannot be retried in a loop.
			const restartedAt = now();
			wedgeRestarts.push(restartedAt);
			logger.warn("restarting cerastream after a wedged Stop", {
				generation,
				cause: record.facts.cause,
			});
			try {
				await restart(stop);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				if (
					reason === WEDGE_RELEASED_LATE ||
					reason === WEDGE_RELEASED_SENDER_REMAINS
				) {
					// Called off before the engine was touched: no restart to count.
					const counted = wedgeRestarts.lastIndexOf(restartedAt);
					if (counted >= 0) wedgeRestarts.splice(counted, 1);
					if (reason === WEDGE_RELEASED_LATE && wedged())
						return settleReleased("released_late");
				}
				logger.warn("cerastream restart after a wedged Stop did not complete", {
					generation,
					cause: record.facts.cause,
					reason,
				});
				return;
			}
			// The process that held the session is gone: Idle, whoever wants it.
			if (!settleIdleUnder(record, owner)) return;
			logger.info("cerastream restarted after a wedged Stop", {
				generation,
				cause: record.facts.cause,
			});
			return owner;
		} finally {
			delete record.probing;
		}
	};

	/**
	 * A wedge recovery that gave up while the Stop's cleanup still ran: should
	 * that cleanup end on a successor's Idle, the handback reopens admission,
	 * as it would have before the Stop's deadline, while the owner holds.
	 */
	let lateHandback: { record: StopRecord; owner: SessionOwner } | undefined;
	const commitLateHandback = (): void => {
		const pending = lateHandback;
		if (pending === undefined) return;
		const { record, owner } = pending;
		if (stopRecord !== record || !ownership.owns(owner)) {
			lateHandback = undefined;
			return;
		}
		if (
			cleanup.pending ||
			record.probing ||
			record.flight !== undefined ||
			lossRetirement() !== undefined ||
			ownership.launchPending ||
			!cleanup.handedBackUnder(record.facts)
		)
			return;
		lateHandback = undefined;
		logger.info("cerastream not restarted after a timed-out Stop", {
			generation: owner.generation,
			cause: record.facts.cause,
			verdict: "handed_back",
		});
		commitStopHandback(record, owner);
	};
	const recoverWedgedStop = (
		record: StopRecord,
		intent: () => boolean,
	): Promise<SessionOwner | undefined> => {
		if (record.recovery !== undefined) return record.recovery;
		const owner = ownership.capture();
		delete record.recoveryDue;
		record.recovering = true;
		record.recovery = examineWedgedStop(record, intent, owner)
			.then((settled) => {
				if (settled === undefined && stopRecord === record) {
					lateHandback = { record, owner };
					// The cleanup may already have ended while the engine was examined.
					commitLateHandback();
				}
				return settled;
			})
			.finally(() => {
				delete record.recovering;
			});
		return record.recovery;
	};

	/** One owner observes an engine-ended stream until its release is proved. */
	const observeRelease = (): void => {
		const held = hold();
		if (
			flight() !== undefined ||
			lossRetirement() !== undefined ||
			cleanup.pending ||
			ownership.launchPending ||
			held?.quarantined ||
			(held !== undefined &&
				retirementStep[retirementState(held)].disconnect === "fence") ||
			(held !== undefined
				? !held.authority && held.legacy?.retirement === undefined
				: deps.streamAuthority?.() !== true)
		)
			return;
		if (ownership.state === "streaming") {
			if (!transition("stopping")) return;
		} else if (
			ownership.state !== "reconciling" &&
			ownership.state !== "stop_failed"
		)
			return;
		const owner = ownership.invalidate();
		const generation = active?.generation ?? ownership.generation;
		const reserved = Promise.withResolvers<StopResult>();
		const facts = admitStop(undefined);
		const record = ownStop(facts);
		record.flight = reserved.promise;
		const ownsRelease = () => stopRecord === record && record.stream === stream;
		void stopWithinDeadline(generation, {
			request: {
				facts,
				observeOnly: true,
				requireRelease: held !== undefined,
			},
		})
			.then(
				(): StopResult => {
					if (!ownsRelease())
						return { result: "stop_failed", reason: "release_unproven" };
					delete record.held;
					if (commitObservedIdle(owner)) {
						active = undefined;
						reportStopRelease(record);
					}
					return { result: "stopped" };
				},
				(error: unknown): StopResult => {
					if (!ownsRelease())
						return { result: "stop_failed", reason: "release_unproven" };
					retainStopEvidence(facts, error);
					if (
						error instanceof StreamReplacedDuringStop ||
						(peerChanged(error) && !facts.replacement)
					)
						record.reconcile = true;
					ownership.commit(owner, "reconciling", "unknown");
					if (facts.quarantined) return quarantineResult;
					return {
						result: "stop_failed",
						reason: error instanceof Error ? error.message : "stop_failed",
					};
				},
			)
			.then((result) => {
				if (flight() === reserved.promise) clearFlight();
				reserved.resolve(result);
				reconcileAfterStop();
			});
	};

	const releaseQueuedStop = (): boolean => {
		const pending = stream.queuedStop;
		if (pending === undefined) return false;
		delete stream.queuedStop;
		releaseParked(pending);
		return true;
	};

	const reconcileLostSession = async (
		current: () => boolean,
	): Promise<void> => {
		// The periodic read may have met a replacement or a session that ends an
		// owed Start; pruning it reads the engine again.
		startOwed();
		if (hold() !== undefined) {
			await reconcileStopHold(current);
			return;
		}
		const session = stream;
		const loss = session.loss;
		if (loss === undefined) {
			// A silent boot can leave projected idle, which is not engine evidence.
			const projectedIdle =
				ownership.state === "idle" && deps.hasRuntimeObservation?.() === false;
			// A Stop that met the cleanup of a Start it cancelled leaves
			// `stop_failed` with nothing else to observe the engine again.
			const stoppedUnwritten =
				ownership.state === "stop_failed" && endedBeforeStartWritten();
			// So does one that found the engine already gone.
			const stoppedWithoutEngine =
				ownership.state === "stop_failed" && session.stopLostEngine === true;
			if (
				ownership.state === "reconciling" ||
				stoppedUnwritten ||
				stoppedWithoutEngine ||
				projectedIdle
			)
				await reconcile(
					current,
					projectedIdle && ownership.streamLiveness() === "idle",
				);
			return;
		}
		// A Stop pressed since the loss ended the loss's own recovery. When it
		// found the engine gone too, the engine's next answer settles that Stop.
		const ownsIntent = loss.ownsIntent()
			? loss.ownsIntent
			: session.stopLostEngine === true
				? captureOperatorStopIntent()
				: undefined;
		if (ownsIntent === undefined || runtimeObservations > 0) return;
		await loss.retirement;
		if (
			!current() ||
			!ownsIntent() ||
			stream !== session ||
			session.loss !== loss ||
			runtimeObservations > 0
		)
			return;
		if (ownership.state === "reconciling" || ownership.state === "stop_failed")
			await reconcile(() => current() && ownsIntent());
	};

	const noteConfigChangePhase = (event: ConfigChangePhaseEvent): void => {
		if (event.legacyEpoch !== undefined) {
			// Legacy engines reuse their counter on restart. This view has a
			// session-scoped ID and cannot settle or alter any local transaction.
			const id = `legacy-${event.legacyEpoch}-${event.attemptId}`;
			const displayed = stream;
			if (event.phase === "applying") {
				if (displayed.legacyIndicator?.id === id) return;
				finishLegacyApply(displayed);
				const ticket = { id, cancel: () => cancelTimeout(timer) };
				const timer = scheduleTimeout(() => {
					if (stream !== displayed || displayed.legacyIndicator !== ticket)
						return;
					finishLegacyApply(displayed, {
						phase: "rollback_failed",
						reason: CONFIG_CHANGE_REASON_DEADLINE,
					});
				}, reconfigureDeadlineMs);
				displayed.legacyIndicator = ticket;
			} else {
				if (displayed.legacyIndicator?.id !== id) return;
				finishLegacyApply(displayed, {
					phase: event.phase,
					...(event.reason === undefined ? {} : { reason: event.reason }),
				});
				return;
			}
			deps.publishConfigChangePhase?.({
				attemptId: id,
				phase: event.phase,
				...(event.reason === undefined ? {} : { reason: event.reason }),
			});
			return;
		}
		const change = activeChange;
		// Fence on attempt id: a phase from a superseded transaction must never
		// settle the current one.
		if (change === undefined || change.attemptId !== event.attemptId) return;
		if (event.phase === "applying") {
			if (!change.admitted && !change.settled) {
				change.admitted = true;
				deps.publishConfigChangePhase?.(event);
			}
			return;
		}
		change.settle(
			event.reason === undefined
				? { phase: event.phase }
				: { phase: event.phase, reason: event.reason },
		);
	};

	const settleConfigChangeState = (
		outcome: EngineConfigChangeOutcome,
	): LifecycleState => {
		if (outcome.phase === "applied" || outcome.phase === "reverted") {
			ownership.commit(ownership.capture(), "streaming", "streaming");
			return ownership.state;
		}
		if (
			outcome.phase === "rejected" ||
			outcome.reason === CONFIG_CHANGE_REASON_DEADLINE ||
			outcome.reason === "engine_connection_lost"
		) {
			// No verdict here proves liveness or release. Ask the engine.
			ownership.commit(ownership.capture(), "reconciling", "unknown");
			return ownership.state;
		}
		// An Apply verdict is never release proof: the engine retires after it.
		if (deps.streamAuthority?.() === true) {
			ownership.commit(ownership.capture(), "reconciling", "unknown");
			return ownership.state;
		}
		// Every other rollback_failed is the engine telling us it gave up and went
		// Idle (the `teardown_timeout` escalation is the canonical case). This is
		// a genuine stream-end that never routes through stop() — clear the OTA
		// sentinel here too. Our own surviving children, or a sender we cannot
		// account for, keep it unconfirmed: the reconcile that follows retires
		// the former or keeps protection for the latter.
		if (
			deps.ownedSessionRemains?.() === true ||
			deps.canReconcileIdle?.() === false
		) {
			ownership.commit(ownership.capture(), "reconciling", "unknown");
			return ownership.state;
		}
		const ended = active?.generation;
		if (ownership.commit(ownership.capture(), "idle", "idle")) {
			active = undefined;
			retireEndedAttempt(ended);
		}
		return ownership.state;
	};

	const changeConfig = async (
		delta: StreamConfigChangeDelta,
		stageId?: string,
	): Promise<ConfigChangeResult> => {
		const runChange = deps.changeRuntimeConfig;
		if (runChange === undefined)
			return { result: "rejected", reason: "change_config_unsupported" };
		if (
			ownership.state !== "streaming" ||
			activeChange !== undefined ||
			cleanup.pending ||
			flight() !== undefined
		)
			return { result: "busy" };

		const staged = getStagedConfigChange();
		const preparedAttempt =
			staged?.attemptId === stageId
				? staged?.receipt?.key.attempt_id
				: undefined;
		const attemptId = preparedAttempt ?? deps.createAttemptId();
		if (!transition("reconfiguring")) return { result: "busy" };
		const owner = ownership.invalidate();
		const changedStream = stream;
		const reportApplyEnd = applyEnds.arm(deps.stopTarget?.());

		let settleObserved!: (outcome: EngineConfigChangeOutcome) => void;
		const observed = new Promise<EngineConfigChangeOutcome>((resolve) => {
			settleObserved = resolve;
		});
		const change: ActiveConfigChange = {
			attemptId,
			admitted: false,
			settled: false,
			// The verdict is the engine's, even after a Stop took the lifecycle.
			settle: (outcome) => {
				if (change.settled || activeChange !== change) return;
				change.settled = true;
				settleObserved(outcome);
			},
		};
		activeChange = change;

		let timer: ReturnType<typeof globalThis.setTimeout> | number | undefined;
		type Settlement = EngineConfigChangeOutcome & { readonly local?: true };
		const deadline = new Promise<Settlement>((resolve) => {
			timer = scheduleTimeout(
				() =>
					resolve({
						phase: "rollback_failed",
						reason: CONFIG_CHANGE_REASON_DEADLINE,
						local: true,
					}),
				reconfigureDeadlineMs,
			);
		});

		const dispatched = (async () =>
			runChange(
				delta,
				attemptId,
				() => activeChange === change,
				stageId,
			))().then(
			(outcome) => outcome ?? observed,
			(error: unknown): Settlement => {
				// A dead control socket rejects every in-flight call, so a rejection
				// is NOT authoritative once the bus already reported a terminal phase
				// — the race below has already picked that honest reason.
				logger.warn("config change dispatch rejected", { attemptId, error });
				const marker = getStagedConfigChange();
				return {
					...classifyDispatchError(
						error,
						marker?.attemptId === stageId && marker?.receipt !== undefined,
					),
					local: true,
				};
			},
		);

		let outcome: Settlement;
		try {
			outcome = await Promise.race([observed, dispatched, deadline]);
		} finally {
			if (timer !== undefined) cancelTimeout(timer);
			if (activeChange === change) activeChange = undefined;
		}
		// Only the engine's verdict confirms a failure; a local deadline or lost reply does not.
		reportApplyEnd(
			outcome.phase === "rollback_failed" && outcome.local !== true,
		);
		const reason =
			outcome.reason === undefined ? {} : { reason: outcome.reason };
		const publishVerdict = () => {
			if (
				outcome.phase === "rejected" ||
				outcome.legacyReply === true ||
				(outcome.local === true &&
					(!change.admitted ||
						(outcome.reason !== CONFIG_CHANGE_REASON_DEADLINE &&
							outcome.reason !== CONFIG_CHANGE_REASON_ENGINE_LOST)))
			) {
				if (change.admitted)
					deps.publishConfigChangePhase?.({ attemptId, phase: "retired" });
				return;
			}
			deps.publishConfigChangePhase?.({
				attemptId,
				phase: outcome.phase,
				...reason,
			});
		};
		const verdict = ((): ConfigChangeResult => {
			switch (outcome.phase) {
				case "rejected":
					return { result: "rejected", reason: outcome.reason };
				case "applied":
					return { result: "applied", attemptId };
				case "reverted":
					return { result: "reverted", attemptId, ...reason };
				case "rollback_failed":
					return { result: "rollback_failed", attemptId, ...reason };
			}
		})();
		if (!ownership.owns(owner)) {
			// A Stop owns the lifecycle now; the change still has the engine's verdict.
			publishVerdict();
			// Whoever moved ownership may not hold the parked Stop: never strand it.
			if (stream === changedStream) releaseQueuedStop();
			return verdict;
		}

		const releasing =
			deps.streamAuthority?.() === true &&
			outcome.phase === "rollback_failed" &&
			outcome.reason !== CONFIG_CHANGE_REASON_DEADLINE &&
			outcome.reason !== "engine_connection_lost";
		const settled = settleConfigChangeState(outcome);
		publishVerdict();

		// One ordered handoff: verdict published, then the parked Stop owns the
		// release, else a passive observer does.
		const hadQueuedStop = releaseQueuedStop();
		if (!hadQueuedStop && settled === "reconciling") {
			if (releasing) observeRelease();
			else await reconcile();
		}

		return verdict;
	};

	/** The one restart a profile switch may earn; a newer switch joins it until it is spent. */
	let profileRestart:
		| { readonly restart: ProfileRestart; readonly open: () => boolean }
		| undefined;
	const stopForProfileRestart: StreamSessionOrchestrator["stopForProfileRestart"] =
		() => {
			if (profileRestart?.open() === true) {
				const { recoverWedge: _opener, ...grant } = profileRestart.restart;
				return { ...grant, joined: true };
			}
			const cut = ownership.state === "starting" ? active : undefined;
			if (cut === undefined && flight() === undefined) {
				switch (ownership.state) {
					case "idle":
						return ownership.streamLiveness() === "idle" &&
							deps.getStreamingStatus?.() !== true
							? undefined
							: "unconfirmed";
					case "stop_failed":
						return "unconfirmed";
					case "reconciling":
						// A Stop can join an owned retirement. An unknown remainder,
						// without such a handoff, is not an idle save or a fresh cut.
						if (lossRetirement() === undefined) return "unconfirmed";
						break;
					case "starting":
					case "stopping":
					case "streaming":
					case "reconfiguring":
						break;
				}
			}
			const currentIntent = captureOperatorStopIntent();
			const generation = ownership.generation;
			let settledOwner: SessionOwner | undefined;
			let settled = false;
			let spent = false;
			// A joined Stop shares settlement, not the right to restart.
			const pressed = press("reconfigure", (owner) => {
				if (owner.generation === generation) settledOwner = owner;
			});
			const profileStop = pressed.flight;
			// Only a Stop this call admits itself may later be recovered as a
			// wedge. Its facts outlive a park behind a capture transition or a
			// config change, which dispatches them under a new record.
			const ownFacts = pressed.admitted;
			let recoveryAsked = false;
			// A cut Start grants at its own Idle and frees its lease after that.
			// A Stop that failed has nothing to wait for: the Start may be hung.
			const stopped = profileStop
				.then(async (result) => {
					if (result.result === "stopped") await cut?.retired;
					return result;
				})
				.finally(() => {
					settled = true;
				});
			// A backend that is shutting down starts nothing: the claim ends with it.
			const current = () =>
				!spent &&
				deps.shuttingDown?.() !== true &&
				settledOwner !== undefined &&
				currentIntent() &&
				ownership.owns(settledOwner) &&
				ownership.streamLiveness() === "idle";
			profileRestart = {
				restart: {
					stopped,
					current,
					retire: () => {
						spent = true;
					},
					recoverWedge: async () => {
						// Single use: a later call never restarts the engine again.
						if (recoveryAsked) return false;
						recoveryAsked = true;
						const result = await stopped;
						// An operator Stop that joined may have had the session
						// recovered already; this restart then only ends.
						if (
							ownFacts !== undefined &&
							releasedStops.has(ownFacts) &&
							!currentIntent()
						)
							return true;
						const ownRecord = stopRecord;
						if (
							ownFacts === undefined ||
							ownRecord?.facts !== ownFacts ||
							spent ||
							result.result !== "stop_failed" ||
							result.reason !== "stop_timeout"
						)
							return false;
						const held = ownership.capture();
						const recovered = await recoverWedgedStop(ownRecord, currentIntent);
						// A release check may have settled the Stop idle during the
						// hold-off: `current` then holds while nothing took the session.
						const owner =
							recovered ?? (releasedStops.has(ownFacts) ? held : undefined);
						if (owner === undefined || owner.generation !== generation)
							return false;
						// Idle is proved, but `current` stays false once an operator
						// Stop took the recovery over.
						settledOwner = owner;
						return true;
					},
				},
				open: () => currentIntent() && (!settled || current()),
			};
			return profileRestart.restart;
		};

	return {
		streamLiveness: ownership.streamLiveness,
		launchPending: () => ownership.launchPending,
		start,
		stop,
		stopForCaller: (cause) => press(cause),
		stopForProfileRestart,
		retireLostSession,
		reconcileLostSession,
		reconcile,
		snapshot: () => ({
			state: ownership.state,
			generation: ownership.generation,
		}),
		captureLiveWriteFence: (requirement) => {
			const owner = ownership.capture();
			return () =>
				ownership.owns(owner) &&
				(requirement !== "settled" ||
					(ownership.state === "streaming" &&
						flight() === undefined &&
						stream.queuedStop === undefined &&
						stream.capture === undefined));
		},
		changeConfig,
		noteConfigChangePhase,
		noteEngineStatus,
	};
}

const productionOrchestrator = createStreamSessionOrchestrator(
	streamSessionProductionDeps,
);
bindStreamLiveness(productionOrchestrator.streamLiveness);
bindStreamLaunchPending(productionOrchestrator.launchPending);

export function startStreamSession(
	request: StreamStartRequest,
): Promise<SessionStartResult> {
	return productionOrchestrator.start(request);
}

export function stopStreamSession(cause: StreamStopCause): Promise<StopResult> {
	return productionOrchestrator.stop(cause);
}

/** A caller's answer: settled, or `stopping` while a release runs on. */
export function stopStreamSessionForCaller(
	cause: StreamStopCause,
): Promise<StopResult> {
	const { flight } = productionOrchestrator.stopForCaller(cause);
	return answerStopWithin(
		flight,
		(callback, delayMs) => setTimeout(callback, delayMs),
		(timer) => clearTimeout(timer),
	);
}

export const stopForProfileRestart =
	productionOrchestrator.stopForProfileRestart;

export function retireLostStreamSession(): Promise<void> {
	return productionOrchestrator.retireLostSession();
}

export function reconcileLostStreamSession(
	current: () => boolean,
): Promise<void> {
	return productionOrchestrator.reconcileLostSession(current);
}

export function reconcileStreamSession(
	current?: () => boolean,
): Promise<LifecycleState> {
	return productionOrchestrator.reconcile(current);
}

export function getStreamSessionSnapshot(): StreamSessionSnapshot {
	return productionOrchestrator.snapshot();
}

export function captureLiveWriteFence(requirement?: "settled"): () => boolean {
	return productionOrchestrator.captureLiveWriteFence(requirement);
}

export function streamLiveness(): "streaming" | "idle" | "unknown" {
	return productionOrchestrator.streamLiveness();
}

export function changeStreamSessionConfig(
	delta: StreamConfigChangeDelta,
	stageId?: string,
): Promise<ConfigChangeResult> {
	return productionOrchestrator.changeConfig(delta, stageId);
}

export function noteStreamSessionConfigChangePhase(
	event: ConfigChangePhaseEvent,
): void {
	productionOrchestrator.noteConfigChangePhase(event);
}

export function noteStreamSessionEngineStatus(
	event: Extract<EventParams, { type: "status" }>,
): void {
	productionOrchestrator.noteEngineStatus(event);
}
