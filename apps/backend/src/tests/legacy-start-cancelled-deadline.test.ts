import { expect, onTestFinished, test } from "bun:test";
import { connect } from "@ceralive/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { startCancelledByEngine } from "../modules/streaming/cerastream-start-attempt.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import { asRawRequestClient } from "../modules/streaming/raw-request.ts";
import { START_PHASE_DEADLINES_MS } from "../modules/streaming/start-lifecycle-timing.ts";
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

test.each([
	["the local phase deadline expires", true, "streaming"],
	["the engine replies starting", false, "starting"],
	["the engine replies streaming", false, "streaming"],
] as const)(
	"an operator Stop settles the reconnect Start RPC when %s",
	async (_label, expirePhase, state) => {
		const peer = await scopedStartPeer("legacy-success");
		const dispatched = Promise.withResolvers<void>();
		const releaseStart = Promise.withResolvers<void>();
		onTestFinished(() => releaseStart.resolve());
		let phaseDeadline: (() => void) | undefined;
		let waitedForPlaying = false;
		let firstClient = true;
		const backend = new CerastreamBackend({
			connect: async (options) => {
				const client = await connect({ ...options, socketPath: peer.path });
				if (firstClient) {
					firstClient = false;
					const raw = asRawRequestClient(client, "delayed-start");
					const request = raw.rawRequest.bind(raw);
					raw.rawRequest = async (method, params) => {
						if (method === "start") {
							dispatched.resolve();
							await releaseStart.promise;
							await request(method, params);
							return { session_id: "reconnecting", state };
						}
						return request(method, params);
					};
				}
				return client;
			},
			getConfig: () => config,
			touchStreamMarker: () => {},
		});
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "reconnect-start-rpc-deadline",
			setStreamingStatus: () => {},
			queryRuntime: () => backend.reconcileRuntimeState(),
			stopRuntime: backendStop(backend),
		});
		const starting = session.start({
			origin: "link-recovery",
			launch: ({ attemptId }) =>
				backend.start(
					config,
					target,
					createLaunchTransaction(attemptId, {
						timers: {
							schedule: (callback, delayMs) => {
								phaseDeadline = callback;
								if (delayMs === START_PHASE_DEADLINES_MS["playing-wait"]) {
									waitedForPlaying = true;
									if (state === "starting") queueMicrotask(callback);
								}
								return 1;
							},
							cancel: () => {},
						},
					}),
				),
		});
		await dispatched.promise;
		const stopping = session.stop("operator");
		expect(phaseDeadline).toBeDefined();
		if (expirePhase) phaseDeadline?.();
		const beforeReply = await Promise.race([
			stopping.then(({ result }) => result),
			Bun.sleep(30).then(() => "pending"),
		]);
		releaseStart.resolve();
		expect(await stopping).toEqual({ result: "stopped" });
		expect(await starting).toMatchObject({ result: "cancelled" });
		expect(beforeReply).toBe("pending");
		expect(waitedForPlaying).toBe(false);
		expect(peer.starts()).toEqual([{ method: "start", peer: 1 }]);
		expect(peer.stops()).toEqual([{ method: "stop", peer: 2 }]);
		expect(peer.physical()).toBe("idle");
	},
);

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

type StopRuntime = Parameters<
	typeof createStreamSessionOrchestrator
>[0]["stopRuntime"];

/**
 * The session's Stop: the backend's own, else a confirming one. The request's
 * retirement note and facts come before the deadline, as production passes them.
 */
function backendStop(backend: CerastreamBackend): StopRuntime {
	return (_generation, _confirmUnknown, request = {}, deadline) =>
		new Promise<void>((resolve, reject) => {
			const { noteRetiring, facts } = request;
			if (!backend.stop(resolve, reject, noteRetiring, facts, deadline))
				void backend
					.confirmStop(noteRetiring, facts, deadline)
					.then(resolve, reject);
		});
}

