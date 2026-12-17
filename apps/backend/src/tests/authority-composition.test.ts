import { expect, spyOn, test } from "bun:test";
import { connect } from "@ceralive/cerastream";
import { newBoundStream } from "../modules/streaming/authority-stop.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { recentRelaySession } from "../modules/streaming/recent-relay-session.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import * as registry from "../modules/streaming/streaming-engine.ts";
import { stopGeneration } from "../modules/streaming/streamloop/session.ts";
import {
	authorityEnginePeer,
	INSTANCE_A,
	STREAM_X,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";

test("silence cannot clear an inherited hold on a nonvacant authority peer", async () => {
	const engine = await authorityEnginePeer();
	engine.setFacts({ state: "stopping", stream_id: STREAM_X, vacant: false });
	engine.holdOrdinarySnapshots();
	const backend = new CerastreamBackend({
		connect: async (options) => {
			const client = await connect({ ...options, socketPath: engine.path });
			client.listSwitchTargets = async () => ({ switch_targets: [] });
			return client;
		},
		scheduleTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 20)),
	});
	const session = createStreamSessionOrchestrator({
		initialLiveness: "unknown",
		createAttemptId: () => "review",
		setStreamingStatus: () => {},
		awaitsIdleWitness: () => true,
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		queryRuntime: () => backend.reconcileRuntimeState(),
		stopRuntime: (_generation, _confirmUnknown, request = {}) =>
			backend.settleStop(request, async () => {}) ??
			Promise.reject(new Error("legacy Stop")),
	});
	await session.reconcile();
	expect(backend.authorityPeer()).toBe(true);
	expect(session.streamLiveness()).toBe("unknown");
});

test("a delayed authority connection cannot write after a queued Stop expires", async () => {
	const engine = await authorityEnginePeer();
	engine.setFacts({
		state: "streaming",
		stream_id: STREAM_X,
		vacant: false,
		settled: true,
	});
	engine.handleStop((_params, reply) => {
		engine.setFacts(vacantFacts);
		reply("released");
	});
	const connected = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const backend = new CerastreamBackend({
		connect: async (options) => {
			connected.resolve();
			await release.promise;
			return connect({ ...options, socketPath: engine.path });
		},
		// The unwritten flight still observes until its release deadline.
		scheduleTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 50)),
	});
	const observer = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const originalSettleStop = backend.settleStop.bind(backend);
	spyOn(backend, "settleStop").mockImplementation((request, _sweep, ...args) =>
		originalSettleStop(request, async () => {}, ...args),
	);
	let expired = false;
	try {
		const stopping = stopGeneration(
			1,
			true,
			{
				facts: {
					authority: true,
					cause: "operator",
					target: newBoundStream(INSTANCE_A, STREAM_X, true),
				},
			},
			{
				expired: () => expired,
				remainingMs: () => (expired ? 0 : 100),
			},
		);
		const answered = Promise.allSettled([stopping]);
		await connected.promise;
		expired = true;
		release.resolve();
		await answered;
		expect(engine.stops()).toEqual([]);
	} finally {
		observer.mockRestore();
	}
});

test("vacant authority reconciliation retires owned children and reaches idle", async () => {
	const engine = await authorityEnginePeer();
	const reportedVacant = Promise.withResolvers<void>();
	const config = {
		max_br: 8000,
		balancer: "adaptive" as const,
		pipeline: "test",
	};
	const backend = new CerastreamBackend({
		connect: (options) => connect({ ...options, socketPath: engine.path }),
		getConfig: () => config,
		touchStreamMarker: () => {},
		onEngineStatus: (event) => {
			if (event.state === "idle" && event.vacant === true)
				reportedVacant.resolve();
		},
		onSessionConnectionLost: () => {},
	});
	const observer = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	try {
		await backend.start(config, {
			pipeline: "test",
			host: "127.0.0.1",
			port: 9000,
			streamid: "test",
		});
		engine.setFacts(vacantFacts);
		await reportedVacant.promise;
		const session = createStreamSessionOrchestrator({
			initialLiveness: "unknown",
			createAttemptId: () => "review",
			setStreamingStatus: () => {},
			ownedSessionRemains: () => true,
			streamAuthority: () => backend.authorityPeer(),
			stopTarget: () => backend.stopTarget(),
			queryRuntime: () => backend.reconcileRuntimeState(),
			stopRuntime: stopGeneration,
		});
		await session.reconcile();
		expect(session.streamLiveness()).toBe("idle");
	} finally {
		observer.mockRestore();
	}
});

test("an authority Stop stamps the relay session's end in its sweep", async () => {
	const engine = await authorityEnginePeer();
	engine.setFacts({
		state: "streaming",
		stream_id: STREAM_X,
		vacant: false,
		settled: true,
	});
	engine.handleStop((_params, reply) => {
		engine.setFacts(vacantFacts);
		reply("released");
	});
	const backend = new CerastreamBackend({
		connect: (options) => connect({ ...options, socketPath: engine.path }),
	});
	const observer = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const stamped = spyOn(recentRelaySession, "stopped");
	try {
		await stopGeneration(1, true, {
			facts: {
				authority: true,
				cause: "operator",
				target: newBoundStream(INSTANCE_A, STREAM_X, true),
			},
		});
		expect(engine.stops()).toHaveLength(1);
		expect(stamped).toHaveBeenCalledTimes(1);
	} finally {
		stamped.mockRestore();
		observer.mockRestore();
	}
});
