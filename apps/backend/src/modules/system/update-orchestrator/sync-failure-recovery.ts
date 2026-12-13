import type { SlotSyncProbeState } from "./lock.ts";
import type { RootSlotStatus } from "./slot-status.ts";
import {
	judgeMirrorTarget,
	receiptConfirmsMirror,
	type SlotSyncEvidence,
} from "./slot-sync-gate.ts";

export function isRecordedSyncRefusal(reason: string | null): boolean {
	return reason === "slot-sync refused (exit 75)";
}

/**
 * Failures that say nothing about the mirror itself: the unit finished clean
 * (or was never run in this boot) without this run's receipt, or its target
 * read bad after a clean exit. A run started just before a reboot is the
 * common case: its job and refusal die with the boot, and the next boot finds
 * a clean unit and no receipt. A fresh run decides, so these are retried.
 */
export function isTransientSyncFailure(reason: string | null): boolean {
	return (
		reason === "slot-sync-unit-absent" || reason === "slot-sync-incomplete"
	);
}

const SLOT_SYNC_FIRST_RETRY_MS = 15 * 60_000;
const SLOT_SYNC_RETRY_CAP_MS = 6 * 60 * 60_000;

/** The delay after `consecutive` mirror attempts that did not mirror. */
export function slotSyncRetryDelayMs(consecutive: number): number {
	// Five doublings already exceed the six-hour delay cap.
	return Math.min(
		SLOT_SYNC_FIRST_RETRY_MS * 2 ** Math.min(Math.max(consecutive, 0), 5),
		SLOT_SYNC_RETRY_CAP_MS,
	);
}

export function isRecordedSyncFailure(reason: string | null): boolean {
	return (
		reason === "slot-sync-incomplete" ||
		reason === "slot-sync-unit-absent" ||
		/^slot-sync (?:failed|refused) \(exit [1-9][0-9]{0,2}\)$/.test(reason ?? "")
	);
}

export function isRecordedInactiveSlotFailure(reason: string): boolean {
	return (
		reason === "slot-sync-incomplete" ||
		/^slot-sync failed \(exit [1-9][0-9]{0,2}\)$/.test(reason)
	);
}

export function syncUnitClean(probe: SlotSyncProbeState): boolean {
	switch (probe.kind) {
		case "inactive-clean":
		case "succeeded":
			return true;
		case "absent":
		case "running":
		case "failed":
		case "refused":
			return false;
		default: {
			const unreachable: never = probe;
			return unreachable;
		}
	}
}

export function laterSyncProven(input: {
	readonly evidence: SlotSyncEvidence;
	readonly slots: readonly RootSlotStatus[];
	readonly version: string | undefined;
	readonly failureAt: number;
	readonly now: number;
}): boolean {
	const { evidence, slots } = input;
	const completed = evidence.receiptCompletedAt
		? Date.parse(evidence.receiptCompletedAt)
		: NaN;
	const booted = slots.find((slot) => slot.state === "booted");
	const target = slots.find((slot) => slot.state === "inactive");
	return (
		Number.isFinite(completed) &&
		completed > input.failureAt &&
		completed <= input.now &&
		receiptConfirmsMirror(evidence) &&
		evidence.buildId !== "" &&
		evidence.receiptBuildId === evidence.buildId &&
		input.version !== undefined &&
		input.version !== "" &&
		evidence.receiptImageVersion === input.version &&
		evidence.bootId !== "" &&
		evidence.healthyState?.boot_id === evidence.bootId &&
		(evidence.healthyState.slot === booted?.name ||
			evidence.healthyState.slot === booted?.bootname) &&
		judgeMirrorTarget(slots, evidence.receiptTargetSlot) === "good" &&
		(target?.installedAt === undefined ||
			Date.parse(target.installedAt) < completed) &&
		slots.every((slot) => slot.bootStatus === "good")
	);
}
