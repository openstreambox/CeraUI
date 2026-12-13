import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { buildControlContext } from "../modules/remote-control/control-context.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { reservePowerAction } from "../modules/system/disruptive-action-reservation.ts";
import {
	admitAndPrepareStreamStart,
	getOrchestratorWireState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorStateForTest,
	startAwaitsRestart,
} from "../modules/system/update-orchestrator/runtime.ts";
import { reconcileStaleUnits } from "../modules/system/update-orchestrator/stale-services.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	rebootProcedure,
	resetPowerCommandRunner,
	setPowerCommandRunner,
} from "../rpc/procedures/system.procedure.ts";
import { receipt, setup } from "./helpers/os-agent-runtime-harness.ts";

let dir = "";
const marker = process.env.CERALIVE_STREAMING_MARKER;
const nodeEnv = process.env.NODE_ENV;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "power-update-"));
	process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
	process.env.NODE_ENV = "production";
	updateStatus(false);
	updateStreamLifecycleState("idle");
	resetOrchestratorRuntimeForTest();
});
afterEach(() => {
	resetPowerCommandRunner();
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
	if (marker === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
	else process.env.CERALIVE_STREAMING_MARKER = marker;
	if (nodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = nodeEnv;
	rmSync(dir, { recursive: true, force: true });
});

test("timed OS arming excludes starts through successful reboot submission", async () => {
	// Given a due activation with its external arm command held at submission.
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	setup({
		now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
		armOs: () => {
			entered.resolve();
			return finished.promise;
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	const tick = runOrchestratorTick();
	await entered.promise;
	// When a start arrives while arming and again after successful submission.
	const during = await admitAndPrepareStreamStart();
	finished.resolve();
	await tick;
	const after = await admitAndPrepareStreamStart();
	// Then both orders refuse; command completion cannot end pending shutdown.
	expect(during).toEqual({
		allowed: false,
		reason: "update_in_progress",
		phase: "committing",
		percent: 0,
		etaSeconds: 0,
	});
	// And once the arm has run, the refusal says a restart ends it, not waiting.
	expect(after).toEqual({
		allowed: false,
		reason: "update_in_progress",
		phase: "os-activation-armed",
		percent: 0,
		etaSeconds: 0,
		restartRequired: true,
	});
});

test("timed OS arming publishes restart-required only after the arm completes", async () => {
	// Given a due activation with its external arm command held at submission.
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	setup({
		now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
		armOs: () => {
			entered.resolve();
			return finished.promise;
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	const tick = runOrchestratorTick();
	await entered.promise;
	// When the wire state is read while arming and after the arm returns.
	const during = getOrchestratorWireState().startAwaitsRestart;
	finished.resolve();
	await tick;
	// Then only the completed arm tells clients that Start waits for a restart.
	expect(during).toBeUndefined();
	expect(startAwaitsRestart()).toBe(true);
	expect(getOrchestratorWireState().startAwaitsRestart).toBe(true);
});

test("timed activation skips the arm once the staged activation already ran", async () => {
	// Given a due activation that RAUC's status shows already ran.
	const armed: number[] = [];
	let reads = 0;
	setup({
		now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
		readStagedActivation: async () => {
			reads++;
			return "consumed";
		},
		armOs: async (now) => {
			armed.push(now);
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	// When the orchestrator ticks twice past the deadline.
	await runOrchestratorTick();
	await runOrchestratorTick();
	// Then no arm is submitted or retried, and Start is not held for a restart.
	expect(armed).toEqual([]);
	expect(reads).toBe(1);
	expect(startAwaitsRestart()).toBe(false);
	expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
});

test("timed activation still arms when the staged slot state cannot be read", async () => {
	// Given a due activation whose RAUC status read fails.
	const armed: number[] = [];
	setup({
		now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
		readStagedActivation: async () => {
			throw new Error("rauc status unavailable");
		},
		armOs: async (now) => {
			armed.push(now);
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	// When the orchestrator ticks past the deadline.
	await runOrchestratorTick();
	// Then the unread state does not suppress the forced activation.
	expect(armed).toHaveLength(1);
	expect(startAwaitsRestart()).toBe(true);
});

test("timed activation rechecks the final clock after asynchronous preparation", async () => {
	// Given a due age snapshot whose clock rolls back before final dispatch.
	let observingActivation = false;
	let ageReads = 0;
	const due = receipt.stagedAt + 7 * 24 * 60 * 60_000;
	const armed: boolean[] = [];
	setup({
		readBootId: async () => {
			observingActivation = true;
			return receipt.bootId;
		},
		now: () => (observingActivation && ageReads++ > 0 ? due - 1 : due),
		armOs: async (now) => {
			armed.push(now);
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	// When the actual timed activation boundary evaluates its final predicates.
	await runOrchestratorTick();
	// Then stale elapsed-time permission does not submit an early reboot.
	expect(armed).toEqual([]);
});

test("timed activation does not arm when a reboot is reserved during the slot read", async () => {
	// Given a due activation whose RAUC status read is held open.
	const armed: boolean[] = [];
	const reading = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<"pending">();
	setup({
		now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
		readStagedActivation: () => {
			reading.resolve();
			return answer.promise;
		},
		armOs: async (now) => {
			armed.push(now);
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	const tick = runOrchestratorTick();
	await reading.promise;
	// When an owner's reboot is accepted before the read returns.
	const reboot = reservePowerAction({ allowed: true }, "reboot");
	answer.resolve("pending");
	await tick;
	// Then the activation does not stack a second reboot on top of it.
	expect(reboot.allowed).toBe(true);
	expect(armed).toEqual([]);
	expect(startAwaitsRestart()).toBe(false);
});

test("timed activation rechecks the deadline after the slot read", async () => {
	// Given a due activation whose clock moves back a day during the read.
	const armed: boolean[] = [];
	const due = receipt.stagedAt + 7 * 24 * 60 * 60_000;
	let now = due;
	setup({
		now: () => now,
		readStagedActivation: async () => {
			now = due - 24 * 60 * 60_000;
			return "pending";
		},
		armOs: async (value) => {
			armed.push(value);
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	// When the orchestrator ticks.
	await runOrchestratorTick();
	// Then the early clock does not submit the activation.
	expect(armed).toEqual([]);
});

test("timed activation holds Start for a restart even if control is lost after the arm", async () => {
	// Given a due activation whose control lease ends as the arm returns.
	let held = true;
	setup({
		now: () => receipt.stagedAt + 7 * 24 * 60 * 60_000,
		acquireOsStageControl: async () => ({
			held: () => held,
			[Symbol.asyncDispose]: async () => {
				held = false;
			},
		}),
		armOs: async () => {
			held = false;
		},
	});
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "os-activation-armed",
	});
	// When the orchestrator ticks past the deadline.
	await runOrchestratorTick();
	// Then the completed arm still tells Start and clients to restart.
	expect(startAwaitsRestart()).toBe(true);
	expect(getOrchestratorWireState().startAwaitsRestart).toBe(true);
	expect(await admitAndPrepareStreamStart()).toMatchObject({
		allowed: false,
		restartRequired: true,
	});
});

test("stale restart refuses a stream queued inside its final idle await", async () => {
	// Given an eligible stale unit and a snapshot idle predicate.
	const restarted: string[] = [];
	// When a stream wins the idle await before restart submission.
	const result = await reconcileStaleUnits({
		units: ["example.service"],
		isIdle: async () => {
			queueMicrotask(() => updateStatus(true));
			return true;
		},
		transactionRunning: () => false,
		restart: async (unit) => {
			restarted.push(unit);
		},
		recommend: () => {},
	});
	// Then the current shared gate withholds the effect.
	expect(restarted).toEqual([]);
	expect(result).toBe(false);
});

test("stale restart holds reciprocal exclusion until the restart completes", async () => {
	// Given a blocking restart whose completion is externally controlled.
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const restart = reconcileStaleUnits({
		units: ["example.service"],
		isIdle: async () => true,
		transactionRunning: () => false,
		restart: () => {
			entered.resolve();
			return finished.promise;
		},
		recommend: () => {},
	});
	await entered.promise;
	// When start is attempted during that effect.
	const result = await admitAndPrepareStreamStart();
	finished.resolve();
	await restart;
	// Then the active lifetime refused start, and positive completion reopens it.
	expect(result).toEqual({
		allowed: false,
		reason: "update_in_progress",
		phase: "committing",
		percent: 0,
		etaSeconds: 0,
	});
	expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
});

test("pending power refuses a subsequent package install", async () => {
	// Given a reconciled runtime and accepted power while no install is running.
	setup({ startPackageInstall: () => ({ started: true }) });
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "available",
	});
	setPowerCommandRunner(() => {});
	await call(rebootProcedure, undefined, { context: buildControlContext() });
	// When the real manual install admission runs during pending shutdown.
	const result = await installUpdatesNow();
	// Then the existing busy reason refuses rather than starting work.
	expect(result).toEqual({ started: false, reason: "busy" });
});
