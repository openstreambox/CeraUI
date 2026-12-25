import { boardUpdateAdmissionAllowed } from "../board-update-admission.ts";
import { readBoardUpdates } from "../board-updates.ts";
/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * Update effects and scheduler. Admission detail lives in docs/DEVICE-UPDATES.md.
 */

// allow: SIZE_OK — Existing process-global scheduler composition root; preserve its admission/state owners and keep new notice I/O in separate modules.
import { randomUUID } from "node:crypto";
import { EVENT_TEXT_LIMIT } from "@ceraui/rpc/events";
import type {
	InstallUpdatesNowInput,
	OsStageRecovery,
	UpdateCapabilities,
	UpdateOrchestratorWireState,
	UpdateSettings,
	UpdateState,
} from "@ceraui/rpc/schemas";
import { OS_STAGE_CONFIRMABLE_UNSAFE_REASONS } from "@ceraui/rpc/schemas";
import { redactRetainedAddressParts } from "../../../helpers/address-part-redaction.ts";
import { awaitUpdatePhysicalReconciliation } from "../../../helpers/boot-guard.ts";
import { logger, logRedact } from "../../../helpers/logger.ts";
import { shouldUseMocks } from "../../../mocks/mock-service.ts";
import { emitEvent } from "../../events/emit.ts";
import { readBootHistory } from "../../events/store.ts";
import { currentLifecycleHolder } from "../../streaming/lifecycle-admission.ts";
import { broadcastMsg } from "../../ui/websocket-server.ts";
import { cleanAptCache } from "../apt-cache-clean.ts";
import {
	hasCapability,
	isBoardCapabilityDenied,
} from "../board-capabilities.ts";
import {
	type UpdateBusyReason,
	updatePhaseBusyReasons,
} from "../disruptive-action-gate.ts";
import {
	type DisruptiveBusyOptions,
	type DisruptivePowerEvidence,
	isDisruptiveActionPending,
	resetDisruptiveActionReservationForTest,
	setDisruptivePowerEvidenceSource,
	setDisruptiveUpdateBusySource,
} from "../disruptive-action-reservation.ts";
import { withServiceReservation } from "../disruptive-service-reservation.ts";
import { getIdleStatus } from "../idle-activity.ts";
import { getIdleMemory } from "../idle-state.ts";
import { imageAptSourceInUse } from "../image-apt-source.ts";
import type {
	InstallAttempt,
	StreamFenceVerdict,
} from "../install-launch-fence.ts";
import {
	admitStreamAtPackageLaunch,
	aptUpdatesEnabled,
	failedInstallCleaningUp,
	getLastInstallUnitVerdict,
	getUpdateState,
	type InstallUnitVerdict,
	imageSourceClockWaits,
	isAptAllDiscovery,
	type PackageLaunchTicket,
	packageFailureReachedDpkg,
	packageInstallAttempt,
	packageInstallDraining,
	proveInstallUnitFree,
	recoverSoftwareUpdateIfRunning,
	runSoftwareUpdateCheck,
	type SoftwareUpdateError,
	setPackageCheckGate,
	startSoftwareUpdate,
	takePackageAttemptEnd,
	takePackageLaunchRefusal,
	type UpdateStartOutcome,
} from "../software-updates.ts";
import {
	isHeldOnlyByCarryingStartup,
	isStreamConfirmedIdle,
} from "../stream-liveness-source.ts";
import {
	readUpdateCapabilities,
	UpdateCapabilityReadError,
} from "../update-capabilities.ts";
import {
	createSystemCellularConsentRead,
	loadUpdateSettings,
} from "../update-settings.ts";
import { onlyMeteredUplinksRemain } from "../update-transport/executor.ts";
import { admitStreamStart, onStreamStart } from "./admission.ts";
import { isCommitStageRunning } from "./commit-stage-probe.ts";
import { observeCredentialNotices } from "./credential-notice-observer.ts";
import {
	holdCandidateKey,
	packageDownloadAttempt,
} from "./download-paused-attempt.ts";
import type { DownloadInterruption } from "./download-paused-ledger.ts";
import {
	type DownloadPausedNotices,
	reportNoticeSafely,
} from "./download-paused-notices.ts";
import { downloadPausedNotices } from "./download-paused-runtime-notices.ts";
import {
	failedUpdateRecoverable,
	recoverFailedUpdate,
} from "./failed-recovery.ts";
import {
	createKernelRuntime,
	defaultKernelEffects,
	type KernelEffects,
	terminalKernelPhase,
} from "./kernel-runtime.ts";
import { KernelUpdateError } from "./kernel-state.ts";
import {
	type LegacyOsRecoveryRequest,
	legacyOsRecoveryAgentMatches,
} from "./legacy-os-recovery.ts";
import {
	inspectSlotSync,
	resetSlotSyncFailure,
	type SlotSyncProbeState,
	startSlotSync,
} from "./lock.ts";
import {
	clearOsStageNotices,
	clearUpdateNotice,
	hydrateOsRollbackNotices,
	notifyUpdate,
	osOfferNoticeId,
} from "./notifications.ts";
import { readActivationArmed } from "./os-activation-marker.ts";
import {
	armOsActivation,
	checkOsChannel,
	inspectOsOperation,
	OsAgentError,
	type OsStageBundleControl,
	type OsStageReceipt,
	QuarantinedOsReplayError,
	readBootId,
	readStagedReceipt,
	readStagedReceiptEvidence,
	rebindStagedReceipt,
	stageOsBundle,
} from "./os-agent.ts";
import {
	awaitPublishingIntentForStream,
	publishingIntentPending,
} from "./os-attempt-intent-admission.ts";
import {
	finishOsAttemptIntent,
	recoverOsAttemptLifecycle,
} from "./os-attempt-intent-cleanup.ts";
import {
	type OsAttemptIntentStore,
	osAttemptIntentStore,
} from "./os-attempt-intent-store.ts";
import { readOsAttemptOrigin } from "./os-attempt-origin.ts";
import {
	OsAttemptPublicationError,
	publishOsAttempt,
} from "./os-attempt-publication.ts";
import {
	beginOsRecoverySettlement,
	saveAuthoritativeStartupState,
} from "./os-authoritative-settlement.ts";
import { readInstalledImage } from "./os-installed-image.ts";
import {
	OS_VERSION_PATTERN,
	type OsChannelManifest,
	readBootedOsReleaseVersion,
} from "./os-manifest.ts";
import type { ReceiptFileIdentity } from "./os-receipt-file-identity.ts";
import {
	acknowledgeRetiredReceipt,
	ReceiptRetirementDurabilityError,
	retiredReceiptPresent,
} from "./os-receipt-retirement-store.ts";
import { sameOsRecoveryIdentity } from "./os-recovery-identity.ts";
import {
	correctOsStageRecoveryNotice,
	hydrateOsStageRecoveryNotice,
	replaceOsStageRecoveryNotice,
} from "./os-recovery-notice.ts";
import {
	acquireRuntimeOsStageControl as acquireRuntimeControl,
	observeRuntimeOsWriter,
	proveRuntimeOsWriterQuiescent,
} from "./os-runtime-control.ts";
import { readRuntimeOsSettlementEvidence } from "./os-runtime-evidence.ts";
import { OsSettlementPersistence } from "./os-settlement-persistence.ts";
import type { OsStageOperatorRefusal } from "./os-stage-admission-diagnostics.ts";
import type {
	acquireOsStageControlLease,
	OsStageControlLease,
} from "./os-stage-control-lease.ts";
import {
	isOsStageError,
	OsStageError,
	readStageDiagnostics,
} from "./os-stage-error.ts";
import {
	recordStageFailure,
	stageFailureContext,
} from "./os-stage-failure-context.ts";
import { readOsStageJob } from "./os-stage-job-files.ts";
import { acquireOsOrphanLock } from "./os-stage-orphan-lock.ts";
import { OsStageUnpublishedSuccessError } from "./os-stage-outcome-error.ts";
import {
	OS_STAGE_FIRST_RETRY_DELAY_MS,
	type OsRecordedBoot,
	type OsStageSettlementEvidence,
	type OsStageUnsafeBlocker,
	type OsStageUnsafeEvidence,
	osStageCandidateKey,
	osStageCandidateVersion,
	osStageFailureSettledSafely,
	osStageNoticeId,
	osStagePermission,
	osStageUnsafeRecordBlocker,
	osUnsafeEvidenceConsistent,
} from "./os-stage-retry.ts";
import {
	ensureOsUpdateAdmissionReady,
	explainOsStageNotReady,
	isOsStageReady,
	type OsStartupDeps,
	type OsWriterObservation,
	setOsStageLiveProducerProbe,
} from "./os-stage-startup.ts";
import {
	consumeOsUnlaunchedWitness,
	readOsUnlaunchedWitness,
} from "./os-stage-unlaunched-witness.ts";
import {
	retireConsumedStagedReceipt,
	retireStagedReceipt,
} from "./os-staged-receipt-retirement.ts";
import { settleOsUnlaunchedWitness } from "./os-unlaunched-adapter.ts";
import { hasUnlaunchedStageCandidate } from "./os-unlaunched-state.ts";
import {
	retireFulfilledPackageNotices,
	scheduledPackageNoticeIdentity,
} from "./package-notice-retirement.ts";
import { progressFromWire } from "./package-progress.ts";
import {
	type PackageRecoveryEvidence,
	readPackageConsistency,
} from "./package-recovery-evidence.ts";
import { pendingPackageSuccess } from "./pending-success-fence.ts";
import { fencePackageSuccessEffects } from "./pending-success-runtime.ts";
import {
	loadOrchestratorState,
	OrchestratorRecoveryLoadError,
	readPersistedOsStageRecoverySync,
	saveOrchestratorState,
} from "./persistence.ts";
import { UpdateQuarantine } from "./quarantine.ts";
import {
	persistRecoveredCommitSuccess,
	reserveRecoveredUpdateExit,
	resetRecoveredUpdateExitForTest,
} from "./recovery-exit-gate.ts";
import { reduceOrchestrator } from "./reducer.ts";
import {
	adjudicateInterruptedDownload,
	type DownloadResumeDecision,
	type OrchestratorResumeDeps,
	resumeOrchestratorState,
} from "./resume.ts";
import {
	canStartManualCheck,
	canStartManualInstall,
	computeNextCheckDelayMs,
	decideCellularGate,
	scheduledCheckDue,
	shouldAttemptScheduledCheck,
} from "./schedule.ts";
import {
	type RootSlotStatus,
	readBothSlotStatus,
	readRootSlots,
	readStagedActivation,
	type StagedActivation,
} from "./slot-status.ts";
import {
	dropSupersededQuarantine,
	removeRaucDownloads,
} from "./slot-sync-cleanup.ts";
import {
	activationPendingGate,
	judgeMirrorTarget,
	receiptConfirmsMirror,
	type SlotSyncEvidence,
	type SlotSyncGate,
	slotSyncGate,
} from "./slot-sync-gate.ts";
import { readHealthyState, readSlotSyncEvidence } from "./slot-sync-state.ts";
import { SlotSyncTargetCache } from "./slot-sync-target-cache.ts";
import {
	defaultStaleServiceDeps,
	reconcileStaleUnits,
	type StaleServiceDeps,
} from "./stale-services.ts";
import { UpdateStartupCadence } from "./startup-cadence.ts";
import { normalizeStartupDiscovery } from "./startup-discovery.ts";
import { OrchestratorStartupFlight } from "./startup-flight.ts";
import { UpdateStartupReadiness } from "./startup-readiness.ts";
import type { StartupRetryClock } from "./startup-retry.ts";
import {
	killAndRestartRaucForStream,
	stopPackageInstallUnitForStream,
} from "./stream-abort.ts";
import {
	laterSyncProven,
	slotSyncRetryDelayMs,
	syncUnitClean,
} from "./sync-failure-recovery.ts";
import {
	initialOrchestratorState,
	type OrchestratorEvent,
	type OrchestratorPhase,
	type OrchestratorState,
	PACKAGE_INSTALL_REFUSED,
	packageInstallFailed,
} from "./types.ts";
import { armUpdateAdmissionDeadline } from "./update-admission-deadline.ts";

/** Identity and cancellation of one staging attempt, owned by the runtime. */
export type OsStageControl = OsStageBundleControl & {
	readonly controlLease?: OsStageControlLease;
};

export interface OrchestratorRuntimeDeps {
	readonly kernel?: KernelEffects;
	readonly downloadNotices?: DownloadPausedNotices;
	readonly now: () => number;
	readonly observeCredentials?: (force?: boolean) => Promise<void>;
	readonly startupRetryClock?: StartupRetryClock;
	readonly random: () => number;
	readonly loadSettings: () => Promise<UpdateSettings>;
	readonly loadCapabilities: () => Promise<UpdateCapabilities>;
	readonly isIdle: (
		schedule: UpdateSettings["schedule"],
		staleService?: string,
		restartStreamEndedAt?: number,
	) => Promise<boolean>;
	readonly isStreamLive: () => boolean;
	readonly onlyMeteredCandidateExists: () => Promise<boolean>;
	readonly runPackageCheck: (manual?: boolean) => Promise<SoftwareUpdateError>;
	readonly startPackageInstall: (
		ticket?: PackageLaunchTicket,
	) => UpdateStartOutcome;
	/**
	 * True once if the install started with `ticket` was refused before its
	 * unit was submitted (software-updates.ts takePackageLaunchRefusal).
	 */
	readonly takePackageLaunchRefusal?: (ticket: PackageLaunchTicket) => boolean;
	/** Whether the install on the wire has failed, before the wire says so. */
	readonly failedInstallCleaningUp?: () => boolean;
	/**
	 * Proves systemd holds no unit under the install unit's name right before a
	 * launch. A refused launch then stays a retry instead of a recorded failure.
	 */
	readonly installUnitFree?: () => Promise<boolean>;
	readonly getPackageInstallWireState: () => UpdateState;
	/**
	 * Image apt source: the install in progress right after a start was
	 * accepted. The orchestrator keeps the one it started.
	 */
	readonly packageInstallAttempt: () => InstallAttempt | null;
	/**
	 * The pre-launch failure, kept under the image-source attempt or the default
	 * path's ticket until taken. A later check or install can replace the wire.
	 */
	readonly takePackageAttemptEnd: (key: object) => UpdateState | null;
	/** Whether the failed install had begun to change packages. */
	readonly packageFailureReachedDpkg?: (
		failureId: string | undefined,
	) => boolean;
	/** Image apt source: an install that ended still has a wait in flight. */
	readonly packageInstallDraining: () => boolean;
	/**
	 * Image apt source: a stream start meets the package install's launch
	 * fence. It ends an install whose unit is not submitted yet, and says how
	 * the install was decided (install-launch-fence.ts).
	 */
	readonly admitStreamAtPackageLaunch: () => Promise<StreamFenceVerdict>;
	readonly stopPackageInstallUnit: () => Promise<void>;
	readonly killAndRestartRaucForStream: () => Promise<void>;
	readonly isCommitStageRunning: () => Promise<boolean>;
	readonly checkOsManifest: (channel?: "stable" | "beta") => Promise<{
		readonly available: boolean;
		readonly rateLimited: boolean;
		readonly failed: boolean;
		readonly reason: string;
		readonly suppressNotice?: boolean;
		readonly boardNotOffered?: boolean;
		readonly channelUnpublished?: boolean;
		readonly manifest?: OsChannelManifest;
	}>;
	readonly stageOs: (
		manifest: OsChannelManifest,
		onProgress: (percent: number) => void,
		control?: OsStageControl,
	) => Promise<void>;
	readonly newOsAttemptId: () => string;
	readonly acquireOsStageControl?: typeof acquireOsStageControlLease;
	readonly readPersistedState?: typeof loadOrchestratorState;
	readonly osAttemptIntentStore?: OsAttemptIntentStore;
	readonly readOsUnlaunchedWitness?: typeof readOsUnlaunchedWitness;
	readonly retireOsReceipt?: typeof retireStagedReceipt;
	readonly readBootedImage?: () => ReturnType<typeof readInstalledImage>;
	readonly acknowledgeOsReceipt?: () => void;
	readonly isReceiptAckPending?: () => boolean;
	readonly consumeOsUnlaunchedWitness?: typeof consumeOsUnlaunchedWitness;
	/**
	 * Positive proof that no RAUC writer or attempt-owned resource survives a
	 * failed stage, supplied by the guarded RAUC recovery adapter.
	 */
	readonly proveOsWriterQuiescent: (
		lease?: OsStageControlLease,
	) => Promise<boolean>;
	readonly readActivationArmed: () => Promise<boolean>;
	/**
	 * Whether a RAUC writer is left and, if none, RAUC's view of the slots;
	 * the re-proof of a settled `unsafe` record and its power evidence read it.
	 */
	readonly observeOsWriter?: (
		lease?: OsStageControlLease,
	) => Promise<OsWriterObservation>;
	readonly readOsAttemptOrigin?: typeof readOsAttemptOrigin;
	/** This device's recorded boots, oldest first; defaults to the event store. */
	readonly readRecordedBoots?: () => readonly OsRecordedBoot[];
	readonly isOsStageReady?: () => Promise<boolean>;
	/** Read only after a manual Install found stage readiness false. */
	readonly explainOsStageNotReady?: () => Promise<
		OsStageOperatorRefusal | undefined
	>;
	readonly isUpdateAdmissionReady?: () => Promise<boolean>;
	readonly readOsStageJob?: typeof readOsStageJob;
	readonly osStageStartupDeps?: Partial<OsStartupDeps>;
	readonly armOs: (now: boolean, control: OsStageControlLease) => Promise<void>;
	readonly readOsReceipt: typeof readStagedReceipt;
	readonly readOsReceiptEvidence?: typeof readStagedReceiptEvidence;
	readonly readOsReceiptIdentity?: () => ReceiptFileIdentity | null;
	readonly rebindOsReceipt: (
		receipt: OsStageReceipt,
		bootId: string,
	) => Promise<void>;
	readonly readStagedActivation: () => Promise<StagedActivation>;
	readonly readBootId: typeof readBootId;
	readonly readBootedVersion: typeof readBootedOsReleaseVersion;
	readonly inspectOsOperation: typeof inspectOsOperation;
	readonly startSlotSync: () => Promise<void>;
	readonly inspectSlotSync: () => Promise<SlotSyncProbeState>;
	readonly resetSlotSyncFailure: () => Promise<void>;
	readonly readSlotSyncEvidence: () => Promise<SlotSyncEvidence>;
	readonly readHealthyState: typeof readHealthyState;
	readonly readRootSlots: () => Promise<readonly RootSlotStatus[]>;
	readonly cleanSlotSyncArchives: () => Promise<boolean>;
	readonly removeRaucDownloads: () => Promise<void>;
	readonly dropSupersededQuarantine: (
		quarantine: UpdateQuarantine,
	) => Promise<void>;
	readonly refreshSlots: () => Promise<unknown>;
	readonly recoverSoftwareUpdateIfRunning: () => Promise<boolean>;
	readonly lastInstallUnitVerdict: () => InstallUnitVerdict;
	readonly readPackageAttempt?: () => Promise<
		OrchestratorState["packageAttempt"]
	>;
	readonly readPackageRecoveryEvidence?: (
		locks: OsStageControlLease,
	) => Promise<PackageRecoveryEvidence>;
	readonly acquirePackageRecoveryLocks?: () => Promise<OsStageControlLease>;
	readonly acquireUpdateRecoveryLock?: () => Promise<OsStageControlLease>;
	readonly persist: (state: OrchestratorState) => void;
	readonly quarantine: UpdateQuarantine;
	readonly restartStale: (
		isIdle: StaleServiceDeps["isIdle"],
		transactionRunning: () => boolean,
	) => Promise<boolean>;
	/**
	 * Publish on transitions so connected operators do not retain login-time state.
	 */
	readonly publishWireState?: (wire: UpdateOrchestratorWireState) => void;
}

async function defaultOnlyMeteredCandidateExists(): Promise<boolean> {
	return onlyMeteredUplinksRemain();
}

export async function checkOsManifestResult(
	channel: "stable" | "beta",
	check: typeof checkOsChannel = checkOsChannel,
): ReturnType<OrchestratorRuntimeDeps["checkOsManifest"]> {
	try {
		const manifest = await check(channel, new UpdateQuarantine());
		return {
			available: manifest != null,
			channelUnpublished: manifest === null,
			rateLimited: false,
			failed: false,
			reason: "",
			...(manifest ? { manifest } : {}),
		};
	} catch (error) {
		const reason =
			error instanceof Error
				? redactRetainedAddressParts(error.message)
				: "manifest_check_failed";
		return {
			available: false,
			rateLimited: reason === "rate_limited",
			failed: reason !== "board_updates_not_offered",
			...(reason === "board_updates_not_offered"
				? { boardNotOffered: true }
				: {}),
			reason,
			...(error instanceof QuarantinedOsReplayError
				? { suppressNotice: true }
				: {}),
		};
	}
}

