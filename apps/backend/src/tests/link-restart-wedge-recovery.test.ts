/*
  A wedged engine under an operator Stop or the automatic link restart's own Stop.

  The engine can deadlock while it drains a pipeline that just had an input
  reattached: the Stop never settles and ends in `stop_timeout`, and only a
  restart of the engine process clears it. When that happens to the Stop the
  automatic link restart issued, the engine is restarted once, the session
  settles idle under that Stop, and the restart starts the stream again.

  An operator Stop that times out on the wedge itself gets the same recovery,
  under the same hold-off and budget, and starts nothing afterwards. An operator
  Stop that joins the link restart's Stop, or arrives during its recovery, takes
  that recovery over: the same one engine restart, the answer once it is done,
  and no Start. A Stop that settled late (the
  engine proves idle, or the Stop's cleanup confirms it) is not a wedge: the
  session settles idle under it and the restart goes on to its Start without
  an engine restart. A restart already in flight
  (the engine process changed under the Stop) is not raced. One restart per
  wedge, and a hold-off between restarts: a wedge inside it waits for it.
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
	handleTerminationSignal,
	isShuttingDown,
	resetShutdownForTest,
} from "../helpers/shutdown.ts";
import {
	type ArmedStreamMarkerDeps,
	decideStreamRestoration,
	holdArmedStreamMarker,
	noteStreamStopped,
	readArmedStreamMarker,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import {
	type ConnectionRestartDeps,
	connectionRestartDeps,
	createAutoRestart,
} from "../modules/streaming/connection-restart.ts";
import { createWedgeRecovery } from "../modules/streaming/engine-wedge-recovery.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
	WEDGE_CLEANUP_WAIT_MS,
	WEDGE_RELEASED_LATE,
	WEDGE_RELEASED_SENDER_REMAINS,
	WEDGE_RESTART_BUDGET,
	WEDGE_RESTART_BUDGET_WINDOW_MS,
	WEDGE_RESTART_HOLD_OFF_MS,
	WEDGE_RESTART_SHORT_HOLD_OFF_MS,
	type WedgeProbe,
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
	let clock = 1_000_000;
	let wedged = true;
	let probe: WedgeProbe = "wedged";
	let restartFails = false;
	let onProbe: (() => void) | undefined;
	let onRestart: (() => Promise<void>) | undefined;
	let onStop: (() => void) | undefined;
	// Hold-off waits (over 12 s, above the Stop deadline and the 10 s cleanup
	// and reconcile waits): kept here so a test runs them, every other timer
	// is real.
	const holdOffs: Array<{ readonly ms: number; readonly run: () => void }> = [];
	const stops: Array<string | undefined> = [];
	const probes: number[] = [];
	const origins: string[] = [];
	const calls: string[] = [];
	let restarts = 0;
	let ended = 0;
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		now: () => clock,
		scheduleTimeout: (callback, delayMs) => {
			if (delayMs <= 12_000 || delayMs > WEDGE_RESTART_HOLD_OFF_MS)
				return globalThis.setTimeout(callback, delayMs);
			holdOffs.push({ ms: delayMs, run: callback });
			return 0;
		},
		setStreamingStatus: (value) => {
			live = value;
		},
		// A legacy engine: Stop reaches it, and a wedged one never answers.
		stopRuntime: async (_generation, _confirm, request) => {
			stops.push(request?.facts?.cause);
			onStop?.();
			if (!wedged) return;
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			throw new Error("stop_timeout");
		},
		queryRuntime: async () => "idle",
		probeWedgedStop: async ({ admittedAtMs }) => {
			probes.push(admittedAtMs);
			onProbe?.();
			return probe;
		},
		restartWedgedEngine: async (stop) => {
			restarts++;
			await onRestart?.();
			// As in production: the last unit read is followed by this check.
			if (!stop.current()) throw new Error("engine_restart_withdrawn");
			if (restartFails) throw new Error("engine_restart_unconfirmed");
			ended++;
			wedged = false;
		},
		wedgeSettleGraceMs: 0,
		...overrides,
	});
	const start = (
		request: Parameters<typeof session.start>[0],
	): ReturnType<typeof session.start> => {
		origins.push(request.origin);
		return session.start(request);
	};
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
	const restartDeps = async (
		origin: "ui" | "link-recovery",
	): Promise<ConnectionRestartDeps> => ({
		...(await connectionRestartDeps(origin)),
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
	});
	return {
		session,
		calls,
		stops,
		probes,
		origins: () => origins,
		restarts: () => restarts,
		ended: () => ended,
		live: () => live,
		advance: (ms: number) => {
			clock += ms;
		},
		holdOffs: async () => {
			for (let turn = 0; turn < 50 && holdOffs.length === 0; turn++)
				await new Promise((resolve) => setTimeout(resolve, 0));
			return holdOffs.map(({ ms }) => ms);
		},
		endHoldOff: () => {
			const next = holdOffs.shift();
			if (next === undefined) throw new Error("no hold-off wait");
			clock += next.ms;
			next.run();
		},
		wedge: () => {
			wedged = true;
		},
		setProbe: (next: WedgeProbe) => {
			probe = next;
		},
		failRestart: () => {
			restartFails = true;
		},
		duringStop: (callback: () => void) => {
			onStop = callback;
		},
		duringProbe: (callback: () => void) => {
			onProbe = callback;
		},
		duringRestart: (callback: () => Promise<void>) => {
			onRestart = callback;
		},
		startLive: async () => {
			expect((await start({ origin: "ui", launch })).result).toBe("started");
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
		linkRestart: async (options: { readonly inputLost?: boolean } = {}) =>
			createAutoRestart().request(
				session.snapshot().generation,
				await restartDeps("link-recovery"),
				options,
			),
		profilePush: async () => {
			const restart = session.stopForProfileRestart();
			if (typeof restart !== "object") return "no_claim";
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
	};
}

test("a wedged link-restart Stop restarts the engine once and the restart brings the stream back", async () => {
	const f = fixture();
	await f.startLive();
	const generation = f.session.snapshot().generation;
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	expect(await link.done).toBe("started");
	expect(f.restarts()).toBe(1);
	expect(f.probes).toHaveLength(1);
	expect(f.stops).toEqual(["reconfigure"]);
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
	expect(f.session.snapshot()).toEqual({
		state: "streaming",
		generation: generation + 1,
	});
	expect(f.live()).toBe(true);
	// The stream came back on its own: no failure notice, no reconnect window.
	expect(f.calls).toEqual(["announce:new_address"]);
});

test("the idle under a recovered wedge resumes no deferred restoration: the restart is the one Start", async () => {
	let resumed = 0;
	const f = fixture({ onReconciledIdle: () => resumed++ });
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("started");
	expect(f.restarts()).toBe(1);
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
	expect(resumed).toBe(0);
});

test("the restart claim recovers a wedge once; the session reads idle under it", async () => {
	const f = fixture();
	await f.startLive();
	const restart = f.session.stopForProfileRestart();
	if (typeof restart !== "object") throw new Error("expected a restart claim");
	expect(await restart.stopped).toMatchObject({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	expect(f.session.snapshot().state).toBe("stop_failed");
	expect(restart.current()).toBe(false);
	expect(await restart.recoverWedge?.()).toBe(true);
	expect(restart.current()).toBe(true);
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.session.streamLiveness()).toBe("idle");
	expect(f.live()).toBe(false);
	// Single use: the same claim never restarts the engine again.
	expect(await restart.recoverWedge?.()).toBe(false);
	expect(f.restarts()).toBe(1);
});

test("a second wedge soon after a restart waits only the short hold-off, then is restarted", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(f.restarts()).toBe(1);

	// The engine wedges again 5 s later.
	f.wedge();
	f.advance(5_000);
	const held = await f.linkRestart();
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_SHORT_HOLD_OFF_MS - 5_000]);
	expect(f.restarts()).toBe(1);
	expect(f.session.snapshot().state).toBe("stop_failed");
	// Nothing is examined or restarted before the hold-off ends.
	expect(f.probes).toHaveLength(1);

	f.endHoldOff();
	expect(await held.done).toBe("started");
	expect(f.restarts()).toBe(2);
	expect(f.probes).toHaveLength(2);
	expect(f.session.snapshot().state).toBe("streaming");
	expect(f.calls).not.toContain("failed:stop");
});

test("an operator Stop while a wedge waits out the hold-off takes the recovery over: one engine restart and no Start", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	f.calls.length = 0;
	f.wedge();
	const held = await f.linkRestart();
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_SHORT_HOLD_OFF_MS]);
	const origins = f.origins().length;

	const stop = f.session.stop("operator");
	const again = f.session.stop("operator");
	// The press neither shortens the hold-off nor adds one of its own.
	expect(await f.holdOffs()).toHaveLength(1);
	expect(f.restarts()).toBe(1);
	f.endHoldOff();
	expect(await stop).toEqual({ result: "stopped" });
	expect(await again).toEqual({ result: "stopped" });
	expect(await held.done).toBe("cancelled");
	expect(f.restarts()).toBe(2);
	expect(f.probes).toHaveLength(2);
	expect(f.stops).toEqual(["reconfigure", "reconfigure"]);
	expect(f.origins()).toHaveLength(origins);
	expect(f.calls).toEqual([]);
	expect(f.session.snapshot().state).toBe("idle");
});

test("after the short hold-off a new wedge is restarted at once", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	f.wedge();
	f.advance(WEDGE_RESTART_SHORT_HOLD_OFF_MS);
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(f.restarts()).toBe(2);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("a wedge after two restarts in the window waits the long hold-off", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	f.wedge();
	f.advance(25_000);
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(f.restarts()).toBe(2);

	f.wedge();
	f.advance(5_000);
	const held = await f.linkRestart();
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_HOLD_OFF_MS - 5_000]);
	expect(f.restarts()).toBe(2);
	f.endHoldOff();
	expect(await held.done).toBe("started");
	expect(f.restarts()).toBe(3);
});

// Restarts as close together as the back-off lets them come.
const restartAtBudget = async (f: ReturnType<typeof fixture>) => {
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	for (let restart = 2; restart <= WEDGE_RESTART_BUDGET; restart++) {
		f.wedge();
		f.advance(
			restart === 2
				? WEDGE_RESTART_SHORT_HOLD_OFF_MS
				: WEDGE_RESTART_HOLD_OFF_MS,
		);
		expect(await (await f.linkRestart()).done).toBe("started");
	}
	expect(f.restarts()).toBe(WEDGE_RESTART_BUDGET);
};

test("a wedge past the restart budget is left failed: no probe, no restart and no Start", async () => {
	const f = fixture();
	await restartAtBudget(f);
	const probes = f.probes.length;
	const origins = f.origins().length;

	f.wedge();
	f.advance(WEDGE_RESTART_HOLD_OFF_MS);
	const link = await f.linkRestart();
	expect(await link.done).toBe("stop_failed");
	expect(await f.holdOffs()).toEqual([]);
	expect(f.restarts()).toBe(WEDGE_RESTART_BUDGET);
	expect(f.probes).toHaveLength(probes);
	expect(f.origins()).toHaveLength(origins);
	expect(f.session.snapshot().state).toBe("stop_failed");
});

test("a restart that leaves the budget window frees its place", async () => {
	// The budget's restarts span 20 s plus three long hold-offs; the first
	// leaves the window this long after the last.
	const span = WEDGE_RESTART_SHORT_HOLD_OFF_MS + 3 * WEDGE_RESTART_HOLD_OFF_MS;

	const early = fixture();
	await restartAtBudget(early);
	early.wedge();
	early.advance(WEDGE_RESTART_BUDGET_WINDOW_MS - span - 1);
	expect(await (await early.linkRestart()).done).toBe("stop_failed");
	expect(early.restarts()).toBe(WEDGE_RESTART_BUDGET);

	const f = fixture();
	await restartAtBudget(f);
	f.wedge();
	f.advance(WEDGE_RESTART_BUDGET_WINDOW_MS - span);
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(f.restarts()).toBe(WEDGE_RESTART_BUDGET + 1);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("restarts older than the window no longer lengthen the hold-off", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	f.wedge();
	f.advance(WEDGE_RESTART_SHORT_HOLD_OFF_MS);
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(f.restarts()).toBe(2);

	// Both restarts leave the window; the next pair backs off short again.
	f.wedge();
	f.advance(WEDGE_RESTART_BUDGET_WINDOW_MS);
	expect(await (await f.linkRestart()).done).toBe("started");
	f.wedge();
	f.advance(5_000);
	const held = await f.linkRestart();
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_SHORT_HOLD_OFF_MS - 5_000]);
	f.endHoldOff();
	expect(await held.done).toBe("started");
	expect(f.restarts()).toBe(4);
});

test("a hold-off that is waiting shortens once the oldest restart leaves the window", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	f.wedge();
	f.advance(WEDGE_RESTART_BUDGET_WINDOW_MS - 25_000);
	expect(await (await f.linkRestart()).done).toBe("started");

	// Two restarts in the window call for the long hold-off, but the first
	// leaves the window 15 s from now, and the short one has run out by then.
	f.wedge();
	f.advance(10_000);
	const held = await f.linkRestart();
	expect(await f.holdOffs()).toEqual([15_000]);
	f.endHoldOff();
	expect(await held.done).toBe("started");
	expect(f.restarts()).toBe(3);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("a restart called off before the engine is touched, because the engine proved idle, keeps no place in the budget", async () => {
	let calledOff = 0;
	let ended = 0;
	const f = fixture({
		restartWedgedEngine: async () => {
			if (calledOff < WEDGE_RESTART_BUDGET) {
				calledOff++;
				throw new Error(WEDGE_RELEASED_LATE);
			}
			ended++;
		},
	});
	await f.startLive();
	for (let wedge = 0; wedge < WEDGE_RESTART_BUDGET; wedge++) {
		expect(await (await f.linkRestart()).done).toBe("started");
		f.advance(WEDGE_RESTART_HOLD_OFF_MS + 15_000);
	}
	expect({ calledOff, ended }).toEqual({
		calledOff: WEDGE_RESTART_BUDGET,
		ended: 0,
	});

	// The first wedge that needs an engine restart still gets one at once.
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(ended).toBe(1);
	expect(f.probes).toHaveLength(WEDGE_RESTART_BUDGET + 1);
});

test("a restart called off by a late release keeps no place in the budget while a sender remains", async () => {
	let calledOff = false;
	let ended = 0;
	let senderRemains = false;
	const f = fixture({
		// Once the sender has cleared, the idle engine confirms the Stop.
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.observeOnly && !senderRemains) return;
			if (request?.facts !== undefined)
				request.facts.legacy ??= { instance: undefined };
			throw new Error("stop_timeout");
		},
		restartWedgedEngine: async () => {
			if (calledOff) {
				senderRemains = true;
				throw new Error(WEDGE_RELEASED_SENDER_REMAINS);
			}
			ended++;
		},
	});
	for (let wedge = 1; wedge < WEDGE_RESTART_BUDGET; wedge++) {
		await f.startLive();
		expect((await f.session.stop("operator")).result).toBe("stopped");
		f.advance(WEDGE_RESTART_HOLD_OFF_MS + 15_000);
	}

	calledOff = true;
	await f.startLive();
	// The idle engine was not ended, and the sender keeps the Stop failed.
	expect((await f.session.stop("operator")).result).toBe("stop_failed");
	expect(ended).toBe(WEDGE_RESTART_BUDGET - 1);

	calledOff = false;
	senderRemains = false;
	await f.session.reconcile();
	expect(f.session.snapshot().state).toBe("idle");
	f.advance(WEDGE_RESTART_HOLD_OFF_MS + 15_000);

	// The last place in the budget is still free for an engine that needs it.
	await f.startLive();
	expect((await f.session.stop("operator")).result).toBe("stopped");
	expect(ended).toBe(WEDGE_RESTART_BUDGET);
});

test("a successor's Idle that hands admission back after the wedge recovery gave up reopens admission", async () => {
	const handback = Promise.withResolvers<void>();
	let first = true;
	const f = fixture({
		stopDeadlineMs: 40,
		// The recovery's wait for the Stop's cleanup ends at once.
		scheduleTimeout: (callback, delayMs) =>
			globalThis.setTimeout(
				callback,
				delayMs === WEDGE_CLEANUP_WAIT_MS ? 0 : delayMs,
			),
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			if (!first) return;
			first = false;
			// The legacy Stop's admission check finds a replacement's Idle only
			// after the recovery stopped waiting for the cleanup.
			await handback.promise;
			request?.noteAdmissionHandback?.();
		},
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("stop_failed");
	expect(f.session.snapshot().state).toBe("stop_failed");

	handback.resolve();
	await new Promise((resolve) => setTimeout(resolve, 20));
	// As before the deadline: the handback reopens admission, nothing restarts.
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.probes).toEqual([]);
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
});

test("an operator Stop that times out on a wedged engine restarts it once, reports stopped and starts nothing", async () => {
	const f = fixture();
	await f.startLive();
	const generation = f.session.snapshot().generation;
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(f.probes).toHaveLength(1);
	expect(f.restarts()).toBe(1);
	expect(f.stops).toEqual(["operator"]);
	expect(f.session.snapshot()).toEqual({ state: "idle", generation });
	expect(f.session.streamLiveness()).toBe("idle");
	expect(f.live()).toBe(false);
	expect(f.origins()).toEqual(["ui"]);

	// The next manual Start runs.
	await f.startLive();
	expect(f.session.snapshot().state).toBe("streaming");
});

test("during an operator Stop's recovery a Start is refused and a second press shares the one restart", async () => {
	const f = fixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	f.duringRestart(async () => {
		entered.resolve();
		await release.promise;
	});
	await f.startLive();
	const stop = f.session.stop("operator");
	await entered.promise;
	expect(
		await f.session.start({ origin: "ui", launch: async () => {} }),
	).toMatchObject({ result: "busy" });
	const again = f.session.stop("operator");
	release.resolve();
	expect(await stop).toEqual({ result: "stopped" });
	expect(await again).toEqual({ result: "stopped" });
	expect(f.restarts()).toBe(1);
	expect(f.stops).toEqual(["operator"]);
});

test("a link restart asked for during an operator Stop's recovery starts nothing", async () => {
	const f = fixture();
	const asked = Promise.withResolvers<void>();
	let link: Awaited<ReturnType<typeof f.linkRestart>> | undefined;
	f.duringRestart(async () => {
		link = await f.linkRestart();
		asked.resolve();
	});
	await f.startLive();
	const stop = f.session.stop("operator");
	await asked.promise;
	expect(await stop).toEqual({ result: "stopped" });
	if (link !== undefined) expect(await link.done).not.toBe("started");
	expect(f.restarts()).toBe(1);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
});

test.each([
	["replaced", false, 0],
	["unknown", false, 0],
	["wedged", true, 1],
] as const)(
	"an operator Stop stays failed when the probe says %s (restart fails: %s)",
	async (probe, restartFails, restarts) => {
		const f = fixture();
		f.setProbe(probe);
		if (restartFails) f.failRestart();
		await f.startLive();
		expect(await f.session.stop("operator")).toEqual({
			result: "stop_failed",
			reason: "stop_timeout",
		});
		expect(f.session.snapshot().state).toBe("stop_failed");
		// A retry reads the unresolved Stop: it never restarts the engine again.
		expect((await f.session.stop("operator")).result).toBe("stop_failed");
		expect(f.restarts()).toBe(restarts);
		expect(f.origins()).toEqual(["ui"]);
	},
);

test("an operator Stop the engine settled late is stopped without an engine restart", async () => {
	const f = fixture();
	f.setProbe("released");
	await f.startLive();
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(f.restarts()).toBe(0);
	expect(f.session.snapshot().state).toBe("idle");
});

test("an engine that settled late does not make an operator Stop stopped while a sender remains", async () => {
	let cleared = true;
	let ended = 0;
	let unprotected = 0;
	const recovery = createWedgeRecovery({
		running: async () => ({
			invocation: "a".repeat(32),
			mainPid: 123,
			startedAtMs: 2_000,
		}),
		ask: async () => "none",
		restart: async () => {
			ended++;
		},
		senderCleared: () => cleared,
	});
	const f = fixture({
		probeWedgedStop: recovery.probe,
		restartWedgedEngine: recovery.restart,
		unmarkStreamingForOta: () => {
			unprotected++;
			return true;
		},
	});
	await f.startLive();
	cleared = false;
	expect(await f.session.stop("operator")).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	expect(f.session.snapshot().state).toBe("stop_failed");
	expect({ ended, unprotected }).toEqual({ ended: 0, unprotected: 0 });
});

test("an operator Stop pressed while a reconcile reads the engine still recovers a wedge", async () => {
	const read = Promise.withResolvers<"streaming">();
	const f = fixture({ queryRuntime: () => read.promise });
	await f.startLive();
	const reconciled = f.session.reconcile();
	expect(f.session.snapshot().state).toBe("reconciling");
	const stop = f.session.stop("operator");
	read.resolve("streaming");
	await reconciled;
	expect(await stop).toEqual({ result: "stopped" });
	expect(f.stops).toEqual(["operator"]);
	expect(f.probes).toHaveLength(1);
	expect(f.restarts()).toBe(1);
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.origins()).toEqual(["ui"]);
});

test.each(["operator", "link-recovery"] as const)(
	"a backend that shuts down during the hold-off ends no engine (%s)",
	async (cause) => {
		const f = fixture({ shuttingDown: isShuttingDown });
		await f.startLive();
		expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
		await f.startLive();
		f.wedge();
		const stopped =
			cause === "operator"
				? f.session.stop("operator").then(({ result }) => result)
				: (await f.linkRestart()).done;
		expect(await f.holdOffs()).toHaveLength(1);
		const drain = Promise.withResolvers<void>();
		const exited = Promise.withResolvers<void>();
		try {
			handleTerminationSignal("SIGTERM", {
				gracefulShutdown: async () => {},
				stopSrtIngest: () => drain.promise,
				stopDmesgWatchers: () => {},
				exit: () => exited.resolve(),
			});
			f.endHoldOff();
			expect(await stopped).toBe("stop_failed");
			expect(f.probes).toHaveLength(1);
			expect(f.ended()).toBe(1);
		} finally {
			drain.resolve();
			await exited.promise;
			resetShutdownForTest();
		}
	},
);

test("a shutdown that begins while the restart reads the engine unit withdraws it", async () => {
	let shuttingDown = false;
	const f = fixture({ shuttingDown: () => shuttingDown });
	f.duringRestart(async () => {
		shuttingDown = true;
	});
	await f.startLive();
	expect((await f.session.stop("operator")).result).toBe("stop_failed");
	expect(f.restarts()).toBe(1);
	expect(f.ended()).toBe(0);
	expect(f.session.snapshot().state).toBe("stop_failed");
});

test("an operator Stop on an authority peer never restarts the engine", async () => {
	const f = fixture({ streamAuthority: () => true });
	await f.startLive();
	expect((await f.session.stop("operator")).result).toBe("stop_failed");
	expect(f.probes).toEqual([]);
	expect(f.restarts()).toBe(0);
});

test("an operator Stop shares the link restart's hold-off and waits it out", async () => {
	const f = fixture();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	f.wedge();
	const stop = f.session.stop("operator");
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_SHORT_HOLD_OFF_MS]);
	expect(f.restarts()).toBe(1);
	f.endHoldOff();
	expect(await stop).toEqual({ result: "stopped" });
	expect(f.restarts()).toBe(2);
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
});

test("a Stop released during its hold-off does not answer for the next stream's Stop", async () => {
	let readable = false;
	const stops: string[] = [];
	const f = fixture({
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.observeOnly && readable) return;
			stops.push(request?.observeOnly ? "read" : "stop");
			if (request?.facts !== undefined)
				request.facts.legacy ??= { instance: undefined };
			throw new Error("stop_timeout");
		},
	});
	await f.startLive();
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	await f.startLive();
	const held = f.session.stop("operator");
	expect(await f.holdOffs()).toHaveLength(1);
	readable = true;
	await f.session.reconcile();
	expect(f.session.snapshot().state).toBe("idle");
	await f.startLive();
	const next = f.session.stop("operator");
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect(stops.filter((kind) => kind === "stop")).toHaveLength(3);
	f.endHoldOff();
	expect(await held).toEqual({ result: "stopped" });
	f.endHoldOff();
	expect(await next).toEqual({ result: "stopped" });
	expect(f.restarts()).toBe(2);
});

test("an operator Stop that joins the link restart's Stop before its timeout recovers the wedge once and starts nothing", async () => {
	const f = fixture();
	await f.startLive();
	const generation = f.session.snapshot().generation;
	let stop: ReturnType<typeof f.session.stop> | undefined;
	f.duringStop(() => {
		stop = f.session.stop("operator");
	});
	const link = await f.linkRestart();
	expect(await link.done).toBe("cancelled");
	expect(await stop).toEqual({ result: "stopped" });
	expect(f.stops).toEqual(["reconfigure"]);
	expect(f.probes).toHaveLength(1);
	expect(f.ended()).toBe(1);
	expect(f.session.snapshot()).toEqual({ state: "idle", generation });
	expect(f.live()).toBe(false);
	expect(f.origins()).toEqual(["ui"]);
	// No failure notice for a session that stopped, and no reconnect window.
	expect(f.calls).toEqual([]);
});

test("an operator Stop over a link-restart Stop parked behind a camera transition shares its recovery", async () => {
	const f = fixture();
	await f.startLive();
	f.suspend();
	const link = await f.linkRestart();
	const stop = f.session.stop("operator");
	f.resume();
	expect(await stop).toEqual({ result: "stopped" });
	expect(await link.done).toBe("cancelled");
	expect(f.probes).toHaveLength(1);
	expect(f.ended()).toBe(1);
	expect(f.origins()).toEqual(["ui"]);
});

test("an operator Stop during the wedge probe takes the recovery over: one engine restart and no Start", async () => {
	const f = fixture();
	await f.startLive();
	let stop: ReturnType<typeof f.session.stop> | undefined;
	f.duringProbe(() => {
		stop = f.session.stop("operator");
	});
	const link = await f.linkRestart();
	expect(await link.done).toBe("cancelled");
	expect(await stop).toEqual({ result: "stopped" });
	expect(f.probes).toHaveLength(1);
	expect(f.ended()).toBe(1);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.calls).toEqual([]);
});

/** Ends the wedged Stop's wait on request; a release read afterwards runs `read`. */
function heldStop(read: () => Promise<void>) {
	const deadline = Promise.withResolvers<void>();
	const stopRuntime: StreamSessionOrchestratorDeps["stopRuntime"] = async (
		_generation,
		_confirm,
		request,
	) => {
		if (request?.observeOnly) return read();
		if (request?.facts !== undefined)
			request.facts.legacy = { instance: undefined };
		await deadline.promise;
		throw new Error("stop_timeout");
	};
	return { stopRuntime, timeOut: () => deadline.resolve() };
}

