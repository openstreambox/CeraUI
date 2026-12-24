import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../helpers/logger.ts";
import {
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorStateForTest,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import type { StagedActivation } from "../modules/system/update-orchestrator/slot-status.ts";
import type { SlotSyncEvidence } from "../modules/system/update-orchestrator/slot-sync-gate.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../modules/system/update-orchestrator/types.ts";
import { raucSlots } from "./helpers/slot-sync-rauc.ts";
import {
	evidence,
	fixture,
	statusSha256,
} from "./helpers/slot-sync-runtime-harness.ts";

const MINUTE = 60_000;
const MIRROR = [
	"systemctl",
	"start",
	"--no-block",
	"ceralive-slot-sync.service",
];

let root: string | undefined;

afterEach(async () => {
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	if (root) await rm(root, { recursive: true, force: true });
	root = undefined;
});

const idle = (now: number): OrchestratorState => ({
	...initialOrchestratorState(now),
	slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
});

describe("a RAUC install armed outside the updater", () => {
	// A support-assisted `rauc install` plus arm leaves the orchestrator idle
	// and the other slot installed but not activated. The unit refuses that
	// slot, but a mirror started seconds before the activation reboot dies
	// with the boot before its refusal is read.
	test("starts no mirror while RAUC reports the activation pending", async () => {
		const clock = { now: Date.parse("2026-11-29T18:33:05Z") };
		let activation: StagedActivation = "pending";
		let reads = 0;
		const h = fixture({
			now: () => clock.now,
			readStagedActivation: async () => {
				reads++;
				return activation;
			},
		});
		setOrchestratorStateForTest(idle(clock.now));

		await runOrchestratorTick();
		expect(reads).toBeGreaterThan(0);
		expect(h.commands).toEqual([]);
		expect(getOrchestratorState().phase).toBe("idle");

		// After the activation reboot the old slot is the other one, activated.
		activation = "consumed";
		clock.now += MINUTE;
		await runOrchestratorTick();
		expect(h.commands).toEqual([MIRROR]);
		expect(getOrchestratorState().phase).toBe("syncing");
	});

	test("the start preflight asks again and holds a mirror armed in between", async () => {
		// Eligibility reads consumed; the arm lands before the start preflight.
		const answers: StagedActivation[] = ["consumed", "pending"];
		const h = fixture({
			readStagedActivation: async () => answers.shift() ?? "pending",
		});
		setOrchestratorStateForTest(idle(2_000));
		await runOrchestratorTick();
		expect(answers).toEqual([]);
		expect(h.commands).toEqual([]);
		expect(getOrchestratorState().phase).toBe("idle");
	});

	test("a lasting pending activation is warned once, not every tick", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			const clock = { now: 2_000 };
			let activation: StagedActivation = "pending";
			fixture({
				now: () => clock.now,
				readStagedActivation: async () => activation,
			});
			setOrchestratorStateForTest(idle(clock.now));
			const held = () =>
				warn.mock.calls.filter(([message]) =>
					String(message).includes("waiting for activation"),
				).length;
			for (let tick = 0; tick < 3; tick++) {
				await runOrchestratorTick();
				clock.now += MINUTE;
			}
			expect(held()).toBe(1);

			// Cleared once RAUC no longer reports it; a new pending warns again.
			activation = "consumed";
			await runOrchestratorTick();
			setOrchestratorStateForTest(idle(clock.now));
			activation = "pending";
			await runOrchestratorTick();
			expect(held()).toBe(2);
		} finally {
			warn.mockRestore();
		}
	});

	test.each([
		["a flashed image without install stamps", async () => "unknown" as const],
		[
			"an unreadable RAUC, left to the unit",
			async (): Promise<StagedActivation> => {
				throw new Error("rauc status timed out");
			},
		],
	])("does not hold the mirror back for %s", async (_name, read) => {
		const h = fixture({ readStagedActivation: read });
		setOrchestratorStateForTest(idle(2_000));
		await runOrchestratorTick();
		expect(h.commands).toEqual([MIRROR]);
	});

	test("asks RAUC only when every other gate would start the mirror", async () => {
		let reads = 0;
		const h = fixture({
			readStagedActivation: async () => {
				reads++;
				return "pending";
			},
		});
		// The healthy record predates the current dpkg state.
		h.setEvidence({
			...evidence,
			healthyState: evidence.healthyState && {
				...evidence.healthyState,
				dpkg_status_sha256: "d".repeat(64),
			},
		});
		setOrchestratorStateForTest(idle(2_000));
		await runOrchestratorTick();
		expect(reads).toBe(0);
		expect(h.commands).toEqual([]);
	});
});