export const defaultOrchestratorRuntimeDeps: OrchestratorRuntimeDeps = {
	now: () => Date.now(),
	observeCredentials: observeCredentialNotices,
	random: () => Math.random(),
	loadSettings: () => loadUpdateSettings(),
	loadCapabilities: () => readUpdateCapabilities(),
	isIdle: async (schedule, staleService, restartStreamEndedAt) =>
		(
			await getIdleStatus({
				now: Date.now(),
				schedule,
				restartStreamEndedAt,
				...(staleService === undefined ? {} : { staleService }),
			})
		).idle,
	isStreamLive: () => !isStreamConfirmedIdle(),
	onlyMeteredCandidateExists: defaultOnlyMeteredCandidateExists,
	runPackageCheck: runSoftwareUpdateCheck,
	startPackageInstall: (ticket) =>
		startSoftwareUpdate(notePackageCommitSucceeded, ticket),
	takePackageLaunchRefusal,
	failedInstallCleaningUp,
	installUnitFree: proveInstallUnitFree,
	getPackageInstallWireState: getUpdateState,
	packageInstallAttempt,
	takePackageAttemptEnd,
	packageFailureReachedDpkg,
	packageInstallDraining,
	admitStreamAtPackageLaunch,
	stopPackageInstallUnit: stopPackageInstallUnitForStream,
	killAndRestartRaucForStream,
	isCommitStageRunning: async () =>
		shouldUseMocks() ? false : isCommitStageRunning(),
	checkOsManifest: async (channel) =>
		checkOsManifestResult(channel ?? (await loadUpdateSettings()).channel),
	stageOs: async (manifest, onProgress, control) => {
		if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed())
			throw new Error("updates_disabled");
		await stageOsBundle(manifest, onProgress, control);
	},
	readActivationArmed,
	isOsStageReady: async () =>
		!(
			isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed()
		) &&
		(!(await hasCapability("os-updates")) || (await isOsStageReady())),
	explainOsStageNotReady: () => explainOsStageNotReady(),
	isUpdateAdmissionReady: async () => {
		if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed())
			return false;
		if (!(await hasCapability("os-updates"))) return true;
		try {
			const job = await (deps.readOsStageJob ?? readOsStageJob)();
			if (osStageInProcess || activeOsStage)
				return job === null || job.attemptId === activeOsStage?.attemptId;
			return ensureOsUpdateAdmissionReady(
				job !== null,
				deps.osStageStartupDeps,
			);
		} catch (error) {
			logger.warn("update-orchestrator: OS job ownership unreadable", {
				error,
			});
			return false;
		}
	},
	newOsAttemptId: () => randomUUID(),
	proveOsWriterQuiescent: proveRuntimeOsWriterQuiescent,
	armOs: armOsActivation,
	readOsReceipt: readStagedReceipt,
	rebindOsReceipt: rebindStagedReceipt,
	readStagedActivation,
	readBootId,
	readBootedVersion: readBootedOsReleaseVersion,
	inspectOsOperation,
	startSlotSync: async () => {
		if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed())
			throw new Error("updates_disabled");
		await startSlotSync();
	},
	inspectSlotSync,
	resetSlotSyncFailure,
	readSlotSyncEvidence,
	readHealthyState,
	readRootSlots,
	cleanSlotSyncArchives: cleanAptCache,
	removeRaucDownloads,
	dropSupersededQuarantine,
	refreshSlots: readBothSlotStatus,
	recoverSoftwareUpdateIfRunning,
	lastInstallUnitVerdict: getLastInstallUnitVerdict,
	acquireUpdateRecoveryLock: acquireOsOrphanLock,
	readPackageAttempt: async () => {
		const bootId = await readBootId();
		const slots = await readRootSlots();
		const booted = slots.filter((slot) => slot.state === "booted");
		return booted.length === 1 && booted[0] && bootId
			? { bootId, slot: booted[0].name }
			: undefined;
	},
	readPackageRecoveryEvidence: async (locks) => {
		const consistency = await readPackageConsistency(undefined, async () =>
			locks.held(),
		);
		const bootId = await readBootId();
		const slots = await readRootSlots();
		const booted = slots.filter((slot) => slot.state === "booted");
		return {
			...consistency,
			bootId,
			slot: booted.length === 1 ? (booted[0]?.name ?? "") : "",
		};
	},
	persist: saveOrchestratorState,
	quarantine: new UpdateQuarantine(),
	restartStale: async (isIdle, transactionRunning) => {
		if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed())
			return false;
		if (!(await hasCapability("os-updates"))) return true;
		return reconcileStaleUnits({
			...defaultStaleServiceDeps,
			isIdle,
			transactionRunning,
		});
	},
	publishWireState: (wire) =>
		broadcastMsg("status", { update_orchestrator: wire }),
};

let deps: OrchestratorRuntimeDeps = defaultOrchestratorRuntimeDeps;
let state: OrchestratorState = initialOrchestratorState(Date.now());
let resumedRestart:
	| { readonly owner: OrchestratorState; readonly streamEnd: number }
	| undefined;
let tickTimer: ReturnType<typeof setTimeout> | undefined;
let started = false;
let startupRequested = false;
const startupFlight = new OrchestratorStartupFlight();
const startupCadence = new UpdateStartupCadence();
const startupReadiness = new UpdateStartupReadiness(
	() => !pendingPackageSuccess.pending,
);
let osCandidate: OsChannelManifest | undefined;
let osBoardNotOffered = false;
let osChannelUnpublished = false;
let osCheckFoundSetAside = false;
let packageCheckGeneration = 0;
// Counts image checks, so a late result beside a package offer can tell it was superseded.
let osCheckGeneration = 0;
let packageCheckDeferral: {
	readonly reason: "metered_only";
	readonly at: number;
} | null = null;
let osStageInProcess = false;
let activeOsStage:
	| { readonly attemptId: string; readonly controller: AbortController }
	| undefined;
setOsStageLiveProducerProbe(() => activeOsStage?.attemptId ?? null);
let raucStreamAbortInProcess = false;
let packageInstallStarting = false;
// Image apt source: the install this orchestrator started, to take its
// terminal state from if it ends before launch.
let startedPackageAttempt: InstallAttempt | null = null;
function takeStartedPackageAttemptEnd(): UpdateState | null {
	const key = startedPackageAttempt ?? startedLaunch;
	return key === null ? null : deps.takePackageAttemptEnd(key);
}
// Image apt source: an install launches only for a request made in this
// process (installUpdatesNow); a queued or persisted plan is not one.
let manualPackageAdmission = false;

// The install this orchestrator launched last, to learn whether its launch was
// refused before its unit was submitted.
let startedLaunch: PackageLaunchTicket | null = null;
let launchRefusalSettling: Promise<boolean> | null = null;
// A refused launch's pending list stayed on disk (its clearing failed).
let refusedPlanStale = false;
// One look at an install at a time: the tick, the Packages card and a stream
// start share it.
let packageInstallLook: Promise<void> | null = null;
let packageHoldAttempt: DownloadInterruption | undefined;
let updateAdmissionProbe: Promise<boolean> | undefined;
// A failed observation withholds the offer, never permission to probe again.
let manualCheckHold: "capabilities" | "probe" | undefined;
let osForceActivated = false;
let osActivationInFlight = false;
// An activation without a reboot (`--now`, OS or kernel) completed in this
// process. Its reboot reservation is kept until the process ends, so Start
// stays refused until a restart; see `startAwaitsRestart`.
let activationAwaitsRestart = false;
let consumedActivationWarned = false;
let slotSyncUndecidedReason: string | null = null;
let slotIdentityUnknownWarned = false;
// The persisted `syncing` this process started from: its run belongs to an
// earlier process, usually an earlier boot. Cleared by this process's own start.
let slotSyncInherited = false;
let activationPendingWarned = false;
const slotSyncTargetCache = new SlotSyncTargetCache();
let legacyOsFailureWarned = false;
let consumedReceiptWarned = false;
let recoveryPersistenceValid = true;
const osSettlementPersistence = new OsSettlementPersistence(
	() => publishingIntentPending(deps.osAttemptIntentStore),
	publishWireState,
);
let pendingCellularApproval:
	| { readonly id: string; readonly sizeBytes: number }
	| undefined;
// Bumped on every state change. A wall-clock `enteredAt` is not an identity
// (an abort and a replacement install can share a millisecond), so "is this
// still the download we deferred / did anything move while we awaited" is
// answered by the generation instead.
let stateGeneration = 0;
// Generation at which a resumed download's unit probe was inconclusive. Any
// later state change clears it: the download was left, or the poll path is
// already reading its unit (DOWNLOAD_PROGRESS is the only in-phase change).
let deferredDownloadGeneration: number | null = null;
let failedRecoveryInFlight = false;
// Boot id and booted slot cannot change while this process runs, so they are
// read outside the install launch path: an await there would reorder callers.
// Absent provenance only withholds automatic recovery of that attempt.
let packageProvenance: OrchestratorState["packageAttempt"];
const kernelRuntime = createKernelRuntime({
	onAdmissionChange: publishWireState,
	effects: () => deps.kernel ?? defaultKernelEffects,
	state: () => state,
	set: (patch) => {
		const next = { ...state, ...patch };
		deps.persist(next);
		adoptState(next);
		publishWireState();
	},
	now: () => deps.now(),
	capabilities: () => deps.loadCapabilities(),
	settings: () => deps.loadSettings(),
	idle: (schedule) => deps.isIdle(schedule),
	metered: () => deps.onlyMeteredCandidateExists(),
	busy: () =>
		isDisruptiveActionPending() ||
		osSettlementPersistence.pending ||
		pendingPackageSuccess.pending ||
		deps.isStreamLive() ||
		currentLifecycleHolder() === "streaming" ||
		osStageInProcess ||
		raucStreamAbortInProcess ||
		packageInstallStarting ||
		state.phase === "syncing" ||
		state.osStageRecovery?.mode === "unsafe" ||
		!!state.osStageRecovery?.activeAttemptId,
	bootedSlot: async () => {
		const slots = (await deps.readRootSlots()).filter(
			(slot) => slot.state === "booted",
		);
		return slots.length === 1 ? (slots[0]?.bootname ?? "") : "";
	},
	activate: async (now, action) => {
		if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed())
			return false;
		await using control = await acquireRuntimeOsStageControl();
		const { getDisruptiveActionDecision } = await import(
			"../disruptive-action-runtime.ts"
		);
		if (
			!control.held() ||
			deps.isStreamLive() ||
			isDisruptiveActionPending() ||
			!getDisruptiveActionDecision().allowed
		)
			return false;
		if (now) {
			await withServiceReservation(action, {
				unit: "ceralive-rauc-arm@now.service",
				decision: () => getDisruptiveActionDecision({ powerAction: "reboot" }),
				shutdownAction: "reboot",
				// As for the forced OS activation: a timed-out call that systemd
				// later confirms still leaves Start waiting for the restart.
				onCompleted: () => {
					activationAwaitsRestart = true;
					publishWireState();
				},
			});
		} else await action();
		return true;
	},
});

async function ensurePackageProvenance(): Promise<void> {
	if (packageProvenance) return;
	try {
		packageProvenance = await deps.readPackageAttempt?.();
	} catch (error) {
		logger.warn("update-orchestrator: package boot provenance unavailable", {
			error,
		});
	}
}

function acquireRuntimeOsStageControl(): Promise<OsStageControlLease> {
	return acquireRuntimeControl(deps.acquireOsStageControl);
}

function osRecoverySettlementPort() {
	return {
		snapshot: () => state,
		pending: () => osSettlementPersistence.pending,
		acquireControl: acquireRuntimeOsStageControl,
		readPersisted: deps.readPersistedState ?? loadOrchestratorState,
		persist: deps.persist,
		persistSnapshot: (
			baseline: OrchestratorState | null,
			settled: OrchestratorState,
		) =>
			osSettlementPersistence.save(baseline, settled, () =>
				deps.persist(settled),
			),
	};
}

function dispatchOsSettlement(event: OrchestratorEvent): OrchestratorState {
	return osSettlementPersistence.settle(
		{ snapshot: () => state, dispatch },
		event,
	);
}

function replayPendingOsSettlement(): Promise<boolean> {
	return osSettlementPersistence.replay(osRecoverySettlementPort());
}

const IDLE_TICK_MS = 60_000;
const ACTIVE_TICK_MS = 3_000;

export function setOrchestratorRuntimeDepsForTest(
	overrides: Partial<OrchestratorRuntimeDeps> | null,
): void {
	deps = overrides
		? { ...defaultOrchestratorRuntimeDeps, ...overrides }
		: defaultOrchestratorRuntimeDeps;
	startupReadiness.setReady(overrides !== null);
}

export function resetOrchestratorRuntimeForTest(): void {
	kernelRuntime.reset();
	manualPackageAdmission = false;
	startedPackageAttempt = null;
	deps.downloadNotices?.dispose();
	packageHoldAttempt = undefined;
	startedLaunch = null;
	launchRefusalSettling = null;
	refusedPlanStale = false;
	packageInstallLook = null;
	resetDisruptiveActionReservationForTest();
	setPackageCheckGate(null);
	if (tickTimer) clearTimeout(tickTimer);
	tickTimer = undefined;
	started = false;
	startupRequested = false;
	startupReadiness.setReady(false);
	startupFlight.resetForTest();
	startupCadence.resetForTest();
	resetRecoveredUpdateExitForTest();
	pendingPackageSuccess.resetForTest();
	state = initialOrchestratorState(Date.now());
	resumedRestart = undefined;
	deps = defaultOrchestratorRuntimeDeps;
	osCandidate = undefined;
	osBoardNotOffered = false;
	osChannelUnpublished = false;
	osCheckFoundSetAside = false;
	packageCheckGeneration++;
	osCheckGeneration++;
	packageCheckDeferral = null;
	activeOsStage?.controller.abort();
	activeOsStage = undefined;
	osStageInProcess = false;
	raucStreamAbortInProcess = false;
	packageInstallStarting = false;
	updateAdmissionProbe = undefined;
	manualCheckHold = undefined;
	osForceActivated = false;
	osActivationInFlight = false;
	activationAwaitsRestart = false;
	consumedActivationWarned = false;
	slotSyncUndecidedReason = null;
	slotIdentityUnknownWarned = false;
	slotSyncInherited = false;
	activationPendingWarned = false;
	slotSyncTargetCache.reset();
	legacyOsFailureWarned = false;
	recoveryPersistenceValid = true;
	osSettlementPersistence.resetForTest();
	pendingCellularApproval = undefined;
	stateGeneration = 0;
	deferredDownloadGeneration = null;
	failedRecoveryInFlight = false;
	packageProvenance = undefined;
	unsafeQuietSeenFor = null;
	unsafeReproofDueAt = 0;
	unsafeBlockerLogged = null;
}

export function getOrchestratorState(): OrchestratorState {
	return state;
}

/** Every orchestrator-owned state in which a power or restart action loses work. */
export function getOrchestratorDisruptionBusyReasons(
	options?: DisruptiveBusyOptions,
): readonly UpdateBusyReason[] {
	const reasons: UpdateBusyReason[] = [...updatePhaseBusyReasons(state.phase)];
	if (packageInstallStarting) reasons.push("package-install");
	if (osStageInProcess || activeOsStage) reasons.push("os-staging");
	if (osActivationInFlight) reasons.push("os-activation");
	if (pendingPackageSuccess.pending) reasons.push("pending-success");
	if (!recoveryPersistenceValid) reasons.push("update-recovery");
	if (startupFlight.inFlight) reasons.push("update-recovery");
	if (failedRecoveryInFlight) reasons.push("update-recovery");
	// A live attempt refuses everything. A settled `unsafe` record refuses only
	// what can make the device boot, and only without this request's own power
	// evidence from the last few seconds (`readUnsafeRecordPowerEvidence`): no
	// writer left, the booted slot is RAUC's boot primary, mounted as root and
	// healthy, and nothing is armed. SSH, the
	// stream and add-on or modem steps never touch the boot slots, and SSH is
	// how support reaches a device in this state.
	const recovery = state.osStageRecovery;
	if (
		recovery?.activeAttemptId ||
		(recovery?.mode === "unsafe" &&
			options?.bootNeutral !== true &&
			!unsafePowerGranted(recovery, options?.powerEvidence))
	)
		reasons.push("update-recovery");
	if (osSettlementPersistence.pending || osSettlementPersistence.replayPending)
		reasons.push("pending-durability");
	return reasons;
}

export function isDisruptiveUpdateAuthoritySettled(): boolean {
	return (
		startupReadiness.isReady() &&
		recoveryPersistenceValid &&
		!osSettlementPersistence.pending &&
		!osSettlementPersistence.replayPending
	);
}

setDisruptiveUpdateBusySource(getOrchestratorDisruptionBusyReasons);
setDisruptivePowerEvidenceSource(readUnsafeRecordPowerEvidence);

export function setOrchestratorStateForTest(next: OrchestratorState): void {
	// An injected state is this process's own, never one resumed from disk.
	slotSyncInherited = false;
	adoptState(next);
}

export function getOrchestratorWireState(): UpdateOrchestratorWireState {
	const rollbackAttemptId =
		state.phase === "kernel-rolled-back" ? state.kernelAttempt?.id : undefined;
	return {
		schema: 1,
		phase: state.phase,
		progress: state.progress,
		failure_reason:
			state.failureReason === null
				? null
				: redactRetainedAddressParts(state.failureReason),
		can_check_now: manualCheckAdmission() === "allowed",
		cellular_override_id: state.cellularOverrideId,
		...(rollbackAttemptId === undefined ? {} : { rollbackAttemptId }),
		...(state.inactiveSlotFailure ? { inactiveSlotUnavailable: true } : {}),
		...(startAwaitsRestart() ? { startAwaitsRestart: true } : {}),
	};
}

/**
 * Start is refused until the device restarts: an activation without a reboot
 * completed in this process and its reboot reservation is still held. Keyed on
 * that reservation, not on how long the update was staged, so it holds for any
 * activation that selects the other slot and leaves the reboot to the owner.
 */
export function startAwaitsRestart(): boolean {
	return activationAwaitsRestart && isDisruptiveActionPending();
}

export type OsUpdateSummary = {
	readonly boardNotOffered?: boolean;
	readonly channelUnpublished?: boolean;
	/** The last check found only a version the device went back from. */
	readonly checkFoundSetAside?: true;
	readonly candidate: {
		readonly version: string;
		readonly sizeBytes: number;
	} | null;
	readonly pendingCellular: {
		readonly id: string;
		readonly sizeBytes: number;
	} | null;
};
export const getKernelUpdateSummary = () => kernelRuntime.summary();
export const getPackageCheckDeferral = () =>
	packageCheckDeferral ? { reason: packageCheckDeferral.reason } : null;

export function getOsUpdateSummary(): OsUpdateSummary {
	return {
		...(osBoardNotOffered ? { boardNotOffered: true } : {}),
		channelUnpublished: osChannelUnpublished,
		...(osCheckFoundSetAside ? { checkFoundSetAside: true } : {}),
		candidate: osCandidate
			? { version: osCandidate.version, sizeBytes: osCandidate.bundle.size }
			: null,
		pendingCellular:
			pendingCellularApproval &&
			osCandidate?.version === pendingCellularApproval.id
				? pendingCellularApproval
				: null,
	};
}

// A failed broadcast must not undo the persisted transition.
function publishWireState(): void {
	try {
		deps.publishWireState?.(getOrchestratorWireState());
	} catch (error) {
		logger.warn("update-orchestrator: wire-state publish failed", { error });
	}
}

function adoptState(next: OrchestratorState): void {
	if (next === state) return;
	if (next.phase !== "idle" && next.phase !== "sync-eligible")
		slotSyncTargetCache.reset();
	state = next;
	stateGeneration++;
}

function dispatch(event: OrchestratorEvent): OrchestratorState {
	const next = reduceOrchestrator(state, event);
	if (next !== state) {
		adoptState(next);
		try {
			switch (event.type) {
				case "DOWNLOAD_FAILED":
					emitEvent("update_failed", {
						stage: "download",
						reason: event.reason,
						...(event.failureId === undefined ? {} : { id: event.failureId }),
					});
					break;
				case "COMMIT_FAILED":
					emitEvent("update_failed", {
						stage: "commit",
						reason: String(logRedact(event.reason)).slice(0, EVENT_TEXT_LIMIT),
						...(event.failureId === undefined ? {} : { id: event.failureId }),
					});
					break;
				case "SYNC_FAILED":
					emitEvent("update_failed", { stage: "sync", reason: event.reason });
					break;
				case "OS_STAGING_FAILED":
					emitEvent("update_failed", {
						stage: "os-staging",
						reason: event.reason,
					});
					break;
			}
		} catch {
			// Event history must not interrupt transition persistence or publication.
		}
		deps.persist(state);
		// Settlement owns publication until its pending and replay flags settle.
		if (!osSettlementPersistence.snapshotPending) publishWireState();
	}
	return state;
}

