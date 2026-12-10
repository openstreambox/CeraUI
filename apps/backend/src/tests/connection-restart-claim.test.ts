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
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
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
		spyOn(runtime, "start").mockResolvedValue({ success: true }) as Mock<
			typeof runtime.start
		>,
	);
	const launch = async () => {};
	return {
		session,
		calls,
		origins: () => origins,
		runtimeStops: () => runtimeStops,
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
		linkRestart: async () => {
			const deps: ConnectionRestartDeps = {
				...(await connectionRestartDeps("link-recovery")),
				generation: () => session.snapshot().generation,
				isStreaming: () => live,
				beginRestart: () => () => {},
				announce: (kind) => calls.push(`announce:${kind}`),
				reconnect: () => {
					calls.push("reconnect");
				},
				announceFailure: (failed) => calls.push(`failed:${failed}`),
				holdRestoration: () => () => calls.push("spend-restoration"),
				log: () => {},
			};
			return createAutoRestart().request(session.snapshot().generation, deps);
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
	const restartStop = await restart.stopped;
	const restartClaim = restart.current();
	const livenessDuringLaunch = f.session.streamLiveness();
	launch.resolve();
	expect(await reconnecting).toMatchObject({ result: "cancelled" });
	expect(stop).toEqual({ result: "stop_failed", reason: "stop_timeout" });
	expect(restartStop).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	expect(restartClaim).toBe(false);
	expect(livenessDuringLaunch).toBe("unknown");
	expect(f.runtimeStops()).toBe(0);
	expect(f.session.streamLiveness()).toBe("unknown");
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(f.runtimeStops()).toBe(1);
	expect(f.session.streamLiveness()).toBe("idle");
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
