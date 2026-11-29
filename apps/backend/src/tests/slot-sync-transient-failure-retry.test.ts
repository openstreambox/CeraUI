import { afterEach, describe, expect, test } from "bun:test";
import {
	type FailedRecoveryPort,
	recoverFailedUpdate,
} from "../modules/system/update-orchestrator/failed-recovery.ts";
import type { SlotSyncProbeState } from "../modules/system/update-orchestrator/lock.ts";
import { reduceOrchestrator } from "../modules/system/update-orchestrator/reducer.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import type { SlotSyncEvidence } from "../modules/system/update-orchestrator/slot-sync-gate.ts";
import { slotSyncRetryDelayMs } from "../modules/system/update-orchestrator/sync-failure-recovery.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../modules/system/update-orchestrator/types.ts";
import { fakeDeps } from "./helpers/orchestrator-runtime-harness.ts";
import { acquireTestOsStageControl } from "./helpers/os-stage-test-control.ts";

const MINUTE = 60_000;
// The previous boot recorded `syncing` at 18:33:05; this boot's backend
// first saw it about a minute later, after the clock step.
const syncStartedAt = Date.parse("2026-11-29T18:33:05Z");
const firstPollAt = Date.parse("2026-11-29T18:34:36Z");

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

afterEach(() => {
	resetOrchestratorRuntimeForTest();
});

function arrangeRuntime(
	start: OrchestratorState,
	clock: { now: number },
	extra: Parameters<typeof fakeDeps>[0] = {},
) {
	const started: number[] = [];
	const deps = fakeDeps({
		now: () => clock.now,
		inspectSlotSync: async () => ({ kind: "inactive-clean" }),
		readSlotSyncEvidence: async () => staleReceipt,
		startSlotSync: async () => {
			started.push(clock.now);
		},
		...extra,
	});
	deps.persist(start);
	setOrchestratorRuntimeDepsForTest(deps);
	setOrchestratorStateForTest(start);
	return { deps, started };
}

describe("a slot mirror interrupted by a reboot", () => {
	test("fails once, then returns to idle with a scheduled retry", async () => {
		// Given the previous boot's `syncing` record and a unit that never ran
		// in this boot (inactive, clean, no receipt for this dpkg state).
		const clock = { now: firstPollAt };
		arrangeRuntime(
			{
				...initialOrchestratorState(syncStartedAt),
				phase: "syncing",
				slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
			},
			clock,
		);
		// When the first poll concludes, the run is recorded as failed.
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "slot-sync-unit-absent",
		});
		// Then the next tick releases it instead of keeping it forever.
		clock.now += 5_000;
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: clock.now + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});
	});

	test("a box stuck on the old binary recovers on its first tick", async () => {
		// Given the exact persisted state of the stuck box.
		const clock = { now: Date.parse("2026-11-29T21:10:23Z") };
		arrangeRuntime(
			{
				...initialOrchestratorState(firstPollAt),
				phase: "failed",
				failureReason: "slot-sync-unit-absent",
				slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
			},
			clock,
		);
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: clock.now + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});
	});

	test("Check for updates clears it and runs the checks", async () => {
		const clock = { now: Date.parse("2026-11-29T21:07:36Z") };
		let packageChecks = 0;
		arrangeRuntime(
			{
				...initialOrchestratorState(firstPollAt),
				phase: "failed",
				failureReason: "slot-sync-unit-absent",
				slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
			},
			clock,
			{
				runPackageCheck: async () => {
					packageChecks++;
					return null;
				},
			},
		);
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(packageChecks).toBe(1);
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
		});
	});

	test("no mirror starts before the back-off, and success clears the count", async () => {
		const clock = { now: firstPollAt };
		const h = arrangeRuntime(
			{
				...initialOrchestratorState(firstPollAt),
				phase: "failed",
				failureReason: "slot-sync-unit-absent",
			},
			clock,
		);
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("idle");
		const retryAt = getOrchestratorState().slotSync?.nextAttemptAt ?? 0;
		// Not before the back-off.
		clock.now = retryAt - 1;
		await runOrchestratorTick();
		expect(h.started).toEqual([]);
		// The success path itself is the existing one: it resets the counter.
		const succeeded = reduceOrchestrator(
			{
				...getOrchestratorState(),
				phase: "syncing",
			},
			{ type: "SYNC_SUCCEEDED", now: retryAt + 1 },
		);
		expect(succeeded.slotSync).toEqual({
			nextAttemptAt: null,
			consecutiveRefusals: 0,
		});
	});
});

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
