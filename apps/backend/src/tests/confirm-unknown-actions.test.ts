/**
 * Reboot and Start SSH under an unknown stream answer.
 *
 * A hung engine never answers, so liveness stays `unknown` and the gate
 * refused both actions for good, although they are the operator's ways out.
 * With `confirmUnknown` the operator goes on past that one answer; a live
 * stream and update work still refuse, and an idle box behaves as before.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { getConfig, setConfigFilePath } from "../modules/config.ts";
import { buildControlContext } from "../modules/remote-control/control-context.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { carryingTracker } from "../modules/system/carrying.ts";
import { decideDisruptiveAction } from "../modules/system/disruptive-action-gate.ts";
import {
	resetSshServiceRunner,
	setSshServiceRunner,
	setSshStatusDepsForTest,
} from "../modules/system/ssh.ts";
import { setStreamReconciliationCompletedForTest } from "../modules/system/stream-reconciliation-latch.ts";
import {
	resetOrchestratorRuntimeForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	rebootProcedure,
	resetPowerCommandRunner,
	setPowerCommandRunner,
	sshStartProcedure,
} from "../rpc/procedures/system.procedure.ts";

const env = { ...process.env };
const password = getConfig().ssh_pass;
const context = buildControlContext();
let dir = "";
let effects: string[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "confirm-unknown-"));
	setConfigFilePath(join(dir, "config.json"));
	process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	// A password is already set, so a start provisions nothing.
	getConfig().ssh_pass = "fixture";
	setStreamReconciliationCompletedForTest(true);
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
	effects = [];
	setPowerCommandRunner((command) => {
		effects.push(command);
	});
	setSshServiceRunner(async (action) => {
		effects.push(`ssh-${action}`);
	});
	setSshStatusDepsForTest({
		systemctlIsActive: async () => ({ stdout: "active\n", stderr: "" }),
		systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
		readShadow: () => "",
		broadcast: () => {},
	});
});

afterEach(() => {
	resetPowerCommandRunner();
	resetSshServiceRunner();
	setSshStatusDepsForTest({});
	resetOrchestratorRuntimeForTest();
	setStreamReconciliationCompletedForTest(true);
	updateStatus(false);
	updateStreamLifecycleState("idle");
	getConfig().ssh_pass = password;
	setConfigFilePath("config.json");
	for (const key of ["NODE_ENV", "MOCK_MODE", "CERALIVE_STREAMING_MARKER"]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	rmSync(dir, { recursive: true, force: true });
});

const actions = {
	reboot: { procedure: rebootProcedure, effect: "reboot" },
	sshStart: { procedure: sshStartProcedure, effect: "ssh-start" },
} as const;

async function run(action: keyof typeof actions, confirmUnknown?: boolean) {
	const { procedure, effect } = actions[action];
	const input = confirmUnknown === undefined ? undefined : { confirmUnknown };
	const result = await call(procedure, input, { context });
	return { ran: effects.includes(effect), error: result.error };
}

/** The engine stopped answering: the lifecycle waits on a runtime query. */
function hungEngine(): void {
	updateStreamLifecycleState("reconciling");
}

for (const action of Object.keys(actions) as (keyof typeof actions)[]) {
	describe(`${action} with confirmUnknown`, () => {
		test("an unknown answer refuses until the operator confirms it", async () => {
			hungEngine();
			// Without the confirmation, uncertainty is still not permission.
			expect(await run(action)).toEqual({
				ran: false,
				error: "stream_liveness_unknown",
			});
			expect(await run(action, false)).toEqual({
				ran: false,
				error: "stream_liveness_unknown",
			});
			// With it, the action runs.
			expect(await run(action, true)).toEqual({ ran: true, error: undefined });
		});

		test("a live stream still refuses", async () => {
			updateStatus(true);
			expect(await run(action, true)).toEqual({
				ran: false,
				error: "streaming",
			});
		});

		test("update work still refuses beside an unknown answer", async () => {
			hungEngine();
			setOrchestratorStateForTest({
				...initialOrchestratorState(1),
				phase: "downloading",
			});
			expect(await run(action, true)).toEqual({
				ran: false,
				error: "update_in_progress",
			});
		});

		test("client traffic still being checked is not the operator's to confirm", async () => {
			hungEngine();
			carryingTracker.session("confirm-unknown-test", null, performance.now());
			try {
				expect(await run(action, true)).toEqual({
					ran: false,
					error: "stream_liveness_unknown",
				});
			} finally {
				carryingTracker.session(
					"confirm-unknown-test",
					false,
					performance.now(),
				);
			}
		});

		test("a confirmed idle box behaves as before", async () => {
			expect(await run(action)).toEqual({ ran: true, error: undefined });
			effects = [];
			expect(await run(action, true)).toEqual({ ran: true, error: undefined });
		});
	});
}

describe("decideDisruptiveAction confirmUnknown", () => {
	const idle = { streamLiveness: "idle", updateBusy: [] } as const;
	test("lets only unknown through", () => {
		const confirm = { confirmUnknown: true };
		expect(
			decideDisruptiveAction({ ...idle, streamLiveness: "unknown" }, confirm),
		).toEqual({ allowed: true });
		expect(
			decideDisruptiveAction({ ...idle, streamLiveness: "streaming" }, confirm),
		).toEqual({ allowed: false, reason: "streaming" });
		expect(
			decideDisruptiveAction(
				{ streamLiveness: "unknown", updateBusy: ["downloading"] },
				confirm,
			),
		).toEqual({ allowed: false, reason: "update_in_progress" });
		expect(decideDisruptiveAction(idle, confirm)).toEqual({ allowed: true });
		expect(
			decideDisruptiveAction({ ...idle, streamLiveness: "unknown" }),
		).toEqual({ allowed: false, reason: "stream_liveness_unknown" });
	});
});
