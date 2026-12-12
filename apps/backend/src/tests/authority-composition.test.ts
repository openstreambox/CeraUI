import { expect, spyOn, test } from "bun:test";
import { connect } from "@ceralive/cerastream";
import type {
	BoundStream,
	StopFacts,
} from "../modules/streaming/authority-stop.ts";
import {
	CerastreamBackend,
	type CerastreamBackendDeps,
} from "../modules/streaming/cerastream-backend.ts";
import { recentRelaySession } from "../modules/streaming/recent-relay-session.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import * as registry from "../modules/streaming/streaming-engine.ts";
import { stopGeneration } from "../modules/streaming/streamloop/session.ts";
import {
	authorityEnginePeer,
	STREAM_X,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";

const config = {
	max_br: 8000,
	balancer: "adaptive" as const,
	pipeline: "test",
};
const destination = {
	pipeline: "test",
	host: "127.0.0.1",
	port: 9000,
	streamid: "test",
};

/** A backend on the fixture engine; `deps` replaces its connection or timers. */
function engineBackend(
	path: string,
	deps: Partial<CerastreamBackendDeps> = {},
): CerastreamBackend {
	return new CerastreamBackend({
		connect: (options) => connect({ ...options, socketPath: path }),
		getConfig: () => config,
		touchStreamMarker: () => {},
		onSessionConnectionLost: () => {},
		...deps,
	});
}

/** Start the stream, so a Stop targets the one this backend bound: the only one it may write to. */
async function bindStream(backend: CerastreamBackend): Promise<BoundStream> {
	await backend.start(config, destination);
	const target = backend.stopTarget();
	if (target === undefined) throw new Error("the Start bound no stream");
	expect(target.id).toBe(STREAM_X);
	return target;
}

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
	engine.handleStop((_params, reply) => {
		engine.setFacts(vacantFacts);
		reply("released");
	});
	const connected = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const backend = engineBackend(engine.path, {
		connect: async (options) => {
			if (held) {
				connected.resolve();
				await release.promise;
			}
			return connect({ ...options, socketPath: engine.path });
		},
		// The unwritten flight still observes until its release deadline.
		scheduleTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 50)),
	});
	const target = await bindStream(backend);
	held = true;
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
				facts: { authority: true, cause: "operator", target },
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
	engine.handleStop((_params, reply) => {
		engine.setFacts(vacantFacts);
		reply("released");
	});
	const backend = engineBackend(engine.path);
	const target = await bindStream(backend);
	const observer = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const stamped = spyOn(recentRelaySession, "stopped");
	try {
		await stopGeneration(1, true, {
			facts: { authority: true, cause: "operator", target },
		});
		expect(engine.stops()).toHaveLength(1);
		expect(stamped).toHaveBeenCalledTimes(1);
	} finally {
		stamped.mockRestore();
		observer.mockRestore();
	}
});

test("a quarantined authority Stop runs its local cleanup without stamping the relay session's end", async () => {
	const engine = await authorityEnginePeer();
	engine.handleStop((_params, reply) => reply("quarantined"));
	const backend = engineBackend(engine.path, {
		scheduleTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 50)),
	});
	const target = await bindStream(backend);
	const observer = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const stamped = spyOn(recentRelaySession, "stopped");
	try {
		const [outcome] = await Promise.allSettled([
			stopGeneration(1, true, {
				facts: { authority: true, cause: "operator", target },
			}),
		]);
		expect(outcome.status).toBe("rejected");
		expect(engine.stops()).toHaveLength(1);
		expect(stamped).not.toHaveBeenCalled();
	} finally {
		stamped.mockRestore();
		observer.mockRestore();
	}
});

test("a person's press joining a queued Stop writes on its own deadline, not on the first caller's expired one", async () => {
	const engine = await authorityEnginePeer();
	engine.handleStop((_params, reply) => {
		engine.setFacts(vacantFacts);
		reply("released");
	});
	const connected = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const backend = engineBackend(engine.path, {
		connect: async (options) => {
			if (held) {
				held = false;
				connected.resolve();
				await release.promise;
			}
			return connect({ ...options, socketPath: engine.path });
		},
		scheduleTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 50)),
	});
	const facts: StopFacts = {
		authority: true,
		cause: "engine_loss",
		target: await bindStream(backend),
	};
	held = true;
	let expired = false;
	const settled = backend.settleStop({ facts }, async () => {}, {
		expired: () => expired,
		remainingMs: () => (expired ? 0 : 100),
	});
	await connected.promise;
	// The first caller got its answer; then a person presses Stop.
	expired = true;
	facts.cause = "operator";
	backend.upgradeBoundStop({ expired: () => false, remainingMs: () => 100 });
	release.resolve();
	await Promise.allSettled([settled]);
	expect(engine.stops()).toEqual([{ attempt_id: STREAM_X, cause: "operator" }]);
});

test("a press's upgrade whose connection returns after the flight settled writes nothing", async () => {
	const engine = await authorityEnginePeer();
	const received = Promise.withResolvers<() => void>();
	engine.handleStop((_params, reply) => {
		received.resolve(() => {
			engine.setFacts(vacantFacts);
			reply("released");
		});
	});
	let gate: Promise<void> | undefined;
	const gated = Promise.withResolvers<void>();
	const backend = engineBackend(engine.path, {
		connect: async (options) => {
			const hold = gate;
			gate = undefined;
			if (hold !== undefined) {
				gated.resolve();
				await hold;
			}
			return connect({ ...options, socketPath: engine.path });
		},
	});
	const facts: StopFacts = {
		authority: true,
		cause: "engine_loss",
		target: await bindStream(backend),
	};
	const settled = backend.settleStop({ facts }, async () => {});
	const answer = await received.promise;
	const late = Promise.withResolvers<void>();
	gate = late.promise;
	facts.cause = "operator";
	backend.upgradeBoundStop({ expired: () => false, remainingMs: () => 100 });
	await gated.promise;
	answer();
	await settled;
	late.resolve();
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(engine.stops()).toHaveLength(1);
	expect(engine.stops()[0]?.cause).not.toBe("operator");
});