/*
  The first Stop connection after the Start, held, while the Start's cancelled
  reply is held back from its error handler: the deadline's own Stop, or the
  Stop `beforeDeadline` sends. Later connections go through `later`.
*/
async function heldDeadlineStop<Early>(
	later: (connection: number) => Promise<void> = async () => {},
	beforeDeadline?: (
		session: ReturnType<typeof createStreamSessionOrchestrator>,
	) => Early,
	clocks: Pick<
		Parameters<typeof createStreamSessionOrchestrator>[0],
		"now" | "scheduleTimeout"
	> = {},
	stopRuntime: (backend: CerastreamBackend) => StopRuntime = (backend) =>
		backendStop(backend),
	scheduleBackendTimeout: (
		run: () => void,
		ms: number,
	) => ReturnType<typeof setTimeout> = setTimeout,
) {
	const peer = await scopedStartPeer("legacy-cancelled");
	const replyArrived = Promise.withResolvers<unknown>();
	const deliverReply = Promise.withResolvers<void>();
	const localRollback = Promise.withResolvers<void>();
	const stopConnecting = Promise.withResolvers<void>();
	const allowStopConnection = Promise.withResolvers<void>();
	const deadline = Promise.withResolvers<() => void>();
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	let connections = 0;
	onTestFinished(async () => {
		deliverReply.resolve();
		allowStopConnection.resolve();
		for (const client of clients) await client.close();
	});
	const backend = new CerastreamBackend({
		scheduleTimeout: scheduleBackendTimeout,
		connect: async (options) => {
			const connection = ++connections;
			if (connection > 2) await later(connection);
			const client = await connect({ ...options, socketPath: peer.path });
			clients.push(client);
			if (connection === 1) {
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
			} else if (connection === 2) {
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
		stopRuntime: stopRuntime(backend),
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
		...clocks,
	});
	const starting = session.start({
		origin: "ui",
		launch: ({ attemptId }) => {
			const transaction = createLaunchTransaction(attemptId);
			transaction.register(() => localRollback.resolve());
			return backend.start(config, target, transaction);
		},
	});
	expect(startCancelledByEngine(await replyArrived.promise)).toBe(true);
	expect(peer.physical()).toBe("foreign");
	const early = beforeDeadline?.(session);
	// The deadline wins the race to the handler and starts (or joins) a Stop.
	(await deadline.promise)();
	// An earlier Stop still waits for the Start's answer and opens none yet.
	if (beforeDeadline === undefined) await stopConnecting.promise;
	else await new Promise((resolve) => setTimeout(resolve, 20));
	const stopConnectionsWhileUnanswered = connections - 1;
	return {
		stopConnectionsWhileUnanswered,
		peer,
		session,
		starting,
		early,
		/** The cancellation reaches the handler; the deadline's Stop proceeds. */
		cancel: async () => {
			deliverReply.resolve();
			await localRollback.promise;
			allowStopConnection.resolve();
		},
	};
}

/*
  An operator Stop never settles on the deadline's Stop, which the engine's
  cancellation leaves unsent. It sends its own and answers on the engine's ack.
*/
test("an operator Stop during the deadline's withheld Stop stops the device itself", async () => {
	const ownConnecting = Promise.withResolvers<void>();
	const allowOwnConnection = Promise.withResolvers<void>();
	onTestFinished(() => allowOwnConnection.resolve());
	const rig = await heldDeadlineStop(async () => {
		ownConnecting.resolve();
		await allowOwnConnection.promise;
	});
	const stopping = rig.session.stop("operator");
	let answered = false;
	void stopping.then(() => {
		answered = true;
	});
	await rig.cancel();
	await ownConnecting.promise;
	// The deadline's Stop went nowhere, and the operator has no answer yet.
	expect(rig.peer.stops()).toEqual([]);
	expect(answered).toBe(false);
	allowOwnConnection.resolve();
	expect(await stopping).toEqual({ result: "stopped" });
	expect(rig.peer.stops()).toEqual([{ method: "stop", peer: 3 }]);
	expect(rig.peer.physical()).toBe("idle");
	await rig.starting;
});

/*
  The other order: the operator's Stop is already on its way when the deadline
  fires and joins it. That Stop is not the deadline's to withhold.
*/
test("a deadline joining an operator Stop never withholds it", async () => {
	const rig = await heldDeadlineStop(undefined, (session) =>
		session.stop("operator"),
	);
	expect(rig.stopConnectionsWhileUnanswered).toBe(0);
	await rig.cancel();
	expect(await rig.early).toEqual({ result: "stopped" });
	expect(rig.peer.stops()).toEqual([{ method: "stop", peer: 2 }]);
	expect(rig.peer.physical()).toBe("idle");
	await rig.starting;
});

/*
  An operator Stop that waited for the deadline's Stop answers within its own
  deadline. Once it has answered, its Stop never goes on the wire: by then the
  device may run a successor. The stop timers (12 s) are fired by hand.
*/
/** Long enough for a late Stop to reach the test peer if one is sent. */
const wireQuiet = () => new Promise((resolve) => setTimeout(resolve, 100));

function heldStopTimers(...additionalDelays: number[]) {
	let clock = 0;
	const stopTimers: Array<() => void> = [];
	return {
		stopTimers,
		advance: (ms: number) => {
			clock += ms;
		},
		clocks: {
			now: () => clock,
			scheduleTimeout: (run: () => void, ms: number) => {
				if (ms !== 12_000 && !additionalDelays.includes(ms))
					return setTimeout(run, ms);
				stopTimers.push(run);
				return 0;
			},
		},
	};
}

test("an operator Stop that timed out while the deadline's Stop ran is never sent", async () => {
	const timers = heldStopTimers();
	const rig = await heldDeadlineStop(async () => {}, undefined, timers.clocks);
	const stopping = rig.session.stop("operator");
	// The deadline's flight armed the first stop timer, the operator's the last.
	timers.stopTimers.at(-1)?.();
	expect(await stopping).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	await rig.cancel();
	await rig.starting;
	await wireQuiet();
	expect(rig.peer.stops()).toEqual([]);
	expect(rig.peer.physical()).toBe("foreign");
});

test("an operator Stop whose connection outlasts what is left of its deadline is not sent", async () => {
	const timers = heldStopTimers();
	const ownConnecting = Promise.withResolvers<void>();
	const allowOwnConnection = Promise.withResolvers<void>();
	onTestFinished(() => allowOwnConnection.resolve());
	const rig = await heldDeadlineStop(
		async () => {
			ownConnecting.resolve();
			await allowOwnConnection.promise;
		},
		undefined,
		timers.clocks,
	);
	const stopping = rig.session.stop("operator");
	// The deadline's flight settles in time, with 50 ms of the Stop's 12 s left.
	timers.advance(11_950);
	await rig.cancel();
	await ownConnecting.promise;
	expect(await stopping).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	allowOwnConnection.resolve();
	await rig.starting;
	await wireQuiet();
	expect(rig.peer.stops()).toEqual([]);
	expect(rig.peer.physical()).toBe("foreign");
});

test("an operator Stop stays off the wire when the cleanup timer answers first", async () => {
	const remainingMs = 50;
	const timers = heldStopTimers(remainingMs);
	const ownConnecting = Promise.withResolvers<void>();
	const allowOwnConnection = Promise.withResolvers<void>();
	const backendTimerArmed = Promise.withResolvers<void>();
	const ownSettled = Promise.withResolvers<void>();
	onTestFinished(() => allowOwnConnection.resolve());
	const rig = await heldDeadlineStop(
		async () => {
			ownConnecting.resolve();
			await allowOwnConnection.promise;
		},
		undefined,
		timers.clocks,
		(backend) => {
			const stop = backendStop(backend);
			return (...args) => {
				const stopping = stop(...args);
				if (args[3] !== undefined)
					void stopping.then(ownSettled.resolve, ownSettled.resolve);
				return stopping;
			};
		},
		(run, ms) => {
			if (ms !== remainingMs) return setTimeout(run, ms);
			// Keep the request timeout pending while the cleanup timer answers.
			backendTimerArmed.resolve();
			return setTimeout(() => {}, 0);
		},
	);
	const stopping = rig.session.stop("operator");
	timers.advance(12_000 - remainingMs);
	await rig.cancel();
	await ownConnecting.promise;
	await backendTimerArmed.promise;
	timers.advance(remainingMs);
	// The deadline flight, the wait for the Start's answer and the waiting
	// caller armed the first three timers.
	// Only the timer around submitted cleanup fires before the connection opens.
	expect(timers.stopTimers).toHaveLength(4);
	timers.stopTimers[3]?.();
	expect(await stopping).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	allowOwnConnection.resolve();
	await ownSettled.promise;
	await rig.starting;
	expect(rig.peer.stops()).toEqual([]);
	expect(rig.peer.physical()).toBe("foreign");
});

/*
  The operator Stop's deadline is that one Stop's. What its flight starts and
  outlives it (a status listener, resource retirement) keeps its async context,
  but a Stop sent from there is a request of its own, not one past the
  operator's deadline.
*/
test("a Stop started later from inside an operator Stop's flight is not refused", async () => {
	const timers = heldStopTimers();
	const lateStop = Promise.withResolvers<void>();
	let stopRuns = 0;
	const rig = await heldDeadlineStop(
		async (connection) => {
			// Longer than the operator's spent deadline would leave it.
			if (connection === 4) await new Promise((r) => setTimeout(r, 20));
		},
		undefined,
		timers.clocks,
		(backend) => {
			const stop = backendStop(backend);
			return (...args) => {
				const stopping = stop(...args);
				// The deadline's flight runs first, then the operator's.
				if (++stopRuns === 2)
					void stopping.then(() => {
						timers.advance(12_000);
						lateStop.resolve(backend.confirmStop());
					});
				return stopping;
			};
		},
	);
	const stopping = rig.session.stop("operator");
	await rig.cancel();
	expect(await stopping).toEqual({ result: "stopped" });
	// Settles with the later Stop's own answer.
	await lateStop.promise;
	expect(rig.peer.stops()).toEqual([
		{ method: "stop", peer: 3 },
		{ method: "stop", peer: 4 },
	]);
	await rig.starting;
});

/*
  The other way round: an unrelated Stop that work inside the operator's flight
  starts before the operator's own Stop goes out (a status callback, an
  observer during the runtime query) has its own budget. It never spends the
  operator's deadline, so the operator's Stop still is not sent once the
  operator has its `stop_timeout`.
*/
test("an unrelated Stop started first inside an operator Stop's flight leaves the operator's deadline in force", async () => {
	const timers = heldStopTimers();
	const hold = Promise.withResolvers<void>();
	onTestFinished(() => hold.resolve());
	const unrelatedConnecting = Promise.withResolvers<void>();
	const ownConnecting = Promise.withResolvers<void>();
	const unrelated = Promise.withResolvers<void>();
	let stopRuns = 0;
	const rig = await heldDeadlineStop(
		async (connection) => {
			if (connection === 3) unrelatedConnecting.resolve();
			if (connection === 4) ownConnecting.resolve();
			await hold.promise;
		},
		undefined,
		timers.clocks,
		(backend) => {
			const stop = backendStop(backend);
			return (...args) => {
				// The deadline's flight runs first, then the operator's.
				if (++stopRuns === 2) unrelated.resolve(backend.confirmStop());
				return stop(...args);
			};
		},
	);
	const stopping = rig.session.stop("operator");
	await rig.cancel();
	await unrelatedConnecting.promise;
	await ownConnecting.promise;
	// The operator's own deadline, armed after the deadline flight's and the
	// wait for the Start's answer.
	timers.stopTimers[2]?.();
	expect(await stopping).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	hold.resolve();
	await unrelated.promise;
	await rig.starting;
	await wireQuiet();
	expect(rig.peer.stops()).toEqual([{ method: "stop", peer: 3 }]);
});

test("an operator Stop the engine never answers is a failure, not stopped", async () => {
	const rig = await heldDeadlineStop(async () => {
		throw new Error("engine unreachable");
	});
	const stopping = rig.session.stop("operator");
	await rig.cancel();
	expect(await stopping).toMatchObject({ result: "stop_failed" });
	expect(rig.peer.stops()).toEqual([]);
	expect(rig.peer.physical()).toBe("foreign");
	await rig.starting;
});

/*
  The deadline's terminal failure still reaches the support log, but a Start
  the engine had cancelled raises no failure notice.
*/
test("a known cancellation the deadline outran raises no failure notice", async () => {
	const peer = await scopedStartPeer("legacy-cancelled");
	const deadline = Promise.withResolvers<() => void>();
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	onTestFinished(() => releaseCleanup.resolve());
	const reports: Array<{ code: string; notify: boolean }> = [];

	const backend = new CerastreamBackend({
		connectOptions: { socketPath: peer.path },
		getConfig: () => config,
		touchStreamMarker: () => {},
	});
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "legacy-cancelled-deadline",
		reportTerminalFailure: (diagnostic, options) => {
			reports.push({
				code: String(diagnostic.code),
				notify: options?.notify !== false,
			});
		},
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
		origin: "restoration",
		launch: ({ attemptId }) => {
			const transaction = createLaunchTransaction(attemptId);
			transaction.register(async () => {
				cleanupEntered.resolve();
				await releaseCleanup.promise;
			});
			return backend.start(config, target, transaction);
		},
	});

	await cleanupEntered.promise;
	(await deadline.promise)();
	releaseCleanup.resolve();
	expect(await starting).toMatchObject({
		result: "failed",
		failure: { code: "start_attempt_deadline", retriable: false },
	});
	expect(reports).toEqual([{ code: "start_attempt_deadline", notify: false }]);
});

