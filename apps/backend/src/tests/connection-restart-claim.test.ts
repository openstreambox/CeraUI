/*
  The automatic connection restart and the restart claim, through the
  production wiring (`connectionRestartDeps`) and a real session orchestrator.

  Only the caller whose own Stop settled the session may start it again. A
  link restart that shares a profile push's parked Stop, or whose parked Stop
  found the engine already idle, stands down. An operator Stop wins in every
  ordering.
*/

import {
	afterEach,
	beforeEach,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";

import {
	type ConnectionRestartDeps,
	connectionRestartDeps,
	createAutoRestart,
} from "../modules/streaming/connection-restart.ts";
import {
	resetLifecycleInterlock,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import { registerLaunchRollback } from "../modules/streaming/stream-launch-ownership.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import * as runtime from "../modules/streaming/streamloop/session.ts";

const encoding = {
	codec: "h264",
	resolution: "1920x1080",
	framerate: 30,
} as const;

let spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
	spies = [];
});

afterEach(() => {
	for (const spy of spies) spy.mockRestore();
});

function fixture(overrides: Partial<StreamSessionOrchestratorDeps> = {}) {
	let live = false;
	let runtimeStops = 0;
	const origins: string[] = [];
	const calls: string[] = [];
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: (value) => {
			live = value;
		},
		stopRuntime: async () => {
			runtimeStops++;
		},
		queryRuntime: async () => "idle",
		...overrides,
	});
	const start = (
		request: Parameters<typeof session.start>[0],
	): ReturnType<typeof session.start> => {
		origins.push(request.origin);
		return session.start(request);
	};
	// The production wiring reaches the orchestrator's module exports; they lead
	// to this session instead.
	spies.push(
		spyOn(orchestrator, "stopStreamSession").mockImplementation(session.stop),
		spyOn(orchestrator, "stopForProfileRestart").mockImplementation(
			session.stopForProfileRestart,
		),
		spyOn(orchestrator, "startStreamSession").mockImplementation(start),
		spyOn(orchestrator, "getStreamSessionSnapshot").mockImplementation(
			session.snapshot,
		),
	);
	const runtimeStart = spyOn(runtime, "start").mockResolvedValue({
		success: true,
	}) as Mock<typeof runtime.start>;
	spies.push(runtimeStart);
	const launch = async () => {};
	const reconnectFailures: Parameters<ConnectionRestartDeps["reconnect"]>[1][] =
		[];
	return {
		reconnectFailures,
		session,
		calls,
		origins: () => origins,
		runtimeStops: () => runtimeStops,
		/** Launches that read the saved settings (the restart's own Starts). */
		savedLaunches: () => runtimeStart.mock.calls.length,
		/** The stream as the operator started it. */
		startLive: async () => {
			expect((await start({ origin: "ui", launch })).result).toBe("started");
		},
		/** What the profile push does once its Stop settled (set-profile-wiring.ts). */
		profilePush: async () => {
			const restart = session.stopForProfileRestart();
			const stopped = await restart.stopped;
			if (stopped.result !== "stopped" || !restart.current()) return "no_claim";
			return (
				await start({
					origin: "set-profile",
					admissionCurrent: restart.current,
					launch,
				})
			).result;
		},
		suspend: () =>
			session.noteEngineStatus({
				type: "status",
				state: "streaming",
				streaming: true,
				active_encode: {
					...encoding,
					capture: {
						state: "degraded",
						live_inputs: ["camera-a"],
						degraded_inputs: [],
						failover_rate_policy: "retime",
						transition: { kind: "suspend", since_ms: 1 },
					},
				},
			}),
		resume: () =>
			session.noteEngineStatus({
				type: "status",
				state: "streaming",
				streaming: true,
				active_encode: encoding,
			}),
		engineIdle: () =>
			session.noteEngineStatus({
				type: "status",
				state: "idle",
				streaming: false,
			}),
		linkRestart: async (
			options: {
				readonly inputLost?: boolean;
				readonly inputReturned?: boolean;
				readonly launchCurrent?: () => boolean;
			} = {},
		) => {
			const deps: ConnectionRestartDeps = {
				...(await connectionRestartDeps("link-recovery")),
				generation: () => session.snapshot().generation,
				isStreaming: () => live,
				beginRestart: () => () => {},
				announce: (kind) => calls.push(`announce:${kind}`),
				reconnect: (_stillWanted, failure) => {
					calls.push("reconnect");
					reconnectFailures.push(failure);
				},
				announceFailure: (failed) => calls.push(`failed:${failed}`),
				holdRestoration: () => () => calls.push("spend-restoration"),
				log: () => {},
			};
			return createAutoRestart().request(
				session.snapshot().generation,
				deps,
				options,
			);
		},
	};
}

