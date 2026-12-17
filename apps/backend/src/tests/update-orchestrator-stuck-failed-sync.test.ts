import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotSyncProbeState } from "../modules/system/update-orchestrator/lock.ts";
import {
	loadOrchestratorState,
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	getOrchestratorState,
	getOrchestratorWireState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	parseBothSlotStatus,
	type RootSlotStatus,
} from "../modules/system/update-orchestrator/slot-status.ts";
import type { SlotSyncEvidence } from "../modules/system/update-orchestrator/slot-sync-gate.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	getPersistentNotifications,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { fakeDeps } from "./helpers/orchestrator-runtime-harness.ts";

const failureAt = Date.parse("2026-10-19T15:00:00Z");
const failed = {
	...initialOrchestratorState(failureAt),
	phase: "failed" as const,
	failureReason: "slot-sync failed (exit 143)",
};
const evidence = {
	healthyState: {
		boot_id: "boot",
		slot: "rootfs.1",
		build_id: "build",
		dpkg_status_sha256: "a".repeat(64),
		recorded_at: "2026-10-19T14:00:00Z",
	},
	bootId: "boot",
	statusSha256: "a".repeat(64),
	buildId: "build",
	receiptStateSha256: "a".repeat(64),
	receiptTarget: "other" as const,
	receiptTargetSlot: "rootfs.0",
	receiptCompletedAt: "2026-10-19T15:13:38Z",
	receiptBuildId: "build",
	receiptImageVersion: "2026.10.69",
};
const slots: readonly RootSlotStatus[] = [
	{
		name: "rootfs.1",
		bootname: "B",
		state: "booted",
		bootStatus: "good",
		version: "2026.10.69",
		lastSyncedAt: null,
	},
	{
		name: "rootfs.0",
		bootname: "A",
		state: "inactive",
		bootStatus: "good",
		version: "2026.10.68",
		lastSyncedAt: null,
	},
];
afterEach(() => {
	resetOrchestratorRuntimeForTest();
	for (const n of getPersistentNotifications(true).show)
		if (n.name.startsWith("update:slot-sync-recovered:"))
			notificationRemove(n.name);
});

function arrange(
	input: {
		readonly receipt?: SlotSyncEvidence;
		readonly slots?: readonly RootSlotStatus[];
		readonly probe?: () => Promise<SlotSyncProbeState>;
	} = {},
) {
	const deps = fakeDeps({
		now: () => Date.parse("2026-10-19T15:20:00Z"),
		readSlotSyncEvidence: async () => input.receipt ?? evidence,
		inspectSlotSync: input.probe ?? (async () => ({ kind: "inactive-clean" })),
		readRootSlots: async () => input.slots ?? slots,
		readBootedVersion: async () => "2026.10.69",
	});
	deps.persist(failed);
	setOrchestratorRuntimeDepsForTest(deps);
	setOrchestratorStateForTest(failed);
}

test("a later matching successful mirror supersedes the recorded interruption", async () => {
	// Given the receipt and good slots from a later successful run.
	arrange();
	// When a tick probes them freshly.
	await runOrchestratorTick();
	// Then the workflow is recovered, not quarantined or resubmitted.
	expect(getOrchestratorState()).toMatchObject({
		phase: "idle",
		failureReason: null,
	});
	expect(
		getPersistentNotifications(true).show.some((n) =>
			n.name.startsWith("update:slot-sync-recovered:"),
		),
	).toBe(true);
});

test("startup holds an incomplete mirror with a clean unit and a bad target", async () => {
	const dir = mkdtempSync(join(tmpdir(), "incomplete-mirror-"));
	setOrchestratorStateFilePathForTest(join(dir, "agent.json"));
	try {
		const incomplete = { ...failed, failureReason: "slot-sync-incomplete" };
		saveOrchestratorState(incomplete);
		let starts = 0;
		const deps = fakeDeps({
			now: () => Date.parse("2026-10-19T15:20:00Z"),
			readPersistedState: loadOrchestratorState,
			persist: saveOrchestratorState,
			readSlotSyncEvidence: async () => ({
				...evidence,
				receiptCompletedAt: "2026-10-19T14:59:59Z",
			}),
			inspectSlotSync: async () => ({ kind: "inactive-clean" }),
			readRootSlots: async () =>
				slots.map((slot) =>
					slot.state === "inactive" ? { ...slot, bootStatus: "bad" } : slot,
				),
			readBootedVersion: async () => "2026.10.69",
			startSlotSync: async () => {
				starts++;
			},
		});
		await startUpdateOrchestrator(deps);
		expect(getOrchestratorWireState()).toMatchObject({
			phase: "idle",
			inactiveSlotUnavailable: true,
		});
		expect((await loadOrchestratorState())?.inactiveSlotFailure).toEqual({
			at: failureAt,
			reason: "slot-sync-incomplete",
		});
		await runOrchestratorTick();
		expect(starts).toBe(0);
	} finally {
		setOrchestratorStateFilePathForTest(null);
		rmSync(dir, { force: true, recursive: true });
	}
});