/**
 * A check whose start cannot be saved has not started, and the next tick or
 * press tries again. Nothing but the check itself would ever leave `checking`.
 */
function startCheck(type: "PACKAGE_CHECK_STARTED" | "OS_CHECK_STARTED"): void {
	const before = state;
	try {
		dispatch({ type, now: deps.now() });
	} catch (error) {
		adoptState(before);
		publishWireState();
		throw error;
	}
}

function notePackageCommitSucceeded(): void {
	const now = deps.now();
	if (state.phase === "downloading")
		dispatch({ type: "COMMIT_PHASE_ENTERED", now });
	if (state.phase === "committing")
		dispatch({
			type: "COMMIT_SUCCEEDED",
			now,
			restartStreamEndedAt: getIdleMemory().savedStreamEnd,
		});
	if (state.phase !== "restarting-services" && state.phase !== "settled")
		throw new Error("package commit success could not be persisted");
}

// ─── operator RPC actions ──────────────────────────────────────────────────
// Launch windows: root AGENTS.md D8 Known gaps (f)-(g).

export type ManualCheckOutcome =
	| { readonly started: true }
	| {
			readonly started: false;
			// `os_recovery_unproven`: an `unsafe` OS record the device checked
			// and could not prove safe (see `osStageUnsafeRecordBlocker`).
			readonly reason: "busy" | "os_recovery_unproven";
	  };

function updateAdmissionReady(): Promise<boolean> {
	if (osSettlementPersistence.pending)
		return maybeSettleOsUnlaunchedWitness().then(() =>
			osSettlementPersistence.pending ? false : updateAdmissionReady(),
		);
	if (updateAdmissionProbe) return updateAdmissionProbe;
	// Join only the in-flight read: independent filesystem completions must not
	// reorder callers, and a settled verdict must never become cached permission.
	const read = deps.isUpdateAdmissionReady?.() ?? Promise.resolve(true);
	const deadline = Promise.withResolvers<boolean>();
	const cancelDeadline = armUpdateAdmissionDeadline(() =>
		deadline.resolve(false),
	);
	const probe = Promise.race([read, deadline.promise])
		.then((ready) => ready && !osSettlementPersistence.pending)
		.finally(() => {
			cancelDeadline();
			if (updateAdmissionProbe === probe) updateAdmissionProbe = undefined;
		});
	updateAdmissionProbe = probe;
	return probe;
}

type ManualCheckProgress = {
	ready?: boolean;
	capable?: boolean;
	kernelHeld?: boolean;
	settled?: boolean;
	recovered?: boolean;
	unsafeRecord?: UnsafeRecordProof;
};

// With no request this projects the offer. A request always gathers its own
// evidence in order: neither a wire offer nor an earlier probe grants a check.
function manualCheckAdmission(request?: ManualCheckProgress) {
	// Board policy refuses the offer and a request alike, before any other claim.
	if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed())
		return "busy";
	const replay = osSettlementPersistence.replayPending;
	// Retain the retryable startup error at entry. A hold acquired during
	// an awaited probe is a busy refusal, not permission to continue.
	if (request && request.ready === undefined) {
		startupReadiness.assertReady(
			!replay && !publishingIntentPending(deps.osAttemptIntentStore),
		);
		return "probe";
	}
	if (!startupReadiness.isReady() || replay) return "busy";
	if (request) {
		if (!request.ready) return "busy";
		if (request.capable === undefined) return "read-capabilities";
		if (!request.capable) return "busy";
		if (request.kernelHeld === undefined) return "reconcile";
		if (request.kernelHeld) return "busy";
		if (!request.settled) return "settle";
	}
	if (osSettlementPersistence.pending) return "busy";
	if (request && !request.recovered && state.phase === "failed")
		return "recover";
	if (kernelRuntime.holdsManualCheck() || (!request && manualCheckHold))
		return "busy";
	if (canStartManualCheck(state.phase, state.failureReason)) return "allowed";
	// Recovery is a possible entry point, not permission to start discovery.
	if (request) return "busy";
	if (
		terminalKernelPhase(state.phase) ||
		(recoveryPersistenceValid &&
			!failedRecoveryInFlight &&
			!pendingPackageSuccess.pending &&
			failedUpdateRecoverable(state)) ||
		canMigrateLegacyOsFailure() ||
		confirmableOsStageRecovery()
	)
		return "allowed";
	return recoveryPersistenceValid &&
		!osStageInProcess &&
		!activeOsStage &&
		hasUnlaunchedStageCandidate(state)
		? "allowed"
		: "busy";
}

async function settleBeforeManualCheck(
	step: "settle" | "recover",
	request: ManualCheckProgress,
): Promise<void> {
	if (step === "settle") {
		await maybeRetireConsumedOsReceipt();
		await maybeSettleOsUnlaunchedWitness();
		request.settled = true;
		return;
	}
	if (!(await maybeRecoverFailedUpdate())) {
		await maybeMigrateLegacyOsFailure();
		request.unsafeRecord = await maybeConfirmOsStageRecovery();
	}
	request.recovered = true;
}

export async function checkUpdatesNow(): Promise<ManualCheckOutcome> {
	const request: ManualCheckProgress = {};
	for (;;) {
		const step = manualCheckAdmission(request);
		if (step === "allowed") break;
		switch (step) {
			case "busy":
				if (request.capable === false) manualCheckHold = "capabilities";
				else if (manualCheckAdmission() === "allowed")
					manualCheckHold = "probe";
				publishWireState();
				return {
					started: false,
					reason: unsafeRecordStaysUnsafe(request.unsafeRecord)
						? "os_recovery_unproven"
						: "busy",
				};
			case "probe":
				request.ready = await updateAdmissionReady();
				break;
			case "read-capabilities":
				request.capable = (await readCapabilityRegime()) !== null;
				break;
			case "reconcile":
				request.kernelHeld = await kernelRuntime.reconcile();
				break;
			case "settle":
			case "recover":
				try {
					await settleBeforeManualCheck(step, request);
				} catch (error) {
					// A tick or another settlement holds CONTROL: the press is busy,
					// not an error the page has to explain.
					if (
						error instanceof OsStageError &&
						error.reason === "os_update_lock_held"
					)
						return { started: false, reason: "busy" };
					throw error;
				}
				break;
		}
	}
	manualCheckHold = undefined;
	await runPackageCheckCycle(false, true);
	// Found packages must not hide a system image either, and neither does an
	// install that failed (the package check may not have run: clock gate
	// shut, updates off).
	if (
		state.phase === "idle" ||
		state.phase === "available" ||
		failedInstallPending()
	) {
		const ticket = besideOfferTicket();
		const capabilities = await deps.loadCapabilities();
		if (
			capabilities.mode === "capable" &&
			capabilities.features.includes("rauc-verity-streaming")
		)
			await runOsCheckAfterCellularGate(await deps.loadSettings(), ticket);
	}
	return { started: true };
}

export type ManualInstallOutcome =
	| { readonly started: true }
	| {
			readonly started: false;
			readonly reason:
				| "busy"
				| "not_available"
				| "stream_active"
				| "booted_version_unknown"
				| OsStageOperatorRefusal;
	  };

const PACKAGE_PIPELINE_BUSY_PHASES: readonly OrchestratorState["phase"][] = [
	"awaiting-idle",
	"downloading",
	"committing",
	"restarting-services",
	"settled",
];

export async function installUpdatesNow(
	input?: InstallUpdatesNowInput,
): Promise<ManualInstallOutcome> {
	if (!boardUpdateAdmissionAllowed())
		return { started: false, reason: "not_available" };
	if (isBoardCapabilityDenied("os-updates"))
		return { started: false, reason: "busy" };
	const scoped = input?.scope === "packages";
	const packageRefusal = ():
		| Extract<ManualInstallOutcome, { started: false }>
		| undefined => {
		if (
			isDisruptiveActionPending() ||
			osSettlementPersistence.pending ||
			pendingPackageSuccess.pending
		)
			return { started: false, reason: "busy" };
		if (
			state.phase === "idle" &&
			state.failureReason === "booted_version_unknown"
		)
			return { started: false, reason: "booted_version_unknown" };
		if (!canStartManualInstall(state.phase, "packages"))
			return {
				started: false,
				reason: PACKAGE_PIPELINE_BUSY_PHASES.includes(state.phase)
					? "busy"
					: "not_available",
			};
		if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
		return undefined;
	};
	if (isDisruptiveActionPending()) return { started: false, reason: "busy" };
	startupReadiness.assertReady(
		!osSettlementPersistence.replayPending &&
			!publishingIntentPending(deps.osAttemptIntentStore),
	);
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	if (!(await updateAdmissionReady()))
		return { started: false, reason: "busy" };
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	await maybeRetireConsumedOsReceipt();
	if (await kernelRuntime.reconcile())
		return { started: false, reason: "busy" };
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	await maybeSettleOsUnlaunchedWitness();
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	if (osSettlementPersistence.pending)
		return { started: false, reason: "busy" };
	if (
		state.phase === "idle" &&
		state.failureReason === "booted_version_unknown"
	)
		return { started: false, reason: "booted_version_unknown" };
	if (input?.scope === "kernel" || (!scoped && state.phase === "idle")) {
		if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
		return (await kernelRuntime.install(true))
			? { started: true }
			: { started: false, reason: "not_available" };
	}
	if (state.phase === "os-available") {
		if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
		const capabilities = await deps.loadCapabilities();
		if (
			capabilities.mode !== "capable" ||
			!capabilities.features.includes("rauc-verity-streaming")
		)
			return { started: false, reason: "not_available" };
		const refusal = await maybeStartOsStage(true);
		return ["os-staging", "os-staged", "os-activation-armed"].includes(
			getOrchestratorState().phase,
		)
			? { started: true }
			: { started: false, reason: refusal ?? "not_available" };
	}
	if (packageInstallStarting) return { started: false, reason: "busy" };
	if (!canStartManualInstall(state.phase, "packages")) {
		return {
			started: false,
			reason: PACKAGE_PIPELINE_BUSY_PHASES.includes(state.phase)
				? "busy"
				: "not_available",
		};
	}
	// Starting-stream window: root AGENTS.md D8 Known gaps (f).
	if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
	manualPackageAdmission = true;
	if (state.phase === "available")
		dispatch({ type: "AWAIT_IDLE_FOR_INSTALL", now: deps.now() });
	const launch = await maybeStartPackageInstall({
		bypassIdle: true,
		...(scoped ? { isCurrent: () => packageRefusal() === undefined } : {}),
	});
	if (launch?.started) return { started: true };
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	const reason = launch?.reason;
	switch (reason) {
		case "streaming":
			return { started: false, reason: "stream_active" };
		case "check_unavailable":
			return { started: false, reason: "not_available" };
		case "already_updating":
		case "updates_disabled":
		case undefined:
			return { started: false, reason: "busy" };
		default: {
			const unreachable: never = reason;
			return unreachable;
		}
	}
}

export function allowCellularOnce(id: string): void {
	startupReadiness.assertReady(!osSettlementPersistence.pending);
	dispatch({ type: "CELLULAR_OVERRIDE_GRANTED", now: deps.now(), id });
}

// ─── stream-start admission (Todo 37) ──────────────────────────────────────
//
// Cached download progress can lag dpkg; interrupting dpkg risks a half-installed
// package. Keep the fresh read and probe ahead of the stop. See "D8
// stream/update admission: what it does NOT cover" under Known gaps in the
// root AGENTS.md and docs/DEVICE-UPDATES.md's D8 section. Preserve the
// single-unit/flock design and exact ExecStart identity.
export type StreamStartUpdateAdmission =
	| { readonly allowed: true }
	| {
			readonly allowed: false;
			readonly reason: "update_in_progress";
			readonly phase: OrchestratorPhase;
			readonly percent: number;
			readonly etaSeconds: number;
			readonly restartRequired?: true;
	  };

const COMMIT_STAGE_REFUSAL: StreamStartUpdateAdmission = {
	allowed: false,
	reason: "update_in_progress",
	phase: "committing",
	percent: 0,
	etaSeconds: 0,
};

// A pending disruptive action refuses Start. When it is the reboot an
// activation left to the owner, the refusal says so: only a restart ends it.
function pendingActionRefusal(): StreamStartUpdateAdmission {
	if (!startAwaitsRestart()) return COMMIT_STAGE_REFUSAL;
	return {
		allowed: false,
		reason: "update_in_progress",
		phase: state.phase,
		percent: 0,
		etaSeconds: 0,
		restartRequired: true,
	};
}

async function commitStageRunning(): Promise<boolean> {
	try {
		return await deps.isCommitStageRunning();
	} catch (error) {
		logger.warn(
			"update-orchestrator: commit-stage probe failed; refusing the stream start rather than stopping the install",
			{ error },
		);
		return true;
	}
}

export async function admitAndPrepareStreamStart(): Promise<StreamStartUpdateAdmission> {
	if (isDisruptiveActionPending()) return pendingActionRefusal();
	if (!recoveryPersistenceValid) startupReadiness.assertReady(false);
	if (publishingIntentPending(deps.osAttemptIntentStore))
		await awaitPublishingIntentForStream({
			...(deps.osAttemptIntentStore
				? { store: deps.osAttemptIntentStore }
				: {}),
			recover: maybeSettleOsUnlaunchedWitness,
			readJob: deps.readOsStageJob ?? readOsStageJob,
		});
	if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
	if (isDisruptiveActionPending()) return pendingActionRefusal();
	const cached = admitStreamStart(state);
	if (!cached.allowed) return cached;

	// Image apt source: the launch fence decides between this stream and a
	// package install, whoever started it (the orchestrator or the standalone
	// start). An install whose unit is not submitted yet ends here, as a
	// refusal: no offer is restored, the next check brings it back. One whose
	// submission is in flight is waited for; once submitted it is the unit's,
	// and the stream takes the path below.
	if (imageAptSourceInUse()) {
		const fenced = await deps.admitStreamAtPackageLaunch();
		// The install this orchestrator started: its own terminal state if it
		// ended before launch, whatever the fence says of the install in
		// progress now. The wire may show a later recheck's offer, and the
		// fence a later install of the Packages card's, even a launched one.
		const ended =
			state.phase === "downloading" ? takeStartedPackageAttemptEnd() : null;
		if (
			state.phase === "downloading" &&
			(ended !== null || fenced === "cancelled" || fenced === "ended")
		) {
			const wire = ended ?? deps.getPackageInstallWireState();
			dispatch({
				type: "DOWNLOAD_FAILED",
				now: deps.now(),
				reason: PACKAGE_INSTALL_REFUSED,
				...(wire.kind === "failed" && wire.failure_id !== undefined
					? { failureId: wire.failure_id }
					: {}),
			});
			// A unit a later start launched is not this refusal's: the stream
			// goes on to stop it, as one this orchestrator did not start.
			if (fenced !== "submitted") return { allowed: true };
		}
		// The wait may have let the pipeline move on: decide on what is there now.
		if (isDisruptiveActionPending() || pendingPackageSuccess.pending)
			return COMMIT_STAGE_REFUSAL;
		const settled = admitStreamStart(state);
		if (!settled.allowed) return settled;
		// A launched unit this orchestrator did not start (the start RPC): the
		// stream stops it exactly as it stops one of its own, behind the same
		// fresh read and commit-stage probe. There is no plan to return to an
		// offer, so nothing is dispatched.
		if (fenced === "submitted" && state.phase !== "downloading") {
			const freshWire = deps.getPackageInstallWireState();
			if (freshWire.kind === "installing" || freshWire.kind === "success")
				return COMMIT_STAGE_REFUSAL;
			if (freshWire.kind === "downloading") {
				if (await commitStageRunning()) return COMMIT_STAGE_REFUSAL;
				if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
				await deps.stopPackageInstallUnit();
				if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
				const after = admitStreamStart(state);
				if (!after.allowed) return after;
			}
		}
	}

	const action = onStreamStart(state);
	if (state.phase === "kernel-downloading") {
		kernelRuntime.cancelDownload();
		return { allowed: true };
	}
	if (action === "none" || action === "continue-local") {
		return { allowed: true };
	}

	if (state.phase === "downloading") {
		if (settlePackageAttemptEnd()) return admitAfterRefusedLaunch();
		// A refused launch first: another start's commit on the wire is not
		// this install's to latch.
		const refusedFirst = settleRefusedLaunch();
		if (refusedFirst && (await refusedFirst)) return admitAfterRefusedLaunch();
		const probedLaunch = startedLaunch;
		const freshWire = deps.getPackageInstallWireState();
		if (freshWire.kind === "failed") return admitAfterFailedInstall();
		packageHoldAttempt ??= packageDownloadAttempt(freshWire);
		const interruption = packageHoldAttempt;
		if (freshWire.kind === "installing" || freshWire.kind === "success") {
			dispatch({ type: "COMMIT_PHASE_ENTERED", now: deps.now() });
			const refreshed = admitStreamStart(state);
			if (!refreshed.allowed) return refreshed;
			return COMMIT_STAGE_REFUSAL;
		}
		if (await commitStageRunning()) {
			// Probe-only: refuse, but dispatch nothing. A running second stage
			// or a thrown probe is not proof that dpkg ran, and latching
			// `committing` here would turn a later pre-dpkg failure into a
			// quarantining COMMIT_FAILED. The next start probes again.
			return COMMIT_STAGE_REFUSAL;
		}
		if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
		if (settlePackageAttemptEnd()) return admitStreamStart(state);
		// The probe waited. A launch refused meanwhile (settled here or by the
		// tick) has no unit to stop: whatever holds the name is not this
		// install's, and the probe above was its commit guard.
		const refusedLater = settleRefusedLaunch();
		if (refusedLater) {
			await refusedLater;
			return admitStreamStart(state);
		}
		if (state.phase !== "downloading") return admitStreamStart(state);
		// A launch that replaced the probed one is not what the probe saw:
		// decide on it afresh.
		if (startedLaunch !== probedLaunch) return admitAndPrepareStreamStart();
		if (deps.getPackageInstallWireState().kind === "failed")
			return admitAfterFailedInstall();
		// Failed, its unit and archives still being cleared away: there is nothing
		// to stop, and the next look records the failure, not a paused download.
		if (deps.failedInstallCleaningUp?.()) return admitStreamStart(state);
		// No await from the refusal check to the stop: a refusal recorded now
		// cannot slip in between.
		await deps.stopPackageInstallUnit();
		if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
		if (settlePackageAttemptEnd()) return admitStreamStart(state);
		dispatch({ type: "DOWNLOAD_ABORTED_FOR_STREAM", now: deps.now() });
		// The notice is informational. Restart-safe dedup, rehydration and acknowledgement
		// are guaranteed for every intent that reached the ledger. If the backend dies
		// in the window after the transition and before the ledger commit, that one
		// notice is lost; the update itself is already safely back in the offer state
		// and is re-offered by the normal rules. Accepted best-effort window, not exactly-once delivery.
		if (getOrchestratorState().phase === "available")
			(deps.downloadNotices ?? downloadPausedNotices()).interrupted(
				interruption,
			);
		return { allowed: true };
	}

	if (state.phase === "os-staging") {
		const recovery = state.osStageRecovery;
		const interruption = recovery?.activeAttemptId
			? {
					id: `os:${recovery.activeAttemptId}`,
					candidate: holdCandidateKey(recovery.candidateKey),
				}
			: undefined;
		// RAUC targets the inactive slot, unlike apt's live-root transaction.
		// Leave os-staging BEFORE the kill: the SIGTERM fails the in-flight
		// install at once, and its catch must see the abort, not a failure.
		activeOsStage?.controller.abort();
		dispatch({ type: "OS_STAGING_ABORTED_FOR_STREAM", now: deps.now() });
		const interruptedForStream =
			getOrchestratorState().phase === "os-available";
		raucStreamAbortInProcess = true;
		try {
			await deps.killAndRestartRaucForStream();
		} finally {
			raucStreamAbortInProcess = false;
			// The notice is informational. Restart-safe dedup, rehydration and acknowledgement
			// are guaranteed for every intent that reached the ledger. If the backend dies
			// in the window after the transition and before the ledger commit, that one
			// notice is lost; the update itself is already safely back in the offer state
			// and is re-offered by the normal rules. Accepted best-effort window, not exactly-once delivery.
			if (interruption && interruptedForStream)
				(deps.downloadNotices ?? downloadPausedNotices()).interrupted(
					interruption,
				);
		}
		return { allowed: true };
	}

	return { allowed: true };
}

// ─── package check cycle ───────────────────────────────────────────────────

/** Without its pins a version that failed before would be offered again. */
async function failedVersionsBlocked(): Promise<boolean> {
	try {
		await deps.quarantine.restorePins();
		return true;
	} catch (error) {
		logger.warn(
			"update-orchestrator: the failed package versions cannot be blocked; the package check waits",
			{ error },
		);
		return false;
	}
}