test("a link restart alone settles its own Stop and starts the stream again", async () => {
	const f = fixture();
	await f.startLive();
	const generation = f.session.snapshot().generation;
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	expect(await link.done).toBe("started");
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
	expect(f.session.snapshot()).toEqual({
		state: "streaming",
		generation: generation + 1,
	});
	expect(f.calls).toEqual(["announce:new_address"]);
});

test("a link restart during a modem's registration waits for it and brings the stream back", async () => {
	// The production interlock and wait: the modem lease is process-wide.
	resetLifecycleInterlock();
	const { modemAdmissionWait } = streamSessionProductionDeps;
	if (modemAdmissionWait === undefined)
		throw new Error("expected the production wait");
	const f = fixture({
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		modemAdmissionWait,
	});
	await f.startLive();
	const registration = tryAcquireModemMutation("registering-modem");
	if (!registration.admitted) throw new Error("expected the modem lease");
	try {
		const link = await f.linkRestart();
		expect(link.result).toBe("restarting");
		const early = await Promise.race([
			link.done,
			Bun.sleep(20).then(() => "waiting" as const),
		]);
		registration.lease.release();
		expect({ early, done: await link.done, calls: f.calls }).toEqual({
			early: "waiting",
			done: "started",
			calls: ["announce:new_address"],
		});
		expect(f.reconnectFailures).toEqual([]);
		expect(f.session.snapshot().state).toBe("streaming");
	} finally {
		registration.lease.release();
		resetLifecycleInterlock();
	}
});

test("operator Stop waits for a reconnect Start that can outlive its reply", async () => {
	const dispatched = Promise.withResolvers<void>();
	const acceptStart = Promise.withResolvers<void>();
	let engineStreaming = false;
	const f = fixture({
		stopRuntime: async () => {
			engineStreaming = false;
		},
	});
	const reconnecting = f.session.start({
		origin: "link-recovery",
		launch: async ({ attemptId }) => {
			dispatched.resolve();
			await acceptStart.promise;
			engineStreaming = true;
			throw new StreamStartFailure(
				typedStartFailure(attemptId, "start-rpc", "engine_unavailable"),
				"unknown",
			);
		},
	});
	await dispatched.promise;
	const stopping = f.session.stop("operator");
	const beforeStartSettles = await Promise.race([
		stopping.then(({ result }) => result),
		new Promise<"pending">((resolve) =>
			setTimeout(() => resolve("pending"), 0),
		),
	]);
	acceptStart.resolve();
	const stopped = await stopping;
	const engineAtStopReply = engineStreaming;
	const reconnectResult = await reconnecting;

	expect(beforeStartSettles).toBe("pending");
	expect(stopped).toEqual({ result: "stopped" });
	expect(engineAtStopReply).toBe(false);
	expect(reconnectResult.result).toBe("cancelled");
	expect(f.session.snapshot().state).toBe("idle");
	expect(
		await f.session.start({
			origin: "ui",
			launch: async () => {
				if (engineStreaming) throw new Error("already streaming");
			},
		}),
	).toMatchObject({ result: "started" });
});

test("an unresolved reconnect Start uses the Stop deadline and leaves cleanup to the next press", async () => {
	const launch = Promise.withResolvers<void>();
	const dispatched = Promise.withResolvers<void>();
	const f = fixture({ stopDeadlineMs: 20 });
	const reconnecting = f.session.start({
		origin: "link-recovery",
		launch: () => {
			dispatched.resolve();
			return launch.promise;
		},
	});
	await dispatched.promise;
	const stop = await f.session.stop("operator");
	const restart = f.session.stopForProfileRestart();
	const machineStop = await f.session.stop("reconfigure");
	const livenessDuringLaunch = f.session.streamLiveness();
	launch.resolve();
	expect(await reconnecting).toMatchObject({ result: "cancelled" });
	expect(stop).toEqual({ result: "stop_failed", reason: "stop_timeout" });
	expect(restart).toBe("unconfirmed");
	expect(machineStop).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	expect(livenessDuringLaunch).toBe("unknown");
	expect(f.runtimeStops()).toBe(0);
	expect(f.session.streamLiveness()).toBe("unknown");
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(f.runtimeStops()).toBe(1);
	expect(f.session.streamLiveness()).toBe("idle");
});

