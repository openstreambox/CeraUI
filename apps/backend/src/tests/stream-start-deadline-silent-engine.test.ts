/**
 * Field regression: a Start whose launch deadline ran out while the backend was
 * still connecting to the engine (an engine that stopped answering for a while)
 * left the session `reconciling`. Once the engine answered again it was idle,
 * and an idle engine pushes no status on subscribe, so every reconciliation
 * read `unknown`. The state never settled: reboot and SSH start were refused as
 * `stream_liveness_unknown` until an operator pressed Stop.
 *
 * A failed Start that never wrote its Start to the engine left nothing of its
 * own there, so an engine answer that names no session settles it like it does
 * for a replaced engine. A Start that may have been written keeps the old rule.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { currentRuntimeObservationSilence } from "../modules/streaming/engine-runtime-observation.ts";
import * as marker from "../modules/streaming/ota-streaming-marker.ts";
import { noteStartMayBeWritten } from "../modules/streaming/stream-launch-ownership.ts";
import {
	createStreamSessionOrchestrator,
	type StreamLaunchContext,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import type { EngineRuntimeState } from "../modules/streaming/streaming-backend.ts";
import { decideDisruptiveAction } from "../modules/system/disruptive-action-gate.ts";
import { initShutdownProtection } from "../modules/system/shutdown-protection.ts";

let inhibitorHeld = false;
initShutdownProtection(() => {
	inhibitorHeld = true;
	return () => {
		inhibitorHeld = false;
	};
});

function resetOwners() {
	chmodSync(dirname(marker.otaStreamingMarkerPath()), 0o700);
	marker.setCarryingOtaProtection(false);
	marker.clearOtaStreamingMarker();
	rmSync(marker.otaStreamingMarkerPath(), { force: true });
}

beforeEach(resetOwners);
afterEach(resetOwners);

/**
 * `unreachable` stands for an engine that does not answer; `silent` for one
 * that answers, names no session and sends no status; `silent-no-report` for
 * one that answers but reports nothing at all.
 */
type Engine = "unreachable" | "silent" | "silent-no-report";

const ATTEMPT_DEADLINE_MS = 10;

function sessionWithEngine(engine: () => Engine) {
	const timers: Array<{ callback: () => void; delayMs: number }> = [];
	let queries = 0;
	const session = createStreamSessionOrchestrator({
		...streamSessionProductionDeps,
		initialLiveness: marker.encoderOtaStreamLiveness,
		markStreamingForOta: marker.setOtaStreamingMarker,
		unmarkStreamingForOta: marker.clearOtaStreamingMarker,
		confirmStreamingForOta: marker.adoptOtaStreamingMarker,
		awaitsIdleWitness: marker.otaMarkerAwaitsIdleWitness,
		// Never the host's systemctl: the engine unit runs, and the same process
		// has run since before the stream's marker.
		engineStopped: async () => false,
		silenceSettlesUnconfirmed: async () => false,
		createAttemptId: () => "deadline",
		setStreamingStatus: () => undefined,
		getStreamingStatus: () => false,
		seedLifecycleState: () => undefined,
		setLifecycleState: () => undefined,
		queryRuntime: async (): Promise<EngineRuntimeState> => {
			queries++;
			const now = engine();
			if (now === "silent")
				currentRuntimeObservationSilence()("empty_snapshot");
			else if (now === "silent-no-report")
				currentRuntimeObservationSilence()("no_report");
			return "unknown";
		},
		stopRuntime: async () => undefined,
		onStreamStopped: () => undefined,
		onStreamCommitted: undefined,
		onStreamArmed: undefined,
		admitLifecycle: undefined,
		admitUpdate: undefined,
		awaitRecovery: undefined,
		recoveryPending: undefined,
		blockingMutation: undefined,
		pendingGateRemainingMs: () => 0,
		reportRetry: () => undefined,
		reportTerminalFailure: () => undefined,
		retryPolicy: {
			maxAttempts: 5,
			totalBudgetMs: 60_000,
			baseDelayMs: 5,
			maxDelayMs: 10,
			attemptTimeoutMs: ATTEMPT_DEADLINE_MS,
		},
		scheduleLaunchDeadline: (callback, delayMs) => {
			timers.push({ callback, delayMs });
			return timers.length;
		},
		cancelTimeout: () => undefined,
	});
	return {
		session,
		queries: () => queries,
		expireLaunchDeadline: () => {
			const deadline = timers.find(
				(timer) => timer.delayMs === ATTEMPT_DEADLINE_MS,
			);
			expect(deadline).toBeDefined();
			deadline?.callback();
		},
	};
}

