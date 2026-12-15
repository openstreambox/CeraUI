/*
  A Stop that arrives while the engine has not answered a Start yet.

  A legacy engine answers a device-wide Stop "idle" before the Start's session
  exists, and then still opens that session. So no Stop, whoever asked for it,
  may settle the box idle on an answer it got before the Start's own: it waits
  for the Start inside its own deadline and stops the engine after that.
*/

import { expect, onTestFinished, test } from "bun:test";
import { connect } from "@ceralive/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import { asRawRequestClient } from "../modules/streaming/raw-request.ts";
import { registerLaunchRollback } from "../modules/streaming/stream-launch-ownership.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { scopedStartPeer } from "./helpers/scoped-start-peer.ts";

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