test("an idle frame that proves nothing does not let the next press skip the unresolved reconnect Start", async () => {
	const launch = Promise.withResolvers<void>();
	const dispatched = Promise.withResolvers<void>();
	const f = fixture({ stopDeadlineMs: 20, canReconcileIdle: () => false });
	const reconnecting = f.session.start({
		origin: "link-recovery",
		launch: () => {
			dispatched.resolve();
			return launch.promise;
		},
	});
	await dispatched.promise;
	const first = await f.session.stop("operator");
	f.session.noteEngineStatus({
		type: "status",
		state: "idle",
		streaming: false,
	});
	const stateAfterFrame = f.session.snapshot().state;
	const second = await f.session.stop("operator");
	const stopsWhileUnresolved = f.runtimeStops();
	launch.resolve();
	expect(await reconnecting).toMatchObject({ result: "cancelled" });

	expect(first).toEqual({ result: "stop_failed", reason: "stop_timeout" });
	expect(stateAfterFrame).toBe("reconciling");
	expect(second).toEqual({ result: "stop_failed", reason: "stop_timeout" });
	expect(stopsWhileUnresolved).toBe(0);
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(f.runtimeStops()).toBe(1);
	expect(f.session.snapshot().state).toBe("idle");
});

/** A legacy engine: "idle" to a Stop that comes before the session opens. */
function lateAcceptingEngine(
	overrides: Partial<StreamSessionOrchestratorDeps>,
) {
	const dispatched = Promise.withResolvers<void>();
	const acceptStart = Promise.withResolvers<void>();
	let engineStreaming = false;
	let answersFirst = false;
	let stops = 0;
	const f = fixture({
		...overrides,
		stopRuntime: async (...args) => {
			stops++;
			if (answersFirst) engineStreaming = false;
			await overrides.stopRuntime?.(...args);
			if (!answersFirst) engineStreaming = false;
		},
	});
	return {
		f,
		dispatched: dispatched.promise,
		acceptStart: acceptStart.resolve,
		engineStreaming: () => engineStreaming,
		/** The engine answers a Stop at once; only what it leaves locally takes time. */
		answerStopsFirst: () => {
			answersFirst = true;
		},
		stops: () => stops,
		reconnecting: f.session.start({
			origin: "link-recovery",
			launch: async () => {
				registerLaunchRollback({ kind: "legacy-dispatched" });
				dispatched.resolve();
				await acceptStart.promise;
				engineStreaming = true;
			},
		}),
	};
}

test("an operator who joins a profile push's Stop waits for the reconnect Start it cut", async () => {
	const firstStop = Promise.withResolvers<void>();
	const e = lateAcceptingEngine({ stopRuntime: () => firstStop.promise });
	await e.dispatched;
	const push = e.f.session.stopForProfileRestart();
	if (push === undefined || push === "unconfirmed")
		throw new Error("expected a profile restart");
	const stopping = e.f.session.stop("operator");
	firstStop.resolve();
	const beforeStartSettles = await Promise.race([
		stopping.then(({ result }) => result),
		Bun.sleep(10).then(() => "pending"),
	]);
	const stopsWhileUnanswered = e.stops();
	e.acceptStart();

	expect(await stopping).toEqual({ result: "stopped" });
	expect(beforeStartSettles).toBe("pending");
	expect(stopsWhileUnanswered).toBe(0);
	expect(e.engineStreaming()).toBe(false);
	// One Stop after the Start's answer serves both callers.
	expect(e.stops()).toBe(1);
	expect(await e.reconnecting).toMatchObject({ result: "cancelled" });
	await push.stopped;
	expect(push.current()).toBe(false);
	expect(e.f.session.snapshot().state).toBe("idle");
	await e.f.startLive();
});

