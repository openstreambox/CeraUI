/**
 * A failed update must not grey out the button that repairs it.
 *
 * The wire's `can_check_now` decides whether the page offers the manual check,
 * and that check is also what asks for the recovery of a failed package update
 * or backup slot copy. The offer follows the same rule the recovery starts
 * from, and a board without system updates outranks both.
 */
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { setUpdateReleaseReaderForTest } from "../modules/system/board-update-admission.ts";
import {
	checkUpdatesNow,
	getOrchestratorWireState,
	resetOrchestratorRuntimeForTest,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	fakeDeps,
	quarantineDirs,
} from "./helpers/orchestrator-runtime-harness.ts";

const packageAttempt = { bootId: "old-boot", slot: "rootfs.0" };
const recoverable = [
	{ failureReason: "commit_unit_absent_on_resume", packageAttempt },
	{ failureReason: "slot-sync-incomplete" },
	{ failureReason: "slot-sync-unit-absent" },
	{ failureReason: "slot-sync failed (exit 1)" },
	{ failureReason: "slot-sync refused (exit 3)" },
] as const;

const failed = (record: {
	failureReason: string;
	packageAttempt?: typeof packageAttempt;
}) => ({
	...initialOrchestratorState(100),
	phase: "failed" as const,
	...record,
});

afterEach(() => {
	resetOrchestratorRuntimeForTest();
	setUpdateReleaseReaderForTest(null);
	for (const dir of quarantineDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test.each(recoverable)(
	"a failure the check can settle keeps the check on offer: $failureReason",
	(record) => {
		setOrchestratorRuntimeDepsForTest(fakeDeps());
		setOrchestratorStateForTest(failed(record));
		expect(getOrchestratorWireState().can_check_now).toBe(true);
	},
);

test.each([
	// Nothing recorded which update was interrupted, so nothing can be proven.
	{ failureReason: "commit_unit_absent_on_resume" },
	{ failureReason: "dpkg_failed" },
])(
	"a failure the check cannot settle withdraws the offer: $failureReason",
	(record) => {
		setOrchestratorRuntimeDepsForTest(fakeDeps());
		setOrchestratorStateForTest(failed(record));
		expect(getOrchestratorWireState().can_check_now).toBe(false);
	},
);

test.each(recoverable)(
	"a board without system updates gets no offer, whatever failed: $failureReason",
	async (record) => {
		setUpdateReleaseReaderForTest(
			() => 'ID=ceralive\nBOARD=example\nFAMILY=rk3588\nCAPABILITIES=""\n',
		);
		setOrchestratorRuntimeDepsForTest(fakeDeps());
		setOrchestratorStateForTest(failed(record));
		expect(getOrchestratorWireState().can_check_now).toBe(false);
		expect(await checkUpdatesNow()).toEqual({ started: false, reason: "busy" });
	},
);