/** A newer version on offer lifts the block of the failed one. */
async function supersededVersionsReleased(): Promise<boolean> {
	const wire = deps.getPackageInstallWireState();
	if (wire.kind !== "available") return true;
	try {
		await deps.quarantine.reconcileCandidates(
			wire.packages?.flatMap((item) =>
				item.version ? [{ name: item.name, version: item.version }] : [],
			) ?? [],
		);
		return true;
	} catch (error) {
		logger.warn(
			"update-orchestrator: the block of a failed package version cannot be lifted; the package check is repeated",
			{ error },
		);
		return false;
	}
}

/**
 * `waitsOutStream`: the scheduled check on an image with its own apt source.
 * Resolves true when no check ran for it: nothing was dispatched (a stream is
 * live, an ended install drains, admission closed or the cleanup failed
 * during its waits), and the caller treats the check as deferred.
 * `manual`: somebody pressed for this check, so it may use a metered link.
 */
async function runPackageCheckCycle(
	waitsOutStream = false,
	manual = false,
): Promise<boolean> {
	// Whether a package check may start at all, on what is there right now.
	const admitted = () =>
		!osSettlementPersistence.pending &&
		aptUpdatesEnabled() &&
		// Not checked yet, not a failure: the image's own source needs a usable clock.
		!imageSourceClockWaits();
	if (!admitted()) return waitsOutStream;
	const before = packageCheckGeneration;
	if (failedInstallPending()) {
		try {
			await deps.quarantine.clearPending();
		} catch (error) {
			if (!waitsOutStream) throw error;
			// The package side's own fault: this check waits, the tick goes on.
			logger.warn(
				"update-orchestrator: clearing a refused install's pending list failed; the package check waits",
				{ error },
			);
			return true;
		}
		// That was a wait. Updates turned off, another check or anything else
		// that moved the phase during it means this check does not start: no
		// dispatch, no event and no backoff for a check that never ran.
		if (
			!admitted() ||
			!failedInstallPending() ||
			before !== packageCheckGeneration
		)
			return waitsOutStream;
	}
	// Waiting out a stream: everything that waits comes first (the cleanup
	// above, the capability read), so the one look below is the last thing
	// before the dispatch and apt's own admission. A stream that is live, or
	// became live during either wait, defers the check. So does an install
	// that ended and still drains: apt's admission would wait for it, and a
	// stream starting in that wait would refuse the check as busy. And so
	// does an install in progress, which apt would refuse the check for.
	const phase = state.phase;
	const regime = waitsOutStream ? await stageCapabilityRegime() : undefined;
	if (waitsOutStream) {
		if (
			!admitted() ||
			state.phase !== phase ||
			before !== packageCheckGeneration
		)
			return true;
		// An install somebody else started (the Packages card's start) that
		// is under way holds the updater too.
		const wire = deps.getPackageInstallWireState().kind;
		if (
			deps.isStreamLive() ||
			deps.packageInstallDraining() ||
			wire === "downloading" ||
			wire === "installing"
		)
			return true;
	}
	const generation = ++packageCheckGeneration;
	packageCheckDeferral = null;
	startCheck("PACKAGE_CHECK_STARTED");
	// A capability read made before the look above reports its failure only
	// now that the check really runs.
	regime?.report();
	let error =
		(regime ? regime.capabilities : await readCapabilityRegime()) !== null &&
		(await failedVersionsBlocked())
			? await deps.runPackageCheck(manual)
			: "discovery_failed";
	if (error === null && !(await supersededVersionsReleased()))
		error = "discovery_failed";
	const outcomeNow = deps.now();
	if (error === null) {
		const wire = deps.getPackageInstallWireState();
		const capableDiscovery = isAptAllDiscovery();
		const actionableCount =
			wire.kind === "available" ? (wire.actionable_count ?? 0) : 0;
		const packageRows =
			wire.kind === "available"
				? wire.packages?.map(
						(item) => `${item.name}=${item.version ?? "unknown"}`,
					)
				: undefined;
		if (wire.kind === "available" && actionableCount > 0) {
			const id = packageRows?.sort().join(",") ?? wire.identity.version;
			notifyUpdate({
				kind: "updates-available",
				id:
					capableDiscovery && packageRows
						? scheduledPackageNoticeIdentity(id)
						: id,
			});
		}
		const nextAttemptAt =
			outcomeNow +
			computeNextCheckDelayMs({
				outcome: "success",
				consecutiveFailuresAfter: 0,
				rateLimited: false,
				kind: "packages",
				randomUnit: deps.random(),
			});
		dispatch(
			actionableCount > 0
				? {
						type: "CHECK_SUCCEEDED_PACKAGES",
						now: outcomeNow,
						nextAttemptAt,
					}
				: {
						type: "CHECK_SUCCEEDED_NONE",
						now: outcomeNow,
						kind: "packages",
						nextAttemptAt,
					},
		);
		await kernelRuntime.check();
		if (capableDiscovery)
			await retireFulfilledPackageNotices(
				packageRows ?? [],
				// Even a newer check whose announcement was deduped supersedes this proof.
				() => generation === packageCheckGeneration,
			);
		return false;
	}
	const rateLimited =
		error === "captive_portal" ? false : isRateLimitedError(error);
	const consecutiveFailuresAfter = state.packageCheck.consecutiveFailures + 1;
	const nextAttemptAt =
		outcomeNow +
		computeNextCheckDelayMs({
			outcome: "failure",
			consecutiveFailuresAfter,
			rateLimited,
			kind: "packages",
			randomUnit: deps.random(),
		});
	dispatch({
		type: "CHECK_FAILED",
		now: outcomeNow,
		kind: "packages",
		rateLimited,
		reason:
			typeof error === "string"
				? error
				: String((error as Error)?.message ?? error),
		nextAttemptAt,
	});
	notifyUpdate({
		kind: "refused",
		id: `packages:${String(error)}`,
		reason: String(error),
	});
	return false;
}

// Best-effort mirror-status detection affects cadence, not the update verdict.
function isRateLimitedError(error: SoftwareUpdateError): boolean {
	if (
		error === true ||
		error === "captive_portal" ||
		error === "repos_unreachable"
	)
		return false;
	const message =
		typeof error === "string"
			? error
			: ((error as Error)?.message ?? String(error));
	return /\b(429|5\d\d)\b/.test(message);
}

// ─── package install (awaiting-idle -> downloading -> committing) ─────────

async function readCapabilityRegime(): Promise<UpdateCapabilities | null> {
	const regime = await stageCapabilityRegime();
	regime.report();
	return regime.capabilities;
}

/** The same read, with the refusal it would announce held for the caller. */
async function stageCapabilityRegime(): Promise<{
	readonly capabilities: UpdateCapabilities | null;
	readonly report: () => void;
}> {
	try {
		return {
			capabilities: await deps.loadCapabilities(),
			report: () => undefined,
		};
	} catch (error) {
		if (!(error instanceof UpdateCapabilityReadError)) throw error;
		const reason = error.reason;
		return {
			capabilities: null,
			report: () =>
				notifyUpdate({ kind: "refused", id: "package-capabilities", reason }),
		};
	}
}

async function maybeStartPackageInstall(opts: {
	readonly bypassIdle: boolean;
	readonly isCurrent?: () => boolean;
}): Promise<UpdateStartOutcome | undefined> {
	if (state.phase !== "awaiting-idle") return;
	if (imageAptSourceInUse() && !manualPackageAdmission)
		return { started: false, reason: "check_unavailable" };
	if (isDisruptiveActionPending())
		return { started: false, reason: "already_updating" };
	if (deps.isStreamLive()) return { started: false, reason: "streaming" };
	if ((await readCapabilityRegime()) === null)
		return { started: false, reason: "check_unavailable" };
	// The offer can be older than the block: it is saved, the pins may be gone.
	if (!(await failedVersionsBlocked()))
		return { started: false, reason: "check_unavailable" };
	if (opts.isCurrent && !opts.isCurrent())
		return { started: false, reason: "check_unavailable" };
	if (!opts.bypassIdle) {
		const settings = await deps.loadSettings();
		const idle = await deps.isIdle(settings.schedule);
		if (!idle) return;
	}
	if (state.phase !== "awaiting-idle" || packageInstallStarting) return;
	// Image apt source: asked again now that the waits above are over. A
	// request used up meanwhile (Install now's unit proof turned it down while
	// this tick waited) is not this tick's to act on.
	if (imageAptSourceInUse() && !manualPackageAdmission)
		return { started: false, reason: "check_unavailable" };
	packageInstallStarting = true;
	try {
		const available = deps.getPackageInstallWireState();
		if (available.kind === "available") {
			await deps.quarantine.savePending(
				available.packages
					?.filter((item) => item.actionable)
					.map((item) => ({
						name: item.name,
						...(item.version ? { version: item.version } : {}),
					})) ?? available.identity.packages.map((name) => ({ name })),
			);
			refusedPlanStale = false;
		} else if (refusedPlanStale) {
			// A refused launch's plan that could not be cleared must not ride
			// into this launch's commit; a failure here leaves it queued.
			await deps.quarantine.clearPending();
			refusedPlanStale = false;
		}
		if (opts.isCurrent && !opts.isCurrent()) {
			await deps.quarantine.clearPending();
			return { started: false, reason: "check_unavailable" };
		}
		const settings = await deps.loadSettings();
		if (opts.isCurrent && !opts.isCurrent()) {
			await deps.quarantine.clearPending();
			return { started: false, reason: "check_unavailable" };
		}
		// A name systemd still holds (a stopped unit an image's drain keeps
		// loaded) refuses the launch; it must never become DOWNLOAD_FAILED.
		if (deps.installUnitFree && !(await deps.installUnitFree())) {
			// Image apt source: a request the install unit's name turns down is
			// used up. The name can stay held until a restart, so no later tick
			// installs on its behalf, whatever the offer has become by then; the
			// owner asks again. (A request that only could not start yet, the
			// updater busy or the clock gate shut, still stands.)
			if (imageAptSourceInUse()) manualPackageAdmission = false;
			await deps.quarantine.clearPending();
			return { started: false, reason: "check_unavailable" };
		}
		const gate = decideCellularGate({
			onlyMeteredCandidateExists: await deps.onlyMeteredCandidateExists(),
			kind: "packages",
			stage: "install",
			allowPackagesOverCellular: settings.allowPackagesOverCellular,
			allowSystemOverCellular: settings.allowSystemOverCellular,
			cellularOverrideId: state.cellularOverrideId,
			candidateId: "",
		});
		if (
			!gate.allowed ||
			state.phase !== "awaiting-idle" ||
			(opts.isCurrent && !opts.isCurrent())
		) {
			await deps.quarantine.clearPending();
			return { started: false, reason: "updates_disabled" };
		}
		if (isDisruptiveActionPending())
			return { started: false, reason: "already_updating" };
		const ticket: PackageLaunchTicket = {
			savePlan: (packages) => deps.quarantine.savePending(packages),
		};
		const result = deps.startPackageInstall(ticket);
		if (!result.started) {
			await deps.quarantine.clearPending();
			return result; // stays awaiting-idle; retried next tick
		}
		manualPackageAdmission = false;
		startedPackageAttempt = imageAptSourceInUse()
			? deps.packageInstallAttempt()
			: null;
		startedLaunch = ticket;
		const previousHold = packageHoldAttempt;
		packageHoldAttempt = packageDownloadAttempt(available);
		dispatch({
			type: "INSTALL_UNIT_STARTED",
			now: deps.now(),
			packageAttempt: packageProvenance,
		});
		(deps.downloadNotices ?? downloadPausedNotices()).replacePackages(
			packageHoldAttempt.id,
		);
		(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
			packageHoldAttempt.candidate,
			packageHoldAttempt.id,
		);
		if (previousHold && previousHold.candidate !== packageHoldAttempt.candidate)
			(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
				previousHold.candidate,
				packageHoldAttempt.id,
			);
		return result;
	} finally {
		packageInstallStarting = false;
	}
}

/**
 * The install this orchestrator launched was refused before its unit was
 * submitted: back to the queue, as a start refused up front. Taken from the
 * package side for that launch only, never read off the wire: a start of the
 * Packages card's own, or a check, can change what the wire shows first.
 */
function settleRefusedLaunch(): Promise<boolean> | false {
	// One settlement at a time: a stream start that finds the tick settling
	// waits for it instead of reading "not refused" and stopping the name.
	// Nothing to settle answers synchronously, so a caller can act on that
	// answer in the same turn (the stream start's stop does).
	if (launchRefusalSettling) return launchRefusalSettling;
	if (state.phase !== "downloading" || startedLaunch === null) return false;
	if (!(deps.takePackageLaunchRefusal?.(startedLaunch) ?? false)) return false;
	startedLaunch = null;
	const settling = (async () => {
		// As a start refused up front: its plan goes with it, and the retry
		// saves its own.
		try {
			await deps.quarantine.clearPending();
		} catch (error) {
			// The retry clears it before it launches, or does not launch.
			refusedPlanStale = true;
			logger.warn(
				"update-orchestrator: clearing a refused launch's pending list failed",
				{ error },
			);
		}
		if (state.phase === "downloading")
			dispatch({ type: "INSTALL_LAUNCH_REFUSED", now: deps.now() });
		return true;
	})().finally(() => {
		launchRefusalSettling = null;
	});
	launchRefusalSettling = settling;
	return settling;
}

/**
 * Stream admission once this orchestrator's launch was refused: nothing of
 * this install's runs, so nothing is stopped. A unit under the name that is
 * committing (another start's) still refuses the stream, as the commit guard
 * does for any install in that window.
 */
async function admitAfterRefusedLaunch(): Promise<StreamStartUpdateAdmission> {
	const wire = deps.getPackageInstallWireState();
	if (wire.kind === "installing" || wire.kind === "success")
		return COMMIT_STAGE_REFUSAL;
	if (await commitStageRunning()) return COMMIT_STAGE_REFUSAL;
	return admitStreamStart(state);
}

/**
 * Stream admission once the install failed by itself: its unit has ended, so
 * nothing is stopped, and the failure is recorded instead of a download the
 * stream paused. A version that failed in dpkg would be offered again.
 */
async function admitAfterFailedInstall(): Promise<StreamStartUpdateAdmission> {
	try {
		await lookAtPackageInstall();
	} catch (error) {
		logger.warn(
			"update-orchestrator: a failed package install could not be recorded before the stream",
			{ error },
		);
	}
	return admitAfterRefusedLaunch();
}

/**
 * Before a check or an install this orchestrator does not start itself, the
 * Packages card's or the automatic check's: a check clears the wire this
 * orchestrator reads its install's end from, so that end is recorded first.
 * Resolves false when nothing may start now.
 */
export async function settleBeforePackagesAction(): Promise<boolean> {
	// Until recovery has read the pending plan, an empty quarantine proves
	// nothing. Keep both callers out through retries and maintenance refusal.
	if (startupRequested && !isDisruptiveUpdateAuthoritySettled()) return false;
	// The pins first: the look below then waits for nothing while the install
	// still runs, so its end cannot slip in before the caller acts.
	if (!(await failedVersionsBlocked())) return false;
	if (
		recoveryPersistenceValid &&
		(state.phase === "downloading" || state.phase === "committing")
	) {
		if (!startupReadiness.isReady() || osSettlementPersistence.pending)
			return false;
		try {
			await lookAtPackageInstall();
		} catch (error) {
			logger.warn(
				"update-orchestrator: a package install could not be settled; the Packages card waits",
				{ error },
			);
			return false;
		}
	}
	// Nothing to do, unless this look recorded a failure it could not block.
	return failedVersionsBlocked();
}

/** A pre-launch failure leaves the next check due and has no dpkg outcome. */
function settlePackageAttemptEnd(): boolean {
	if (state.phase !== "downloading") return false;
	const ended = takeStartedPackageAttemptEnd();
	if (ended === null) return false;
	dispatch({
		type: "DOWNLOAD_FAILED",
		now: deps.now(),
		reason: PACKAGE_INSTALL_REFUSED,
		...(ended.kind === "failed" && ended.failure_id !== undefined
			? { failureId: ended.failure_id }
			: {}),
	});
	return true;
}

function lookAtPackageInstall(): Promise<void> {
	packageInstallLook ??= (async () => {
		await readjudicateDeferredDownload();
		pendingPackageSuccess.assertEffectsAllowed();
		await pollPackageInstallProgress();
	})().finally(() => {
		packageInstallLook = null;
	});
	return packageInstallLook;
}

async function pollPackageInstallProgress(): Promise<void> {
	if (state.phase !== "downloading" && state.phase !== "committing") return;
	const refused = settleRefusedLaunch();
	if (refused && (await refused)) return;
	if (settlePackageAttemptEnd()) return;
	const wire = deps.getPackageInstallWireState();
	const now = deps.now();
	if (wire.kind === "downloading") {
		if (state.phase === "committing") return; // never regress commit->download
		dispatch({
			type: "DOWNLOAD_PROGRESS",
			now,
			progress: progressFromWire(wire.progress),
		});
		return;
	}
	if (wire.kind === "installing") {
		if (state.phase === "downloading") {
			dispatch({ type: "COMMIT_PHASE_ENTERED", now });
		}
		dispatch({
			type: "COMMIT_PROGRESS",
			now,
			progress: progressFromWire(wire.progress),
		});
		return;
	}
	if (wire.kind === "success") {
		if (state.phase === "downloading")
			dispatch({ type: "COMMIT_PHASE_ENTERED", now });
		dispatch({ type: "COMMIT_SUCCEEDED", now });
		return;
	}
	if (wire.kind === "failed") {
		const failure = {
			now,
			reason: wire.reason,
			...(wire.failure_id === undefined ? {} : { failureId: wire.failure_id }),
		};
		// The install can have begun and failed since the last look. The step in
		// between is neither saved nor shown: it would refuse a stream.
		if (
			state.phase === "downloading" &&
			deps.packageFailureReachedDpkg?.(wire.failure_id)
		)
			adoptState(
				reduceOrchestrator(state, { type: "COMMIT_PHASE_ENTERED", now }),
			);
		if (state.phase === "downloading") {
			dispatch({ type: "DOWNLOAD_FAILED", ...failure });
			return;
		}
		// Not waited for: the unit has ended, so a stream may start while the
		// versions are recorded and blocked, or cannot be on a full disk.
		void deps.quarantine.recordPackageFailure(
			"pending",
			String(state.enteredAt),
			wire.reason,
		);
		try {
			dispatch({ type: "COMMIT_FAILED", ...failure });
		} catch (error) {
			// Not saved, but over: the page offers a stream by what it was told last.
			publishWireState();
			throw error;
		}
		notifyUpdate({
			kind: "refused",
			id: `commit:${state.enteredAt}`,
			reason: wire.reason,
		});
	}
}

// ─── slot-sync (sync-eligible -> syncing -> synced) ────────────────────────

async function checkSlotSyncEvidenceGate(): Promise<SlotSyncGate> {
	// Unsupported policy must not turn an idle check into an inactive-slot write.
	if ((await readBoardUpdates()) === null)
		return { allowed: false, reason: "capability-absent" } as const;

	const generation = stateGeneration;
	const capabilities = await deps.loadCapabilities();
	// On a legacy image the capability refusal is already decisive; do not
	// probe paths that image never installed on every idle scheduling tick.
	const evidence: SlotSyncEvidence =
		capabilities.mode === "capable" &&
		capabilities.features.includes("slot-sync")
			? await deps.readSlotSyncEvidence()
			: {
					healthyState: null,
					bootId: "",
					statusSha256: "",
					buildId: "",
					receiptStateSha256: null,
					receiptTarget: "not-other",
					receiptTargetSlot: null,
				};
	const preliminary = slotSyncGate({
		...evidence,
		capabilities,
		phase: state.phase,
		mirrorTarget: "undecidable",
	});
	if (
		preliminary.allowed ||
		preliminary.reason !== "slot-identity-unknown" ||
		!receiptConfirmsMirror(evidence)
	)
		return preliminary;
	const mirrorTarget = await slotSyncTargetCache.read(evidence, deps);
	if (stateGeneration !== generation)
		return { allowed: false, reason: "update-busy" } as const;
	return slotSyncGate({
		...evidence,
		capabilities,
		phase: state.phase,
		mirrorTarget,
	});
}

async function checkSlotSyncGate(): Promise<SlotSyncGate> {
	const gate = await checkSlotSyncEvidenceGate();
	if (!gate.allowed) return gate;
	const generation = stateGeneration;
	const activation = await activationPendingGate(deps.readStagedActivation);
	if (stateGeneration !== generation)
		return { allowed: false, reason: "update-busy" };
	// An install never armed or activated keeps this skip for good, so it is
	// warned once per change rather than hidden at debug level.
	if (!activation.allowed && !activationPendingWarned)
		logger.warn(
			"update-orchestrator: slot-sync held, another slot's install is waiting for activation",
			{ reason: activation.reason },
		);
	activationPendingWarned = !activation.allowed;
	return activation;
}