test("an operator who joins a profile push's Stop gets one Stop deadline from the press", async () => {
	const firstStop = Promise.withResolvers<void>();
	const e = lateAcceptingEngine({
		stopDeadlineMs: 60,
		stopRuntime: () => firstStop.promise,
	});
	await e.dispatched;
	const push = e.f.session.stopForProfileRestart();
	if (push === undefined || push === "unconfirmed")
		throw new Error("expected a profile restart");
	const pressedAt = performance.now();
	const stopping = e.f.session.stop("operator");
	await Bun.sleep(40);
	firstStop.resolve();
	const stopped = await stopping;
	const waitedMs = performance.now() - pressedAt;
	const stopsWhileUnresolved = e.stops();
	e.acceptStart();
	await e.reconnecting;

	expect(stopped).toEqual({ result: "stop_failed", reason: "stop_timeout" });
	expect(waitedMs).toBeLessThan(95);
	expect(stopsWhileUnresolved).toBe(0);
	expect(push.current()).toBe(false);
	expect(await e.f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(e.engineStreaming()).toBe(false);
	expect(e.f.session.snapshot().state).toBe("idle");
});

test("an operator who joins as the reconnect Start settles leaves one owner of its cleanup", async () => {
	const firstStop = Promise.withResolvers<void>();
	const e = lateAcceptingEngine({ stopRuntime: () => firstStop.promise });
	await e.dispatched;
	const pushed = e.f.session.stop("reconfigure");
	const stopping = e.f.session.stop("operator");
	e.acceptStart();
	await Bun.sleep(5);
	firstStop.resolve();

	expect(await stopping).toEqual({ result: "stopped" });
	expect(await pushed).toEqual({ result: "stopped" });
	expect(e.engineStreaming()).toBe(false);
	expect(await e.reconnecting).toMatchObject({ result: "cancelled" });
	expect(e.f.session.snapshot().state).toBe("idle");
	await e.f.startLive();
});

test("an operator Stop waits for a reconnect Start that already failed on its deadline", async () => {
	let expire: (() => void) | undefined;
	let failCleanup = true;
	const e = lateAcceptingEngine({
		scheduleLaunchDeadline: (callback) => {
			expire ??= callback;
			return 0;
		},
		cancelLaunchDeadline: () => {},
		stopRuntime: async () => {
			if (failCleanup) throw new Error("connect failed");
		},
	});
	await e.dispatched;
	expire?.();
	expect(await e.reconnecting).toMatchObject({ result: "failed" });
	const afterFailure = e.f.session.snapshot().state;
	failCleanup = false;
	const stopping = e.f.session.stop("operator");
	const beforeStartSettles = await Promise.race([
		stopping.then(({ result }) => result),
		Bun.sleep(10).then(() => "pending"),
	]);
	e.acceptStart();

	expect(afterFailure).toBe("reconciling");
	expect(await stopping).toEqual({ result: "stopped" });
	expect(beforeStartSettles).toBe("pending");
	expect(e.engineStreaming()).toBe(false);
	expect(e.f.session.snapshot().state).toBe("idle");
	await e.f.startLive();
});

test("an operator who joins another Stop after the reconnect Start failed waits for it too", async () => {
	let expire: (() => void) | undefined;
	let failCleanup = true;
	const secondStop = Promise.withResolvers<void>();
	const e = lateAcceptingEngine({
		scheduleLaunchDeadline: (callback) => {
			expire ??= callback;
			return 0;
		},
		cancelLaunchDeadline: () => {},
		stopRuntime: async () => {
			if (failCleanup) throw new Error("connect failed");
			await secondStop.promise;
		},
	});
	await e.dispatched;
	expire?.();
	expect(await e.reconnecting).toMatchObject({ result: "failed" });
	expect(e.f.session.snapshot().state).toBe("reconciling");
	failCleanup = false;
	const pushed = e.f.session.stop("reconfigure");
	const stopping = e.f.session.stop("operator");
	secondStop.resolve();
	const beforeStartSettles = await Promise.race([
		stopping.then(({ result }) => result),
		Bun.sleep(10).then(() => "pending"),
	]);
	e.acceptStart();

	expect(await stopping).toEqual({ result: "stopped" });
	expect(await pushed).toEqual({ result: "stopped" });
	expect(beforeStartSettles).toBe("pending");
	expect(e.engineStreaming()).toBe(false);
	expect(e.f.session.snapshot().state).toBe("idle");
	await e.f.startLive();
});

/** A reconnect Start that failed on its launch deadline, its request still open. */
async function failedReconnect(stopRuntime: () => Promise<void>) {
	let expire: (() => void) | undefined;
	let failCleanup = true;
	const e = lateAcceptingEngine({
		scheduleLaunchDeadline: (callback) => {
			expire ??= callback;
			return 0;
		},
		cancelLaunchDeadline: () => {},
		stopRuntime: async () => {
			if (failCleanup) throw new Error("connect failed");
			await stopRuntime();
		},
	});
	await e.dispatched;
	expire?.();
	expect(await e.reconnecting).toMatchObject({ result: "failed" });
	expect(e.f.session.snapshot().state).toBe("reconciling");
	failCleanup = false;
	return e;
}

for (const joins of ["before", "after"] as const)
	test(`an operator who joins ${joins} the failed reconnect Start opens its session stops that session`, async () => {
		const answered = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const e = await failedReconnect(async () => {
			// The engine's "idle" is already read; only the local close is left.
			answered.resolve();
			await closed.promise;
		});
		e.answerStopsFirst();
		const stopsBefore = e.stops();
		const pushed = e.f.session.stop("reconfigure");
		const early = joins === "before" ? e.f.session.stop("operator") : undefined;
		await Bun.sleep(5);
		expect(e.stops()).toBe(stopsBefore);
		e.acceptStart();
		await answered.promise;
		const stopping = early ?? e.f.session.stop("operator");
		closed.resolve();

		expect(await stopping).toEqual({ result: "stopped" });
		expect(await pushed).toEqual({ result: "stopped" });
		expect(e.engineStreaming()).toBe(false);
		expect(e.stops()).toBe(stopsBefore + 1);
		expect(e.f.session.snapshot().state).toBe("idle");
		await e.f.startLive();
	});

test("a push's Stop after a failed reconnect Start waits for its session and ends it", async () => {
	const e = await failedReconnect(async () => {});
	e.answerStopsFirst();
	const stopsBefore = e.stops();
	const pushed = e.f.session.stop("reconfigure");
	await Bun.sleep(5);
	expect(e.stops()).toBe(stopsBefore);
	expect(e.f.session.snapshot().state).not.toBe("idle");
	e.acceptStart();

	expect(await pushed).toEqual({ result: "stopped" });
	expect(e.stops()).toBe(stopsBefore + 1);
	expect(e.engineStreaming()).toBe(false);
	expect(e.f.session.snapshot().state).toBe("idle");
	expect(await e.f.session.stop("operator")).toEqual({ result: "stopped" });
});

test("an operator who joins a push's Stop shares one Stop that starts with nothing learned", async () => {
	const firstStop = Promise.withResolvers<void>();
	const seen: { legacy: boolean; swept: boolean }[] = [];
	const e = lateAcceptingEngine({
		stopRuntime: async (_generation, _confirmUnknown, request) => {
			const facts = request?.facts;
			if (facts === undefined) throw new Error("expected Stop facts");
			seen.push({
				legacy: facts.legacy !== undefined,
				swept: facts.swept === true,
			});
			facts.legacy = { instance: "engine-1" };
			facts.swept = true;
			await firstStop.promise;
		},
	});
	await e.dispatched;
	const pushed = e.f.session.stop("reconfigure");
	const stopping = e.f.session.stop("operator");
	firstStop.resolve();
	e.acceptStart();
	expect(await stopping).toEqual({ result: "stopped" });
	await pushed;
	expect(seen).toEqual([{ legacy: false, swept: false }]);
});

test("a joined Stop that ran out on the reconnect Start leaves the next press a Stop of its own", async () => {
	const firstStop = Promise.withResolvers<void>();
	const observed: boolean[] = [];
	const e = lateAcceptingEngine({
		stopDeadlineMs: 60,
		stopRuntime: async (_generation, _confirmUnknown, request) => {
			observed.push(request?.observeOnly === true);
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: "engine-1" };
			await firstStop.promise;
		},
	});
	await e.dispatched;
	const push = e.f.session.stopForProfileRestart();
	if (push === undefined || push === "unconfirmed")
		throw new Error("expected a profile restart");
	const stopping = e.f.session.stop("operator");
	firstStop.resolve();
	expect(await stopping).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	e.acceptStart();
	await e.reconnecting;
	await push.stopped;
	expect(e.engineStreaming()).toBe(true);

	expect(await e.f.session.stop("operator")).toEqual({ result: "stopped" });
	// The Stop that ran out was never sent; this one is no mere check.
	expect(observed).toEqual([false]);
	expect(e.engineStreaming()).toBe(false);
	expect(e.f.session.snapshot().state).toBe("idle");
	await e.f.startLive();
});

