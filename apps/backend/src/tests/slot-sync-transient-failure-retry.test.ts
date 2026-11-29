import { describe, expect, test } from "bun:test";
import {
	type FailedRecoveryPort,
	recoverFailedUpdate,
} from "../modules/system/update-orchestrator/failed-recovery.ts";
import type { SlotSyncProbeState } from "../modules/system/update-orchestrator/lock.ts";
import { reduceOrchestrator } from "../modules/system/update-orchestrator/reducer.ts";
import type { SlotSyncEvidence } from "../modules/system/update-orchestrator/slot-sync-gate.ts";
import { slotSyncRetryDelayMs } from "../modules/system/update-orchestrator/sync-failure-recovery.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../modules/system/update-orchestrator/types.ts";
import { acquireTestOsStageControl } from "./helpers/os-stage-test-control.ts";

const MINUTE = 60_000;
// This boot's healthy record and dpkg state, with the previous image's
// receipt: nothing proves a mirror for the state now booted.
const staleReceipt: SlotSyncEvidence = {
	healthyState: {
		boot_id: "boot-new",
		slot: "B",
		build_id: "build-new",
		dpkg_status_sha256: "a".repeat(64),
		recorded_at: "2026-11-29T18:33:53Z",
	},
	bootId: "boot-new",
	statusSha256: "a".repeat(64),
	buildId: "build-new",
	receiptStateSha256: "c".repeat(64),
	receiptTarget: "other",
	receiptTargetSlot: "rootfs.1",
	receiptCompletedAt: "2026-11-29T16:51:49Z",
	receiptBuildId: "build-old",
	receiptImageVersion: "2026.11.11223",
};

function portFor(
	before: OrchestratorState,
	overrides: Partial<FailedRecoveryPort> = {},
) {
	let snapshot = before;
	const effects: OrchestratorState[] = [];
	const unexpected = async (): Promise<never> => {
		throw new Error("not part of a slot-sync release");
	};
	const port: FailedRecoveryPort = {
		snapshot: () => snapshot,
		current: () => true,
		acquireControl: acquireTestOsStageControl,
		acquireUpdateLock: acquireTestOsStageControl,
		readPersisted: async () => before,
		readPackageEvidence: unexpected,
		clearPending: unexpected,
		persist: (next) => effects.push(next),
		adopt: (next) => {
			snapshot = next;
		},
		now: () => 10_000_000,
		inspectSync: async () => ({ kind: "inactive-clean" }),
		readSyncEvidence: async () => staleReceipt,
		readSlots: async () => [],
		readVersion: async () => "2026.11.11252",
		...overrides,
	};
	return { port, effects, snapshot: () => snapshot };
}

const failedWith = (
	failureReason: string,
	consecutiveRefusals = 0,
): OrchestratorState => ({
	...initialOrchestratorState(1_000),
	phase: "failed",
	failureReason,
	slotSync: { nextAttemptAt: null, consecutiveRefusals },
});

describe("transient slot-sync failure release", () => {
	for (const reason of ["slot-sync-unit-absent", "slot-sync-incomplete"]) {
		test(`${reason} is released to idle without a later receipt`, async () => {
			const h = portFor(failedWith(reason));
			expect(await recoverFailedUpdate(h.port)).toBe(true);
			expect(h.effects).toHaveLength(1);
			expect(h.snapshot()).toMatchObject({
				phase: "idle",
				failureReason: null,
				slotSync: {
					nextAttemptAt: 10_000_000 + 15 * MINUTE,
					consecutiveRefusals: 1,
				},
			});
			expect(h.snapshot().recoveredNotice).toBeUndefined();
		});
	}

	test("an unreadable mirror proof does not hold a transient failure", async () => {
		const h = portFor(failedWith("slot-sync-unit-absent"), {
			readSyncEvidence: async () => {
				throw new Error("receipt unreadable");
			},
		});
		expect(await recoverFailedUpdate(h.port)).toBe(true);
		expect(h.snapshot().phase).toBe("idle");
	});

	test("repeated failures back off to the six-hour cap", async () => {
		expect([0, 1, 2, 3, 4, 5, 6, 50].map(slotSyncRetryDelayMs)).toEqual([
			15 * MINUTE,
			30 * MINUTE,
			60 * MINUTE,
			120 * MINUTE,
			240 * MINUTE,
			360 * MINUTE,
			360 * MINUTE,
			360 * MINUTE,
		]);
		const h = portFor(failedWith("slot-sync-unit-absent", 3));
		expect(await recoverFailedUpdate(h.port)).toBe(true);
		expect(h.snapshot().slotSync).toEqual({
			nextAttemptAt: 10_000_000 + 120 * MINUTE,
			consecutiveRefusals: 4,
		});
	});

	const unclean: readonly SlotSyncProbeState[] = [
		{ kind: "running" },
		{ kind: "failed", exitCode: 1 },
		{ kind: "refused", exitCode: 75 },
		{ kind: "absent" },
	];
	for (const probe of unclean) {
		test(`stays failed while the unit reads ${probe.kind}`, async () => {
			const h = portFor(failedWith("slot-sync-unit-absent"), {
				inspectSync: async () => probe,
			});
			expect(await recoverFailedUpdate(h.port)).toBe(false);
			expect(h.effects).toEqual([]);
		});
	}

	test("a real script failure still needs a later proven mirror", async () => {
		const h = portFor(failedWith("slot-sync failed (exit 1)"));
		expect(await recoverFailedUpdate(h.port)).toBe(false);
		expect(h.effects).toEqual([]);
	});

	test.each([
		"slot-sync failed (exit 1)",
		"slot-sync refused (exit 75)",
		"slot-sync-unit-absent\n",
		"commit_unit_absent_on_resume",
	])("the retry event cannot clear %s", (failureReason) => {
		const state = failedWith(failureReason);
		expect(
			reduceOrchestrator(state, {
				type: "SYNC_FAILURE_RETRY_SCHEDULED",
				now: 2_000,
				retryAt: 3_000,
			}),
		).toBe(state);
	});
});

test("a superseding proven mirror resets the retry count", () => {
	const next = reduceOrchestrator(failedWith("slot-sync-unit-absent", 4), {
		type: "SYNC_FAILURE_SUPERSEDED",
		now: 2_000,
	});
	expect(next).toMatchObject({
		phase: "idle",
		failureReason: null,
		slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
	});
});
