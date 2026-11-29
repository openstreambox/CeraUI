import { afterEach, describe, expect, test } from "bun:test";
import {
	checkUpdatesNow,
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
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
// The previous boot recorded `syncing` at 18:33:05; this boot's backend first
// polled it about a minute and a half later, after the clock step.
const syncStartedAt = Date.parse("2026-11-29T18:33:05Z");
const firstPollAt = Date.parse("2026-11-29T18:34:36Z");

// This boot's healthy record with the previous image's receipt: no mirror is
// proven for the package state now booted, and none is matched as this run's.
const staleReceipt: SlotSyncEvidence = {
	...evidence,
	receiptStateSha256: "c".repeat(64),
	receiptCompletedAt: "2026-11-29T16:51:49Z",
	receiptBuildId: "build-old",
	receiptImageVersion: "2026.11.11223",
};

afterEach(() => {
	resetOrchestratorRuntimeForTest();
});

/**
 * The capable slot-sync harness with every read the failed-state recovery
 * takes stubbed and counted, so no host `rauc` or receipt file is consulted
 * and a thrown read cannot stand in for a negative proof.
 */
function arrange(
	start: OrchestratorState,
	clock: { now: number },
	extra: Parameters<typeof fixture>[0] = {},
) {
	let saved: OrchestratorState | null = null;
	const reads = { slots: 0, version: 0 };
	const h = fixture({
		now: () => clock.now,
		persist: (next) => {
			saved = next;
		},
		readPersistedState: async () => saved,
		readRootSlots: async () => {
			reads.slots++;
			return raucSlots("A");
		},
		readBootedVersion: async () => {
			reads.version++;
			return "2026.11.11252";
		},
		...extra,
	});
	h.deps.persist(start);
	setOrchestratorStateForTest(start);
	h.setProbe("inactive-clean");
	h.setEvidence(staleReceipt);
	return { ...h, reads };
}

const stuck = (enteredAt: number): OrchestratorState => ({
	...initialOrchestratorState(enteredAt),
	phase: "failed",
	failureReason: "slot-sync-unit-absent",
	slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
});

describe("a slot mirror interrupted by a reboot", () => {
	test("fails once, is released, mirrors at the deadline and settles", async () => {
		// Given the previous boot's `syncing` record and a unit that never ran
		// in this boot (inactive, clean, no receipt for this dpkg state).
		const clock = { now: firstPollAt };
		const h = arrange(
			{
				...initialOrchestratorState(syncStartedAt),
				phase: "syncing",
				slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
			},
			clock,
		);
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "slot-sync-unit-absent",
		});

		// The next tick reads the proof (negative, not unreadable) and releases.
		clock.now += 5_000;
		const releasedAt = clock.now;
		await runOrchestratorTick();
		expect(h.reads.slots).toBeGreaterThan(0);
		expect(h.reads.version).toBeGreaterThan(0);
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: releasedAt + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});

		// Nothing starts before the back-off, even with a fresh candidate.
		h.setEvidence(evidence);
		clock.now = releasedAt + 15 * MINUTE - 1;
		await runOrchestratorTick();
		expect(h.commands).toEqual([]);
		expect(getOrchestratorState().phase).toBe("idle");

		// At the deadline exactly one mirror is launched.
		clock.now = releasedAt + 15 * MINUTE;
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("syncing");
		expect(h.commands).toEqual([
			["systemctl", "start", "--no-block", "ceralive-slot-sync.service"],
		]);

		// The unit's own receipt settles it through the poller and clears the count.
		h.setProbe("succeeded");
		h.setEvidence({ ...evidence, receiptStateSha256: statusSha256 });
		clock.now += 3_000;
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "synced",
			failureReason: null,
			slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
		});
		expect(h.commands).toHaveLength(1);
	});

	test("a box stuck on the old binary is released on its first tick", async () => {
		const clock = { now: Date.parse("2026-11-29T21:10:23Z") };
		const h = arrange(stuck(firstPollAt), clock);
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: clock.now + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});
		expect(h.reads.slots).toBeGreaterThan(0);
		expect(h.commands).toEqual([]);
	});

	test("the System check clears it and runs package and image discovery", async () => {
		const clock = { now: Date.parse("2026-11-29T21:07:36Z") };
		const calls = { packages: 0, os: 0 };
		arrange(stuck(firstPollAt), clock, {
			loadCapabilities: async () => ({
				mode: "capable" as const,
				features: [
					"apt-all-packages",
					"slot-sync",
					"rauc-verity-streaming",
				] as ("apt-all-packages" | "slot-sync" | "rauc-verity-streaming")[],
			}),
			isStreamLive: () => false,
			onlyMeteredCandidateExists: async () => false,
			runPackageCheck: async () => {
				calls.packages++;
				return null;
			},
			checkOsManifest: async () => {
				calls.os++;
				return {
					available: false,
					rateLimited: false,
					failed: false,
					reason: "",
				};
			},
		});
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(calls).toEqual({ packages: 1, os: 1 });
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
		});
		expect(getOrchestratorState().osCheck.lastAttemptAt).toBe(clock.now);
	});
});