test("an operator Stop on an authority peer does not wait for the reconnect Start it names", async () => {
	const launch = Promise.withResolvers<void>();
	const dispatched = Promise.withResolvers<void>();
	const stopSent = Promise.withResolvers<"sent">();
	const f = fixture({
		streamAuthority: () => true,
		stopRuntime: async () => {
			stopSent.resolve("sent");
		},
	});
	const reconnecting = f.session.start({
		origin: "link-recovery",
		launch: () => {
			dispatched.resolve();
			return launch.promise;
		},
	});
	await dispatched.promise;
	const stopping = f.session.stop("operator");
	const beforeStartSettles = await Promise.race([
		stopSent.promise,
		Bun.sleep(30).then(() => "waiting" as const),
	]);
	launch.resolve();
	await Promise.all([stopping, reconnecting]);
	expect(beforeStartSettles).toBe("sent");
	expect(f.session.snapshot().state).toBe("idle");
});

test("a link restart that shares a profile push's parked Stop stands down; the push starts the stream", async () => {
	const f = fixture();
	await f.startLive();
	f.suspend();
	const push = f.profilePush();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	f.resume();
	expect(await push).toBe("started");
	expect(await link.done).toBe("stood_down");
	expect(f.origins()).toEqual(["ui", "set-profile"]);
	expect(f.runtimeStops()).toBe(1);
	expect(f.session.snapshot().state).toBe("streaming");
	// Nothing to announce, no window to open, and the marker stays.
	expect(f.calls).toEqual([]);
});

