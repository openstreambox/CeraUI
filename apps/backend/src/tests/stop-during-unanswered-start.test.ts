/*
  A Stop that arrives while the engine has not answered a Start yet.

  A legacy engine answers a device-wide Stop "idle" before the Start's session
  exists, and then still opens that session. So no Stop, whoever asked for it,
  may settle the box idle on an answer it got before the Start's own: it waits
  for the Start inside its own deadline and stops the engine after that.
*/

import { expect, onTestFinished, test } from "bun:test";
import { CerastreamTimeoutError, connect } from "@ceraui/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import { asRawRequestClient } from "../modules/streaming/raw-request.ts";
import { registerLaunchRollback } from "../modules/streaming/stream-launch-ownership.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { type Scenario, scopedStartPeer } from "./helpers/scoped-start-peer.ts";

const config = {
	max_br: 8000,
	balancer: "adaptive" as const,
	pipeline: "test",
};
const target = {
	pipeline: "test",
	host: "127.0.0.1",
	port: 9000,
	streamid: "test",
};

const ORIGINS = ["ui", "link-recovery", "set-profile"] as const;
type Origin = (typeof ORIGINS)[number];
type StartAnswer = "opens" | "fails";

/** A legacy engine: "idle" to a Stop that comes before the session opens. */
function legacyEngine(
	origin: Origin,
	overrides: Partial<StreamSessionOrchestratorDeps> = {},
	holdFirstStop = true,
) {
	const dispatched = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<StartAnswer>();
	const firstStop = Promise.withResolvers<void>();
	const engine = { live: false, stops: 0 };
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: () => {},
		queryRuntime: async () => (engine.live ? "streaming" : "idle"),
		// The engine acts on a Stop as it arrives; only its answer takes time.
		stopRuntime: async () => {
			engine.stops++;
			engine.live = false;
			if (holdFirstStop && engine.stops === 1) await firstStop.promise;
		},
		...overrides,
	});
	const starting = session.start({
		origin,
		launch: async () => {
			registerLaunchRollback({ kind: "legacy-dispatched" });
			dispatched.resolve();
			if ((await answer.promise) === "fails") throw new Error("start refused");
			engine.live = true;
		},
	});
	return {
		engine,
		session,
		starting,
		dispatched: dispatched.promise,
		answerStart: (result: StartAnswer = "opens") => answer.resolve(result),
		answerFirstStop: firstStop.resolve,
		startAgain: () =>
			session.start({
				origin: "ui",
				launch: async () => {
					if (engine.live) throw new Error("already streaming");
					engine.live = true;
				},
			}),
	};
}

function restartOf(
	session: ReturnType<typeof createStreamSessionOrchestrator>,
) {
	const restart = session.stopForProfileRestart();
	if (restart === undefined || restart === "unconfirmed")
		throw new Error("expected a restart");
	return restart;
}

for (const origin of ORIGINS)
	test(`a settings change that cuts an unanswered ${origin} Start restarts only once its session is gone`, async () => {
		const e = legacyEngine(origin);
		await e.dispatched;
		const restart = restartOf(e.session);
		await Bun.sleep(2);
		expect(e.session.snapshot().state).toBe("stopping");
		e.answerStart();
		await Bun.sleep(2);
		e.answerFirstStop();

		expect(await restart.stopped).toEqual({ result: "stopped" });
		expect(await e.starting).toMatchObject({ result: "cancelled" });
		expect(e.engine.live).toBe(false);
		expect(e.session.snapshot().state).toBe("idle");
		expect(restart.current()).toBe(true);
		expect(await e.startAgain()).toMatchObject({ result: "started" });
	});

test("an operator Stop ends the session a Start from the UI still opens", async () => {
	const e = legacyEngine("ui");
	await e.dispatched;
	const stopping = e.session.stop("operator");
	await Bun.sleep(2);
	e.answerStart();
	await Bun.sleep(2);
	e.answerFirstStop();

	expect(await stopping).toEqual({ result: "stopped" });
	expect(await e.starting).toMatchObject({ result: "cancelled" });
	expect(e.engine.live).toBe(false);
	expect(e.session.snapshot().state).toBe("idle");
	expect(await e.startAgain()).toMatchObject({ result: "started" });
});