/*
  The deadline learns of the cancellation where the Start's error is
  classified, not when the launch settles after its rollback. A rollback that
  outlasts the cleanup bound ends in `start_cleanup_timeout`, and it still
  carries the cancellation, so no automatic caller starts again.
*/
test("a cancellation known before a rollback outlasts the cleanup bound still reaches the caller", async () => {
	const peer = await scopedStartPeer("legacy-cancelled");
	const deadline = Promise.withResolvers<() => void>();
	const cleanupDeadline = Promise.withResolvers<() => void>();
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	onTestFinished(() => releaseCleanup.resolve());
	let heardCancelled = 0;

	const backend = new CerastreamBackend({
		connectOptions: { socketPath: peer.path },
		getConfig: () => config,
		touchStreamMarker: () => {},
	});
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "legacy-cancelled-deadline",
		stopDeadlineMs: 12_000,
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
			if (ms === 12_000) cleanupDeadline.resolve(run);
			return setTimeout(run, 60_000);
		},
	});
	const starting = session.start({
		origin: "ui",
		onEngineCancelled: () => {
			heardCancelled++;
		},
		launch: ({ attemptId }) => {
			const transaction = createLaunchTransaction(attemptId);
			transaction.register(async () => {
				cleanupEntered.resolve();
				await releaseCleanup.promise;
			});
			return backend.start(config, target, transaction);
		},
	});

	await cleanupEntered.promise;
	(await deadline.promise)();
	(await cleanupDeadline.promise)();
	const result = await starting;
	releaseCleanup.resolve();

	expect(peer.stops()).toEqual([]);
	expect(result).toMatchObject({
		result: "failed",
		failure: { code: "start_cleanup_timeout", retriable: false },
	});
	expect(heardCancelled).toBe(1);
});