// The previous boot recorded `syncing` at 18:33:05 and rebooted 1.8 s later,
// before its poll read the unit's refusal. This boot's backend starts from
// that file and first polls after the clock step.
const syncStartedAt = Date.parse("2026-11-29T18:33:05Z");
const firstPollAt = Date.parse("2026-11-29T18:34:36Z");

// This boot's healthy record with the previous image's receipt: nothing
// matches the package state now booted.
const staleReceipt: SlotSyncEvidence = {
	...evidence,
	receiptStateSha256: "c".repeat(64),
	receiptCompletedAt: "2026-11-29T16:51:49Z",
	receiptBuildId: "build-old",
	receiptImageVersion: "2026.11.11223",
};

describe("a mirror whose verdict died with the previous boot", () => {
	test("is retried on the back-off without a failure", async () => {
		root = await mkdtemp(join(tmpdir(), "ceraui-slot-sync-inherited-"));
		const file = join(root, "agent.json");
		setOrchestratorStateFilePathForTest(file);
		saveOrchestratorState({
			...initialOrchestratorState(syncStartedAt),
			phase: "syncing",
			slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
		});
		const clock = { now: firstPollAt };
		const phases: string[] = [];
		const h = fixture({
			now: () => clock.now,
			// Startup's package provenance would otherwise ask the host's RAUC.
			readPackageAttempt: async () => undefined,
			persist: (next) => {
				phases.push(next.phase);
				saveOrchestratorState(next);
			},
		});
		h.setProbe("inactive-clean");
		h.setEvidence(staleReceipt);

		await startUpdateOrchestrator(h.deps);
		await runOrchestratorTick();

		// No SYNC_FAILED: `failed` is never entered, so no update_failed event.
		expect(phases).not.toContain("failed");
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: firstPollAt + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});
		expect(h.commands).toEqual([]);

		// At the deadline this process starts its own mirror and settles it.
		h.setEvidence(evidence);
		clock.now = firstPollAt + 15 * MINUTE;
		await runOrchestratorTick();
		expect(h.commands).toEqual([MIRROR]);
		h.setProbe("succeeded");
		h.setEvidence({ ...evidence, receiptStateSha256: statusSha256 });
		clock.now += 3_000;
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "synced",
			slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
		});
	});

	// The unit publishes its receipt before its last step, `mark-good other`.
	// Power lost in between leaves a matching receipt and a target RAUC still
	// calls bad: the copy is not at fault and has to be repeated.
	test("is repeated when only its last step was lost", async () => {
		root = await mkdtemp(join(tmpdir(), "ceraui-slot-sync-last-step-"));
		setOrchestratorStateFilePathForTest(join(root, "agent.json"));
		saveOrchestratorState({
			...initialOrchestratorState(syncStartedAt),
			phase: "syncing",
			slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
		});
		const clock = { now: firstPollAt };
		let target = "bad";
		const h = fixture({
			now: () => clock.now,
			readPackageAttempt: async () => undefined,
			readRootSlots: async () => raucSlots("A", target),
		});
		h.setProbe("inactive-clean");
		h.setEvidence({ ...evidence, receiptStateSha256: statusSha256 });

		await startUpdateOrchestrator(h.deps);
		await runOrchestratorTick();
		expect(getOrchestratorState().inactiveSlotFailure ?? null).toBeNull();
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: firstPollAt + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});

		clock.now = firstPollAt + 15 * MINUTE;
		await runOrchestratorTick();
		expect(h.commands).toEqual([MIRROR]);
		target = "good";
		h.setProbe("succeeded");
		clock.now += 3_000;
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("synced");
	});

	test("a mirror this process started still fails when it vanishes", async () => {
		root = await mkdtemp(join(tmpdir(), "ceraui-slot-sync-own-"));
		setOrchestratorStateFilePathForTest(join(root, "agent.json"));
		const clock = { now: syncStartedAt };
		const h = fixture({
			now: () => clock.now,
			readPackageAttempt: async () => undefined,
		});
		// A fresh start finds the mirror due and starts it itself.
		await startUpdateOrchestrator(h.deps);
		expect(h.commands).toEqual([MIRROR]);
		expect(getOrchestratorState().phase).toBe("syncing");

		// The job never ran and left nothing: past the queued-start grace.
		h.setProbe("inactive-clean");
		h.setEvidence(staleReceipt);
		clock.now += 2 * MINUTE;
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "slot-sync-unit-absent",
		});
	});
});
