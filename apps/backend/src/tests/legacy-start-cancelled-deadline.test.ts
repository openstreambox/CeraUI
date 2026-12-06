import { expect, onTestFinished, test } from "bun:test";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { scopedStartPeer } from "./helpers/scoped-start-peer.ts";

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

	const config = {
		max_br: 8000,
		balancer: "adaptive" as const,
		pipeline: "test",
	};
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
		launch: ({ attemptId }) => {
			launches++;
			const transaction = createLaunchTransaction(attemptId);
			// Production registers the sender's teardown before the backend phase.
			transaction.register(async () => {
				cleanupEntered.resolve();
				await releaseCleanup.promise;
			});
			return backend.start(
				config,
				{ pipeline: "test", host: "127.0.0.1", port: 9000, streamid: "test" },
				transaction,
			);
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
	expect(result.result).not.toBe("started");
	// The session observes the engine before it says anything about the device.
	expect(session.snapshot().state).toBe("reconciling");
});