test("input loss joining parked profile Stop preserves profile grant", async () => {
	// A modem hold keeps the profile push's Start in admission after the shared
	// Stop settled, so the input-loss restart ends first.
	let held = false;
	const releases = new Set<() => void>();
	const f = fixture({
		modemAdmissionWait: {
			held: () => held,
			onRelease: (listener) => {
				releases.add(listener);
				return () => releases.delete(listener);
			},
			beginWait: () => () => {},
			budgetMs: 60_000,
		},
	});
	await f.startLive();
	f.suspend();
	const push = f.profilePush();
	const link = await f.linkRestart({ inputLost: true });
	expect(link.result).toBe("restarting");
	held = true;
	f.resume();
	expect(await link.done).toBe("waiting_for_input");
	held = false;
	for (const release of releases) release();
	expect(await push).toBe("started");
	expect(f.origins()).toEqual(["ui", "set-profile"]);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("a link restart that shares a profile push's Stop after a failed config change does not start", async () => {
	const change = Promise.withResolvers<{
		phase: "rollback_failed";
		reason: "teardown_timeout";
	}>();
	const retired: number[] = [];
	const f = fixture({
		ownedSessionRemains: () => false,
		retireRuntime: async (generation) => {
			retired.push(generation);
		},
		changeRuntimeConfig: () => change.promise,
	});
	await f.startLive();
	const generation = f.session.snapshot().generation;
	const changing = f.session.changeConfig({ framerate: 60 });
	expect(f.session.snapshot().state).toBe("reconfiguring");
	const push = f.profilePush();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	change.resolve({ phase: "rollback_failed", reason: "teardown_timeout" });
	expect(await changing).toMatchObject({ result: "rollback_failed" });
	// The failed change left the engine idle: the shared Stop settled nothing.
	expect(await push).toBe("no_claim");
	expect(await link.done).toBe("stood_down");
	expect(retired).toEqual([generation]);
	expect(f.runtimeStops()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.calls).toEqual([]);
});

test("a link restart whose parked Stop finds the engine already idle does not start", async () => {
	const retired: number[] = [];
	const f = fixture({
		retireRuntime: async (generation) => {
			retired.push(generation);
		},
	});
	await f.startLive();
	const generation = f.session.snapshot().generation;
	f.suspend();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	f.engineIdle();
	expect(await link.done).toBe("stood_down");
	expect(retired).toEqual([generation]);
	expect(f.runtimeStops()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.calls).toEqual([]);
});

test("a link restart whose parked Stop is released by an engine loss stands down and leaves the marker to restoration", async () => {
	const retired: number[] = [];
	const f = fixture({
		retireRuntime: async (generation) => {
			retired.push(generation);
		},
	});
	await f.startLive();
	const generation = f.session.snapshot().generation;
	f.suspend();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	// The control connection is lost: the loss retirement releases the parked
	// Stop, and restoration's run follows it (cerastream-backend.ts).
	await f.session.retireLostSession();
	expect(await link.done).toBe("stood_down");
	expect(retired).toEqual([generation]);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
	// No spend: the marker is still armed for restoration's run.
	expect(f.calls).toEqual([]);
});

test("a link restart is held while the session reconciles, so its Stop cannot end the stream", async () => {
	const answer = Promise.withResolvers<"streaming">();
	const f = fixture({ queryRuntime: () => answer.promise });
	await f.startLive();
	const generation = f.session.snapshot().generation;
	const reconciling = f.session.reconcile();
	expect(f.session.snapshot().state).toBe("reconciling");
	const link = await f.linkRestart();
	expect(link.result).toBe("held");
	expect(await link.done).toBe("held");
	answer.resolve("streaming");
	expect(await reconciling).toBe("streaming");
	expect(f.runtimeStops()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot()).toEqual({ state: "streaming", generation });
	expect(f.calls).toEqual([]);
});

test("an operator Stop while the link restart's Stop is parked: no launch", async () => {
	const f = fixture();
	await f.startLive();
	f.suspend();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	const operator = f.session.stop("operator");
	f.resume();
	expect((await operator).result).toBe("stopped");
	expect(await link.done).toBe("cancelled");
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
});

test("an operator Stop while the link restart shares a profile push's parked Stop: neither launches", async () => {
	const f = fixture();
	await f.startLive();
	f.suspend();
	const push = f.profilePush();
	const link = await f.linkRestart();
	const operator = f.session.stop("operator");
	f.resume();
	expect((await operator).result).toBe("stopped");
	expect(await push).toBe("no_claim");
	expect(await link.done).toBe("cancelled");
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
});

test("an operator Stop, then the engine going idle, while the link restart's Stop is parked: no launch", async () => {
	const f = fixture({ retireRuntime: async () => {} });
	await f.startLive();
	f.suspend();
	const link = await f.linkRestart();
	const operator = f.session.stop("operator");
	f.engineIdle();
	expect((await operator).result).toBe("stopped");
	expect(await link.done).toBe("cancelled");
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
});

/*
  A caller's launch check (`launchCurrent`): the capture refresh restarts
  only while the saved launch settings and the live mute are what they were.
  A save or a mute that lands while the restart's Start waits must keep that
  Start from launching, after the modem wait and right before the launch reads
  the saved settings, and must not hand the stream to the reconnect window.
*/

test("a save during the restart Start's modem wait keeps it from launching", async () => {
	let holding = false;
	let current = true;
	const f = fixture({
		modemAdmissionWait: {
			held: () => holding,
			onRelease: () => () => {},
			beginWait: () => {
				// The operator saves a USB microphone while the Start waits.
				current = false;
				holding = false;
				return () => {};
			},
			budgetMs: 5_000,
		},
	});
	await f.startLive();
	holding = true;
	const link = await f.linkRestart({
		inputReturned: true,
		launchCurrent: () => current,
	});
	expect(link.result).toBe("restarting");
	expect(await link.done).toBe("cancelled");
	expect(f.savedLaunches()).toBe(0);
	expect(f.calls).not.toContain("reconnect");
	expect(f.session.snapshot().state).toBe("idle");
});

test("a save during the restart's Stop leaves the stream idle and spends its restoration", async () => {
	const f = fixture();
	await f.startLive();
	const link = await f.linkRestart({
		inputReturned: true,
		// The operator saved a USB microphone while the restart stopped HDMI:
		// the restart asks the check first once its Stop settled.
		launchCurrent: () => false,
	});
	expect(await link.done).toBe("cancelled");
	expect(f.savedLaunches()).toBe(0);
	expect(f.session.snapshot().state).toBe("idle");
	// A backend restart on this boot must not bring the old stream back.
	expect(f.calls).toEqual(["spend-restoration"]);
});

test("a save after the restart Start's admission keeps it from reading the saved settings", async () => {
	let armed = false;
	let current = true;
	const f = fixture({
		admitUpdate: async () => {
			// The update check yields after admission: a mute lands meanwhile.
			if (armed) current = false;
			return { allowed: true };
		},
	});
	await f.startLive();
	armed = true;
	const link = await f.linkRestart({
		inputReturned: true,
		launchCurrent: () => current,
	});
	expect(await link.done).toBe("cancelled");
	expect(f.savedLaunches()).toBe(0);
	expect(f.calls).not.toContain("reconnect");
	expect(f.session.snapshot().state).toBe("idle");
});

test("a restart whose launch is still current starts, and a failed Start hands the check to the window", async () => {
	const f = fixture();
	await f.startLive();
	const link = await f.linkRestart({
		inputReturned: true,
		launchCurrent: () => true,
	});
	expect(await link.done).toBe("started");
	expect(f.savedLaunches()).toBe(1);

	let current = true;
	const g = fixture();
	await g.startLive();
	(runtime.start as Mock<typeof runtime.start>).mockResolvedValue({
		success: false,
		error: "receiver unreachable",
		phase: "connect",
	});
	const failing = await g.linkRestart({
		inputReturned: true,
		launchCurrent: () => current,
	});
	expect(await failing.done).toBe("failed");
	expect(g.calls).toContain("reconnect");
	const handed = g.reconnectFailures.at(-1)?.launchCurrent;
	expect(handed?.()).toBe(true);
	current = false;
	expect(handed?.()).toBe(false);
});

test("a save after the restart's launch went out, then a failed Start, opens no reconnect window", async () => {
	let current = true;
	const f = fixture();
	await f.startLive();
	(runtime.start as Mock<typeof runtime.start>).mockImplementation(async () => {
		// The launch has read the saved settings; a save lands before it fails.
		current = false;
		return {
			success: false,
			error: "receiver unreachable",
			phase: "connect",
		};
	});
	const link = await f.linkRestart({
		inputReturned: true,
		launchCurrent: () => current,
	});
	expect(await link.done).toBe("cancelled");
	expect(f.savedLaunches()).toBe(1);
	expect(f.calls).toEqual(["spend-restoration"]);
	expect(f.session.snapshot().state).toBe("idle");
});

test.each([
	["link restart", "shuts down"],
	["link restart", "keeps running"],
	["profile push", "shuts down"],
	["profile push", "keeps running"],
] as const)(
	"a %s whose Start waits for admission while the backend %s",
	async (restarter, backend) => {
		const shutsDown = backend === "shuts down";
		let held = false;
		let shuttingDown = false;
		const releases = new Set<() => void>();
		const f = fixture({
			shuttingDown: () => shuttingDown,
			modemAdmissionWait: {
				held: () => held,
				onRelease: (listener) => {
					releases.add(listener);
					return () => releases.delete(listener);
				},
				beginWait: () => () => {},
				budgetMs: 60_000,
			},
		});
		await f.startLive();
		held = true;
		const restarted =
			restarter === "link restart"
				? (await f.linkRestart()).done
				: f.profilePush();
		for (let turn = 0; turn < 50 && releases.size === 0; turn++)
			await new Promise((resolve) => setTimeout(resolve, 0));
		expect(releases.size).toBe(1);
		shuttingDown = shutsDown;
		held = false;
		for (const release of releases) release();
		const refused = restarter === "link restart" ? "stood_down" : "cancelled";
		expect(await restarted).toBe(shutsDown ? refused : "started");
		expect(f.session.snapshot().state).toBe(shutsDown ? "idle" : "streaming");
		if (shutsDown) expect(f.calls).toEqual([]);
	},
);

test("a Stop that settles while the backend shuts down grants no restart", async () => {
	let shuttingDown = false;
	const f = fixture({
		shuttingDown: () => shuttingDown,
		stopRuntime: async () => {
			shuttingDown = true;
		},
	});
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("stood_down");
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.calls).toEqual([]);
});