test("an operator who presses as another Stop's answer is delivered ends the session that opened meanwhile", async () => {
	const closed = Promise.withResolvers<void>();
	let expire: (() => void) | undefined;
	let failCleanup = true;
	const engine = { live: false };
	const dispatched = Promise.withResolvers<void>();
	const acceptStart = Promise.withResolvers<void>();
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: () => {},
		queryRuntime: async () => (engine.live ? "streaming" : "idle"),
		scheduleLaunchDeadline: (callback) => {
			expire ??= callback;
			return 0;
		},
		cancelLaunchDeadline: () => {},
		stopRuntime: () => {
			if (failCleanup) {
				failCleanup = false;
				throw new Error("connect failed");
			}
			engine.live = false;
			return closed.promise;
		},
	});
	const starting = session.start({
		origin: "link-recovery",
		launch: async () => {
			registerLaunchRollback({ kind: "legacy-dispatched" });
			dispatched.resolve();
			await acceptStart.promise;
			engine.live = true;
		},
	});
	await dispatched.promise;
	expire?.();
	expect(await starting).toMatchObject({ result: "failed" });
	const pushed = session.stop("reconfigure");
	acceptStart.resolve();
	await Bun.sleep(1);
	// Resumes in the turn that delivers the first Stop's answer.
	const delivered = Promise.all([closed.promise]);
	closed.resolve();
	await delivered;

	expect(await session.stop("operator")).toEqual({ result: "stopped" });
	await pushed;
	expect(engine.live).toBe(false);
	expect(session.snapshot().state).toBe("idle");
});

test.each([
	["an operator Stop", "operator", "ui"],
	["a settings change", "reconfigure", "link-recovery"],
	["a settings change", "reconfigure", "ui"],
] as const)(
	"%s (%s) keeps the socket of an unanswered %s Start open until the engine answers it",
	async (_label, cause, origin) => {
		const peer = await scopedStartPeer("legacy-success");
		const dispatched = Promise.withResolvers<void>();
		const releaseStart = Promise.withResolvers<void>();
		onTestFinished(() => releaseStart.resolve());
		let firstClient = true;
		const closed: string[] = [];
		const backend = new CerastreamBackend({
			connect: async (options) => {
				const client = await connect({ ...options, socketPath: peer.path });
				if (firstClient) {
					firstClient = false;
					const raw = asRawRequestClient(client, "delayed-start");
					const request = raw.rawRequest.bind(raw);
					raw.rawRequest = async (method, params) => {
						if (method !== "start") return request(method, params);
						dispatched.resolve();
						await releaseStart.promise;
						return request(method, params);
					};
					const close = client.close.bind(client);
					client.close = () => {
						closed.push("start socket");
						return close();
					};
				}
				return client;
			},
			getConfig: () => config,
			touchStreamMarker: () => {},
		});
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "unanswered-start",
			setStreamingStatus: () => {},
			queryRuntime: () => backend.reconcileRuntimeState(),
			stopRuntime: (_generation, _confirmUnknown, request = {}, deadline) =>
				new Promise<void>((resolve, reject) => {
					const { noteRetiring, facts } = request;
					if (!backend.stop(resolve, reject, noteRetiring, facts, deadline))
						void backend
							.confirmStop(noteRetiring, facts, deadline)
							.then(resolve, reject);
				}),
		});
		const starting = session.start({
			origin,
			launch: ({ attemptId }) =>
				backend.start(config, target, createLaunchTransaction(attemptId)),
		});
		await dispatched.promise;
		const stopping = session.stop(cause);
		await Bun.sleep(30);
		const closedWhileUnanswered = [...closed];
		const stopsWhileUnanswered = peer.stops().length;
		const stateWhileUnanswered = session.snapshot().state;
		releaseStart.resolve();

		expect(await stopping).toEqual({ result: "stopped" });
		expect(await starting).toMatchObject({ result: "cancelled" });
		expect(closedWhileUnanswered).toEqual([]);
		expect(stopsWhileUnanswered).toBe(0);
		expect(stateWhileUnanswered).toBe("stopping");
		expect(peer.stops()).toHaveLength(1);
		expect(peer.physical()).toBe("idle");
		expect(session.snapshot().state).toBe("idle");
	},
);