// The gate runs on every tick and this skip never resolves on its own, so a
// debug line would leave a mirror that never runs invisible on a device.
function noteSlotIdentityGate(gate: SlotSyncGate): void {
	const unknown = !gate.allowed && gate.reason === "slot-identity-unknown";
	if (unknown && !slotIdentityUnknownWarned)
		logger.warn(
			"update-orchestrator: slot-sync skipped, receipt slot identity unknown or target health unproven",
			{ reason: "slot-identity-unknown" },
		);
	slotIdentityUnknownWarned = unknown;
}

async function maybeFindSlotSyncCandidate(): Promise<void> {
	if (state.phase !== "idle") return;
	const before = state;
	const failure = before.inactiveSlotFailure;
	if (failure) {
		try {
			if (!syncUnitClean(await deps.inspectSlotSync())) return;
			const evidence = await deps.readSlotSyncEvidence();
			if (
				laterSyncProven({
					evidence,
					slots: await deps.readRootSlots(),
					version: await deps.readBootedVersion(),
					failureAt: failure.at,
					now: deps.now(),
				}) &&
				syncUnitClean(await deps.inspectSlotSync()) &&
				state === before
			)
				dispatch({ type: "INACTIVE_SLOT_RECOVERED" });
		} catch (error) {
			noteSlotSyncUndecided("inactive-slot-recovery", error);
		}
		// A hard failure needs fresh proof or an OS update before we mirror again.
		return;
	}
	if (deps.now() < (state.slotSync?.nextAttemptAt ?? 0)) return;
	try {
		const gate = await checkSlotSyncGate();
		noteSlotIdentityGate(gate);
		if (gate.allowed && state.phase === "idle")
			dispatch({ type: "SYNC_ELIGIBILITY_CONFIRMED", now: deps.now() });
	} catch (error) {
		logger.warn("update-orchestrator: slot-sync eligibility read deferred", {
			error,
		});
	}
}

async function maybeStartSlotSync(): Promise<void> {
	if (state.phase !== "sync-eligible") return;
	if (deps.now() < (state.slotSync?.nextAttemptAt ?? 0)) {
		dispatch({ type: "SYNC_SKIPPED", now: deps.now() });
		return;
	}
	try {
		const gate = await checkSlotSyncGate();
		noteSlotIdentityGate(gate);
		if (state.phase !== "sync-eligible") return;
		if (!gate.allowed) {
			logger.debug("update-orchestrator: slot-sync preflight skipped", {
				reason: gate.reason,
			});
			dispatch({ type: "SYNC_SKIPPED", now: deps.now() });
			return;
		}
	} catch (error) {
		logger.warn("update-orchestrator: slot-sync preflight deferred", { error });
		dispatch({ type: "SYNC_SKIPPED", now: deps.now() });
		return;
	}
	if (isDisruptiveActionPending()) return;
	slotSyncInherited = false;
	dispatch({ type: "SYNC_STARTED", now: deps.now() });
	try {
		await deps.startSlotSync();
	} catch (error) {
		dispatch({
			type: "SYNC_FAILED",
			now: deps.now(),
			reason: error instanceof Error ? error.message : String(error),
		});
	}
}

async function settleSlotSyncSucceeded(now: number): Promise<void> {
	dispatch({ type: "SYNC_SUCCEEDED", now });
	// The mirror is already committed. Each cleanup is independent and cannot
	// change its verdict; a later tick sees synced, never a second cleanup.
	const cleanups: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
		["apt archives", deps.cleanSlotSyncArchives],
		["RAUC downloads", deps.removeRaucDownloads],
		["quarantine", () => deps.dropSupersededQuarantine(deps.quarantine)],
		["slot status", deps.refreshSlots],
	];
	for (const [name, cleanup] of cleanups) {
		try {
			const result = await cleanup();
			if (result === false)
				logger.warn("update-orchestrator: slot-sync cleanup failed", {
					name,
				});
		} catch (error) {
			logger.warn("update-orchestrator: slot-sync cleanup failed", {
				name,
				error,
			});
		}
	}
	notifyUpdate({ kind: "slots-current", id: String(now) });
}

function noteSlotSyncUndecided(reason: string, error?: unknown): void {
	if (slotSyncUndecidedReason === reason) return;
	slotSyncUndecidedReason = reason;
	logger.warn("update-orchestrator: slot-sync verdict deferred", {
		reason,
		error,
	});
}

// Two clean unit reads and a matching receipt cannot tell a finished run from
// one whose power was cut between the receipt and `mark-good other`: after the
// reboot the unit reads as never run. Only RAUC says whether the target slot
// was confirmed, so success waits for it and an unreadable answer is no answer.
async function settleIfMirrorTargetGood(
	evidence: SlotSyncEvidence,
	now: number,
): Promise<void> {
	let slots: readonly RootSlotStatus[];
	try {
		slots = await deps.readRootSlots();
	} catch (error) {
		noteSlotSyncUndecided("rauc-unreadable", error);
		return;
	}
	const verdict = judgeMirrorTarget(slots, evidence.receiptTargetSlot);
	switch (verdict) {
		case "good":
			slotSyncUndecidedReason = null;
			await settleSlotSyncSucceeded(now);
			return;
		case "bad":
			slotSyncUndecidedReason = null;
			await failIncompleteUnlessRerunning(now);
			return;
		// RAUC shows the receipt is not this boot's other slot: it is not
		// evidence for this run, whatever the healthy record said.
		case "not-target":
			slotSyncUndecidedReason = null;
			await concludeWithoutMatchingReceipt(now, evidence);
			return;
		case "undecidable":
			noteSlotSyncUndecided(verdict);
			return;
		default: {
			const unreachable: never = verdict;
			return unreachable;
		}
	}
}

// A target read bad right after two clean probes is an interrupted mark-good,
// unless a new run of the unit (which un-marks its target while copying) began
// in between.
async function failIncompleteUnlessRerunning(now: number): Promise<void> {
	const recheck = await deps.inspectSlotSync();
	switch (recheck.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(recheck, now);
			return;
		case "absent":
		case "succeeded":
		case "inactive-clean":
			// The unit publishes its receipt before its last step, `mark-good other`.
			// Power lost in between proves nothing against the slot: copy again.
			if (slotSyncInherited) {
				releaseInheritedSlotSync(now);
				return;
			}
			dispatch({
				type: "SYNC_FAILED",
				now,
				reason: "slot-sync-incomplete",
				inactiveSlotUnavailable: true,
			});
			return;
		default: {
			const unreachable: never = recheck;
			return unreachable;
		}
	}
}

async function failSlotSyncFromUnit(
	probe: Extract<SlotSyncProbeState, { kind: "refused" | "failed" }>,
	now: number,
): Promise<void> {
	// Persist the verdict before clearing systemd's failure record: once the
	// record is gone the unit reads inactive-clean, and a matching receipt
	// (published before mark-good) would turn a restart into a false success.
	if (probe.kind === "refused") {
		const delay = slotSyncRetryDelayMs(
			state.slotSync?.consecutiveRefusals ?? 0,
		);
		dispatch({ type: "SYNC_REFUSED", now, retryAt: now + delay });
	} else {
		dispatch({
			type: "SYNC_FAILED",
			now,
			reason: `slot-sync failed (exit ${probe.exitCode})`,
			inactiveSlotUnavailable: true,
		});
	}
	await deps.resetSlotSyncFailure().catch((error) => {
		logger.warn("update-orchestrator: slot-sync reset-failed cleanup failed", {
			error,
		});
	});
}

/**
 * How long an unloaded or unreadable unit without this run's receipt is read
 * as a job still queued rather than a mirror that vanished. The unit has
 * Requires=/After= ceralive-healthcheck.service, but on the shipped image the
 * gate only dispatches after that healthcheck wrote this boot's healthy record
 * as its last step, the healthcheck is RemainAfterExit=yes, and a re-run is a
 * boot-id no-op (image `mkosi/runtime/ceralive-healthcheck.sh` l.444-456 and
 * l.474-476 at 36d8131), so the queue behind it lasts milliseconds. 90 s
 * (the healthcheck's own 60 s + 5 s budget with margin, 30 polls at
 * ACTIVE_TICK_MS) is a defensive bound for any delayed start job, not a
 * measured wait.
 */
export const SLOT_SYNC_QUEUED_START_GRACE_MS = 90_000;

function withinQueuedStartGrace(now: number): boolean {
	const elapsed = now - state.enteredAt;
	// A clock that stepped behind the start bounds nothing: fail closed.
	return elapsed >= 0 && elapsed < SLOT_SYNC_QUEUED_START_GRACE_MS;
}

async function readSlotSyncEvidenceOrNull(): Promise<SlotSyncEvidence | null> {
	try {
		return await deps.readSlotSyncEvidence();
	} catch (error) {
		logger.warn("update-orchestrator: slot-sync receipt unreadable", {
			error,
		});
		return null;
	}
}

// The poll, unlike the gate, may read the PREVIOUS boot's healthy record: after
// a reboot the new boot's healthcheck rewrites it only once the backend is up.
// A receipt for this dpkg state whose slot identity is therefore unknown stays
// a candidate, because RAUC is read before any success and names this boot's
// booted and inactive slots itself.
function receiptMayConfirmMirror(
	evidence: SlotSyncEvidence | null,
): evidence is SlotSyncEvidence {
	return (
		evidence !== null &&
		evidence.receiptStateSha256 === evidence.statusSha256 &&
		evidence.receiptTarget !== "not-other"
	);
}

function sameReceipt(a: SlotSyncEvidence, b: SlotSyncEvidence): boolean {
	return (
		a.receiptStateSha256 === b.receiptStateSha256 &&
		a.receiptTargetSlot === b.receiptTargetSlot
	);
}

// A terminal-clean unit without this run's receipt. Both reads may be older
// than the job, which can have started (or finished) while they ran, so the
// failure is only concluded from a re-probe and a receipt read after it.
// `rejected` is a receipt RAUC already showed is not this boot's other slot:
// reading the same one again must not defer the verdict forever.
async function concludeWithoutMatchingReceipt(
	now: number,
	rejected?: SlotSyncEvidence,
): Promise<void> {
	if (withinQueuedStartGrace(now)) return;
	const recheck = await deps.inspectSlotSync();
	switch (recheck.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(recheck, now);
			return;
		case "absent":
			dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-unit-absent" });
			return;
		case "succeeded":
		case "inactive-clean":
			break;
		default: {
			const unreachable: never = recheck;
			return unreachable;
		}
	}
	// A receipt that matches now is judged by the next poll, which re-probes
	// after reading it; a retained exit 0 keeps waiting as before.
	const fresh = await readSlotSyncEvidenceOrNull();
	if (
		receiptMayConfirmMirror(fresh) &&
		!(rejected !== undefined && sameReceipt(fresh, rejected))
	)
		return;
	if (recheck.kind === "succeeded") return;
	if (slotSyncInherited) {
		releaseInheritedSlotSync(now);
		return;
	}
	dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-unit-absent" });
}

// A mirror started seconds before a reboot dies with that boot, and so does
// its refusal or exit status: systemd's record of it is gone before this
// process could read it. A clean unit without that run's receipt then says
// nothing about the mirror, so the run is retried on the refusal back-off
// like a refusal, without a failure or an `update_failed` event.
function releaseInheritedSlotSync(now: number): void {
	slotSyncInherited = false;
	const retryAt =
		now + slotSyncRetryDelayMs(state.slotSync?.consecutiveRefusals ?? 0);
	logger.warn(
		"update-orchestrator: slot-sync run from an earlier start ended without a verdict; retrying later",
		{ retryAt: new Date(retryAt).toISOString() },
	);
	dispatch({ type: "SYNC_REFUSED", now, retryAt });
}

// Each await below is a point where the process may die (nothing is persisted
// until a verdict) or where a read may still describe the PREVIOUS run.
// A Type=oneshot unit without RemainAfterExit reads inactive/dead once
// finished, and systemd 257 unloads it within about a second, resetting
// ExecMainCode, so a success reads "succeeded" or "inactive-clean". Either can
// also be the previous run's record while --no-block's job is still queued,
// which is why an unloaded or unreadable unit without this run's receipt is
// only failed after SLOT_SYNC_QUEUED_START_GRACE_MS and a fresh re-probe.
// The receipt for THIS dpkg state and the current other slot ties the verdict
// to this run, but the unit publishes it before its last step (mark-good), so
// it proves only that the run got that far: a fresh probe taken after the
// receipt must again read finished-and-clean. An unreadable probe ("absent")
// never consults the receipt.
async function pollSlotSync(): Promise<void> {
	if (state.phase !== "syncing") return;
	const probe = await deps.inspectSlotSync();
	const now = deps.now();
	switch (probe.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(probe, now);
			return;
		case "absent":
			if (withinQueuedStartGrace(now)) return;
			dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-unit-absent" });
			return;
		case "succeeded":
		case "inactive-clean":
			break;
		default: {
			const unreachable: never = probe;
			return unreachable;
		}
	}
	const evidence = await readSlotSyncEvidenceOrNull();
	if (!receiptMayConfirmMirror(evidence)) {
		// A retained exit 0 can be the previous run's while this one is queued.
		if (probe.kind === "succeeded") return;
		await concludeWithoutMatchingReceipt(now);
		return;
	}
	const confirmation = await deps.inspectSlotSync();
	switch (confirmation.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(confirmation, now);
			return;
		// One unreadable read right after a clean one is more likely a
		// transient `systemctl show` failure than a vanished unit. A later
		// poll's first probe still fails a persistent `absent` once the
		// queued-start grace has passed, so waiting never hides a real one.
		case "absent":
			return;
		case "succeeded":
		case "inactive-clean":
			await settleIfMirrorTargetGood(evidence, now);
			return;
		default: {
			const unreachable: never = confirmation;
			return unreachable;
		}
	}
}

const OS_FORCE_ACTIVATION_MS = 7 * 24 * 60 * 60_000;

// os-available is entered before a stream abort finishes restarting RAUC and
// before the aborted stage settles; a new stage in that window would race
// both, and the old stage's catch would fail the new one.
function osStageBlocked(): boolean {
	return (
		kernelRuntime.busy() ||
		isDisruptiveActionPending() ||
		osSettlementPersistence.pending ||
		state.phase !== "os-available" ||
		deps.isStreamLive() ||
		currentLifecycleHolder() === "streaming" ||
		osStageInProcess ||
		raucStreamAbortInProcess
	);
}

async function maybeStartOsStage(
	bypassIdle: boolean,
): Promise<"busy" | OsStageOperatorRefusal | undefined> {
	if (osSettlementPersistence.pending) return "busy";
	if (osStageBlocked()) return "busy";
	if (!osCandidate) {
		await runOsCheckAfterCellularGate(await deps.loadSettings());
		if (state.phase !== "os-available" || !osCandidate) return;
	}
	const candidate = osCandidate;
	const candidateKey = osStageCandidateKey(candidate);
	const recovery = state.osStageRecovery;
	const permission = osStagePermission(
		recovery,
		candidateKey,
		deps.now(),
		bypassIdle,
	);
	if (permission === "wait" || permission === "paused") return;
	const capabilities = await deps.loadCapabilities();
	if (
		capabilities.mode !== "capable" ||
		!capabilities.features.includes("rauc-verity-streaming")
	)
		return;
	const readConsent = createSystemCellularConsentRead(deps.loadSettings);
	const settings = await deps.loadSettings();
	if (
		!bypassIdle &&
		(!settings.systemAuto || !(await deps.isIdle(settings.schedule)))
	)
		return;
	// A due automatic restage first re-admits the signed candidate; the round
	// itself starts on a later tick from the refreshed offer.
	if (permission === "retry" && !bypassIdle && osRetryNeedsReadmission()) {
		await runOsCheckAfterCellularGate(settings);
		return;
	}
	const onlyMetered = await deps.onlyMeteredCandidateExists();
	if (deps.isOsStageReady && !(await deps.isOsStageReady())) {
		if (!bypassIdle) return;
		// The explanation is only true for the offer and owners seen here: a
		// withdrawn offer reads as absent and a new blocker as busy, both before
		// the observation starts and after it resolves.
		const superseded = (): "busy" | "stale" | undefined => {
			if (osCandidate !== candidate) return "stale";
			if (osStageBlocked()) return "busy";
			return state.osStageRecovery !== recovery ? "stale" : undefined;
		};
		const before = superseded();
		if (before) return before === "busy" ? "busy" : undefined;
		const reason = await deps.explainOsStageNotReady?.();
		const after = superseded();
		if (after) return after === "busy" ? "busy" : undefined;
		return reason;
	}
	await using controlLease = await acquireRuntimeOsStageControl();
	if (!controlLease.held()) return;
	const persisted = await (deps.readPersistedState ?? loadOrchestratorState)();
	if (
		!sameOsRecoveryIdentity(state, persisted) &&
		!(persisted === null && !state.osStageRecovery)
	)
		return;
	const consent = await readConsent();
	// Every await above can let a manual install, a stream abort or a new
	// check run; the entry fences are only true again if re-read here, and
	// nothing may await between this re-read and taking the stage.
	if (osStageBlocked()) return "busy";
	if (
		!controlLease.held() ||
		osCandidate !== candidate ||
		state.osStageRecovery !== recovery
	)
		return;
	const gate = decideCellularGate({
		onlyMeteredCandidateExists: onlyMetered,
		kind: "os",
		stage: "install",
		allowPackagesOverCellular: settings.allowPackagesOverCellular,
		allowSystemOverCellular: consent(),
		cellularOverrideId: state.cellularOverrideId,
		candidateId: candidate.version,
	});
	if (!gate.allowed) {
		if (gate.needsOverride) {
			pendingCellularApproval = {
				id: candidate.version,
				sizeBytes: candidate.bundle.size,
			};
			notifyUpdate({
				kind: "cellular-approval",
				id: candidate.version,
				size: String(candidate.bundle.size),
			});
		}
		return;
	}
	pendingCellularApproval = undefined;
	const manifest = candidate;
	// The new attempt replaces the persisted identity, so no earlier witness can
	// match again; a leftover one would only block the guard's next write.
	const staleWitness = (
		deps.readOsUnlaunchedWitness ?? readOsUnlaunchedWitness
	)();
	if (staleWitness)
		(deps.consumeOsUnlaunchedWitness ?? consumeOsUnlaunchedWitness)(
			staleWitness.attemptId,
		);
	const token = {
		attemptId: deps.newOsAttemptId(),
		controller: new AbortController(),
	};
	const attemptId = token.attemptId;
	activeOsStage = token;
	const approvedOnce = state.cellularOverrideId === candidate.version;
	const control: OsStageControl = {
		controlLease,
		attemptId: token.attemptId,
		signal: token.controller.signal,
		cellularApproved: approvedOnce || consent(),
		readCellularApproval: async () => {
			const current = await readConsent();
			return () => approvedOnce || current();
		},
		canCommit: () =>
			activeOsStage === token &&
			getOrchestratorState().phase === "os-staging" &&
			state.osStageRecovery?.activeAttemptId === attemptId,
		commit: () => {
			if (
				token.controller.signal.aborted ||
				activeOsStage !== token ||
				getOrchestratorState().phase !== "os-staging" ||
				state.osStageRecovery?.activeAttemptId !== attemptId
			)
				throw new OsStageError("os_stage_cancelled_for_stream");
			dispatch({ type: "OS_STAGED", now: deps.now(), attemptId });
		},
	};
	osStageInProcess = true;
	scheduleNextTick();
	try {
		publishOsAttempt(
			{
				manifest,
				lease: controlLease,
				...(deps.osAttemptIntentStore
					? { intentStore: deps.osAttemptIntentStore }
					: {}),
				snapshot: () => state,
				dispatch,
				adopt: adoptState,
				persist: deps.persist,
			},
			{
				type: "OS_STAGING_STARTED",
				now: deps.now(),
				attempt: { candidateKey, attemptId },
			},
			osSettlementPersistence,
		);
		(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
			holdCandidateKey(candidateKey),
			`os:${attemptId}`,
		);
		await deps.stageOs(
			manifest,
			(percent) => {
				if (
					activeOsStage === token &&
					!token.controller.signal.aborted &&
					state.phase === "os-staging" &&
					state.osStageRecovery?.activeAttemptId === attemptId
				)
					dispatch({
						type: "OS_STAGING_PROGRESS",
						now: deps.now(),
						progress: { percent, etaSeconds: 0 },
					});
			},
			control,
		);
		if (activeOsStage !== token || token.controller.signal.aborted) return;
		if (getOrchestratorState().phase === "os-staging")
			dispatch({ type: "OS_STAGED", now: deps.now() });
		if (getOrchestratorState().phase !== "os-staged") return;
		dispatch({ type: "OS_STAGE_SETTLED", now: deps.now(), attemptId });
		osCandidate = undefined;
		clearOsStageNotices(osStageNoticeId(candidateKey));
		clearUpdateNotice("updates-available", osOfferNoticeId(manifest.version));
		notifyUpdate({
			kind: "os-staged",
			id: manifest.version,
			version: manifest.version,
		});
	} catch (error) {
		if (error instanceof OsAttemptPublicationError) {
			logger.warn(
				"update-orchestrator: pre-effect publication reverted; no OS stage launched",
				{ error },
			);
			return;
		}
		if (
			activeOsStage === token &&
			error instanceof OsStageError &&
			error.cause instanceof OsStageUnpublishedSuccessError &&
			state.osStageRecovery?.attemptId === attemptId &&
			state.osStageRecovery.candidateKey === candidateKey
		) {
			logger.warn(
				"update-orchestrator: OS install succeeded but its stage release is unproven",
				{
					attemptId,
					reason: error.reason,
					diagnostics: readStageDiagnostics(error),
				},
			);
			dispatch({
				type: "OS_STAGING_FAILED",
				now: deps.now(),
				reason: error.reason,
				recovery: { attemptId, mode: "unsafe", unpublishedSuccess: true },
			});
			replaceOsStageRecoveryNotice(state);
			return;
		}
		if (activeOsStage !== token || token.controller.signal.aborted) return;
		// The switch may have changed during the download.
		const automaticInstalls = await readAutomaticOsInstalls();
		if (activeOsStage !== token || token.controller.signal.aborted) return;
		if (
			getOrchestratorState().phase === "os-staged" &&
			state.osStageRecovery?.activeAttemptId === attemptId
		) {
			// Publication is not safe release: even a non-unsafe late error cannot retry a receipt.
			settleOsStageFailure(
				isOsStageError(error) && error.mode === "unsafe"
					? error
					: new OsStageError("rauc_recovery_unproven", { cause: error }),
				manifest,
				attemptId,
			);
			return;
		}
		if (getOrchestratorState().phase !== "os-staging") return;
		settleOsStageFailure(error, manifest, attemptId, automaticInstalls);
	} finally {
		try {
			if (activeOsStage === token)
				await finishOsAttemptIntent(
					{ ...osRecoverySettlementPort(), lease: controlLease, attemptId },
					osSettlementPersistence,
					deps.osAttemptIntentStore,
				);
		} finally {
			if (activeOsStage === token) {
				activeOsStage = undefined;
				osStageInProcess = false;
				// Intent creation or retirement can fail without a phase change.
				if (osSettlementPersistence.pending) publishWireState();
			}
		}
	}
	return undefined;
}

