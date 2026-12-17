import { logger } from "../../../helpers/logger.ts";
import { spawnWithTimeout } from "../../../helpers/spawn-policy.ts";
import { updatePinController } from "../update-transport/pin.ts";
import {
	type OsStageOperatorRefusal,
	operatorStageRefusal,
} from "./os-stage-admission-diagnostics.ts";
import {
	acquireOsStageControlLease,
	type OsStageControlLease,
} from "./os-stage-control-lease.ts";
import {
	assertStageDeadline,
	createStageDeadline,
	withinStageDeadline,
} from "./os-stage-deadline.ts";
import {
	diagnosticFailureReason,
	OsStageError,
	readStageDiagnostics,
} from "./os-stage-error.ts";
import {
	recordStageFailure,
	stageFailureContext,
} from "./os-stage-failure-context.ts";
import { osInstallClientsGone } from "./os-stage-install-clients.ts";
import { createOsStageJobOwner } from "./os-stage-job.ts";
import { OS_STAGE_GUARD_UNIT, readOsStageJob } from "./os-stage-job-files.ts";
import { observeRaucStage } from "./os-stage-observation.ts";
import {
	defaultOsOrphanEffects,
	settleOsStageOrphan,
} from "./os-stage-orphan.ts";
import { drainRetainedOsStagePin } from "./os-stage-pin-retention.ts";
import type { RaucStageSnapshot } from "./os-stage-recovery.ts";
import { recoverOwnedOsStageAtStartup } from "./os-stage-startup-recovery.ts";
import { parseOsStageSystemdProperties } from "./os-stage-systemd.ts";
import { killAndRestartRaucForStream } from "./stream-abort.ts";

let admissionReady = false;
let inFlight: Promise<OsStartupSettlement> | undefined;
let liveProducer: () => string | null = () => null;
export function setOsStageLiveProducerProbe(probe: () => string | null): void {
	liveProducer = probe;
}
export function osUpdateAdmissionReady(): boolean {
	return admissionReady;
}
export function ensureOsUpdateAdmissionReady(
	hasUnsettledJob = false,
	overrides: Partial<OsStartupDeps> = {},
): boolean {
	if (hasUnsettledJob) admissionReady = false;
	if (!admissionReady && !inFlight) {
		void reconcileOsStageStartup(overrides).catch((error: unknown) => {
			logger.warn(
				"update-orchestrator: startup writer recovery remains unresolved",
				{
					reason: diagnosticFailureReason(error),
					diagnostics:
						error instanceof OsStageError
							? readStageDiagnostics(error)
							: stageFailureContext(error),
				},
			);
		});
	}
	return admissionReady;
}

export type OsStartupSettlement =
	| { readonly kind: "none" }
	| {
			readonly kind: "reconciled";
			readonly attemptId: string;
			readonly reason: "os_stage_outcome_unknown_after_restart";
	  };
export type OsStartupDeps = {
	readonly acquireControl?: typeof acquireOsStageControlLease;
	readonly readJob: typeof readOsStageJob;
	readonly run: typeof spawnWithTimeout;
	readonly owner: typeof createOsStageJobOwner;
	readonly observe: typeof observeRaucStage;
	readonly cliGone: (url?: string) => Promise<boolean>;
	readonly restart: () => Promise<void>;
	readonly sweep: typeof updatePinController.sweep;
	readonly drain: typeof drainRetainedOsStagePin;
	readonly now: () => number;
	readonly sleep: (ms: number) => Promise<void>;
	readonly liveProducer?: () => string | null;
	readonly controlHeld?: () => boolean;
	readonly orphan?: (
		record: Awaited<ReturnType<typeof readOsStageJob>>,
		control?: OsStageControlLease,
	) => Promise<boolean>;
};

export { osInstallClientsGone } from "./os-stage-install-clients.ts";

const defaults: OsStartupDeps = {
	readJob: readOsStageJob,
	run: spawnWithTimeout,
	owner: createOsStageJobOwner,
	observe: observeRaucStage,
	cliGone: osInstallClientsGone,
	restart: killAndRestartRaucForStream,
	sweep: (cleanup) => updatePinController.sweep(cleanup),
	drain: drainRetainedOsStagePin,
	now: () => performance.now(),
	sleep: (ms) => Bun.sleep(ms),
};

