import { describe, expect, onTestFinished, test } from "bun:test";

import { CerastreamConnectionError } from "@ceralive/cerastream";
import { StreamStopUnconfirmed } from "../modules/streaming/authority-stop.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
	invalidateCapabilities,
	MINIMAL_SAFE_CAPABILITIES,
} from "../modules/streaming/capabilities.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import type { EngineRuntimeState } from "../modules/streaming/streaming-backend.ts";

const connectionLost = () =>
	new CerastreamConnectionError("control connection lost", undefined, "lost");

/**
 * An engine that goes away around a legacy Stop and stays away until
 * `restart()`. The Stop's local sender is retired either way.
 *
 * - `met` (the default): the Stop's control connection drops after the backend
 *   learned the engine instance. A later release check (`recoverAdmission`)
 *   reaches the engine only once it is back, and then finds a fresh instance
 *   with no session: the device is handed back.
 * - not `met`: the engine was down before the Stop connected, so the Stop
 *   learned no instance and holds nothing a release check could settle.
 * - `reachability`: the session is told whether the engine answers, as the
 *   device's own wiring does.
 */
const crashingEngine = ({
	stopError = connectionLost,
	met = true,
	reachability = false,
}: {
	readonly stopError?: () => Error;
	readonly met?: boolean;
	readonly reachability?: boolean;
} = {}) => {
	let up = true;
	let answer: EngineRuntimeState = "idle";
	let streaming = false;
	const calls = {
		stops: 0,
		releaseChecks: 0,
		reads: 0,
		stopFailed: 0,
		handbacks: 0,
	};
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "att_stop_engine_loss",
		setStreamingStatus: (value) => {
			streaming = value;
		},
		getStreamingStatus: () => streaming,
		stopRuntime: async (_generation, _confirmUnknown, request) => {
			if (request?.recoverAdmission) {
				calls.releaseChecks++;
				if (!up) throw new StreamStopUnconfirmed("release_unproven");
				request.noteAdmissionHandback?.();
				return;
			}
			calls.stops++;
			if (request?.facts !== undefined) {
				if (met) request.facts.legacy = { instance: "engine-1" };
				request.facts.swept = true;
			}
			up = false;
			throw stopError();
		},
		queryRuntime: async () => {
			calls.reads++;
			if (!up)
				throw new CerastreamConnectionError(
					"connect failed",
					undefined,
					"closed",
				);
			return answer;
		},
		onStopFailed: () => {
			calls.stopFailed++;
		},
		noteStopHandback: () => {
			calls.handbacks++;
		},
		...(reachability ? { engineUnreachable: () => !up } : {}),
	});
	return {
		session,
		calls,
		streaming: () => streaming,
		crash: () => {
			up = false;
		},
		restart: (runs: EngineRuntimeState = "idle") => {
			up = true;
			answer = runs;
		},
	};
};

const start = (session: ReturnType<typeof crashingEngine>["session"]) =>
	session.start({ origin: "ui", launch: async () => {} });