/**
 * The real backend on a peer, with its Start request held before it is written
 * and the launch deadline in the test's hands. `lose` makes the box give up on
 * the answer, as the client's own request timeout does.
 */
async function heldStart(
	scenario: Scenario,
	options: {
		readonly deps?: Partial<StreamSessionOrchestratorDeps>;
		/** Runs before the nth connection to the engine; the Start's own is 1. */
		readonly beforeConnect?: (connection: number) => Promise<void>;
		readonly transaction?: () => ReturnType<typeof createLaunchTransaction>;
	} = {},
) {
	const peer = await scopedStartPeer(scenario);
	const dispatched = Promise.withResolvers<void>();
	const held = Promise.withResolvers<"send" | "lose">();
	onTestFinished(() => held.resolve("lose"));
	let firstClient = true;
	let connections = 0;
	let expire: (() => void) | undefined;
	const launchOver = Promise.withResolvers<void>();
	const backend = new CerastreamBackend({
		connect: async (connection) => {
			await options.beforeConnect?.(++connections);
			const client = await connect({ ...connection, socketPath: peer.path });
			if (!firstClient) return client;
			firstClient = false;
			const hold = async <T>(send: () => Promise<T>): Promise<T> => {
				dispatched.resolve();
				if ((await held.promise) === "lose")
					throw new CerastreamTimeoutError("start", 10_000);
				return send();
			};
			const raw = asRawRequestClient(client, "held-start");
			const request = raw.rawRequest.bind(raw);
			raw.rawRequest = (method, params) =>
				method === "start"
					? hold(() => request(method, params))
					: request(method, params);
			return client;
		},
		getConfig: () => config,
		touchStreamMarker: () => {},
	});
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "held-start",
		setStreamingStatus: () => {},
		queryRuntime: () => backend.reconcileRuntimeState(),
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		retryPolicy: {
			maxAttempts: 1,
			attemptTimeoutMs: 10_000,
			totalBudgetMs: 10_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
		},
		scheduleLaunchDeadline: (callback) => {
			expire ??= callback;
			return 0;
		},
		cancelLaunchDeadline: () => {},
		stopRuntime: (_generation, _confirmUnknown, request = {}, deadline) =>
			new Promise<void>((resolve, reject) => {
				const { noteRetiring, facts } = request;
				if (!backend.stop(resolve, reject, noteRetiring, facts, deadline))
					void backend
						.confirmStop(noteRetiring, facts, deadline)
						.then(resolve, reject);
			}),
		...options.deps,
	});
	const starting = session.start({
		origin: "ui",
		launch: () =>
			backend
				.start(config, target, options.transaction?.())
				.finally(launchOver.resolve),
	});
	return {
		peer,
		session,
		starting,
		launchOver: launchOver.promise,
		dispatched: dispatched.promise,
		expire: () => expire?.(),
		send: () => held.resolve("send"),
		lose: () => held.resolve("lose"),
	};
}

test("the launch deadline stops the session that opens after its first Stop", async () => {
	const s = await heldStart("legacy-success");
	await s.dispatched;
	s.expire();
	let ended = false;
	void s.starting.then(() => {
		ended = true;
	});
	await Bun.sleep(30);
	// The engine answered that Stop "idle", which proves nothing yet.
	expect(s.peer.stops()).toHaveLength(1);
	expect(ended).toBe(false);
	expect(s.session.snapshot().state).not.toBe("idle");
	s.send();

	expect(await s.starting).toMatchObject({
		result: "failed",
		failure: { code: "start_attempt_deadline" },
	});
	expect(s.peer.stops()).toHaveLength(2);
	expect(s.peer.physical()).toBe("idle");
	expect(s.session.snapshot().state).toBe("idle");
});