test("an operator Stop between the link restart's timed-out Stop and its recovery takes the recovery over", async () => {
	let reads = 0;
	const held = heldStop(async () => {
		reads++;
		throw new Error("release_unproven");
	});
	const f = fixture({ stopRuntime: held.stopRuntime });
	await f.startLive();
	const link = await f.linkRestart();
	const joined = f.session.stopForProfileRestart();
	if (typeof joined !== "object") throw new Error("expected the joined Stop");
	// Runs as soon as the Stop settles, before the restart asks for the recovery.
	const stop = joined.stopped.then(() => f.session.stop("operator"));
	held.timeOut();
	expect(await stop).toEqual({ result: "stopped" });
	expect(await link.done).toBe("cancelled");
	expect(reads).toBe(0);
	expect(f.probes).toHaveLength(1);
	expect(f.ended()).toBe(1);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
});

test.each(["link restart", "operator"] as const)(
	"an operator Stop pressed while the %s's Stop reports its timeout shares the one recovery",
	async (first) => {
		let stop: ReturnType<typeof f.session.stop> | undefined;
		const f = fixture({
			onStopFailed: () => {
				stop ??= f.session.stop("operator");
			},
		});
		await f.startLive();
		if (first === "operator")
			expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
		else expect(await (await f.linkRestart()).done).toBe("cancelled");
		expect(await stop).toEqual({ result: "stopped" });
		expect(f.stops).toHaveLength(1);
		expect(f.probes).toHaveLength(1);
		expect(f.ended()).toBe(1);
		expect(f.origins()).toEqual(["ui"]);
	},
);