export function reconcileOsStageStartup(
	overrides: Partial<OsStartupDeps> = {},
): Promise<OsStartupSettlement> {
	if (inFlight) return inFlight;
	admissionReady = false;
	const deps = { ...defaults, ...overrides };
	const orphan =
		deps.orphan ??
		((record, control) =>
			settleOsStageOrphan(record, {
				...defaultOsOrphanEffects,
				sweep: deps.sweep,
				...(control ? { control } : {}),
				liveProducer: deps.liveProducer ?? liveProducer,
			}));
	const work = async (): Promise<OsStartupSettlement> => {
		await using control = await (
			deps.acquireControl ?? acquireOsStageControlLease
		)();
		if (!control.held()) throw new OsStageError("rauc_recovery_unproven");
		const record = await deps.readJob();
		if (
			record &&
			!record.launched &&
			(deps.liveProducer ?? liveProducer)() === null
		) {
			if (!(await orphan(record, control)))
				throw new OsStageError("rauc_recovery_unproven");
			admissionReady = true;
			return {
				kind: "reconciled",
				attemptId: record.attemptId,
				reason: "os_stage_outcome_unknown_after_restart",
			};
		}
		const unit = await deps.run(
			["systemctl", "show", OS_STAGE_GUARD_UNIT, "--property=LoadState"],
			{ timeoutMs: 2_000 },
		);
		if (unit.exitCode !== 0)
			throw new OsStageError("rauc_recovery_unproven", { cause: unit });
		const unitProperties = parseOsStageSystemdProperties(unit.stdout);
		if (!unitProperties) throw new OsStageError("rauc_recovery_unproven");
		const liveAttempt = (deps.liveProducer ?? liveProducer)();
		if (liveAttempt !== null) {
			if (record && record.attemptId !== liveAttempt)
				throw new OsStageError("rauc_recovery_unproven", {
					diagnostics: { refusal: "live-producer-conflict" },
				});
			admissionReady = true;
			return { kind: "none" };
		}
		if (!record) {
			if (unitProperties.get("LoadState") !== "not-found")
				throw new OsStageError("rauc_recovery_unproven", {
					diagnostics: { refusal: "foreign-or-unrecorded-guardian" },
				});
			const budget = createStageDeadline({
				deadline: deps.now() + 10_000,
				now: deps.now,
				fence: () => {
					if (!control.held() || (deps.liveProducer ?? liveProducer)() !== null)
						throw new OsStageError("rauc_recovery_unproven");
				},
			});
			const read = <T>(work: () => Promise<T>) =>
				withinStageDeadline(budget, work);
			if (!(await read(() => orphan(null, control))))
				await read(() => deps.sweep(read));
			assertStageDeadline(budget);
			admissionReady = true;
			return { kind: "none" };
		}
		const owner = deps.owner(record);
		if (
			unitProperties.get("LoadState") === "not-found" ||
			!(await owner.held())
		) {
			if (!(await orphan(record, control)))
				throw new OsStageError("rauc_recovery_unproven");
			admissionReady = true;
			return {
				kind: "reconciled",
				attemptId: record.attemptId,
				reason: "os_stage_outcome_unknown_after_restart",
			};
		}
		const producerAfterOwnership = (deps.liveProducer ?? liveProducer)();
		if (producerAfterOwnership !== null) {
			if (producerAfterOwnership !== record.attemptId)
				throw new OsStageError("rauc_recovery_unproven", {
					diagnostics: { refusal: "live-producer-conflict" },
				});
			admissionReady = true;
			return { kind: "none" };
		}
		await recoverOwnedOsStageAtStartup(record, owner, {
			...deps,
			controlHeld: control.held,
		});
		admissionReady = true;
		return {
			kind: "reconciled",
			attemptId: record.attemptId,
			reason: "os_stage_outcome_unknown_after_restart",
		};
	};
	inFlight = work()
		.catch((cause: unknown) => {
			recordStageFailure(cause, "startup-recovery");
			if (cause instanceof OsStageError) throw cause;
			throw new OsStageError("rauc_recovery_unproven", { cause });
		})
		.finally(() => {
			inFlight = undefined;
		});
	return inFlight;
}

export async function isOsStageReady(): Promise<boolean> {
	if (!admissionReady || (await readOsStageJob())) return false;
	const snapshot = await observeRaucStage({
		processes: new Set(),
		resources: new Set(),
	});
	return (
		snapshot?.active === true &&
		snapshot.operation === "idle" &&
		snapshot.resources.length === 0 &&
		snapshot.processes.every((id) => id === snapshot.instance) &&
		snapshot.bootedHealthy &&
		snapshot.bootPrimary === snapshot.bootedSlot &&
		snapshot.bootPrimary !== snapshot.targetSlot &&
		snapshot.targetInactive &&
		!snapshot.activationArmed
	);
}

/** Why stage admission refuses, when that reason is one to show an operator. */
export async function explainOsStageNotReady(
	observe: typeof observeRaucStage = observeRaucStage,
): Promise<OsStageOperatorRefusal | undefined> {
	try {
		if (!admissionReady || (await readOsStageJob())) return undefined;
		return operatorStageRefusal(
			await observe({ processes: new Set(), resources: new Set() }),
		);
	} catch (error) {
		logger.warn("update-orchestrator: OS stage refusal unexplained", {
			error,
		});
		return undefined;
	}
}

/**
 * Whether anything may still be writing an OS slot, without judging the slot
 * layout: `live` while startup settlement is unfinished, a stage job file is
 * there or RAUC is busy; `unreadable` when RAUC does not answer (a stuck
 * install thread looks like this); `quiet` with the snapshot otherwise.
 */
export type OsWriterObservation =
	| { readonly kind: "live" }
	| { readonly kind: "unreadable" }
	| { readonly kind: "quiet"; readonly snapshot: RaucStageSnapshot };

export async function observeOsWriter(
	observe: typeof observeRaucStage = observeRaucStage,
): Promise<OsWriterObservation> {
	try {
		if (!admissionReady || (await readOsStageJob())) return { kind: "live" };
		const snapshot = await observe({
			processes: new Set(),
			resources: new Set(),
		});
		if (!snapshot) return { kind: "unreadable" };
		return snapshot.active &&
			snapshot.operation === "idle" &&
			snapshot.resources.length === 0 &&
			snapshot.processes.every((id) => id === snapshot.instance)
			? { kind: "quiet", snapshot }
			: { kind: "live" };
	} catch (error) {
		logger.warn("update-orchestrator: OS writer state unreadable", { error });
		return { kind: "unreadable" };
	}
}

// Writer quiescence is not evidence that staging succeeded.
export async function proveOsWriterQuiescent(): Promise<boolean> {
	try {
		if (await readOsStageJob()) await reconcileOsStageStartup();
		return await isOsStageReady();
	} catch (error) {
		logger.warn("update-orchestrator: OS writer quiescence unproven", {
			error,
		});
		return false;
	}
}