test("an operator Stop while the launch deadline waits for the answer ends the late session", async () => {
	const s = await heldStart("legacy-success");
	await s.dispatched;
	s.expire();
	await Bun.sleep(30);
	const stopping = s.session.stop("operator");
	await Bun.sleep(30);
	const stopsWhileUnanswered = s.peer.stops().length;
	s.send();

	expect(await stopping).toEqual({ result: "stopped" });
	await s.starting;
	// The deadline's own, sent before the press; the press adds one after the answer.
	expect(stopsWhileUnanswered).toBe(1);
	expect(s.peer.stops()).toHaveLength(2);
	expect(s.peer.physical()).toBe("idle");
	expect(s.session.snapshot().state).toBe("idle");
});

for (const deadline of [true, false])
	test(`a Start whose answer was lost ${deadline ? "at the launch deadline" : "on its own timeout"} is never called idle`, async () => {
		const s = await heldStart("legacy-success");
		await s.dispatched;
		if (deadline) s.expire();
		await Bun.sleep(5);
		s.lose();

		expect(await s.starting).toMatchObject({ result: "failed" });
		// The engine is stopped all the same, but its "idle" proves nothing.
		expect(s.peer.stops().length).toBeGreaterThan(0);
		expect(s.session.snapshot().state).toBe("reconciling");
		// The answer stays owed after that launch is over: the next press still
		// writes its Stop, but the engine's "idle" proves nothing either.
		await Bun.sleep(30);
		const stops = s.peer.stops().length;
		expect(await s.session.stop("operator")).toMatchObject({
			result: "stop_failed",
		});
		expect(s.peer.stops().length).toBeGreaterThan(stops);
		expect(s.session.snapshot().state).not.toBe("idle");
		expect(s.session.streamLiveness()).toBe("unknown");
	});

test("a Stop whose Start lost its answer reports a failure, and so does the next press", async () => {
	const s = await heldStart("legacy-success");
	await s.dispatched;
	const stopping = s.session.stop("operator");
	await Bun.sleep(5);
	s.lose();

	expect(await stopping).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	await s.starting;
	expect(s.peer.stops()).toHaveLength(1);
	expect(s.session.snapshot().state).not.toBe("idle");
	expect(await s.session.stop("operator")).toEqual({
		result: "stop_failed",
		reason: "release_unproven",
		confirmation: "unconfirmed",
	});
	expect(s.peer.stops()).toHaveLength(2);
	expect(s.session.snapshot().state).not.toBe("idle");
});

for (const cause of [
	"operator",
	"reconfigure",
	"engine_loss",
	undefined,
] as const)
	test(`a ${cause ?? "plain"} Stop waits for a scoped Start on an engine whose Stop names no attempt`, async () => {
		const s = await heldStart("success");
		s.send();
		const reply = await s.peer.replyStart;
		const stopping = s.session.stop(cause);
		await Bun.sleep(30);
		const stopsWhileUnanswered = s.peer.stops().length;
		const stateWhileUnanswered = s.session.snapshot().state;
		reply();

		expect(await stopping).toEqual({ result: "stopped" });
		expect(await s.starting).toMatchObject({ result: "cancelled" });
		expect(stopsWhileUnanswered).toBe(0);
		expect(stateWhileUnanswered).toBe("stopping");
		expect(s.peer.stops()).toHaveLength(1);
		expect(s.peer.physical()).toBe("idle");
		expect(s.session.snapshot().state).toBe("idle");
	});

test("a settings change whose Stop failed on a hung Start says so at once", async () => {
	const e = legacyEngine("ui", { stopDeadlineMs: 25 });
	await e.dispatched;
	const restart = restartOf(e.session);
	const verdict = await Promise.race([
		restart.stopped,
		Bun.sleep(500).then(() => "still waiting"),
	]);
	e.answerStart("fails");
	e.answerFirstStop();
	await e.starting;

	expect(verdict).toEqual({ result: "stop_failed", reason: "stop_timeout" });
	expect(restart.current()).toBe(false);
});