// Settings that cannot be read stop the retries too.
async function readAutomaticOsInstalls(): Promise<boolean> {
	return deps.loadSettings().then(
		(settings) => settings.systemAuto,
		() => false,
	);
}

/** A saved switch decides at once whether an open notice may promise a retry. */
export function applySavedUpdateSettings(saved: UpdateSettings): void {
	reportNoticeSafely(() =>
		correctOsStageRecoveryNotice(state, saved.systemAuto),
	);
}

// An automatic restage is preceded by a fresh signed check unless the offer
// was already re-admitted after the retry fell due.
function osRetryNeedsReadmission(): boolean {
	const retryAt = state.osStageRecovery?.nextRetryAt;
	if (retryAt === null || retryAt === undefined) return false;
	return (state.osCheck.lastSuccessAt ?? Number.NEGATIVE_INFINITY) < retryAt;
}

// Only exact pre-write admission markers invalidate an offer; typed OsStageError
// controls recovery. Other errors stay terminal; no staging error writes quarantine, which stays
// reserved for C1's activation-verification evidence.
function settleOsStageFailure(
	error: unknown,
	manifest: OsChannelManifest,
	attemptId: string,
	automaticInstalls = true,
): void {
	const now = deps.now();
	const kernelRefusal =
		error instanceof KernelUpdateError
			? error
			: isOsStageError(error) &&
					error.mode === "operator" &&
					error.reason === "rauc_install_failed" &&
					error.cause instanceof KernelUpdateError
				? error.cause
				: undefined;
	if (
		kernelRefusal &&
		["os_kernel_downgrade", "os_kernel_identity_unknown"].includes(
			kernelRefusal.reason,
		)
	) {
		dispatch({ type: "OS_STAGE_OFFER_INVALIDATED", now, attemptId });
		const refused = { ...state, failureReason: kernelRefusal.reason };
		deps.persist(refused);
		adoptState(refused);
		publishWireState();
		notifyUpdate({
			kind: "refused",
			id: `os:${manifest.version}`,
			reason: kernelRefusal.reason,
		});
		return;
	}
	const admissionError =
		error instanceof OsAgentError
			? error
			: isOsStageError(error) &&
					error.reason === "rauc_install_failed" &&
					error.mode === "operator" &&
					error.cause instanceof OsAgentError
				? error.cause
				: undefined;
	if (
		admissionError &&
		[
			"manifest_changed_before_stage",
			"expired",
			"serial_replayed",
			"version_quarantined",
			"downgrade_or_same",
		].includes(admissionError.reason)
	) {
		dispatch({ type: "OS_STAGE_OFFER_INVALIDATED", now, attemptId });
		osCandidate = undefined;
		pendingCellularApproval = undefined;
		clearOsStageNotices(osStageNoticeId(osStageCandidateKey(manifest)));
		return;
	}
	if (!isOsStageError(error)) {
		const reason = error instanceof Error ? error.message : "rauc_stage_failed";
		dispatch({ type: "OS_STAGING_FAILED", now, reason });
		clearOsStageNotices(osStageNoticeId(osStageCandidateKey(manifest)));
		notifyUpdate({ kind: "refused", id: `os:${manifest.version}`, reason });
		return;
	}
	if (!stageFailureContext(error)) recordStageFailure(error, "runner");
	logger.warn("update-orchestrator: OS staging attempt settled", {
		attemptId,
		reason: error.reason,
		mode: error.mode,
		diagnostics: readStageDiagnostics(error),
	});
	if (error.mode === "cancelled") {
		// A producer cancellation token alone does not establish a D8 admission cause.
		dispatch({ type: "OS_STAGING_ABORTED_FOR_STREAM", now });
		return;
	}
	dispatch({
		type: "OS_STAGING_FAILED",
		now,
		reason: error.reason,
		recovery: { attemptId, mode: error.mode },
	});
	replaceOsStageRecoveryNotice(state, automaticInstalls);
}

// An OS offer waiting for recovery or cellular approval must not stop packages.
async function maybeCheckPackagesWhileOsWaits(): Promise<void> {
	if (
		state.phase !== "os-available" ||
		(!state.osStageRecovery && !pendingCellularApproval)
	)
		return;
	const settings = await deps.loadSettings();
	if (state.phase !== "os-available") return;
	if (
		!scheduledCheckDue({
			now: deps.now(),
			clock: state.packageCheck,
			kind: "packages",
			settings,
		})
	)
		return;
	await runPackageCheckAfterCellularGate(settings);
}

async function reconcileOsActivation(): Promise<void> {
	if (isDisruptiveActionPending()) return;
	// OS_STAGED is published under the job lock; arming must wait for settlement.
	if (osStageInProcess) return;
	if (state.phase === "os-staged" && state.osStageRecovery?.activeAttemptId) {
		await settleInterruptedOsStage();
		return;
	}
	if (state.phase === "os-staged" && !(await updateAdmissionReady())) return;
	if (state.phase !== "os-staged" && state.phase !== "os-activation-armed")
		return;
	await using control = await acquireRuntimeOsStageControl();
	if (
		!control.held() ||
		isDisruptiveActionPending() ||
		osStageInProcess ||
		(state.phase !== "os-staged" && state.phase !== "os-activation-armed") ||
		state.osStageRecovery?.activeAttemptId
	)
		return;
	if (state.phase === "os-staged") {
		try {
			osActivationInFlight = true;
			try {
				await deps.armOs(false, control);
			} finally {
				osActivationInFlight = false;
			}
			if (!control.held()) return;
			dispatch({ type: "OS_ACTIVATION_ARMED", now: deps.now() });
		} catch (error) {
			logger.warn("update-orchestrator: activation arming deferred", { error });
		}
	}
	if (state.phase !== "os-activation-armed") return;
	const receipt = await deps.readOsReceipt();
	if (!receipt) return;
	const bootId = await deps.readBootId();
	if (receipt.bootId !== bootId) {
		if (!(await rebootFollowedActivation(receipt, bootId, control))) return;
		dispatch({ type: "OS_REBOOT_OBSERVED", now: deps.now() });
		await verifyOsBoot();
		return;
	}
	if (
		!osForceActivated &&
		deps.now() - receipt.stagedAt >= OS_FORCE_ACTIVATION_MS &&
		!deps.isStreamLive()
	) {
		if (!control.held()) return;
		const { getDisruptiveActionDecision } = await import(
			"../disruptive-action-runtime.ts"
		);
		const stillDue = () =>
			control.held() &&
			!isDisruptiveActionPending() &&
			!deps.isStreamLive() &&
			!osForceActivated &&
			state.phase === "os-activation-armed" &&
			deps.now() - receipt.stagedAt >= OS_FORCE_ACTIVATION_MS &&
			getDisruptiveActionDecision().allowed;
		if (!stillDue()) return;
		// The activation already ran (an earlier process or the owner ran it, or
		// the bootloader fell back from the staged slot): running it again only
		// fails in the image's activate script, every tick. The read is async, so
		// everything above is checked again after it.
		const consumed = await stagedActivationConsumed();
		if (!stillDue()) return;
		if (consumed) {
			osForceActivated = true;
			if (!consumedActivationWarned) {
				consumedActivationWarned = true;
				logger.info(
					"update-orchestrator: staged slot activation already ran; not running it again",
					{ version: receipt.version },
				);
			}
			return;
		}
		try {
			await withServiceReservation(
				() => {
					osActivationInFlight = true;
					return deps.armOs(true, control);
				},
				{
					unit: "ceralive-rauc-arm@now.service",
					decision: () =>
						getDisruptiveActionDecision({ powerAction: "reboot" }),
					shutdownAction: "reboot",
					// Also when the call itself timed out and systemd confirms the
					// unit later: the reboot reservation stays either way, so Start
					// waits for a restart.
					onCompleted: () => {
						osForceActivated = true;
						activationAwaitsRestart = true;
						publishWireState();
					},
				},
			);
		} finally {
			osActivationInFlight = false;
		}
		if (!control.held()) return;
		notifyUpdate({
			kind: "os-activation-requested",
			id: receipt.version,
			version: receipt.version,
		});
	}
}

async function stagedActivationConsumed(): Promise<boolean> {
	try {
		return (await deps.readStagedActivation()) === "consumed";
	} catch {
		// Unreadable: the activation runs, and its own checks decide.
		return false;
	}
}

// A new boot id alone does not mean the activation reboot happened: a crash,
// watchdog or power loss before the clean-shutdown hook ran `mark-active` boots
// the same slot again. Judging that boot against the staged version would
// quarantine a version that never booted and leave the arming in place.
async function rebootFollowedActivation(
	receipt: OsStageReceipt,
	bootId: string,
	control: OsStageControlLease,
): Promise<boolean> {
	if ((await deps.readBootedVersion()) === receipt.version) return true;
	let activation: StagedActivation;
	try {
		activation = await deps.readStagedActivation();
	} catch (error) {
		logger.warn("update-orchestrator: activation state unreadable", {
			error,
		});
		return false;
	}
	switch (activation) {
		case "consumed":
			return true;
		case "pending":
			logger.warn(
				"update-orchestrator: rebooted before the staged slot was activated; still armed",
				{ version: receipt.version },
			);
			try {
				if (!control.held()) return false;
				await deps.rebindOsReceipt(receipt, bootId);
			} catch (error) {
				logger.warn("update-orchestrator: staged receipt rebind deferred", {
					error,
				});
			}
			return false;
		case "unknown":
			logger.warn("update-orchestrator: activation state inconclusive");
			return false;
		default: {
			const unreachable: never = activation;
			return unreachable;
		}
	}
}

async function verifyOsBoot(): Promise<void> {
	if (state.phase !== "os-verifying") return;
	const receipt = await deps.readOsReceipt();
	if (!receipt) return;
	const booted = await deps.readBootedVersion();
	if (!booted) return; // no evidence to declare a rollback
	if (booted !== receipt.version) {
		await deps.quarantine.recordOsRollback(receipt.version, booted);
		notifyUpdate({
			kind: "os-rollback",
			id: receipt.version,
			version: receipt.version,
		});
		dispatchOsSettlement({
			type: "OS_ROLLBACK_DETECTED",
			now: deps.now(),
			reason: "os_version_mismatch",
		});
		return;
	}
	// Booting the staged version proves only that the bootloader tried the new
	// slot. A slot that fails its healthcheck boots again until its counter runs
	// out and the old slot comes back, so stay here until this boot's verdict is
	// in; the fallback boot then reaches the rollback branch above.
	if (!(await thisBootPassedHealthcheck())) return;
	dispatch({ type: "OS_VERIFIED", now: deps.now() });
	notifyUpdate({
		kind: "os-activated",
		id: receipt.version,
		version: receipt.version,
	});
}

async function maybeSettleRecordedOsRollback(): Promise<void> {
	if (
		!recoveryPersistenceValid ||
		state.phase !== "quarantined" ||
		state.failureReason !== "os_version_mismatch"
	)
		return;
	const generation = stateGeneration;
	let receipt: OsStageReceipt | undefined;
	try {
		receipt = await deps.readOsReceipt();
		if (
			!receipt ||
			!(await deps.quarantine.isOsVersionQuarantined(receipt.version))
		)
			return;
	} catch (error: unknown) {
		logger.warn(
			"update-orchestrator: rollback evidence unreadable, clearance deferred",
			{
				error: error instanceof Error ? error : String(error),
			},
		);
		return;
	}
	if (stateGeneration !== generation) return;
	notifyUpdate({
		kind: "os-rollback",
		id: receipt.version,
		version: receipt.version,
	});
	dispatchOsSettlement({ type: "OS_ROLLBACK_RECORDED", now: deps.now() });
}

// The healthcheck writes its record with the boot id only after a passing check
// and `mark-good`; a record from any earlier boot says nothing about this one.
async function thisBootPassedHealthcheck(): Promise<boolean> {
	try {
		const [healthy, bootId] = await Promise.all([
			deps.readHealthyState(),
			deps.readBootId(),
		]);
		return healthy !== null && healthy.boot_id === bootId;
	} catch (error) {
		logger.warn(
			"update-orchestrator: boot health unreadable, OS verification deferred",
			{ error },
		);
		return false;
	}
}

// ─── OS staging recovery after a restart or a manual check ─────────────────

// An attempt the backend did not survive is observed, never replayed. Once
// RAUC is idle nothing proves the outcome either way, so it settles unsafe.
// An unreadable probe throws and the tick retries it later.
async function settleInterruptedOsStage(): Promise<void> {
	const generation = stateGeneration;
	const phase = state.phase;
	const record = state.osStageRecovery;
	const attemptId = record?.activeAttemptId;
	if (await maybeSettleOsUnlaunchedWitness()) return;
	if (stateGeneration !== generation) return;
	await using settlement = await beginOsRecoverySettlement(
		osRecoverySettlementPort(),
	);
	const operation = await deps.inspectOsOperation();
	if (operation !== "idle") return;
	if (!(await deps.proveOsWriterQuiescent(settlement.lease))) return;
	if (!(await settlement.matches())) return;
	if (
		stateGeneration !== generation ||
		state.phase !== phase ||
		osStageInProcess ||
		state.osStageRecovery !== record ||
		state.osStageRecovery?.activeAttemptId !== attemptId
	)
		return;
	dispatchOsSettlement({
		type: "OS_STAGING_FAILED",
		now: deps.now(),
		reason: "os_stage_outcome_unknown_after_restart",
		...(attemptId ? { recovery: { attemptId, mode: "unsafe" as const } } : {}),
	});
	if (record && attemptId) replaceOsStageRecoveryNotice(state);
}

async function readOsStageSettlementEvidence(
	lease?: OsStageControlLease,
): Promise<OsStageSettlementEvidence | undefined> {
	return readRuntimeOsSettlementEvidence(deps, lease);
}

// The receipt of an already-running version blocks every settlement proof.
async function maybeRetireConsumedOsReceipt(): Promise<void> {
	if (!recoveryPersistenceValid) return;
	try {
		await retireConsumedStagedReceipt({
			snapshot: () => ({
				state,
				phase: state.phase,
				activeAttemptId: state.osStageRecovery?.activeAttemptId ?? null,
				generation: stateGeneration,
				producing: osStageInProcess || activeOsStage !== undefined,
			}),
			acquireControl: acquireRuntimeOsStageControl,
			readPersisted: deps.readPersistedState ?? loadOrchestratorState,
			readBootedImage:
				deps.readBootedImage ?? (() => readInstalledImage("booted")),
			readReceipt: deps.readOsReceiptEvidence ?? readStagedReceiptEvidence,
			acknowledge: deps.acknowledgeOsReceipt ?? acknowledgeRetiredReceipt,
			acknowledgementPending: deps.isReceiptAckPending ?? retiredReceiptPresent,
			readBootedVersion: () => deps.readBootedVersion(),
			readBootId: () => deps.readBootId(),
			readHealthyBootId: async () =>
				(await deps.readHealthyState())?.boot_id ?? null,
			readActivationArmed: deps.readActivationArmed,
			inspectOperation: deps.inspectOsOperation,
			retire: (receipt) =>
				(deps.retireOsReceipt ?? retireStagedReceipt)(receipt),
		});
	} catch (error) {
		if (!consumedReceiptWarned) {
			if (error instanceof ReceiptRetirementDurabilityError)
				logger.warn(
					"update-orchestrator: staged receipt retirement durability pending",
					{ renamed: error.renamed },
				);
			else
				logger.warn("update-orchestrator: consumed staged receipt kept", {
					error,
				});
		}
		consumedReceiptWarned = true;
	}
}

async function maybeSettleOsUnlaunchedWitness(): Promise<boolean> {
	if (
		!recoveryPersistenceValid ||
		osStageInProcess ||
		osSettlementPersistence.replayPending
	)
		return false;
	const restoredIntent = await recoverOsAttemptLifecycle(
		{
			...osRecoverySettlementPort(),
			...(deps.osAttemptIntentStore
				? { store: deps.osAttemptIntentStore }
				: {}),
			readJob: deps.readOsStageJob ?? readOsStageJob,
			readWitness: deps.readOsUnlaunchedWitness ?? readOsUnlaunchedWitness,
			...(deps.osStageStartupDeps?.run
				? { run: deps.osStageStartupDeps.run }
				: {}),
			readEvidence: readOsStageSettlementEvidence,
			adopt: adoptState,
		},
		osSettlementPersistence,
	);
	if (restoredIntent) {
		// The restored snapshot was written before the intent was retired.
		publishWireState();
		return true;
	}
	if (
		osSettlementPersistence.intentCleanup.pending ||
		publishingIntentPending(deps.osAttemptIntentStore)
	)
		return true;
	return settleOsUnlaunchedWitness({
		snapshot: () => ({
			state,
			generation: stateGeneration,
			candidate: osCandidate,
			producer: activeOsStage,
		}),
		readWitness: deps.readOsUnlaunchedWitness ?? readOsUnlaunchedWitness,
		readEvidence: readOsStageSettlementEvidence,
		acquireControl: acquireRuntimeOsStageControl,
		readPersisted: deps.readPersistedState ?? loadOrchestratorState,
		dispatch: (event) => {
			const settled = dispatch(event);
			replaceOsStageRecoveryNotice(settled);
			return settled;
		},
		persist: deps.persist,
		persistSettlement: (write) => osSettlementPersistence.persist(write),
		...(deps.readOsReceiptIdentity
			? { readReceiptIdentity: deps.readOsReceiptIdentity }
			: {}),
		consume: deps.consumeOsUnlaunchedWitness ?? consumeOsUnlaunchedWitness,
		now: deps.now,
	});
}

// Only the exact pre-metadata RAUC failure, and only once the device proves
// the failed stage left nothing behind. It returns through fresh discovery,
// delayed like a first automatic retry.
function canMigrateLegacyOsFailure(): boolean {
	return (
		recoveryPersistenceValid &&
		state.phase === "failed" &&
		state.failureReason === "rauc_install_failed" &&
		!state.osStageRecovery
	);
}

async function maybeMigrateLegacyOsFailure(): Promise<void> {
	if (!canMigrateLegacyOsFailure()) return;
	await using settlement = await beginOsRecoverySettlement(
		osRecoverySettlementPort(),
	);
	const generation = stateGeneration;
	const evidence = await readOsStageSettlementEvidence(settlement.lease);
	if (stateGeneration !== generation) return;
	if (!evidence || !osStageFailureSettledSafely(evidence)) {
		if (!legacyOsFailureWarned)
			logger.warn(
				"update-orchestrator: earlier OS staging failure not proven settled; staying failed",
			);
		legacyOsFailureWarned = true;
		return;
	}
	if (!(await settlement.matches())) return;
	const now = deps.now();
	dispatchOsSettlement({
		type: "OS_STAGE_LEGACY_FAILURE_MIGRATED",
		now,
		retryAt: now + OS_STAGE_FIRST_RETRY_DELAY_MS,
	});
}

