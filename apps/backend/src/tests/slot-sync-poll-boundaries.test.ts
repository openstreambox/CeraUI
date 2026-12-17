import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySlotSyncProbe } from "../modules/system/update-orchestrator/lock.ts";
import {
	loadOrchestratorState,
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import {
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	deps,
	inactiveClean,
	matching,
	show,
	syncing,
	unitFailed,
} from "./helpers/slot-sync-poll-harness.ts";

let root: string | undefined;

afterEach(async () => {
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	if (root) await rm(root, { recursive: true, force: true });
	root = undefined;
});

describe("B1: the failure verdict is durable before the systemd record is cleared", () => {
	test("startup settles a recorded mirror verdict when the agent write was interrupted", async () => {
		root = await mkdtemp(join(tmpdir(), "ceraui-slot-sync-cut-"));
		const file = join(root, "agent.json");
		setOrchestratorStateFilePathForTest(file);
		syncing();
		saveOrchestratorState(getOrchestratorState());
		const before = readFileSync(file);
		setOrchestratorRuntimeDepsForTest(
			deps({
				persist: saveOrchestratorState,
				inspectSlotSync: async () => classifySlotSyncProbe(unitFailed),
			}).value,
		);
		await runOrchestratorTick();
		// At the cut only the sidecar rename survived.
		writeFileSync(file, before);
		resetOrchestratorRuntimeForTest();
		setOrchestratorStateFilePathForTest(file);
		const restart = deps({
			now: () => 100_000,
			persist: saveOrchestratorState,
			readSlotSyncEvidence: async () => ({
				...matching,
				receiptStateSha256: null,
			}),
			inspectSlotSync: async () => classifySlotSyncProbe(inactiveClean),
		});
		await startUpdateOrchestrator(restart.value);
		await runOrchestratorTick();
		expect(await loadOrchestratorState(file)).toMatchObject({
			phase: "idle",
			failureReason: null,
			inactiveSlotFailure: { reason: "slot-sync failed (exit 1)" },
		});
	});

	test("a backend that dies inside reset-failed restarts with a separate durable slot warning", async () => {
		root = await mkdtemp(join(tmpdir(), "ceraui-slot-sync-b1-"));
		const file = join(root, "agent.json");
		setOrchestratorStateFilePathForTest(file);
		syncing();
		saveOrchestratorState(getOrchestratorState());
		let persistedAtReset: string | undefined;
		const first = deps({
			persist: saveOrchestratorState,
			inspectSlotSync: async () => classifySlotSyncProbe(unitFailed),
			resetSlotSyncFailure: async () => {
				// The process dies here: whatever is on disk is all that survives.
				persistedAtReset = readFileSync(file, "utf8");
				throw new Error("killed inside reset-failed");
			},
		});
		setOrchestratorRuntimeDepsForTest(first.value);
		await runOrchestratorTick();
		expect(persistedAtReset).toBeDefined();
		expect(JSON.parse(persistedAtReset ?? "{}")).toMatchObject({
			phase: "idle",
			failureReason: null,
		});
		expect(
			JSON.parse(readFileSync(`${file}.inactive-slot`, "utf8")),
		).toMatchObject({
			reason: "slot-sync failed (exit 1)",
		});

		// Restart from exactly the crash-time bytes. The cleared record now
		// reads as a clean inactive unit and the receipt was published before
		// the failed mark-good; neither may turn the failure into success.
		writeFileSync(file, persistedAtReset ?? "");
		resetOrchestratorRuntimeForTest();
		setOrchestratorStateFilePathForTest(file);
		const phases: string[] = [];
		const second = deps({
			persist: (next) => {
				phases.push(next.phase);
				saveOrchestratorState(next);
			},
			inspectSlotSync: async () => classifySlotSyncProbe(inactiveClean),
		});
		await startUpdateOrchestrator(second.value);
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(phases).not.toContain("synced");
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			inactiveSlotFailure: { reason: "slot-sync failed (exit 1)" },
		});
		expect(second.cleanup).toEqual([]);
	});

	test("a rejecting reset-failed cannot change the verdict", async () => {
		for (const [text, reason] of [
			[unitFailed, "slot-sync failed (exit 1)"],
			[
				show({
					LoadState: "loaded",
					ActiveState: "failed",
					SubState: "failed",
					ExecMainCode: "1",
					ExecMainStatus: "75",
				}),
				"slot-sync refused (exit 75)",
			],
		] as const) {
			resetOrchestratorRuntimeForTest();
			let resets = 0;
			setOrchestratorRuntimeDepsForTest(
				deps({
					inspectSlotSync: async () => classifySlotSyncProbe(text),
					resetSlotSyncFailure: async () => {
						resets++;
						throw new Error("systemctl reset-failed timed out");
					},
				}).value,
			);
			syncing();
			await runOrchestratorTick();
			const refused = reason === "slot-sync refused (exit 75)";
			expect(getOrchestratorState().phase).toBe("idle");
			expect(getOrchestratorState().failureReason).toBeNull();
			expect(getOrchestratorState().inactiveSlotFailure?.reason).toBe(
				refused ? undefined : reason,
			);
			if (refused)
				expect(getOrchestratorState()).toMatchObject({
					slotSync: { nextAttemptAt: 909_000, consecutiveRefusals: 1 },
				});
			expect(resets).toBe(1);
		}
	});
});