describe("engine lost during a Stop", () => {
	test("streaming clears at once and the first Start after the engine is back goes ahead", async () => {
		const engine = crashingEngine();
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");
		expect(engine.streaming()).toBe(true);

		const stopped = await session.stop("operator");
		expect(stopped).toMatchObject({
			result: "stop_failed",
			reason: "control connection lost",
		});
		// The sender is retired and the engine is gone: nothing is on air.
		expect(engine.streaming()).toBe(false);
		// The device stays protected until the engine says what it runs.
		expect(session.snapshot().state).toBe("stop_failed");
		expect(session.streamLiveness()).toBe("unknown");
		expect(calls.stopFailed).toBe(1);

		// While the engine is still down, a Start asks it once and is refused.
		expect((await start(session)).result).toBe("busy");
		expect(calls.releaseChecks).toBe(1);
		expect(session.snapshot().state).toBe("stop_failed");
		expect(engine.streaming()).toBe(false);

		// Back up: the next Start settles the Stop itself, without waiting for
		// the reconnect loop or the monitor to notice.
		engine.restart();
		expect((await start(session)).result).toBe("started");
		expect(calls.releaseChecks).toBe(2);
		expect(calls.handbacks).toBe(1);
		expect(calls.stops).toBe(1);
		expect(session.snapshot().state).toBe("streaming");
		expect(engine.streaming()).toBe(true);
	});

	test("the reconnect loop's heal settles the Stop as well", async () => {
		const engine = crashingEngine();
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");
		expect(engine.streaming()).toBe(false);

		engine.restart();
		await session.reconcileLostSession(() => true);
		expect(session.snapshot().state).toBe("idle");
		expect(session.streamLiveness()).toBe("idle");
		expect(engine.streaming()).toBe(false);
		expect(calls.handbacks).toBe(1);

		const releaseChecks = calls.releaseChecks;
		expect((await start(session)).result).toBe("started");
		// Nothing was held any more: the Start asked nothing first.
		expect(calls.releaseChecks).toBe(releaseChecks);
		expect(engine.streaming()).toBe(true);
	});

	test("a Start the reconnect loop's reading overlaps joins that reading", async () => {
		// Given a Stop that lost the engine, and a reconnect reading still under
		// way when the engine has come back.
		let up = false;
		let streaming = false;
		const reading = Promise.withResolvers<void>();
		let releaseChecks = 0;
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "att_stop_engine_loss_overlap",
			setStreamingStatus: (value) => {
				streaming = value;
			},
			getStreamingStatus: () => streaming,
			queryRuntime: async () => "idle",
			stopRuntime: async (_generation, _confirmUnknown, request) => {
				if (request?.recoverAdmission) {
					releaseChecks++;
					await reading.promise;
					if (!up) throw new StreamStopUnconfirmed("release_unproven");
					request.noteAdmissionHandback?.();
					return;
				}
				if (request?.facts !== undefined) {
					request.facts.legacy = { instance: "engine-1" };
					request.facts.swept = true;
				}
				throw new CerastreamConnectionError(
					"control connection lost",
					undefined,
					"lost",
				);
			},
		});
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");
		up = true;
		const heal = session.reconcileLostSession(() => true);
		await Promise.resolve();

		// When a Start arrives during that reading.
		const starting = start(session);
		await Promise.resolve();
		reading.resolve();
		await heal;

		// Then it goes ahead on the reading's handback, without one of its own.
		expect((await starting).result).toBe("started");
		expect(releaseChecks).toBe(1);
		expect(streaming).toBe(true);
	});

	test("a Stop that cut a Start still owed its answer neither clears streaming nor asks the engine", async () => {
		// Given a Start whose answer the box gave up on, so the same engine may
		// still open its session after it says Idle.
		let streaming = false;
		let releaseChecks = 0;
		const sent = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<"lost">();
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "att_stop_engine_loss_owed",
			setStreamingStatus: (value) => {
				streaming = value;
			},
			getStreamingStatus: () => streaming,
			queryRuntime: async () => "idle",
			stopRuntime: async (_generation, _confirmUnknown, request) => {
				if (request?.recoverAdmission) {
					releaseChecks++;
					request.noteAdmissionHandback?.();
					return;
				}
				if (request?.facts !== undefined) {
					request.facts.legacy = { instance: "engine-1" };
					request.facts.swept = true;
				}
				throw new CerastreamConnectionError(
					"control connection lost",
					undefined,
					"lost",
				);
			},
		});
		const first = session.start({
			origin: "ui",
			launch: async (context) => {
				context.noteStartMayBeWritten?.();
				context.noteStartSent?.(answer.promise, () => false, {
					instance: "engine-1",
					authority: false,
					scoped: false,
				});
				sent.resolve();
				await answer.promise;
				throw new Error("start answer lost");
			},
		});
		await sent.promise;

		// When the engine drops the Stop's connection after that.
		const stopping = session.stop("operator");
		answer.resolve("lost");
		await first;
		expect((await stopping).result).toBe("stop_failed");

		// Then the Stop is not treated as a lost engine: a Start is refused
		// without a release check, as before.
		expect((await start(session)).result).toBe("busy");
		expect(releaseChecks).toBe(0);
		expect(session.snapshot().state).toBe("stop_failed");
	});

	test("a Stop that failed with the engine still connected keeps the stream protected", async () => {
		const engine = crashingEngine({
			stopError: () => new Error("engine_stop_unknown"),
		});
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");
		// No evidence the stream ended: the flag and the refusal stand.
		expect(engine.streaming()).toBe(true);
		expect(session.snapshot().state).toBe("stop_failed");

		expect((await start(session)).result).toBe("busy");
		expect(calls.releaseChecks).toBe(0);
		expect(engine.streaming()).toBe(true);
	});
});

