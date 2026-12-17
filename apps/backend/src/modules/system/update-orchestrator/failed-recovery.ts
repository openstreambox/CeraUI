import { isDeepStrictEqual } from "node:util";
import type { SlotSyncProbeState } from "./lock.ts";
import { notifyUpdate } from "./notifications.ts";
import type { OsStageControlLease } from "./os-stage-control-lease.ts";
import {
	collectPackageRecovery,
	type PackageCollectionClock,
} from "./package-recovery-collection.ts";
import type { PackageRecoveryEvidence } from "./package-recovery-evidence.ts";
import { acquirePackageRecoveryLocks } from "./package-recovery-lock.ts";
import { toPersisted } from "./persistence.ts";
import { reduceOrchestrator } from "./reducer.ts";
import type { RootSlotStatus } from "./slot-status.ts";
import type { SlotSyncEvidence } from "./slot-sync-gate.ts";
import {
	isRecordedSyncFailure,
	isRecordedSyncRefusal,
	isTransientSyncFailure,
	laterSyncProven,
	slotSyncRetryDelayMs,
	syncUnitClean,
} from "./sync-failure-recovery.ts";
import type { OrchestratorState } from "./types.ts";

export interface FailedRecoveryPort {
	readonly snapshot: () => OrchestratorState;
	readonly current: () => boolean;
	readonly acquireControl: () => Promise<OsStageControlLease>;
	readonly acquireUpdateLock: () => Promise<OsStageControlLease>;
	readonly acquirePackageLocks?: () => Promise<OsStageControlLease>;
	readonly packageCollectionClock?: PackageCollectionClock;
	readonly readPersisted: () => Promise<OrchestratorState | null>;
	readonly readPackageEvidence: (
		locks: OsStageControlLease,
	) => Promise<PackageRecoveryEvidence>;
	readonly clearPending: () => Promise<void>;
	readonly persist: (state: OrchestratorState) => void;
	readonly adopt: (state: OrchestratorState) => void;
	readonly now: () => number;
	readonly inspectSync: () => Promise<SlotSyncProbeState>;
	readonly readSyncEvidence: () => Promise<SlotSyncEvidence>;
	readonly readSlots: () => Promise<readonly RootSlotStatus[]>;
	readonly readVersion: () => Promise<string | undefined>;
}

const PACKAGE_RESUME_FAILURE = "commit_unit_absent_on_resume";

/**
 * A failure `recoverFailedUpdate` can try to settle, read from the record alone.
 * The wire offer uses it too: a recoverable failure must keep the check
 * available, since a manual check is what asks for the recovery.
 */
export function failedUpdateRecoverable(state: OrchestratorState): boolean {
	if (state.phase !== "failed") return false;
	if (
		state.osStageRecovery?.mode === "unsafe" ||
		state.osStageRecovery?.activeAttemptId
	)
		return false;
	return state.failureReason === PACKAGE_RESUME_FAILURE
		? state.packageAttempt !== undefined
		: isRecordedSyncFailure(state.failureReason);
}

export async function recoverFailedUpdate(
	port: FailedRecoveryPort,
): Promise<boolean> {
	const before = port.snapshot();
	if (!failedUpdateRecoverable(before)) return false;
	const packages = before.failureReason === PACKAGE_RESUME_FAILURE;
	const refusal = isRecordedSyncRefusal(before.failureReason);
	const transient = isTransientSyncFailure(before.failureReason);
	let retry = false;
	await using lease = await port.acquireControl();
	await using updateLock = await port.acquireUpdateLock();
	await using packageLocks = packages
		? await (port.acquirePackageLocks ?? acquirePackageRecoveryLocks)()
		: null;
	if (packageLocks && !packageLocks.held()) return false;
	if (packages) {
		if (
			!packageLocks ||
			!(await collectPackageRecovery(port, before, packageLocks))
		)
			return false;
	} else {
		const persisted = await port.readPersisted();
		if (
			!persisted ||
			!isDeepStrictEqual(toPersisted(before), toPersisted(persisted))
		)
			return false;
		if (!syncUnitClean(await port.inspectSync())) return false;
		if (!refusal) {
			const proof = (async () =>
				laterSyncProven({
					evidence: await port.readSyncEvidence(),
					slots: await port.readSlots(),
					version: await port.readVersion(),
					failureAt: before.enteredAt,
					now: port.now(),
				}))();
			// Without a later mirror a transient failure is retried, never kept:
			// an unreadable proof must not hold it either.
			const proven = transient ? await proof.catch(() => false) : await proof;
			if (!proven && !transient) return false;
			retry = !proven;
		}
		if (!syncUnitClean(await port.inspectSync())) return false;
	}
	if (
		!lease.held() ||
		!updateLock.held() ||
		(packageLocks !== null && !packageLocks.held()) ||
		!port.current() ||
		port.snapshot() !== before
	)
		return false;
	if (packages) await port.clearPending();
	if (
		!lease.held() ||
		!updateLock.held() ||
		(packageLocks !== null && !packageLocks.held()) ||
		!port.current() ||
		port.snapshot() !== before
	)
		return false;
	const now = port.now();
	const next = reduceOrchestrator(
		before,
		retry
			? {
					type: "SYNC_FAILURE_RETRY_SCHEDULED",
					now,
					retryAt:
						now +
						slotSyncRetryDelayMs(before.slotSync?.consecutiveRefusals ?? 0),
				}
			: {
					type: packages
						? "COMMIT_RESUME_SETTLED_CONSISTENT"
						: refusal
							? "SYNC_REFUSAL_RELEASED"
							: "SYNC_FAILURE_SUPERSEDED",
					now,
				},
	);
	port.persist(next);
	port.adopt(next);
	if (next.recoveredNotice) notifyUpdate(next.recoveredNotice);
	return true;
}
