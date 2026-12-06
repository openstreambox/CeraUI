import { expect, onTestFinished, test } from "bun:test";
import { connect } from "@ceralive/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { startCancelledByEngine } from "../modules/streaming/cerastream-start-attempt.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import { asRawRequestClient } from "../modules/streaming/raw-request.ts";
import { createStreamReconnect } from "../modules/streaming/stream-reconnect.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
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

/*
  A legacy Start the engine cancelled (`start_cancelled`) owns no stream, and its
  rollback skips the engine Stop. While a slow local rollback (the sender's
  teardown) is still draining, the launch deadline must not send the Stop it
  sends for a dispatched legacy Start: a successor holds the device by then.
*/
test("the launch deadline sends no Stop after the engine cancelled a legacy Start", async () => {
	const peer = await scopedStartPeer("legacy-cancelled");
	const deadline = Promise.withResolvers<() => void>();
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	onTestFinished(() => releaseCleanup.resolve());
	let launches = 0;
	let heardCancelled = 0;

	const backend = new CerastreamBackend({
		connectOptions: { socketPath: peer.path },
		getConfig: () => config,
		touchStreamMarker: () => {},
	});
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "legacy-cancelled-deadline",
		initialLiveness: () => "idle",
		setStreamingStatus: () => {},
		queryRuntime: () => backend.reconcileRuntimeState(),
		stopRuntime: () =>
			new Promise<void>((resolve, reject) => {
				if (!backend.stop(resolve, reject))
					void backend.confirmStop().then(resolve, reject);
			}),
		retryPolicy: {
			maxAttempts: 3,
			totalBudgetMs: 60_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
			attemptTimeoutMs: 15_000,
		},
		scheduleLaunchDeadline: (run, ms) => {
			if (ms === 15_000) deadline.resolve(run);
			return setTimeout(run, ms);
		},
	});
	const starting = session.start({
		origin: "ui",
		onEngineCancelled: () => {
			heardCancelled++;
		},
		launch: ({ attemptId }) => {
			launches++;
			const transaction = createLaunchTransaction(attemptId);
			// Production registers the sender's teardown before the backend phase.
			transaction.register(async () => {
				cleanupEntered.resolve();
				await releaseCleanup.promise;
			});
			return backend.start(config, target, transaction);
		},
	});

	// The engine refused the Start as cancelled; the local rollback is draining.
	await cleanupEntered.promise;
	expect(peer.physical()).toBe("foreign");
	(await deadline.promise)();
	releaseCleanup.resolve();
	const result = await starting;

	expect(peer.stops()).toEqual([]);
	expect(peer.physical()).toBe("foreign");
	// No second Start over the successor either.
	expect(launches).toBe(1);
	// The deadline's failure stands, and the caller hears the engine ended it.
	expect(result).toMatchObject({
		result: "failed",
		failure: { code: "start_attempt_deadline", retriable: false },
	});
	expect(heardCancelled).toBe(1);
	// The session observes the engine before it says anything about the device.
	expect(session.snapshot().state).toBe("reconciling");
});

/*
  The deadline can fire before the engine's cancellation reaches the Start's
  error handler. It then sees the dispatched legacy Start and starts its Stop.
  A cancellation known before that Stop goes on the wire still wins: only the
  local cleanup runs.
*/
test("a cancellation that arrives after the deadline fired, before its Stop is sent, keeps the successor", async () => {
	const peer = await scopedStartPeer("legacy-cancelled");
	const replyArrived = Promise.withResolvers<unknown>();
	const deliverReply = Promise.withResolvers<void>();
	const localRollback = Promise.withResolvers<void>();
	const stopConnecting = Promise.withResolvers<void>();
	const allowStopConnection = Promise.withResolvers<void>();
	const deadline = Promise.withResolvers<() => void>();
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	onTestFinished(async () => {
		deliverReply.resolve();
		allowStopConnection.resolve();
		for (const client of clients) await client.close();
	});
	const backend = new CerastreamBackend({
		connect: async (options) => {
			const client = await connect({ ...options, socketPath: peer.path });
			clients.push(client);
			if (clients.length === 1) {
				// Holds the Start's reply back from its error handler.
				const raw = asRawRequestClient(client, "late-cancellation");
				const request = raw.rawRequest.bind(raw);
				raw.rawRequest = async (method, params) => {
					try {
						return await request(method, params);
					} catch (error) {
						if (method === "start") {
							replyArrived.resolve(error);
							await deliverReply.promise;
						}
						throw error;
					}
				};
			} else {
				// The deadline's Stop connection, held until the reply is known.
				stopConnecting.resolve();
				await allowStopConnection.promise;
			}
			return client;
		},
		getConfig: () => config,
		touchStreamMarker: () => {},
	});
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "late-legacy-cancellation",
		initialLiveness: () => "idle",
		setStreamingStatus: () => {},
		queryRuntime: () => backend.reconcileRuntimeState(),
		stopRuntime: () =>
			new Promise<void>((resolve, reject) => {
				if (!backend.stop(resolve, reject))
					void backend.confirmStop().then(resolve, reject);
			}),
		retryPolicy: {
			maxAttempts: 3,
			totalBudgetMs: 60_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
			attemptTimeoutMs: 10_000,
		},
		scheduleLaunchDeadline: (run, ms) => {
			if (ms === 10_000) deadline.resolve(run);
			return setTimeout(run, ms);
		},
	});
	let launches = 0;
	const starting = session.start({
		origin: "ui",
		launch: ({ attemptId }) => {
			launches++;
			const transaction = createLaunchTransaction(attemptId);
			transaction.register(() => localRollback.resolve());
			return backend.start(config, target, transaction);
		},
	});

	expect(startCancelledByEngine(await replyArrived.promise)).toBe(true);
	expect(peer.physical()).toBe("foreign");
	// The deadline wins the race to the handler and starts its Stop.
	(await deadline.promise)();
	await stopConnecting.promise;
	deliverReply.resolve();
	await localRollback.promise;
	allowStopConnection.resolve();
	const result = await starting;

	expect(peer.stops()).toEqual([]);
	expect(peer.physical()).toBe("foreign");
	expect(launches).toBe(1);
	expect(result).toMatchObject({
		result: "failed",
		failure: { code: "start_attempt_deadline", retriable: false },
	});
	expect(session.snapshot().state).toBe("reconciling");
});

