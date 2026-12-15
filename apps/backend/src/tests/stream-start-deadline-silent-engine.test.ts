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
import { chmodSync, existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import {
	type CerastreamClient,
	type EventParams,
	listSwitchTargetsResultSchema,
	statusEventSchema,
} from "@ceralive/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	currentRuntimeObservationSilence,
	currentRuntimeObservationUncertainty,
} from "../modules/streaming/engine-runtime-observation.ts";
import * as marker from "../modules/streaming/ota-streaming-marker.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import { noteStartMayBeWritten } from "../modules/streaming/stream-launch-ownership.ts";
import {
	createStreamSessionOrchestrator,
	type StreamLaunchContext,
	type StreamSessionOrchestratorDeps,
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
 * one that answers but reports nothing at all; `starting` for one that reports
 * a session another client is starting; `foreign` for one that streams it.
 */
type Engine =
	| "unreachable"
	| "silent"
	| "silent-no-report"
	| "starting"
	| "foreign";

const ATTEMPT_DEADLINE_MS = 10;

function sessionWithEngine(
	engine: () => Engine,
	overrides: Partial<StreamSessionOrchestratorDeps> = {},
) {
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
			else if (now === "starting") currentRuntimeObservationUncertainty()();
			else if (now === "foreign") return "streaming";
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
		...overrides,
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

async function failStartWhileEngineHangs(
	writeStart: boolean,
	overrides: Partial<StreamSessionOrchestratorDeps> = {},
) {
	let engine: Engine = "unreachable";
	const queued: Engine[] = [];
	const harness = sessionWithEngine(() => queued.shift() ?? engine, overrides);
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

/**
 * An operator Stop while the Start still connects to an engine that answers
 * nothing: every Stop times out, then the launch fails without ever having
 * written its Start. `presses` is how often the operator tries.
 */
async function stopStartWhileEngineHangs(
	writeStart: boolean,
	presses = 1,
	overrides: Partial<StreamSessionOrchestratorDeps> = {},
) {
	let engine: Engine = "unreachable";
	let stops = 0;
	const launched = Promise.withResolvers<void>();
	const harness = sessionWithEngine(() => engine, {
		stopRuntime: async () => {
			stops++;
			throw new Error("stop_timeout");
		},
		...overrides,
	});
	const start = harness.session.start({
		origin: "ui",
		launch: async () => {
			if (writeStart) noteStartMayBeWritten();
			await launched.promise;
		},
	});
	await Bun.sleep(0);
	for (let press = 0; press < presses; press++)
		expect(await harness.session.stop("operator")).toMatchObject({
			result: "stop_failed",
			reason: "stop_timeout",
		});
	launched.reject(
		new StreamStartFailure({
			attemptId: "deadline",
			phase: "connect",
			class: "start_timeout",
			retriable: false,
		}),
	);
	expect(await start).toMatchObject({
		result: "cancelled",
		stopCause: "operator",
	});
	expect(harness.session.streamLiveness()).toBe("unknown");
	expect(await harness.session.reconcile()).toBe("reconciling");
	expect(
		await harness.session.start({ origin: "ui", launch: async () => {} }),
	).toMatchObject({ result: "busy" });
	return {
		...harness,
		stops: () => stops,
		answer: (next: Engine) => {
			engine = next;
		},
	};
}

for (const presses of [1, 2])
	test(`a stopped Start that never wrote settles idle after ${presses} timed-out Stop(s) once the same engine answers`, async () => {
		const { session, answer, stops } = await stopStartWhileEngineHangs(
			false,
			presses,
		);
		expect(existsSync(marker.otaStreamingMarkerPath())).toBe(true);
		const sent = stops();

		answer("silent");
		expect(await session.reconcile()).toBe("idle");
		expect(session.streamLiveness()).toBe("idle");
		expect(existsSync(marker.otaStreamingMarkerPath())).toBe(false);
		expect(inhibitorHeld).toBe(false);
		expect(stops()).toBe(sent);
		expect(
			await session.start({ origin: "ui", launch: async () => undefined }),
		).toMatchObject({ result: "started" });
	});

test("a stopped Start that may have been written stays unconfirmed on an empty answer", async () => {
	const { session, answer } = await stopStartWhileEngineHangs(true);
	answer("silent");
	expect(await session.reconcile()).toBe("reconciling");
	expect(session.streamLiveness()).toBe("unknown");
	expect(existsSync(marker.otaStreamingMarkerPath())).toBe(true);
	expect(
		await session.start({ origin: "ui", launch: async () => undefined }),
	).toMatchObject({ result: "busy" });
});

for (const seen of ["starting", "foreign"] as const)
	test(`a session of another client (${seen}) ends what an empty answer may prove`, async () => {
		for (const stopped of [true, false]) {
			resetOwners();
			const { session, answer } = stopped
				? await stopStartWhileEngineHangs(false, 1, {
						canReconcileStreaming: () => false,
					})
				: await failStartWhileEngineHangs(false, {
						canReconcileStreaming: () => false,
					});
			answer(seen);
			expect(await session.reconcile()).toBe("reconciling");
			// Its Start still waits for an answer, so the engine names no session.
			answer("silent");
			expect(await session.reconcile()).toBe("reconciling");
			expect(session.streamLiveness()).toBe("unknown");
			expect(existsSync(marker.otaStreamingMarkerPath())).toBe(true);
			expect(
				await session.start({ origin: "ui", launch: async () => undefined }),
			).toMatchObject({ result: "busy" });
		}
	});

test("a session of another client reported between two reads counts too", async () => {
	const { session, answer } = await stopStartWhileEngineHangs(false);
	session.noteEngineStatus({
		type: "status",
		state: "starting",
		streaming: false,
	} as Parameters<typeof session.noteEngineStatus>[0]);
	answer("silent");
	expect(await session.reconcile()).toBe("reconciling");
	expect(session.streamLiveness()).toBe("unknown");
});

test("the engine monitor settles a stopped Start whose second Stop met its cleanup", async () => {
	let engine: Engine = "unreachable";
	const launched = Promise.withResolvers<void>();
	const cleanup = Promise.withResolvers<void>();
	let stops = 0;
	const { session, queries } = sessionWithEngine(() => engine, {
		stopRuntime: async () => {
			if (++stops > 1) await cleanup.promise;
			throw new Error("stop_timeout");
		},
	});
	const start = session.start({
		origin: "ui",
		launch: () => launched.promise,
	});
	await Bun.sleep(0);
	expect(await session.stop("operator")).toMatchObject({
		result: "stop_failed",
	});
	launched.reject(
		new StreamStartFailure({
			attemptId: "deadline",
			phase: "connect",
			class: "start_timeout",
			retriable: false,
		}),
	);
	// The launch's own cleanup is under way when the operator presses again.
	while (stops < 2) await Bun.sleep(0);
	const second = session.stop("operator");
	await Bun.sleep(0);
	cleanup.resolve();
	expect(await second).toMatchObject({ result: "stop_failed" });
	expect(await start).toMatchObject({ result: "cancelled" });
	expect(session.snapshot().state).toBe("stop_failed");

	engine = "silent";
	const before = queries();
	await session.reconcileLostSession(() => true);
	expect(queries()).toBeGreaterThan(before);
	expect(session.snapshot().state).toBe("idle");
	expect(existsSync(marker.otaStreamingMarkerPath())).toBe(false);
	expect(
		await session.start({ origin: "ui", launch: async () => undefined }),
	).toMatchObject({ result: "started" });
});

for (const seen of [
	"status in time",
	"status during the snapshot request",
	"snapshot naming a session",
	"nothing",
] as const)
	test(`the engine read records another client's session: ${seen}`, async () => {
		let connections = 0;
		let onEvent: (event: EventParams) => void = () => undefined;
		const starting = () =>
			onEvent(
				statusEventSchema.parse({
					type: "status",
					seq: 1,
					state: "starting",
					streaming: false,
				}),
			);
		const backend = new CerastreamBackend({
			connect: async () => {
				const first = ++connections === 1;
				return {
					hello: { schema_version: "0.24.0" },
					close: async () => undefined,
					getCapabilities: async () => ({ features: [] }),
					subscribeEvents: async (
						_params: unknown,
						callback: typeof onEvent,
					) => {
						onEvent = callback;
						if (first && seen === "status in time") starting();
						return { close: () => undefined };
					},
					listSwitchTargets: async () => {
						if (first && seen === "status during the snapshot request")
							starting();
						return listSwitchTargetsResultSchema.parse({
							switch_targets: [],
							...(first && seen === "snapshot naming a session"
								? { session_id: "other" }
								: {}),
						});
					},
				} as unknown as CerastreamClient;
			},
			scheduleTimeout: (callback) => setTimeout(callback, 1),
		});
		let answers = false;
		const { session } = await stopStartWhileEngineHangs(false, 1, {
			queryRuntime: async () =>
				answers ? backend.reconcileRuntimeState() : "unknown",
		});
		answers = true;
		if (seen === "nothing") {
			expect(await session.reconcile()).toBe("idle");
			return;
		}
		expect(await session.reconcile()).toBe("reconciling");
		// Later reads find neither a status nor a session.
		expect(await session.reconcile()).toBe("reconciling");
		expect(connections).toBeGreaterThan(1);
		expect(session.streamLiveness()).toBe("unknown");
		expect(existsSync(marker.otaStreamingMarkerPath())).toBe(true);
	});