/**
 * What one re-proof of a settled `unsafe` record found. `confirmed` cleared
 * it; a blocker name means the device read the evidence and the record has
 * to stay; `unreadable` means RAUC or the files did not answer (a stuck
 * install thread looks like this), so nothing was learnt.
 */
type UnsafeRecordProof =
	| "not-applicable"
	| "confirmed"
	| "superseded"
	| "unreadable"
	| OsStageUnsafeBlocker;

/** A blocker other than a live or unreadable install or the stream startup
 * hold: the person must act. */
function unsafeRecordStaysUnsafe(
	proof: UnsafeRecordProof | undefined,
): boolean {
	return (
		proof !== undefined &&
		proof !== "not-applicable" &&
		proof !== "confirmed" &&
		proof !== "superseded" &&
		proof !== "unreadable" &&
		proof !== "install-live" &&
		proof !== "stream-startup-hold"
	);
}

/** Record identity for the flags below; survives state object rewrites. */
function unsafeRecordIdentity(record: OsStageRecovery): string {
	return `${record.candidateKey}\u0000${record.attemptId ?? ""}\u0000${record.reason ?? ""}`;
}

// The unsafe record this process has seen RAUC quiet for: it only paces the
// tick's re-proof and grants nothing. Never persisted.
let unsafeQuietSeenFor: string | null = null;
let unsafeReproofDueAt = 0;
let unsafeBlockerLogged: string | null = null;
// Power evidence issued by this process, one per power request. A token is
// only good for the request that read it: the record, the state generation
// and the record on disk must all still be the ones the read started from.
const unsafePowerEvidence = new WeakMap<
	DisruptivePowerEvidence,
	{
		readonly identity: string;
		readonly generation: number;
		readonly at: number;
	}
>();

/** Once RAUC is seen quiet, a blocked record is re-read this often. */
const UNSAFE_REPROOF_INTERVAL_MS = 10 * 60_000;
/** How long one power evidence read admits power for an unsafe record. */
const UNSAFE_POWER_EVIDENCE_MS = 5_000;

function unsafeRecordMatches(
	record: OsStageRecovery | undefined,
	identity: string,
): boolean {
	return (
		record?.mode === "unsafe" &&
		!record.activeAttemptId &&
		unsafeRecordIdentity(record) === identity
	);
}

function unsafePowerGranted(
	record: OsStageRecovery,
	evidence: DisruptivePowerEvidence | null | undefined,
): boolean {
	const read = evidence ? unsafePowerEvidence.get(evidence) : undefined;
	if (!read || read.generation !== stateGeneration) return false;
	const age = deps.now() - read.at;
	return (
		age >= 0 &&
		age <= UNSAFE_POWER_EVIDENCE_MS &&
		unsafeRecordMatches(record, read.identity) &&
		unsafeRecordMatches(readPersistedOsStageRecoverySync(), read.identity)
	);
}

/**
 * Fresh power evidence for a settled `unsafe` record, read right before each
 * power action (reboot, power off, factory reset, a completion reboot) and
 * handed to that action's decision only. It admits power for a few seconds
 * when no writer is left, RAUC's boot primary is the booted slot, the booted
 * slot is the device mounted as root and is healthy, the other slot is
 * inactive and no activation is armed: the device then boots the slot it runs
 * now. Any other read, including an unreadable one, yields no evidence.
 */
export async function readUnsafeRecordPowerEvidence(): Promise<DisruptivePowerEvidence | null> {
	const record = state.osStageRecovery;
	if (record?.mode !== "unsafe" || record.activeAttemptId) return null;
	const identity = unsafeRecordIdentity(record);
	const generation = stateGeneration;
	// The read is only as fresh as its first sample.
	const at = deps.now();
	try {
		const writer = await (deps.observeOsWriter ?? observeRuntimeOsWriter)();
		if (writer.kind !== "quiet") return null;
		const { snapshot } = writer;
		if (
			!snapshot.bootedHealthy ||
			!snapshot.targetInactive ||
			snapshot.bootPrimary !== snapshot.bootedSlot ||
			snapshot.activationArmed ||
			(await deps.readActivationArmed())
		)
			return null;
	} catch (error) {
		logger.warn("update-orchestrator: OS power evidence unreadable", {
			error,
		});
		return null;
	}
	if (
		stateGeneration !== generation ||
		!unsafeRecordMatches(state.osStageRecovery, identity) ||
		!unsafeRecordMatches(readPersistedOsStageRecoverySync(), identity)
	)
		return null;
	const evidence: DisruptivePowerEvidence = Object.freeze({
		kind: "power-evidence",
	});
	unsafePowerEvidence.set(evidence, { identity, generation, at });
	return evidence;
}

function osAttemptIntentPresent(): boolean {
	try {
		return (
			(deps.osAttemptIntentStore ?? osAttemptIntentStore()).read() !== null
		);
	} catch (error) {
		// An unreadable intent proves nothing about the slot it may name.
		if (error instanceof OsStageError) return true;
		throw error;
	}
}

/** Log the notice id and only a validated version. */
function unsafeRecordLogFields(record: OsStageRecovery) {
	const version = osStageCandidateVersion(record.candidateKey);
	return {
		noticeId: osStageNoticeId(record.candidateKey),
		version: OS_VERSION_PATTERN.test(version) ? version : "unknown",
		reason: record.reason,
	};
}

/** The settled `unsafe` record a re-proof may clear, or none. */
function confirmableOsStageRecovery(): OrchestratorState["osStageRecovery"] {
	const record = state.osStageRecovery;
	if (
		state.phase !== "failed" ||
		record?.mode !== "unsafe" ||
		record.activeAttemptId !== null ||
		!OS_STAGE_CONFIRMABLE_UNSAFE_REASONS.some(
			(reason) => reason === record.reason,
		) ||
		state.failureReason !== record.reason
	)
		return undefined;
	return record;
}

/**
 * Re-proves a settled `unsafe` record without a person: at startup, on each
 * tick in `failed` (every tick until RAUC is seen quiet, then every
 * UNSAFE_REPROOF_INTERVAL_MS) and on a check press. On proof the reducer
 * hands the candidate to the operator and makes the OS check due now.
 */
async function maybeConfirmOsStageRecovery(
	support?: LegacyOsRecoveryRequest,
): Promise<UnsafeRecordProof> {
	const record = confirmableOsStageRecovery();
	if (!record) return "not-applicable";
	let begun: Awaited<ReturnType<typeof beginOsRecoverySettlement>>;
	try {
		begun = await beginOsRecoverySettlement(osRecoverySettlementPort());
	} catch (error) {
		// Another settlement (the tick's) holds CONTROL: nothing was read.
		if (isOsStageError(error) && error.reason === "os_update_lock_held")
			return "unreadable";
		throw error;
	}
	await using settlement = begun;
	const generation = stateGeneration;
	const evidence = await readUnsafeRecordEvidence(
		settlement.lease,
		support === undefined,
	);
	if (stateGeneration !== generation) return "superseded";
	if (evidence === "unreadable" || evidence === "install-live") return evidence;
	if (support && evidence.origin !== null) return "not-applicable";
	const identity = unsafeRecordIdentity(record);
	unsafeQuietSeenFor = identity;
	const blocker = osStageUnsafeRecordBlocker(
		support ? { ...evidence, origin: support.origin } : evidence,
		record,
		osStageCandidateVersion(record.candidateKey),
	);
	if (blocker !== null) {
		const logKey = `${identity}\u0000${blocker}`;
		if (unsafeBlockerLogged !== logKey) {
			unsafeBlockerLogged = logKey;
			logger.warn("update-orchestrator: unsafe OS record not yet proven", {
				event: "os-unsafe-record-blocked",
				...unsafeRecordLogFields(record),
				blocker,
			});
		}
		return blocker;
	}
	if (!(await settlement.matches())) return "superseded";
	if (support) {
		if (await deps.readActivationArmed()) return "activation-armed";
		if (
			!legacyOsRecoveryAgentMatches(support.agentSha256) ||
			stateGeneration !== generation ||
			osSettlementPersistence.pending ||
			!settlement.lease.held()
		)
			return "superseded";
		if (deps.isStreamLive() || isDisruptiveActionPending())
			return "install-live";
	}
	const beforeConfirmation = state;
	dispatchOsSettlement({
		type: "OS_STAGE_RECOVERY_CONFIRMED",
		now: deps.now(),
		candidateKey: record.candidateKey,
	});
	if (state === beforeConfirmation) return "superseded";
	clearOsStageNotices(osStageNoticeId(record.candidateKey));
	logger.info("update-orchestrator: unsafe OS record proven safe", {
		event: "os-unsafe-record-confirmed",
		...(support ? { source: "local-support" } : {}),
		...unsafeRecordLogFields(record),
	});
	return "confirmed";
}

/** Only the root Unix socket may supply historical evidence for a legacy record. */
export async function recoverLegacyOsStage(
	support: LegacyOsRecoveryRequest,
): Promise<UnsafeRecordProof> {
	if (
		!isDisruptiveUpdateAuthoritySettled() ||
		publishingIntentPending(deps.osAttemptIntentStore)
	)
		return "unreadable";
	// Only the hold after a backend restart keeps the stream from reading idle:
	// the caller can retry in about two minutes instead of stopping a stream.
	if (
		deps.isStreamLive() &&
		!isDisruptiveActionPending() &&
		isHeldOnlyByCarryingStartup()
	)
		return "stream-startup-hold";
	if (deps.isStreamLive() || isDisruptiveActionPending()) return "install-live";
	return maybeConfirmOsStageRecovery(support);
}

/**
 * The evidence for one re-proof, read under the CONTROL lease. RAUC's
 * snapshot comes from the writer observation itself; the slot document read
 * after it has to describe the same layout, or nothing was learnt.
 */
async function readUnsafeRecordEvidence(
	lease: OsStageControlLease,
	reconcile: boolean,
): Promise<OsStageUnsafeEvidence | "unreadable" | "install-live"> {
	try {
		const writer = await (deps.observeOsWriter ?? observeRuntimeOsWriter)(
			reconcile ? lease : undefined,
		);
		if (writer.kind === "unreadable") return "unreadable";
		if (writer.kind === "live") return "install-live";
		const rootSlots = await deps.readRootSlots();
		if (!osUnsafeEvidenceConsistent(writer.snapshot, rootSlots))
			return "unreadable";
		const receipt = await deps.readOsReceipt();
		const activationArmed = await deps.readActivationArmed();
		const intentPresent = osAttemptIntentPresent();
		const origin = (deps.readOsAttemptOrigin ?? readOsAttemptOrigin)();
		const recordedBoots = (deps.readRecordedBoots ?? readDeviceRecordedBoots)();
		return {
			snapshot: writer.snapshot,
			rootSlots,
			stagedReceiptPresent: receipt !== undefined,
			activationArmed,
			intentPresent,
			origin,
			recordedBoots,
		};
	} catch (error) {
		logger.warn("update-orchestrator: unsafe OS record evidence unreadable", {
			error,
		});
		return "unreadable";
	}
}

function readDeviceRecordedBoots(): readonly OsRecordedBoot[] {
	return readBootHistory().map((boot) => ({
		bootId: boot?.bootId ?? null,
		bootname: boot?.versions?.slot ?? null,
	}));
}

/** The tick's paced re-proof; see `maybeConfirmOsStageRecovery`. */
async function maybeReproveUnsafeRecordOnTick(): Promise<void> {
	const record = state.osStageRecovery;
	if (record?.mode !== "unsafe") return;
	const quietSeen = unsafeQuietSeenFor === unsafeRecordIdentity(record);
	if (quietSeen && deps.now() < unsafeReproofDueAt) return;
	const proof = await maybeConfirmOsStageRecovery();
	unsafeReproofDueAt = deps.now() + UNSAFE_REPROOF_INTERVAL_MS;
	if (proof === "confirmed") unsafeReproofDueAt = 0;
}

// ─── interrupted download (resume, then deferred re-adjudication) ──────────

function resumeDeps(): OrchestratorResumeDeps {
	return {
		recoverSoftwareUpdateIfRunning: deps.recoverSoftwareUpdateIfRunning,
		lastInstallUnitVerdict: deps.lastInstallUnitVerdict,
		getUpdateState: deps.getPackageInstallWireState,
		now: deps.now,
	};
}

// Applies a resume decision taken for the state at `generation`. Nothing here
// awaits, so the generation check and the state change are one synchronous
// step: a stream abort or a replacement install that ran while the probe was
// awaited makes the stale decision a no-op. There is deliberately no pending-
// plan cleanup here. A dropped download goes idle with the package check due
// now; the stale record has no reader before the next install start, which
// normally comes through discovery, and a start from an `available` wire
// rewrites `pending-packages.json` before its unit exists. Discovery does not
// keep the wire `available` until launch (a reset, or a restart while
// `awaiting-idle`). A launch that installs all packages saves its own plan
// (PackageLaunchTicket.savePlan); any other accepted from a non-`available` wire
// keeps the record on disk, as at a6b8210c, and its readers see the earlier plan.
function applyDownloadDecision(
	decision: DownloadResumeDecision,
	generation: number,
	persistNow: boolean,
): void {
	if (stateGeneration !== generation) return;
	switch (decision.kind) {
		case "unit-observed":
			deferredDownloadGeneration = null;
			return;
		case "undecided":
			if (deferredDownloadGeneration !== generation)
				logger.warn(
					"update-orchestrator: cannot tell whether the interrupted download's install unit survived; re-checking each tick",
					{ cause: decision.cause, error: decision.error },
				);
			deferredDownloadGeneration = generation;
			return;
		case "unit-absent":
			logger.warn(
				"update-orchestrator: interrupted download has no install unit; dropping the attempt and re-checking for updates",
				{ enteredAt: state.enteredAt },
			);
			if (persistNow)
				dispatch({ type: "DOWNLOAD_RESUME_UNIT_ABSENT", now: deps.now() });
			else adoptState(decision.state);
			deferredDownloadGeneration = null;
			return;
		default: {
			const unreachable: never = decision;
			throw new Error(`unhandled resume decision: ${String(unreachable)}`);
		}
	}
}

async function readjudicateDeferredDownload(): Promise<void> {
	const deferred = deferredDownloadGeneration;
	if (deferred === null) return;
	if (state.phase !== "downloading" || stateGeneration !== deferred) {
		deferredDownloadGeneration = null;
		return;
	}
	const decision = await adjudicateInterruptedDownload(state, resumeDeps());
	applyDownloadDecision(decision, deferred, true);
}

// ─── settle/sync acknowledgement ───────────────────────────────────────────

async function maybeRecoverFailedUpdate(): Promise<boolean> {
	if (
		!recoveryPersistenceValid ||
		failedRecoveryInFlight ||
		pendingPackageSuccess.pending ||
		osSettlementPersistence.pending
	)
		return false;
	if (state.phase !== "failed") return false;
	failedRecoveryInFlight = true;
	const generation = stateGeneration;
	try {
		return await recoverFailedUpdate({
			snapshot: () => state,
			current: () =>
				stateGeneration === generation &&
				!pendingPackageSuccess.pending &&
				!osSettlementPersistence.pending,
			acquireControl: acquireRuntimeOsStageControl,
			readPersisted: deps.readPersistedState ?? loadOrchestratorState,
			readPackageEvidence:
				deps.readPackageRecoveryEvidence ??
				(async () => {
					throw new Error("package recovery proof unavailable");
				}),
			acquireUpdateLock: deps.acquireUpdateRecoveryLock ?? acquireOsOrphanLock,
			...(deps.acquirePackageRecoveryLocks
				? { acquirePackageLocks: deps.acquirePackageRecoveryLocks }
				: {}),
			inspectSync: deps.inspectSlotSync,
			readSyncEvidence: deps.readSlotSyncEvidence,
			readSlots: deps.readRootSlots,
			readVersion: deps.readBootedVersion,
			clearPending: async () => {
				await deps.quarantine.readPending();
				await deps.quarantine.clearPending();
			},
			persist: deps.persist,
			adopt: (next) => {
				adoptState(next);
				publishWireState();
			},
			now: deps.now,
		});
	} catch (error) {
		logger.warn("update-orchestrator: failed update recovery deferred", {
			error,
		});
		return false;
	} finally {
		failedRecoveryInFlight = false;
	}
}

function acknowledgeTerminalRestPhases(): void {
	const now = deps.now();
	if (state.phase === "settled") dispatch({ type: "SETTLE_ACKNOWLEDGED", now });
	if (state.phase === "synced") dispatch({ type: "SYNC_SETTLED", now });
}

// ─── the scheduler tick ─────────────────────────────────────────────────────

function observeCredentialsSafely(
	runtimeDeps: OrchestratorRuntimeDeps,
	force = false,
): void {
	// Advisory work is detached before recovery/live/automation gates and never joins admission.
	void Promise.resolve()
		.then(() => runtimeDeps.observeCredentials?.(force))
		.catch(() =>
			reportNoticeSafely(() =>
				logger.warn("update-orchestrator: credential observation deferred"),
			),
		);
}

export async function runOrchestratorTick(): Promise<void> {
	if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed()) {
		scheduleNextTick();
		return;
	}
	observeCredentialsSafely(deps);
	(deps.downloadNotices ?? downloadPausedNotices()).hydrate();
	if (pendingPackageSuccess.pending) {
		await replayPendingOsSettlement();
		await maybeSettleOsUnlaunchedWitness();
		await pendingPackageSuccess.retry();
		scheduleNextTick();
		return;
	}
	if (
		osSettlementPersistence.replayPending &&
		(await replayPendingOsSettlement())
	) {
		await maybeSettleOsUnlaunchedWitness();
		scheduleNextTick();
		return;
	}
	if (!(await updateAdmissionReady())) {
		scheduleNextTick();
		return;
	}
	if (pendingPackageSuccess.pending) {
		scheduleNextTick();
		return;
	}
	await maybeRetireConsumedOsReceipt();
	if (await maybeSettleOsUnlaunchedWitness()) {
		scheduleNextTick();
		return;
	}
	if (osSettlementPersistence.pending) {
		scheduleNextTick();
		return;
	}
	acknowledgeTerminalRestPhases();
	if (await kernelRuntime.reconcile()) {
		scheduleNextTick();
		return;
	}
	if (
		manualCheckHold &&
		(manualCheckHold !== "capabilities" ||
			(await readCapabilityRegime()) !== null)
	) {
		manualCheckHold = undefined;
		publishWireState();
	}
	await maybeSettleRecordedOsRollback();
	if (deps.quarantine.failureUnrecorded) await failedVersionsBlocked();
	if (state.phase === "available" || state.phase === "awaiting-idle")
		await ensurePackageProvenance();

	if (state.phase === "idle") {
		await maybeFindSlotSyncCandidate();
		if (getOrchestratorState().phase === "sync-eligible") {
			await maybeStartSlotSync();
			scheduleNextTick();
			return;
		}
		if (await kernelRuntime.install(false)) {
			scheduleNextTick();
			return;
		}
		await runScheduledChecks();
	} else if (state.phase === "available") {
		// Taken before any read, so a check started meanwhile (Check now) wins.
		const ticket = besideOfferTicket();
		const after = await maybeCheckOsWhilePackagesWait(
			await deps.loadSettings(),
			ticket,
		);
		// The image check can take a while; queue only on the current switch,
		// and only if no newer check has spoken for this offer since. An image
		// with its own apt source installs packages only when asked.
		if (
			after &&
			getOrchestratorState().phase === "available" &&
			!imageAptSourceInUse()
		) {
			const { packagesAuto } = await deps.loadSettings();
			if (
				packagesAuto &&
				ticketCurrent(after) &&
				getOrchestratorState().phase === "available"
			)
				dispatch({ type: "AWAIT_IDLE_FOR_INSTALL", now: deps.now() });
		}
	} else if (state.phase === "awaiting-idle") {
		const ticket = besideOfferTicket();
		if (await maybeCheckOsWhilePackagesWait(await deps.loadSettings(), ticket))
			await maybeStartPackageInstall({ bypassIdle: false });
	} else if (state.phase === "downloading" || state.phase === "committing") {
		await lookAtPackageInstall();
		if (getOrchestratorState().phase === "quarantined")
			await failedVersionsBlocked();
	} else if (state.phase === "restarting-services") {
		const settings = await deps.loadSettings();
		const pending = await deps.quarantine.readPending();
		pendingPackageSuccess.assertEffectsAllowed();
		const done = await deps.restartStale(
			(unit, soleUnit) =>
				deps.isIdle(
					settings.schedule,
					unit,
					soleUnit &&
						resumedRestart?.owner === state &&
						pending.some((item) => item.name === "cerastream")
						? resumedRestart.streamEnd
						: undefined,
				),
			() =>
				["downloading", "installing"].includes(
					deps.getPackageInstallWireState().kind,
				),
		);
		pendingPackageSuccess.assertEffectsAllowed();
		if (done) {
			notifyUpdate({
				kind: "installed",
				id: String(state.enteredAt),
				packages: pending.map((item) => item.name),
			});
			await deps.quarantine.clearPending();
			dispatch({ type: "SERVICES_RESTARTED", now: deps.now() });
		}
	} else if (state.phase === "os-available") {
		await maybeStartOsStage(false);
		await maybeCheckPackagesWhileOsWaits();
	} else if (state.phase === "os-staging" && !osStageInProcess) {
		await settleInterruptedOsStage();
	} else if (failedInstallPending()) {
		// Never stranded: the due package check and image check run.
		await runScheduledChecks();
	} else if (state.phase === "failed") {
		if (!(await maybeRecoverFailedUpdate())) {
			await maybeMigrateLegacyOsFailure();
			await maybeReproveUnsafeRecordOnTick();
		}
	} else if (
		state.phase === "os-staged" ||
		state.phase === "os-activation-armed"
	) {
		await reconcileOsActivation();
		if (getOrchestratorState().phase === "sync-eligible")
			await maybeStartSlotSync();
	} else if (state.phase === "os-verifying") {
		await verifyOsBoot();
		if (getOrchestratorState().phase === "sync-eligible")
			await maybeStartSlotSync();
	} else if (state.phase === "sync-eligible") {
		await maybeStartSlotSync();
	} else if (state.phase === "syncing") {
		await pollSlotSync();
	}

	scheduleNextTick();
}