describe("engine already down when the Stop connects", () => {
	test("streaming clears at once and the first Start after the engine is back goes ahead", async () => {
		const engine = crashingEngine({ met: false });
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");

		expect((await session.stop("operator")).result).toBe("stop_failed");
		expect(engine.streaming()).toBe(false);
		// Nobody has asked the engine what it runs: the device stays protected.
		expect(session.snapshot().state).toBe("stop_failed");
		expect(session.streamLiveness()).toBe("unknown");
		expect(calls.stopFailed).toBe(1);

		// While it is down a Start asks once, is refused and frees nothing.
		expect((await start(session)).result).not.toBe("started");
		expect(calls.reads).toBe(1);
		expect(session.streamLiveness()).toBe("unknown");

		engine.restart();
		expect((await start(session)).result).toBe("started");
		expect(calls.stops).toBe(1);
		expect(session.snapshot().state).toBe("streaming");
		expect(engine.streaming()).toBe(true);
	});

	test("the reconnect loop's heal settles the Stop without an operator", async () => {
		const engine = crashingEngine({ met: false });
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");

		engine.restart();
		await session.reconcileLostSession(() => true);
		expect(session.snapshot().state).toBe("idle");
		expect(session.streamLiveness()).toBe("idle");
		expect(engine.streaming()).toBe(false);
		expect(calls.stops).toBe(1);
		expect((await start(session)).result).toBe("started");
	});

	test("an engine that answers with a running stream is not taken for a release", async () => {
		const engine = crashingEngine({ met: false });
		const { session } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");

		engine.restart("streaming");
		expect((await start(session)).result).toBe("busy");
		expect(session.snapshot().state).toBe("streaming");
		expect(session.streamLiveness()).toBe("streaming");
	});

	test("a Stop pressed while the state is being confirmed recovers the same way", async () => {
		// Given a running stream whose engine went away before anyone stopped it.
		const engine = crashingEngine({ met: false });
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");
		engine.crash();
		await session.reconcile();
		expect(session.snapshot().state).toBe("reconciling");

		// When a person stops it, and the engine then comes back.
		expect((await session.stop("operator")).result).toBe("stop_failed");
		expect(engine.streaming()).toBe(false);
		engine.restart();

		// Then the next Start settles it.
		expect((await start(session)).result).toBe("started");
		expect(calls.stops).toBe(1);
	});

	test("a Stop that failed without losing the engine still waits for an operator", async () => {
		const engine = crashingEngine({
			met: false,
			stopError: () => new Error("engine_stop_unknown"),
		});
		const { session, calls } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");
		engine.restart();
		await session.reconcileLostSession(() => true);
		expect((await start(session)).result).toBe("busy");
		expect(calls.reads).toBe(0);
		expect(engine.streaming()).toBe(true);
	});
});

describe("a Start while the engine is not answering", () => {
	const startAs = (
		session: ReturnType<typeof crashingEngine>["session"],
		origin: "ui" | "remote-control" | "autostart",
	) => session.start({ origin, launch: async () => {} });

	for (const met of [true, false])
		for (const origin of ["ui", "remote-control"] as const)
			test(`a ${origin} Start after a Stop that ${met ? "lost" : "never met"} the engine says so`, async () => {
				const engine = crashingEngine({ met, reachability: true });
				const { session } = engine;
				expect((await start(session)).result).toBe("started");
				expect((await session.stop("operator")).result).toBe("stop_failed");

				const refused = await startAs(session, origin);
				expect(refused).toMatchObject({
					result: "failed",
					failure: {
						class: "engine_unavailable",
						code: "engine_unreachable",
						phase: "connect",
						attemptId: refused.attemptId,
					},
				});
				// A refusal, not a launch: the device stays protected.
				expect(session.streamLiveness()).toBe("unknown");

				engine.restart();
				expect((await startAs(session, origin)).result).toBe("started");
			});

	test("so does one while a crashed engine's stream is being confirmed", async () => {
		const engine = crashingEngine({ reachability: true });
		const { session } = engine;
		expect((await start(session)).result).toBe("started");
		engine.crash();
		await session.reconcile();
		expect(session.snapshot().state).toBe("reconciling");
		expect(await start(session)).toMatchObject({
			result: "failed",
			failure: { code: "engine_unreachable" },
		});
	});

	test("the device's own Starts keep the busy answer they act on", async () => {
		const engine = crashingEngine({ met: false, reachability: true });
		const { session } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");
		expect((await startAs(session, "autostart")).result).toBe("busy");
	});

	test("a second Start of a running stream stays a duplicate", async () => {
		const engine = crashingEngine({ reachability: true });
		const { session } = engine;
		expect((await start(session)).result).toBe("started");
		engine.crash();
		expect(await start(session)).toEqual({
			result: "busy",
			attemptId: "att_stop_engine_loss",
		});
	});

	test("a Stop that failed with the engine answering stays busy", async () => {
		const engine = crashingEngine({
			met: false,
			reachability: true,
			stopError: () => new Error("engine_stop_unknown"),
		});
		const { session } = engine;
		expect((await start(session)).result).toBe("started");
		expect((await session.stop("operator")).result).toBe("stop_failed");
		engine.restart();
		expect((await start(session)).result).toBe("busy");
	});

	test("the device's wiring follows the engine's last answer", async () => {
		clearCapabilitiesCache();
		onTestFinished(clearCapabilitiesCache);
		const unreachable = () => streamSessionProductionDeps.engineUnreachable?.();
		const read = () =>
			getCapabilities({
				fetchEngineCapabilities: async () => ({
					caps: MINIMAL_SAFE_CAPABILITIES,
					schemaVersion: "0.30.0",
				}),
				fetchEngineDevices: async () => ({ devices: [] }),
				logger: { info: () => {}, warn: () => {} },
			});
		// Not asked yet: nothing is known against it.
		expect(unreachable()).toBe(false);
		await read();
		expect(unreachable()).toBe(false);
		invalidateCapabilities();
		expect(unreachable()).toBe(true);
		await read();
		expect(unreachable()).toBe(false);
	});
});