test("an operator Stop well after a timed-out Stop nobody recovers only reads the release", async () => {
	let reads = 0;
	const held = heldStop(async () => {
		reads++;
		throw new Error("release_unproven");
	});
	const f = fixture({ stopRuntime: held.stopRuntime });
	await f.startLive();
	// A profile push's Stop never asks for the recovery.
	const push = f.profilePush();
	held.timeOut();
	expect(await push).toBe("no_claim");
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect(await f.session.stop("operator")).toMatchObject({
		result: "stop_failed",
		reason: "release_unproven",
	});
	expect(reads).toBe(1);
	expect(f.probes).toHaveLength(0);
	expect(f.restarts()).toBe(0);
});

test("an operator Stop that took a recovery over uses one place in the budget", async () => {
	const f = fixture();
	await f.startLive();
	let stop: ReturnType<typeof f.session.stop> | undefined;
	f.duringStop(() => {
		stop ??= f.session.stop("operator");
	});
	await (await f.linkRestart()).done;
	expect(await stop).toEqual({ result: "stopped" });

	// After one restart the next wedge waits the short hold-off, not the long.
	await f.startLive();
	f.wedge();
	const next = f.session.stop("operator");
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_SHORT_HOLD_OFF_MS]);
	f.endHoldOff();
	expect(await next).toEqual({ result: "stopped" });
	expect(f.ended()).toBe(2);
});