/**
 * Leaving an install that failed: the pending vector goes, unless a failed
 * commit's versions are still to be recorded from it. Only then is there an
 * await before the check's own dispatch. A saved state that could not be read
 * whole is never left this way.
 */
function failedInstallPending(): boolean {
	return recoveryPersistenceValid && packageInstallFailed(state);
}

/**
 * The due scheduled package check, then the due image check, as from `idle`.
 * Also run from a package install that failed, which a check leaves as it
 * would leave `idle`.
 */
async function runScheduledChecks(): Promise<void> {
	// Taken before the reads below: a check started meanwhile (Check now)
	// makes this tick's settings stale, so it must not start an image check.
	const ticket = besideOfferTicket();
	const settings = await deps.loadSettings();
	const capabilities = await readCapabilityRegime();
	if (capabilities === null) return;
	const now = deps.now();
	const osClock = osScheduleClock();
	// The phase as it is now, after the waits above: a manual install may have
	// started meanwhile. Only a package install that failed counts as idle.
	const phase = (): OrchestratorPhase =>
		failedInstallPending() ? "idle" : state.phase;
	let packageCheckRan = false;
	if (
		aptUpdatesEnabled() &&
		shouldAttemptScheduledCheck({
			now,
			phase: phase(),
			clock: state.packageCheck,
			kind: "packages",
			settings,
		})
	) {
		packageCheckRan =
			(await runPackageCheckAfterCellularGate(settings)) === "ran";
	}
	if (
		!packageCheckRan &&
		capabilities.mode === "capable" &&
		capabilities.features.includes("rauc-verity-streaming") &&
		shouldAttemptScheduledCheck({
			now,
			phase: phase(),
			clock: osClock,
			kind: "os",
			settings,
		})
	) {
		await runOsCheckAfterCellularGate(settings, ticket);
	}
}

async function runPackageCheckAfterCellularGate(
	settings: UpdateSettings,
): Promise<"ran" | "deferred"> {
	const phase = state.phase;
	const generation = packageCheckGeneration;
	const onlyMetered = await deps.onlyMeteredCandidateExists();
	if (osSettlementPersistence.pending || !aptUpdatesEnabled())
		return "deferred";
	// Image apt source: that was a wait. A check or an install that began
	// during it (Check now, then Install now) owns the plan: this scheduled
	// check dispatches nothing over it.
	if (
		imageAptSourceInUse() &&
		(state.phase !== phase || generation !== packageCheckGeneration)
	)
		return "deferred";
	const gate = decideCellularGate({
		onlyMeteredCandidateExists: onlyMetered,
		kind: "packages",
		stage: "check",
		allowPackagesOverCellular: settings.allowPackagesOverCellular,
		allowSystemOverCellular: settings.allowSystemOverCellular,
		cellularOverrideId: state.cellularOverrideId,
		candidateId: "",
	});
	if (!gate.allowed) {
		packageCheckDeferral = { reason: "metered_only", at: deps.now() };
		return "deferred";
	}
	// The image check still runs on this tick.
	if (imageSourceClockWaits()) return "deferred";
	// On an image with its own apt source a scheduled package check waits out
	// a live stream, and an ended install that still drains: apt would refuse
	// it as busy, and a check that could not run is not a failed one. That is
	// the retry after an install a stream ended, on this tick and on those
	// after the image check moved the plan on. The one look is taken inside,
	// after the check's own waits. No dispatch, no event, no backoff; the
	// image check that is due runs on this tick.
	return (await runPackageCheckCycle(imageAptSourceInUse()))
		? "deferred"
		: "ran";
}

// The image check's clock, brought forward to an automatic restage's retry.
function osScheduleClock(): OrchestratorState["osCheck"] {
	const retryAt =
		state.osStageRecovery?.mode === "automatic"
			? state.osStageRecovery.nextRetryAt
			: null;
	return retryAt !== null &&
		retryAt !== undefined &&
		state.osCheck.consecutiveFailures === 0
		? {
				...state.osCheck,
				nextAttemptAt: Math.min(
					state.osCheck.nextAttemptAt ?? retryAt,
					retryAt,
				),
			}
		: state.osCheck;
}

// What a scheduled step or Check now was admitted on: any image check or
// package check started since then makes that step stale.
type BesideOfferTicket = { readonly os: number; readonly packages: number };

function besideOfferTicket(): BesideOfferTicket {
	return { os: osCheckGeneration, packages: packageCheckGeneration };
}

function ticketCurrent(ticket: BesideOfferTicket): boolean {
	return (
		ticket.os === osCheckGeneration &&
		ticket.packages === packageCheckGeneration
	);
}

// A package offer that has not launched an install yet.
const PACKAGES_WAITING: readonly OrchestratorPhase[] = [
	"available",
	"awaiting-idle",
];

// Offered packages must not hide a system image: the A/B image carries its own
// packages, so a found image replaces the package offer (reducer, `available`).
// `ticket` is taken before `settings` was read. Returns the ticket that still
// holds after this step (its own image check counted), or null once anything
// else started a check: the caller then must not act on the offer.
async function maybeCheckOsWhilePackagesWait(
	settings: UpdateSettings,
	ticket: BesideOfferTicket,
): Promise<BesideOfferTicket | null> {
	const phase = state.phase;
	if (!PACKAGES_WAITING.includes(phase) || packageInstallStarting)
		return ticketCurrent(ticket) ? ticket : null;
	const capabilities = await readCapabilityRegime();
	if (
		capabilities?.mode !== "capable" ||
		!capabilities.features.includes("rauc-verity-streaming") ||
		getOrchestratorState().phase !== phase ||
		packageInstallStarting ||
		!scheduledCheckDue({
			now: deps.now(),
			clock: osScheduleClock(),
			kind: "os",
			settings,
		})
	)
		return ticketCurrent(ticket) ? ticket : null;
	const attempt = await runOsCheckAfterCellularGate(settings, ticket);
	if (attempt === undefined) return ticketCurrent(ticket) ? ticket : null;
	const after = { os: attempt, packages: ticket.packages };
	return ticketCurrent(after) ? after : null;
}

const OS_CHECK_START_PHASES: readonly OrchestratorPhase[] = [
	"idle",
	"os-available",
	...PACKAGES_WAITING,
];

// Returns the attempt number once the check is admitted. `ticket`, when given,
// is what the caller read `settings` under: a stale one admits nothing.
async function runOsCheckAfterCellularGate(
	settings: UpdateSettings,
	ticket?: BesideOfferTicket,
): Promise<number | undefined> {
	// The phase this check was admitted from; the uplink read below can outlive it.
	const startPhase = state.phase;
	// Only a resting phase starts one; never beside a planned or running install.
	// A package install that failed rests too: a check leaves it.
	if (!OS_CHECK_START_PHASES.includes(startPhase) && !failedInstallPending())
		return undefined;
	if (ticket && !ticketCurrent(ticket)) return undefined;
	const besidePackageOffer = PACKAGES_WAITING.includes(startPhase);
	// This attempt, and the package check whose offer it sits beside: a newer
	// image check or package re-check (even one that lands back in the same
	// phase) supersedes it.
	const attempt = ++osCheckGeneration;
	const packageGeneration = packageCheckGeneration;
	const superseded = () =>
		attempt !== osCheckGeneration ||
		packageGeneration !== packageCheckGeneration;
	// Starting a package install owns the device until its unit is recorded.
	const packagesMovedOn = () =>
		besidePackageOffer &&
		(getOrchestratorState().phase !== startPhase ||
			packageInstallStarting ||
			superseded());
	if (packagesMovedOn()) return attempt;
	const onlyMetered = await deps.onlyMeteredCandidateExists();
	if (osSettlementPersistence.pending) return attempt;
	// From any phase: a check started during the uplink read (Check now) has
	// fresher settings, so this one stands down before it starts.
	if (
		getOrchestratorState().phase !== startPhase ||
		superseded() ||
		packagesMovedOn()
	)
		return attempt;
	const gate = decideCellularGate({
		onlyMeteredCandidateExists: onlyMetered,
		kind: "os",
		stage: "check",
		allowPackagesOverCellular: settings.allowPackagesOverCellular,
		allowSystemOverCellular: settings.allowSystemOverCellular,
		cellularOverrideId: state.cellularOverrideId,
		candidateId: "",
	});
	if (!gate.allowed) return attempt;
	if (failedInstallPending()) {
		try {
			await deps.quarantine.clearPending();
		} catch (error) {
			// Not a condition of reading the manifest: the fault is logged and
			// the image check goes on. That check moves the plan out of the
			// failed state, so this cleanup is not tried again on its account.
			logger.warn(
				"update-orchestrator: clearing a refused install's pending list failed; the image check goes on",
				{ error },
			);
		}
		// That was a wait: a check that started during it stands this one down.
		if (getOrchestratorState().phase !== startPhase || superseded())
			return attempt;
	}
	osCheckFoundSetAside = false;
	startCheck("OS_CHECK_STARTED");
	const result = await deps.checkOsManifest(settings.channel);
	// A package install that started meanwhile owns the device: drop this
	// result, so the image is checked again once the install has settled.
	if (packagesMovedOn()) return attempt;
	osBoardNotOffered = result.boardNotOffered === true;
	osChannelUnpublished = result.channelUnpublished === true;
	osCheckFoundSetAside = result.suppressNotice === true;
	const outcomeNow = deps.now();
	if (result.failed) {
		if (!result.suppressNotice)
			notifyUpdate({
				kind: "refused",
				id: `os-check:${result.reason}`,
				reason: result.reason,
			});
		const consecutiveFailuresAfter = state.osCheck.consecutiveFailures + 1;
		const nextAttemptAt =
			outcomeNow +
			computeNextCheckDelayMs({
				outcome: "failure",
				consecutiveFailuresAfter,
				rateLimited: result.rateLimited,
				kind: "os",
				randomUnit: deps.random(),
			});
		dispatch({
			type: "CHECK_FAILED",
			now: outcomeNow,
			kind: "os",
			rateLimited: result.rateLimited,
			reason: result.reason,
			nextAttemptAt,
		});
		return attempt;
	}
	const nextAttemptAt =
		outcomeNow +
		computeNextCheckDelayMs({
			outcome: "success",
			consecutiveFailuresAfter: 0,
			rateLimited: false,
			kind: "os",
			randomUnit: deps.random(),
		});
	osCandidate = result.available ? result.manifest : undefined;
	if (result.manifest)
		notifyUpdate({
			kind: "updates-available",
			id: osOfferNoticeId(result.manifest.version),
		});
	const previousRecovery = state.osStageRecovery;
	dispatch(
		result.available
			? {
					type: "CHECK_SUCCEEDED_OS",
					now: outcomeNow,
					nextAttemptAt,
					...(osCandidate
						? { candidateKey: osStageCandidateKey(osCandidate) }
						: {}),
				}
			: {
					type: "CHECK_SUCCEEDED_NONE",
					now: outcomeNow,
					kind: "os",
					nextAttemptAt,
				},
	);
	if (previousRecovery && !state.osStageRecovery) {
		clearOsStageNotices(osStageNoticeId(previousRecovery.candidateKey));
		(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
			holdCandidateKey(previousRecovery.candidateKey),
		);
	}
	return attempt;
}

function isActivePhase(phase: OrchestratorState["phase"]): boolean {
	return (
		phase === "downloading" ||
		phase === "committing" ||
		phase === "restarting-services" ||
		phase === "os-staging" ||
		phase === "syncing"
	);
}

function scheduleNextTick(): void {
	if (!started) return;
	if (tickTimer) clearTimeout(tickTimer);
	const delay = isActivePhase(state.phase) ? ACTIVE_TICK_MS : IDLE_TICK_MS;
	tickTimer = setTimeout(() => {
		void runOrchestratorTick().catch((error) => {
			try {
				reportNoticeSafely(() =>
					logger.warn("update-orchestrator: tick failed", { error }),
				);
			} finally {
				scheduleNextTick();
			}
		});
	}, delay);
	tickTimer.unref?.();
}

// ─── boot ───────────────────────────────────────────────────────────────────

export function startUpdateOrchestrator(
	runtimeDeps: OrchestratorRuntimeDeps = defaultOrchestratorRuntimeDeps,
): Promise<void> {
	if (started) return Promise.resolve();
	// First: the automatic check can run even if this start fails.
	startupRequested = true;
	setPackageCheckGate(settleBeforePackagesAction);
	observeCredentialsSafely(runtimeDeps, true);
	return startupFlight.run(async () => {
		await awaitUpdatePhysicalReconciliation();
		await startupCadence.start(
			() => startOrchestratorRuntime(runtimeDeps),
			runtimeDeps.startupRetryClock,
		);
	});
}

/** A refusal settles the boot chain but never authorizes standalone APT cleanup. */
export async function awaitUpdateStartupAdjudication(): Promise<boolean> {
	return (
		(await startupCadence.waitForAdjudication()) && recoveryPersistenceValid
	);
}

async function startOrchestratorRuntime(
	runtimeDeps: OrchestratorRuntimeDeps,
): Promise<void> {
	startupReadiness.setReady(false);
	deps = fencePackageSuccessEffects(runtimeDeps);
	if (isBoardCapabilityDenied("os-updates") || !boardUpdateAdmissionAllowed()) {
		started = true;
		scheduleNextTick();
		return;
	}
	(deps.downloadNotices ?? downloadPausedNotices()).hydrate();
	await ensurePackageProvenance();
	await replayPendingOsSettlement();
	const now = deps.now();
	let persisted: OrchestratorState | null;
	try {
		persisted = await loadOrchestratorState();
		recoveryPersistenceValid = true;
	} catch (error) {
		if (!(error instanceof OrchestratorRecoveryLoadError)) throw error;
		recoveryPersistenceValid = false;
		adoptState(error.terminalState);
		started = true;
		await hydrateOsRollbackNotices(deps.quarantine);
		scheduleNextTick();
		return;
	}
	const baseline = persisted ?? initialOrchestratorState(now);
	const slotFailure = baseline.inactiveSlotFailure;
	// Spend the handoff in the authoritative startup save, before any idle wait.
	const { restartStreamEndedAt, ...withoutHandoff } = baseline;
	pendingPackageSuccess.configure(
		osRecoverySettlementPort(),
		(success) => {
			adoptState(success);
			publishWireState();
		},
		deps.now,
	);
	if (baseline.phase === "committing" || baseline.phase === "downloading") {
		pendingPackageSuccess.trackStartup(baseline);
		reserveRecoveredUpdateExit(async (signal) => {
			if (!(await awaitUpdateStartupAdjudication())) return false;
			if (signal.aborted) return false;
			return persistRecoveredCommitSuccess(
				{ ...osRecoverySettlementPort(), signal },
				(success) => {
					adoptState(success);
					publishWireState();
				},
				deps.now(),
			).catch((error: unknown) => {
				if (signal.aborted) return false;
				throw error;
			});
		});
	}
	if (baseline.phase === "downloading") {
		// Visible to D8 while the probe awaits, so a stream start meanwhile
		// still reaches the commit-stage probe; its abort then wins.
		adoptState(baseline);
		const generation = stateGeneration;
		applyDownloadDecision(
			await adjudicateInterruptedDownload(baseline, resumeDeps()),
			generation,
			false,
		);
	} else if (
		baseline.phase === "syncing" &&
		slotFailure?.syncStartedAt === baseline.enteredAt
	) {
		// The failure verdict reached disk before the corresponding agent write.
		adoptState(
			reduceOrchestrator(withoutHandoff, {
				type: "SYNC_FAILED",
				now: slotFailure.at,
				reason: slotFailure.reason,
				inactiveSlotUnavailable: true,
			}),
		);
	} else {
		adoptState(await resumeOrchestratorState(withoutHandoff, resumeDeps()));
	}
	adoptState(
		normalizeStartupDiscovery(state, deps.now(), imageAptSourceInUse()),
	);
	slotSyncInherited = state.phase === "syncing";
	await kernelRuntime.reconcile();
	if (
		baseline.phase === "committing" &&
		state.phase === "failed" &&
		state.failureReason === "commit_unit_absent_on_resume"
	)
		await saveAuthoritativeStartupState(osRecoverySettlementPort(), persisted);
	await maybeRetireConsumedOsReceipt();
	await maybeSettleOsUnlaunchedWitness();
	osSettlementPersistence.intentCleanup.assertAcknowledged();
	if (state.phase === "os-activation-armed" || state.phase === "os-verifying")
		await reconcileOsActivation();
	if (state.phase === "os-verifying") await verifyOsBoot();
	await maybeSettleRecordedOsRollback();
	if (state.phase === "failed") {
		await maybeMigrateLegacyOsFailure();
		await maybeConfirmOsStageRecovery();
	}
	const recoveredFailure = await maybeRecoverFailedUpdate();
	if (!recoveredFailure && state.phase === "failed")
		adoptState(
			reduceOrchestrator(state, {
				type: "LEGACY_INACTIVE_SLOT_FAILURE",
				now: deps.now(),
			}),
		);
	if (state.phase === "idle" && !recoveredFailure)
		await maybeFindSlotSyncCandidate();
	if (state.phase === "sync-eligible") await maybeStartSlotSync();
	// A plan left behind by a failed commit: its versions were not recorded.
	// One that cannot be read now counts too: the record reads it again.
	if (
		state.phase === "quarantined" &&
		(baseline.phase === "committing" ||
			(packageInstallFailed(state) &&
				(await deps.quarantine.readPending().then(
					(plan) => plan.length > 0,
					() => true,
				))))
	)
		void deps.quarantine.recordPackageFailure(
			"pending",
			String(baseline.enteredAt),
			state.failureReason ?? "apt-exit-nonzero",
		);
	await saveAuthoritativeStartupState(osRecoverySettlementPort(), persisted);
	const { bootAt } = getIdleMemory();
	if (
		state.phase === "restarting-services" &&
		baseline.phase === "restarting-services" &&
		restartStreamEndedAt !== undefined &&
		restartStreamEndedAt <= baseline.enteredAt &&
		baseline.enteredAt <= bootAt &&
		bootAt - baseline.enteredAt < 30 * 60_000
	)
		resumedRestart = { owner: state, streamEnd: restartStreamEndedAt };
	pendingPackageSuccess.acknowledge(state);
	pendingPackageSuccess.trackStartup(undefined);
	started = true;
	startupReadiness.setReady(true);
	publishWireState();
	hydrateOsStageRecoveryNotice(state, await readAutomaticOsInstalls());
	try {
		if (state.recoveredNotice) notifyUpdate(state.recoveredNotice);
	} catch (error: unknown) {
		reportNoticeSafely(() =>
			logger.warn("update-orchestrator: recovered notice deferred", {
				error: error instanceof Error ? error : String(error),
			}),
		);
	}
	await hydrateOsRollbackNotices(deps.quarantine);
	await announceLateOsFallback();
	// Before the package checks that start outside the orchestrator.
	await failedVersionsBlocked();
	scheduleNextTick();
}

/**
 * A version that was confirmed once has no receipt left to judge a fallback by,
 * so RAUC's slot record is the only trace. It did run, so it is not set aside.
 */
async function announceLateOsFallback(): Promise<void> {
	try {
		if ((await deps.loadCapabilities()).mode !== "capable") return;
		const version = (await deps.readRootSlots()).find(
			(slot) => slot.fallenBackFrom,
		)?.version;
		if (
			!version ||
			version === (await deps.readBootedVersion()) ||
			(await deps.quarantine.isOsVersionQuarantined(version))
		)
			return;
		notifyUpdate({ kind: "os-rollback", id: version, version });
	} catch (error: unknown) {
		logger.warn("update-orchestrator: fallback notice deferred", {
			error: error instanceof Error ? error : String(error),
		});
	}
}