/*
  The reconnect window's Start, as the restart's Start maps it: a Start the
  engine cancelled reads `cancelled`, even when the launch deadline ended it.
  The window then ends quietly instead of backing off and starting again.
*/
test("the reconnect window does not start again after a cancellation the deadline outran", async () => {
	const peer = await scopedStartPeer("legacy-cancelled");
	const deadline = Promise.withResolvers<() => void>();
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	onTestFinished(() => releaseCleanup.resolve());
	const backend = new CerastreamBackend({
		connectOptions: { socketPath: peer.path },
		getConfig: () => config,
		touchStreamMarker: () => {},
	});
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "deadline-window",
		initialLiveness: () => "idle",
		setStreamingStatus: () => {},
		queryRuntime: async () => "idle",
		stopRuntime: async () => {},
		retryPolicy: {
			maxAttempts: 3,
			totalBudgetMs: 60_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
			attemptTimeoutMs: 15_000,
		},
		scheduleLaunchDeadline: (run, ms) => {
			if (ms === 15_000) deadline.resolve(run);
			return setTimeout(run, ms);
		},
	});
	let now = 0;
	const scheduled = new Map<number, () => void>();
	const windowEnded = Promise.withResolvers<void>();
	let launches = 0;
	let spent = 0;
	const window = createStreamReconnect({
		now: () => now,
		schedule: (run, ms) => {
			const at = now + ms;
			scheduled.set(at, run);
			return () => {
				scheduled.delete(at);
			};
		},
		token: () => "window",
		settings: () => ({ enabled: true, maxMs: 120_000 }),
		linkSources: () => ["10.0.0.2"],
		onLinkChange: () => () => {},
		onOperatorStop: () => () => {},
		isStreaming: () => session.snapshot().state === "streaming",
		beginRestart: () => () => {},
		start: async (stillWanted) => {
			let engineCancelled = false;
			const result = await session.start({
				origin: "link-recovery",
				stillWanted,
				onEngineCancelled: () => {
					engineCancelled = true;
				},
				launch: ({ attemptId }) => {
					launches++;
					const transaction = createLaunchTransaction(attemptId);
					transaction.register(async () => {
						cleanupEntered.resolve();
						await releaseCleanup.promise;
					});
					return backend.start(config, target, transaction);
				},
			});
			return engineCancelled ? { result: "cancelled" } : result;
		},
		publish: (status) => {
			if (status === null) windowEnded.resolve();
		},
		announceReconnected: () => {},
		announceExpired: () => {},
		clearExpired: () => {},
		disarmRestoration: () => {},
		rearmRestoration: () => {},
		holdRestoration: () => () => {
			spent++;
		},
		log: () => {},
	});
	onTestFinished(() => window.resetForTest());
	window.afterRestartStartFailed({ totalLoss: true });
	now = 2_000;
	const due = scheduled.get(now);
	scheduled.delete(now);
	due?.();
	await cleanupEntered.promise;
	(await deadline.promise)();
	releaseCleanup.resolve();
	await windowEnded.promise;

	expect(window.status()).toBeNull();
	expect(spent).toBe(1);
	// No retry timer, no deadline timer: nothing is left to start it again.
	expect(scheduled.size).toBe(0);
	expect(launches).toBe(1);
	expect(peer.starts()).toHaveLength(1);
	expect(peer.stops()).toEqual([]);
});