test("an operator Stop that joins the link restart's Stop past the budget stays failed", async () => {
	const f = fixture();
	await restartAtBudget(f);
	const probes = f.probes.length;
	const origins = f.origins().length;
	f.wedge();
	f.advance(WEDGE_RESTART_HOLD_OFF_MS);
	let stop: ReturnType<typeof f.session.stop> | undefined;
	f.duringStop(() => {
		stop = f.session.stop("operator");
	});
	const link = await f.linkRestart();
	expect(await link.done).toBe("stop_failed");
	expect(await stop).toEqual({
		result: "stop_failed",
		reason: "stop_timeout",
	});
	expect(f.restarts()).toBe(WEDGE_RESTART_BUDGET);
	expect(f.probes).toHaveLength(probes);
	expect(f.origins()).toHaveLength(origins);
	expect(f.session.snapshot().state).toBe("stop_failed");
});

test.each(["duringStop", "duringProbe"] as const)(
	"an operator Stop that took the recovery over (%s) stays failed when the engine restart fails, and it is not tried again",
	async (when) => {
		const f = fixture();
		f.failRestart();
		await f.startLive();
		let stop: ReturnType<typeof f.session.stop> | undefined;
		f[when](() => {
			stop ??= f.session.stop("operator");
		});
		const link = await f.linkRestart();
		expect(await link.done).toBe("stop_failed");
		expect(await stop).toEqual({
			result: "stop_failed",
			reason: "stop_timeout",
		});
		expect((await f.session.stop("operator")).result).toBe("stop_failed");
		expect(f.restarts()).toBe(1);
		expect(f.probes).toHaveLength(1);
		expect(f.origins()).toEqual(["ui"]);
		expect(f.session.snapshot().state).toBe("stop_failed");
	},
);

