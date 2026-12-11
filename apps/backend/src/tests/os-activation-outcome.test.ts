import { afterEach, describe, expect, test } from "bun:test";
import {
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { receipt, setup } from "./helpers/os-agent-runtime-harness.ts";

afterEach(() => {
	resetOrchestratorRuntimeForTest();
	for (const kind of ["os-activated", "os-activation-requested"])
		notificationRemove(`update:${kind}:${receipt.version}`);
});

describe("activation notice outcome evidence", () => {
	for (const booted of ["2026.9.0", receipt.version, undefined]) {
		test(`a seven-day wait never forces activation or claims it, running version ${booted}`, async () => {
			// Given the staged receipt on the same boot, seven days after staging.
			const arms: boolean[] = [];
			setup({
				now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
				readBootedVersion: async () => booted,
				armOs: async (now) => {
					arms.push(now);
				},
			});
			setOrchestratorStateForTest({
				...initialOrchestratorState(0),
				phase: "os-activation-armed",
			});
			// When the actual activation reconciler runs.
			await runOrchestratorTick();
			// Then nothing is armed for an immediate switch and no activation is announced.
			expect(arms).toEqual([]);
			expect(
				notificationExists(`update:os-activated:${receipt.version}`),
			).toBeUndefined();
			expect(
				notificationExists(`update:os-activation-requested:${receipt.version}`),
			).toBeUndefined();
		});
	}
});