test("idle publishes slot health until a later mirror proves both slots good", async () => {
	let receipt = { ...evidence, receiptCompletedAt: "2026-10-19T15:00:00Z" };
	let starts = 0;
	const deps = fakeDeps({
		now: () => Date.parse("2026-10-19T15:20:00Z"),
		readSlotSyncEvidence: async () => receipt,
		inspectSlotSync: async () => ({ kind: "inactive-clean" }),
		readRootSlots: async () => slots,
		readBootedVersion: async () => "2026.10.69",
		startSlotSync: async () => {
			starts++;
		},
	});
	setOrchestratorRuntimeDepsForTest(deps);
	setOrchestratorStateForTest({
		...initialOrchestratorState(failureAt),
		inactiveSlotFailure: { at: failureAt, reason: failed.failureReason },
	});
	await runOrchestratorTick();
	expect(getOrchestratorWireState()).toMatchObject({
		phase: "idle",
		inactiveSlotUnavailable: true,
	});
	receipt = evidence;
	await runOrchestratorTick();
	expect(getOrchestratorWireState().inactiveSlotUnavailable).toBeUndefined();
	expect(starts).toBe(0);
});

test("an overwritten mirror cannot clear the inactive-slot warning", async () => {
	const warning = { at: failureAt, reason: failed.failureReason };
	let installedAt = "2026-10-19T15:15:00Z";
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			now: () => Date.parse("2026-10-19T15:20:00Z"),
			readSlotSyncEvidence: async () => evidence,
			inspectSlotSync: async () => ({ kind: "inactive-clean" }),
			readRootSlots: async () =>
				parseBothSlotStatus(
					JSON.stringify({
						slots: slots.map((slot) => ({
							[slot.name]: {
								class: "rootfs",
								state: slot.state,
								bootname: slot.bootname,
								boot_status: slot.bootStatus,
								slot_status:
									slot.state === "inactive"
										? { installed: { timestamp: installedAt } }
										: null,
							},
						})),
					}),
					null,
				),
			readBootedVersion: async () => "2026.10.69",
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(failureAt),
		inactiveSlotFailure: warning,
	});
	await runOrchestratorTick();
	expect(getOrchestratorState().inactiveSlotFailure).toEqual(warning);
	installedAt = "2026-10-19T15:12:00Z";
	await runOrchestratorTick();
	expect(getOrchestratorState().inactiveSlotFailure).toBeUndefined();
});

for (const [name, patch] of [
	[
		"receipt older than failure",
		{ receiptCompletedAt: "2026-10-19T14:59:59Z" },
	],
	["receipt equal to failure", { receiptCompletedAt: "2026-10-19T15:00:00Z" }],
	["receipt for booted slot", { receiptTargetSlot: "rootfs.1" }],
	["different package state", { receiptStateSha256: "b".repeat(64) }],
	["different build", { receiptBuildId: "other" }],
	["different OS version", { receiptImageVersion: "2026.10.68" }],
	["invalid completion time", { receiptCompletedAt: "invalid" }],
	["future completion time", { receiptCompletedAt: "2099-01-01T00:00:00Z" }],
	["missing receipt", { receiptCompletedAt: null }],
	["stale health boot", { bootId: "another-boot" }],
	["unresolved slot identity", { receiptTarget: "unknown" }],
] as const) {
	test(`slot-sync recovery preserves failure with ${name}`, async () => {
		// Given exactly one missing receipt proof.
		arrange({ receipt: { ...evidence, ...patch } });
		// When a tick probes it.
		await runOrchestratorTick();
		// Then the old failure is retained.
		expect(getOrchestratorState()).toEqual(failed);
	});
}
for (const slot of [0, 1]) {
	test(`slot-sync recovery stays failed when slot ${slot} is bad`, async () => {
		// Given one bad slot, even though a receipt exists.
		arrange({
			slots: slots.map((s, i) =>
				i === slot ? { ...s, bootStatus: "bad" } : s,
			),
		});
		// When a tick reads RAUC.
		await runOrchestratorTick();
		// Then both-good proof is absent.
		expect(getOrchestratorState()).toEqual(failed);
	});
}
for (const kind of ["running", "absent", "failed", "refused"] as const) {
	test(`slot-sync recovery stays failed when unit is ${kind}`, async () => {
		// Given a unit with no positive clean completion shape.
		arrange({ probe: async () => ({ kind, exitCode: 143 }) });
		// When a tick reads it.
		await runOrchestratorTick();
		// Then a prior receipt cannot hide the current run.
		expect(getOrchestratorState()).toEqual(failed);
	});
}

test("a mirror starting during the evidence reads vetoes recovery", async () => {
	// Given a clean first probe and a running confirmation probe.
	let reads = 0;
	arrange({
		probe: async () => ({ kind: ++reads === 1 ? "inactive-clean" : "running" }),
	});
	// When the tick observes the changed unit.
	await runOrchestratorTick();
	// Then it keeps the original failure and does not reset the new run.
	expect(getOrchestratorState()).toEqual(failed);
});