test("a failed deadline cleanup sends no Stop once it has answered", async () => {
	const secondStop = Promise.withResolvers<void>();
	const connecting = Promise.withResolvers<void>();
	const s = await heldStart("legacy-success", {
		deps: { stopDeadlineMs: 90 },
		beforeConnect: async (connection) => {
			if (connection !== 3) return;
			connecting.resolve();
			await secondStop.promise;
		},
	});
	await s.dispatched;
	s.expire();
	await Bun.sleep(20);
	expect(s.peer.stops()).toHaveLength(1);
	// The session opens, and the Stop that has to end it hangs on its connection.
	s.send();
	await connecting.promise;
	expect(await s.starting).toMatchObject({ result: "failed" });
	await s.launchOver;
	secondStop.resolve();
	await Bun.sleep(20);

	expect(s.peer.stops()).toHaveLength(1);
	expect(s.session.snapshot().state).not.toBe("idle");
});

for (const deadline of [true, false])
	test(`the engine is observed once a launch whose answer was lost ${deadline ? "at the launch deadline" : "on its own timeout"} is over, and its idle proves nothing`, async () => {
		let reads = 0;
		const s = await heldStart("legacy-success", {
			deps: {
				queryRuntime: async () => {
					reads++;
					return "idle";
				},
			},
		});
		await s.dispatched;
		if (deadline) s.expire();
		await Bun.sleep(5);
		s.lose();
		expect(await s.starting).toMatchObject({ result: "failed" });
		await s.launchOver;
		await Bun.sleep(20);

		expect(reads).toBe(1);
		expect(s.session.snapshot().state).toBe("reconciling");
		expect(s.session.streamLiveness()).toBe("unknown");
	});

for (const bound of ["launch deadline", "Start's own phase deadline"] as const)
	test(`one Stop ends a session that opened before the Stop of the ${bound} was written`, async () => {
		const connecting = Promise.withResolvers<void>();
		const connected = Promise.withResolvers<void>();
		let expirePhase: (() => void) | undefined;
		const s = await heldStart("legacy-success", {
			beforeConnect: async (connection) => {
				if (connection !== 2) return;
				connecting.resolve();
				await connected.promise;
			},
			transaction: () =>
				createLaunchTransaction("held-start", {
					timers: {
						schedule: (callback) => {
							expirePhase = callback;
							return 0;
						},
						cancel: () => {},
					},
				}),
		});
		await s.dispatched;
		if (bound === "launch deadline") s.expire();
		else expirePhase?.();
		await connecting.promise;
		s.send();
		await s.peer.entered;
		await Bun.sleep(10);
		expect(s.peer.physical()).toBe("ours");
		expect(s.peer.stops()).toHaveLength(0);
		connected.resolve();

		expect(await s.starting).toMatchObject({ result: "failed" });
		expect(s.peer.stops()).toHaveLength(1);
		expect(s.peer.physical()).toBe("idle");
	});

test("recovery never takes a Stop whose Start lost its answer for a release", async () => {
	let probes = 0;
	let restarts = 0;
	const s = await heldStart("legacy-success", {
		deps: {
			probeWedgedStop: async () => {
				probes++;
				return "wedged";
			},
			restartWedgedEngine: async () => {
				restarts++;
			},
		},
	});
	await s.dispatched;
	const restart = restartOf(s.session);
	await Bun.sleep(5);
	s.lose();

	expect(await restart.stopped).toMatchObject({ result: "stop_failed" });
	await s.starting;
	expect(await restart.recoverWedge()).toBe(false);
	expect(s.peer.stops()).toHaveLength(1);
	expect(s.session.snapshot().state).not.toBe("idle");
	// The engine answered that Stop, so it is not wedged either.
	expect([probes, restarts]).toEqual([0, 0]);
	expect(await s.session.stop("operator")).toMatchObject({
		result: "stop_failed",
		reason: "release_unproven",
	});
	expect(s.session.snapshot().state).not.toBe("idle");
});