/**
 * A launch that hangs until the deadline rolls its transaction back, the way
 * a connect to an engine that stopped answering does. `writeStart` lets it get
 * as far as writing its Start first, noting it through the launch's ownership
 * scope as the engine backend does right before each Start goes out.
 */
function hangingLaunch(writeStart: boolean) {
	return async (context: StreamLaunchContext) => {
		let rolledBack!: () => void;
		const rollback = new Promise<void>((resolve) => {
			rolledBack = resolve;
		});
		context.registerRollback?.({
			kind: "transaction",
			run: async () => rolledBack(),
		});
		if (writeStart) noteStartMayBeWritten();
		await rollback;
	};
}

const refusesReboot = (streamLiveness: "idle" | "streaming" | "unknown") =>
	!decideDisruptiveAction({ streamLiveness, updateBusy: [] }).allowed;

async function failStartWhileEngineHangs(writeStart: boolean) {
	let engine: Engine = "unreachable";
	const queued: Engine[] = [];
	const harness = sessionWithEngine(() => queued.shift() ?? engine);
	const start = harness.session.start({
		origin: "ui",
		launch: hangingLaunch(writeStart),
	});
	await Bun.sleep(0);
	harness.expireLaunchDeadline();
	const result = await start;
	expect(result).toMatchObject({
		result: "failed",
		failure: { code: "start_attempt_deadline" },
	});
	expect(harness.session.snapshot().state).toBe("reconciling");
	expect(harness.session.streamLiveness()).toBe("unknown");
	return {
		...harness,
		answer: (next: Engine) => {
			engine = next;
		},
		/** The next query gets `first`, every later one `then`. */
		answerOnce: (first: Engine, then: Engine) => {
			queued.push(first);
			engine = then;
		},
	};
}

test("a Start that timed out before writing settles idle once the silent engine answers again", async () => {
	const { session, answer, answerOnce } =
		await failStartWhileEngineHangs(false);
	expect(inhibitorHeld).toBe(true);
	// While the engine does not answer, nothing is proved.
	expect(await session.reconcile()).toBe("reconciling");
	expect(refusesReboot(session.streamLiveness())).toBe(true);
	expect(inhibitorHeld).toBe(true);

	// One silent answer is not enough: the engine stops answering again.
	answerOnce("silent", "unreachable");
	expect(await session.reconcile()).toBe("reconciling");
	expect(session.streamLiveness()).toBe("unknown");
	expect(inhibitorHeld).toBe(true);

	answer("silent");
	expect(await session.reconcile()).toBe("idle");
	expect(session.streamLiveness()).toBe("idle");
	expect(refusesReboot(session.streamLiveness())).toBe(false);
	expect(inhibitorHeld).toBe(false);
	expect(
		await session.start({ origin: "ui", launch: async () => undefined }),
	).toMatchObject({ result: "started" });
});

test("a Start that may have been written keeps a silent engine unconfirmed", async () => {
	const { session, answer, queries } = await failStartWhileEngineHangs(true);
	answer("silent");
	const before = queries();
	expect(await session.reconcile()).toBe("reconciling");
	expect(await session.reconcile()).toBe("reconciling");
	expect(queries()).toBeGreaterThan(before);
	expect(session.streamLiveness()).toBe("unknown");
	expect(refusesReboot(session.streamLiveness())).toBe(true);
});

test("an answer that reports nothing does not settle a Start that never wrote", async () => {
	const { session, answer, queries } = await failStartWhileEngineHangs(false);
	answer("silent-no-report");
	const before = queries();
	expect(await session.reconcile()).toBe("reconciling");
	expect(queries()).toBeGreaterThan(before);
	expect(session.streamLiveness()).toBe("unknown");
});