test("an operator Stop that joins a link restart's Stop the engine settles late is stopped without an engine restart", async () => {
	const f = fixture();
	f.setProbe("released");
	await f.startLive();
	let stop: ReturnType<typeof f.session.stop> | undefined;
	f.duringStop(() => {
		stop = f.session.stop("operator");
	});
	const link = await f.linkRestart();
	expect(await link.done).toBe("cancelled");
	expect(await stop).toEqual({ result: "stopped" });
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
});

test("a Stop that settled late (the engine proves idle) settles idle and the restart starts the stream", async () => {
	const f = fixture();
	f.setProbe("released");
	await f.startLive();
	const generation = f.session.snapshot().generation;
	const link = await f.linkRestart();
	expect(await link.done).toBe("started");
	expect(f.probes).toHaveLength(1);
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
	expect(f.session.snapshot()).toEqual({
		state: "streaming",
		generation: generation + 1,
	});
	expect(f.calls).toEqual(["announce:new_address"]);
});

test("a release proved after the probe calls off the engine restart and the restart starts the stream", async () => {
	const f = fixture({
		restartWedgedEngine: async () => {
			throw new Error(WEDGE_RELEASED_LATE);
		},
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("started");
	expect(f.ended()).toBe(0);
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("an operator Stop during a probe that finds the engine idle: no Start", async () => {
	const f = fixture();
	f.setProbe("released");
	f.duringProbe(() => {
		void f.session.stop("operator");
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).not.toBe("started");
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
});

test("an engine restart already in flight is not raced", async () => {
	const f = fixture();
	f.setProbe("replaced");
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("stop_failed");
	expect(f.restarts()).toBe(0);
});

test("an engine that cannot answer the probe either way is left alone", async () => {
	const f = fixture();
	f.setProbe("unknown");
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("stop_failed");
	expect(f.restarts()).toBe(0);
});

test("a failed engine restart keeps the failed Stop and still arms the hold-off", async () => {
	const f = fixture();
	f.failRestart();
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("stop_failed");
	expect(f.restarts()).toBe(1);
	expect(f.session.snapshot().state).toBe("stop_failed");
	expect(f.origins()).toEqual(["ui"]);
});

test("an engine-loss retirement during the restart owns the recovery: no idle commit over it and no second Start", async () => {
	const f = fixture();
	await f.startLive();
	let retired: string | undefined;
	f.duringRestart(async () => {
		await f.session.retireLostSession();
		retired = f.session.snapshot().state;
	});
	expect(await (await f.linkRestart()).done).toBe("stop_failed");
	expect(f.restarts()).toBe(1);
	expect(retired).toBe("reconciling");
	// The engine-loss path settles the session; the link restart starts nothing.
	expect(f.session.snapshot().state).toBe(retired);
	expect(f.origins()).toEqual(["ui"]);
});

test("a Stop on an authority peer is never recovered by restarting the engine", async () => {
	const f = fixture({ streamAuthority: () => true });
	await f.startLive();
	const restart = f.session.stopForProfileRestart();
	if (typeof restart !== "object") throw new Error("expected a restart claim");
	await restart.stopped;
	expect(await restart.recoverWedge?.()).not.toBe(true);
	expect(f.restarts()).toBe(0);
});

test("a link-restart Stop parked behind a camera transition is still recovered once it runs", async () => {
	const f = fixture();
	await f.startLive();
	f.suspend();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	f.resume();
	expect(await link.done).toBe("started");
	expect(f.probes).toHaveLength(1);
	expect(f.ended()).toBe(1);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("operator Stops during the link restart's engine restart wait for it: one engine ended and no Start", async () => {
	const armed = memoryMarker();
	const f = fixture({
		onStreamStopped: (cause) => noteStreamStopped(cause, armed.marker),
		holdRestoration: () => holdArmedStreamMarker(armed.marker),
	});
	await f.startLive();
	armed.arm();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	f.duringRestart(async () => {
		entered.resolve();
		await release.promise;
	});
	const link = await f.linkRestart();
	await entered.promise;
	let answers = 0;
	const presses = [1, 2].map(async () => {
		const result = await f.session.stop("operator");
		answers++;
		return result;
	});
	// The press disarms restoration at once; its answer waits for the engine.
	expect(armed.restoration()).toBe("blocked");
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect(answers).toBe(0);
	release.resolve();
	expect(await Promise.all(presses)).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(await link.done).toBe("cancelled");
	expect(f.restarts()).toBe(1);
	expect(f.ended()).toBe(1);
	expect(f.stops).toEqual(["reconfigure"]);
	expect(f.origins()).toEqual(["ui"]);
	expect(armed.restoration()).toBe("blocked");
});

test("a Stop whose sender cleanup outlives its deadline is examined once the cleanup ends", async () => {
	let wedged = true;
	const f = fixture({
		stopDeadlineMs: 40,
		stopRuntime: async (_generation, _confirm, request) => {
			if (!wedged) return;
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			await new Promise((resolve) => setTimeout(resolve, 120));
			throw new Error("stop_timeout");
		},
		restartWedgedEngine: async () => {
			wedged = false;
		},
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("started");
	expect(f.probes).toHaveLength(1);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("a link restart that joined another caller's grant does not recover its wedge", async () => {
	const f = fixture();
	await f.startLive();
	f.suspend();
	const push = f.profilePush();
	const link = await f.linkRestart();
	expect(link.result).toBe("restarting");
	f.resume();
	expect(await push).toBe("no_claim");
	expect(await link.done).toBe("stop_failed");
	expect(f.restarts()).toBe(0);
});

test("a tap restart whose Stop wedges does not restart the engine", async () => {
	const f = fixture();
	await f.startLive();
	const restart = f.session.stopForProfileRestart();
	if (typeof restart !== "object") throw new Error("expected a restart claim");
	const deps = await connectionRestartDeps("ui");
	spies.push(
		spyOn(orchestrator, "stopForProfileRestart").mockImplementation(
			() => restart,
		),
	);
	const tapStop = deps.stop();
	expect(tapStop.recoverWedge).toBeUndefined();
	await tapStop.stopped;
	expect(f.restarts()).toBe(0);
});

test("a Stop the engine confirms after its deadline, while its cleanup runs, settles idle without an engine restart", async () => {
	let late = true;
	const f = fixture({
		stopDeadlineMs: 40,
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			if (!late) return;
			late = false;
			// The legacy Stop verifies Idle only after the caller's deadline.
			await new Promise((resolve) => setTimeout(resolve, 120));
		},
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("started");
	expect(f.probes).toEqual([]);
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui", "link-recovery"]);
	expect(f.session.snapshot().state).toBe("streaming");
});

test("a successor's Idle that hands admission back after the Stop's deadline grants no restart and restarts no engine", async () => {
	let late = true;
	const f = fixture({
		stopDeadlineMs: 40,
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			if (!late) return;
			late = false;
			// The legacy Stop's admission check finds a replacement's Idle, which
			// hands admission back, only after the caller's deadline.
			await new Promise((resolve) => setTimeout(resolve, 120));
			request?.noteAdmissionHandback?.();
		},
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("stop_failed");
	expect(f.probes).toEqual([]);
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
	// As before the deadline: the handback reopens admission, nothing restarts.
	expect(f.session.snapshot().state).toBe("idle");
	expect(f.live()).toBe(false);
});

test("a successor's Idle that hands admission back before the Stop's deadline grants no restart either", async () => {
	const f = fixture({
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			request?.noteAdmissionHandback?.();
		},
	});
	await f.startLive();
	const link = await f.linkRestart();
	expect(await link.done).toBe("stop_failed");
	expect(f.restarts()).toBe(0);
	expect(f.origins()).toEqual(["ui"]);
	expect(f.session.snapshot().state).toBe("idle");
});

/** An armed-stream marker kept in memory, on one boot. */
function memoryMarker() {
	let saved: string | undefined;
	const marker: ArmedStreamMarkerDeps = {
		markerPath: "stream.armed.json",
		readBootId: () => "boot-a",
		readMarker: () => saved,
		writeMarker: (_path, contents) => {
			saved = contents;
		},
		removeMarker: () => {
			saved = undefined;
		},
	};
	return {
		marker,
		arm: () =>
			writeArmedStreamMarker(
				{
					armedAt: 10,
					bootId: "boot-a",
					config: { pipeline: "hdmi", srtla_addr: "192.0.2.1" },
				},
				marker,
			),
		restoration: () =>
			decideStreamRestoration({
				marker: readArmedStreamMarker(marker),
				currentBootId: "boot-a",
				runtimeState: "idle",
				lifecycleState: "idle",
				elapsedMs: 0,
			}).action,
	};
}

test("an operator Stop has disarmed restoration before its recovery restarts the engine", async () => {
	const armed = memoryMarker();
	const seen: string[] = [];
	const f = fixture({
		onStreamStopped: (cause) => noteStreamStopped(cause, armed.marker),
		holdRestoration: () => holdArmedStreamMarker(armed.marker),
	});
	f.duringRestart(async () => {
		seen.push(armed.restoration());
	});
	await f.startLive();
	armed.arm();
	expect(armed.restoration()).toBe("restore");
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	expect(seen).toEqual(["blocked"]);
	expect(armed.restoration()).toBe("blocked");
	expect(readArmedStreamMarker(armed.marker)).toBeUndefined();
	expect(f.origins()).toEqual(["ui"]);
});

for (const [when, delayMs] of [
	["before", 0],
	["after", 120],
] as const)
	test(`a successor's Idle that hands admission back ${when} the Stop's deadline leaves the displaced stream nothing to restore`, async () => {
		const armed = memoryMarker();
		let first = true;
		const f = fixture({
			stopDeadlineMs: 40,
			onStreamStopped: (cause) => noteStreamStopped(cause, armed.marker),
			holdRestoration: () => holdArmedStreamMarker(armed.marker),
			stopRuntime: async (_generation, _confirm, request) => {
				if (request?.facts !== undefined)
					request.facts.legacy = { instance: undefined };
				if (!first) return;
				first = false;
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				request?.noteAdmissionHandback?.();
			},
		});
		await f.startLive();
		armed.arm();
		expect(armed.restoration()).toBe("restore");
		const link = await f.linkRestart();
		expect(await link.done).toBe("stop_failed");
		await new Promise((resolve) => setTimeout(resolve, delayMs + 20));
		expect(f.session.snapshot().state).toBe("idle");
		expect(f.restarts()).toBe(0);
		// The handback started nothing, so the stream it displaced stays ended:
		// a later restoration on this boot must not send it again.
		expect(armed.restoration()).toBe("blocked");
	});

test("a handback spends only the marker its Stop displaced, not one armed after it", async () => {
	const armed = memoryMarker();
	const f = fixture({
		holdRestoration: () => holdArmedStreamMarker(armed.marker),
		stopRuntime: async (_generation, _confirm, request) => {
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			// A newer stream was armed between the Stop's admission and the
			// handback its successor's Idle makes.
			writeArmedStreamMarker(
				{
					armedAt: 20,
					bootId: "boot-a",
					config: { pipeline: "hdmi", srtla_addr: "192.0.2.2" },
				},
				armed.marker,
			);
			request?.noteAdmissionHandback?.();
		},
	});
	await f.startLive();
	armed.arm();
	const link = await f.linkRestart();
	expect(await link.done).toBe("stop_failed");
	expect(f.session.snapshot().state).toBe("idle");
	expect(readArmedStreamMarker(armed.marker)?.armedAt).toBe(20);
});

test("a background release check still running when the hold-off ends delays the wedge, it does not drop it", async () => {
	let wedged = true;
	let ended = 0;
	let observation: PromiseWithResolvers<void> | undefined;
	const f = fixture({
		stopRuntime: async (_generation, _confirm, request) => {
			if (!wedged) return;
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			if (request?.observeOnly === true) {
				observation = Promise.withResolvers<void>();
				await observation.promise;
				throw new Error("release_unproven");
			}
			throw new Error("stop_timeout");
		},
		restartWedgedEngine: async (stop) => {
			if (!stop.current()) throw new Error("engine_restart_withdrawn");
			ended++;
			wedged = false;
		},
	});
	const turns = async () => {
		for (let turn = 0; turn < 20; turn++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	};
	await f.startLive();
	expect(await (await f.linkRestart()).done).toBe("started");
	expect(ended).toBe(1);

	wedged = true;
	const held = await f.linkRestart();
	expect(await f.holdOffs()).toEqual([WEDGE_RESTART_SHORT_HOLD_OFF_MS]);
	// The engine monitor checks for a release just as the hold-off ends.
	const reconciled = f.session.reconcileLostSession(() => true);
	await turns();
	if (observation === undefined) throw new Error("expected a release check");
	f.endHoldOff();
	await turns();
	expect(ended).toBe(1);
	observation.resolve();
	expect(await held.done).toBe("started");
	await reconciled;
	expect(f.probes).toHaveLength(2);
	expect(ended).toBe(2);
	expect(f.session.snapshot().state).toBe("streaming");
});

/**
 * A second wedge, held by its hold-off, with a background release check that
 * began one second before the hold-off ends. Every wait runs on a clock the
 * test advances, and the test answers the check's engine read.
 */
async function releaseCheckAcrossHoldOff(
	stopper: "link restart" | "operator",
	overrides: Partial<StreamSessionOrchestratorDeps> = {},
) {
	let clock = 1_000_000;
	let nextTimer = 0;
	const timers = new Map<number, { readonly at: number; run: () => void }>();
	const pass = async (ms: number) => {
		const until = clock + ms;
		for (;;) {
			await turns();
			const [due] = [...timers]
				.filter(([, { at }]) => at <= until)
				.sort(([, a], [, b]) => a.at - b.at);
			if (due === undefined) break;
			timers.delete(due[0]);
			clock = Math.max(clock, due[1].at);
			due[1].run();
		}
		clock = until;
		await turns();
	};
	const turns = async () => {
		for (let turn = 0; turn < 10; turn++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	};
	let wedged = true;
	let ended = 0;
	const reads: Array<PromiseWithResolvers<void>> = [];
	const f = fixture({
		now: () => clock,
		scheduleTimeout: (run, delayMs) => {
			timers.set(++nextTimer, { at: clock + delayMs, run });
			return nextTimer;
		},
		cancelTimeout: (timer) => {
			timers.delete(Number(timer));
		},
		stopRuntime: async (_generation, _confirm, request) => {
			if (!wedged) return;
			if (request?.facts !== undefined)
				request.facts.legacy = { instance: undefined };
			if (request?.observeOnly !== true) throw new Error("stop_timeout");
			const read = Promise.withResolvers<void>();
			reads.push(read);
			await read.promise;
		},
		restartWedgedEngine: async (stop) => {
			if (!stop.current()) throw new Error("engine_restart_withdrawn");
			ended++;
			wedged = false;
		},
		...overrides,
	});
	await f.startLive();
	expect(await f.session.stop("operator")).toEqual({ result: "stopped" });
	await f.startLive();
	wedged = true;
	const origins = f.origins().length;
	let outcome: unknown;
	const stopped =
		stopper === "operator"
			? f.session.stop("operator")
			: (await f.linkRestart()).done;
	void stopped.then((result) => {
		outcome = result;
	});
	await pass(WEDGE_RESTART_SHORT_HOLD_OFF_MS - 1_000);
	const check = f.session.reconcileLostSession(() => true);
	await turns();
	const read = reads[0];
	if (read === undefined) throw new Error("expected a release check");
	return {
		f,
		check,
		pass,
		outcome: () => outcome,
		/** Engine restarts and Starts since the second stream went live. */
		restarts: () => ended - 1,
		starts: () => f.origins().slice(origins),
		unproven: async () => {
			read.reject(new Error("release_unproven"));
			await turns();
		},
		released: async () => {
			read.resolve();
			await turns();
		},
	};
}

// The check may take as long as a Stop, 12 s: at 11.5 s it has held the
// recovery for 10.5 s, longer than the recovery waits for a cleanup.
test("a link restart whose release check ends unproven 10.5 s after the hold-off still recovers the wedge", async () => {
	const c = await releaseCheckAcrossHoldOff("link restart");
	await c.pass(11_500);
	expect(c.outcome()).toBeUndefined();
	await c.unproven();
	expect(c.outcome()).toBe("started");
	expect(c.restarts()).toBe(1);
	expect(c.starts()).toEqual(["link-recovery"]);
	expect(c.f.session.snapshot().state).toBe("streaming");
});

test("an operator Stop whose release check ends unproven 10.5 s after the hold-off ends stopped and starts nothing", async () => {
	const armed = memoryMarker();
	const c = await releaseCheckAcrossHoldOff("operator", {
		onStreamStopped: (cause) => noteStreamStopped(cause, armed.marker),
		holdRestoration: () => holdArmedStreamMarker(armed.marker),
	});
	await c.pass(11_500);
	const again = c.f.session.stop("operator");
	await c.unproven();
	expect(c.outcome()).toEqual({ result: "stopped" });
	expect(await again).toEqual({ result: "stopped" });
	await c.pass(WEDGE_RESTART_HOLD_OFF_MS);
	expect(c.restarts()).toBe(1);
	expect(c.starts()).toEqual([]);
	expect(armed.restoration()).not.toBe("restore");
	expect(c.f.session.snapshot().state).toBe("idle");
});

test("an operator Stop during a release check that outlasts the hold-off: one engine restart and no Start", async () => {
	const c = await releaseCheckAcrossHoldOff("link restart");
	await c.pass(6_000);
	const press = c.f.session.stop("operator");
	await c.pass(5_500);
	await c.unproven();
	expect(await press).toEqual({ result: "stopped" });
	expect(c.outcome()).toBe("cancelled");
	expect(c.restarts()).toBe(1);
	expect(c.starts()).toEqual([]);
	expect(c.f.session.snapshot().state).toBe("idle");
});

test("a release check that runs into its own deadline delays the wedge until its engine read ends", async () => {
	const c = await releaseCheckAcrossHoldOff("link restart");
	await c.pass(15_000);
	expect(c.outcome()).toBeUndefined();
	await c.unproven();
	expect(c.outcome()).toBe("started");
	expect(c.restarts()).toBe(1);
	expect(c.starts()).toEqual(["link-recovery"]);
});

for (const [when, ageMs] of [
	["before the hold-off ends", 500],
	["10.5 s after the hold-off", 11_500],
	["after the check's own deadline", 15_000],
] as const) {
	test(`a release proved ${when} needs no engine restart and the link restart starts the stream`, async () => {
		const c = await releaseCheckAcrossHoldOff("link restart");
		await c.pass(ageMs);
		await c.released();
		await c.pass(1_000);
		expect(c.outcome()).toBe("started");
		expect(c.restarts()).toBe(0);
		expect(c.f.probes).toHaveLength(1);
		expect(c.starts()).toEqual(["link-recovery"]);
	});

	test(`a release proved ${when} answers an operator Stop stopped without an engine restart or a Start`, async () => {
		const c = await releaseCheckAcrossHoldOff("operator");
		await c.pass(ageMs);
		await c.released();
		await c.pass(1_000);
		expect(c.outcome()).toEqual({ result: "stopped" });
		expect(c.restarts()).toBe(0);
		expect(c.f.probes).toHaveLength(1);
		expect(c.starts()).toEqual([]);
		expect(c.f.session.snapshot().state).toBe("idle");
	});

	test(`a release proved ${when} starts nothing once an operator pressed Stop`, async () => {
		const c = await releaseCheckAcrossHoldOff("link restart");
		const press = c.f.session.stop("operator");
		await c.pass(ageMs);
		await c.released();
		await c.pass(1_000);
		expect(await press).toEqual({ result: "stopped" });
		expect(c.outcome()).toBe("cancelled");
		expect(c.restarts()).toBe(0);
		expect(c.starts()).toEqual([]);
		expect(c.f.session.snapshot().state).toBe("idle");
	});
}

test("a Stop pressed after the release, before the hold-off ends, keeps the link restart from starting", async () => {
	const c = await releaseCheckAcrossHoldOff("link restart");
	await c.pass(200);
	await c.released();
	expect(c.f.session.snapshot().state).toBe("idle");
	await c.f.session.stop("operator");
	await c.pass(1_000);
	expect(c.outcome()).toBe("cancelled");
	expect(c.starts()).toEqual([]);
	expect(c.f.session.snapshot().state).toBe("idle");
});

test("a Start pressed after the release, before the hold-off ends, is left alone by the link restart", async () => {
	const c = await releaseCheckAcrossHoldOff("link restart");
	await c.pass(200);
	await c.released();
	await c.f.startLive();
	await c.pass(1_000);
	expect(c.outcome()).toBe("stood_down");
	expect(c.starts()).toEqual(["ui"]);
	expect(c.restarts()).toBe(0);
	expect(c.f.session.snapshot().state).toBe("streaming");
});

/** SIGTERM as production handles it, with the teardown held open until `end`. */
function terminate() {
	const drain = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<void>();
	handleTerminationSignal("SIGTERM", {
		gracefulShutdown: async () => {},
		stopSrtIngest: () => drain.promise,
		stopDmesgWatchers: () => {},
		exit: () => exited.resolve(),
	});
	return {
		end: async () => {
			drain.resolve();
			await exited.promise;
			resetShutdownForTest();
		},
	};
}

test("a shutdown after the release, before the hold-off ends, keeps the link restart from starting", async () => {
	const armed = memoryMarker();
	const c = await releaseCheckAcrossHoldOff("link restart", {
		shuttingDown: isShuttingDown,
		onStreamStopped: (cause) => noteStreamStopped(cause, armed.marker),
		holdRestoration: () => holdArmedStreamMarker(armed.marker),
	});
	armed.arm();
	await c.pass(200);
	await c.released();
	expect(c.f.session.snapshot().state).toBe("idle");
	const shutdown = terminate();
	try {
		await c.pass(1_000);
		expect(c.outcome()).toBe("stood_down");
		expect(c.starts()).toEqual([]);
		expect(c.f.session.snapshot().state).toBe("idle");
		// No window, no notice, and the marker stays for the next backend.
		expect(c.f.calls).toEqual([]);
		expect(armed.restoration()).toBe("restore");
	} finally {
		await shutdown.end();
	}
});

test.each([
	["a shutdown keeps it from starting", true],
	["without a shutdown it starts", false],
] as const)(
	"a link restart that took a late release and waits for admission: %s",
	async (_what, shutsDown) => {
		// A modem hold keeps the restart's Start between its claim and admission.
		let held = false;
		const releases = new Set<() => void>();
		const c = await releaseCheckAcrossHoldOff("link restart", {
			shuttingDown: isShuttingDown,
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
		await c.pass(200);
		await c.released();
		held = true;
		await c.pass(1_000);
		expect(c.starts()).toEqual(["link-recovery"]);
		expect(releases.size).toBe(1);
		expect(c.outcome()).toBeUndefined();
		const shutdown = shutsDown ? terminate() : undefined;
		try {
			held = false;
			for (const release of releases) release();
			await c.pass(0);
			expect(c.outcome()).toBe(shutsDown ? "stood_down" : "started");
			expect(runtime.start).toHaveBeenCalledTimes(shutsDown ? 0 : 1);
			expect(c.f.session.snapshot().state).toBe(
				shutsDown ? "idle" : "streaming",
			);
			expect(c.f.calls).toEqual(shutsDown ? [] : ["announce:new_address"]);
		} finally {
			await shutdown?.end();
		}
	},
);

for (const stopper of ["link restart", "operator"] as const) {
	const failed =
		stopper === "operator"
			? { result: "stop_failed", reason: "stop_timeout" }
			: "stop_failed";
	test(`a release check whose engine read never ends leaves the ${stopper}'s Stop failed after a bounded wait`, async () => {
		const c = await releaseCheckAcrossHoldOff(stopper);
		// The hold-off's last second, the check's deadline and the cleanup wait.
		await c.pass(1_000 + 12_000 + WEDGE_CLEANUP_WAIT_MS);
		expect(c.outcome()).toEqual(failed);
		expect(c.restarts()).toBe(0);
		expect(c.starts()).toEqual([]);
		expect(c.f.session.snapshot().state).toBe("stop_failed");
	});
}
