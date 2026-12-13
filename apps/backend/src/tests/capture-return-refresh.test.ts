import { describe, expect, test } from "bun:test";
import type { LifecycleState } from "@ceraui/rpc/schemas";
import {
	decideStreamRestoration,
	holdArmedStreamMarker,
	noteStreamStopped,
	readArmedStreamMarker,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import {
	BUSY_RETRIES,
	type CaptureReturnRefreshDeps,
	createCaptureReturnRefresh,
	hdmiAudioOnAir,
	LEVEL_MIN_FRAMES,
	REFRESH_FLOOR_MS,
	RELEASE_WAIT_MS,
	type RefreshObserver,
	type RefreshResult,
	SESSION_REFRESH_CAP,
	SETTLE_MS,
	savedAudioIsRunning,
} from "../modules/streaming/capture-return-refresh.ts";
import {
	captureOperatorStopIntent,
	onOperatorStopIntent,
} from "../modules/streaming/operator-stop-intent.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";

/** Time passing while the session settles. */
const MOMENT_MS = 250;

/** A clock with timers, a stream and an engine, all set by the test. */
function fixture(overrides: Partial<CaptureReturnRefreshDeps> = {}) {
	const state = {
		now: 100_000,
		streaming: true,
		generation: 1 as number | undefined,
		target: "hdmi" as string | undefined,
		results: [] as (RefreshResult | Promise<RefreshResult>)[],
		savedIsRunning: true,
		/** What a Start would launch now, live mute included. */
		intent: "saved-a",
		restartResult: "restarting" as "restarting" | "held" | "not_current",
		/** Operator Stops so far, compared as the production intent does. */
		stops: 0,
		released: true,
		/** A failed rollback ends the stream, as the session reports it. */
		rollbackEnds: true,
		/** The session snapshot reads streaming; follows `streaming` when unset. */
		live: undefined as boolean | undefined,
		startResults: [] as string[],
		/** Runs inside each refresh call, as the engine works. */
		duringRefresh: (_observe: RefreshObserver) => {},
		/** What the last refresh call was given to hear its verdict and late answer. */
		observe: undefined as RefreshObserver | undefined,
		/** Runs inside each Start before its admission asks again. */
		duringStart: () => {},
		/** Runs inside each Start after the launch went out. */
		afterStart: () => {},
		/** The launch check the last restart was given. */
		restartCurrent: undefined as (() => boolean) | undefined,
		/** The check the last reconnect window was given. */
		reconnectWanted: undefined as (() => boolean) | undefined,
		/** Restoration markers the refresh spent. */
		spent: 0,
	};
	const timers = new Map<number, { at: number; fn: () => void }>();
	let nextTimer = 0;
	const calls: string[] = [];
	const logs: { event: string; meta: Record<string, unknown> }[] = [];
	let restarting = 0;
	const transitions = new Set<(next: LifecycleState) => void>();
	/** A lifecycle transition, as the session publishes it. */
	const publish = (next: LifecycleState) => {
		for (const listener of [...transitions]) listener(next);
	};
	const refresh = createCaptureReturnRefresh({
		now: () => state.now,
		setTimer: (fn, ms) => {
			const id = ++nextTimer;
			timers.set(id, { at: state.now + ms, fn });
			return id;
		},
		clearTimer: (id) => {
			timers.delete(id as number);
		},
		isStreaming: () => state.streaming,
		generation: () => state.generation,
		target: () => state.target,
		refresh: async (pipeline, observe) => {
			calls.push(`refresh:${pipeline}`);
			state.observe = observe;
			state.duringRefresh(observe);
			const result = await (state.results.shift() ?? "applied");
			if (result === "rollback_failed" && state.rollbackEnds)
				state.streaming = false;
			return result;
		},
		savedIsRunning: () => state.savedIsRunning,
		relaunchIntent: () => state.intent,
		restart: (generation, launchCurrent) => {
			calls.push(`restart:${generation}`);
			state.restartCurrent = launchCurrent;
			return state.restartResult;
		},
		captureStopIntent: () => {
			const captured = state.stops;
			return () => state.stops === captured;
		},
		released: () => state.released,
		sessionLive: () => state.live ?? state.streaming,
		onSessionTransition: (listener) => {
			transitions.add(listener);
			return () => {
				transitions.delete(listener);
			};
		},
		// Tests that stop through the operator's real intent pass its own.
		onOperatorStop: () => () => {},
		startAgain: async (stillWanted) => {
			calls.push(`start:${stillWanted()}`);
			// As the session does: the modem wait, then admission asks again.
			state.duringStart();
			if (!stillWanted()) {
				calls.push("refused at admission");
				return "cancelled";
			}
			const result = state.startResults.shift() ?? "started";
			state.afterStart();
			return result;
		},
		reconnect: async (stillWanted) => {
			calls.push("reconnect");
			state.reconnectWanted = stillWanted;
		},
		holdRestoration: () => () => {
			state.spent++;
		},
		begin: () => {
			restarting++;
			calls.push("begin");
			return () => {
				restarting--;
				calls.push("end");
			};
		},
		log: (event, meta) => {
			logs.push({ event, meta });
		},
		...overrides,
	});
	/** Moves the clock, running each timer that comes due in order. */
	const advance = async (ms: number) => {
		const until = state.now + ms;
		for (;;) {
			let due: [number, { at: number; fn: () => void }] | undefined;
			for (const entry of timers)
				if (
					entry[1].at <= until &&
					(due === undefined || entry[1].at < due[1].at)
				)
					due = entry;
			if (due === undefined) break;
			timers.delete(due[0]);
			state.now = due[1].at;
			due[1].fn();
			for (let i = 0; i < 10; i++) await Promise.resolve();
		}
		state.now = until;
		for (let i = 0; i < 10; i++) await Promise.resolve();
	};
	/** The capture events of one return, as the engine sends them. */
	const sourceReturns = () => {
		refresh.captureError(undefined); // streaming standby
		refresh.captureError("source-changed"); // renegotiating
		refresh.captureError(undefined); // rejoined
		refresh.captureError(undefined); // restored
	};
	/** The session settles into `next`: its flags follow, then the transition. */
	const session = (next: "idle" | "streaming") => {
		state.streaming = next === "streaming";
		state.live = next === "streaming";
		state.released = next === "idle";
		publish(next);
	};
	return {
		state,
		refresh,
		calls,
		logs,
		advance,
		sourceReturns,
		publish,
		session,
		/** The engine's own answer to the last change, after its local verdict. */
		lateAnswer: (phase: "applied" | "reverted" | "rollback_failed") => {
			if (state.observe === undefined) throw new Error("no change observed");
			state.observe.onLateAnswer(phase);
		},
		/** Program level frames from the running stream; `null` for unavailable ones. */
		levels: (frames: number, db: number | null = -20) => {
			for (let n = 0; n < frames; n++) refresh.audioLevel(db ?? undefined);
		},
		/** Lifecycle observers still waiting for an outcome. */
		observers: () => transitions.size,
		/** Timers the refresh still holds. */
		timers: () => timers.size,
		restarting: () => restarting,
	};
}

describe("capture return refresh", () => {
	test("re-sends the running pipeline once the return has settled", async () => {
		const f = fixture();
		f.sourceReturns();
		await f.advance(SETTLE_MS - 1);
		expect(f.calls).toEqual([]);
		await f.advance(1);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.restarting()).toBe(0);
		expect(f.logs.some((l) => l.event === "refreshed")).toBe(true);
	});

	test("each capture event of a return moves the refresh on", async () => {
		const f = fixture();
		f.sourceReturns();
		await f.advance(SETTLE_MS - 100);
		// A refused renegotiation and a second standby within the same return.
		f.refresh.captureError("negotiation_failed");
		f.refresh.captureError("source-changed");
		await f.advance(SETTLE_MS - 100);
		expect(f.calls).toEqual([]);
		await f.advance(100);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("a loss after the return cancels the refresh", async () => {
		const f = fixture();
		f.sourceReturns();
		f.refresh.captureError("no_signal");
		await f.advance(SETTLE_MS * 4);
		expect(f.calls).toEqual([]);
	});

	test("a loss alone or a restore without a return does nothing", async () => {
		const f = fixture();
		f.refresh.captureError("no_signal");
		f.refresh.captureError(undefined);
		await f.advance(SETTLE_MS * 4);
		expect(f.calls).toEqual([]);
	});

	test("nothing when the stream's audio is not the HDMI card", async () => {
		const f = fixture();
		f.state.target = undefined;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual([]);
	});

	test("nothing while the program level shows audio flowing", async () => {
		const f = fixture();
		f.sourceReturns();
		for (let i = 0; i < LEVEL_MIN_FRAMES; i++) {
			f.refresh.audioLevel(-36);
			await f.advance(100);
		}
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual([]);
	});

	test("a silent or unavailable frame in the window means no audio", async () => {
		const f = fixture();
		f.sourceReturns();
		for (let i = 0; i < LEVEL_MIN_FRAMES; i++) {
			f.refresh.audioLevel(i === 2 ? -700 : -36);
			await f.advance(100);
		}
		f.refresh.audioLevel(undefined);
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("nothing when the stream stopped or moved on before the refresh", async () => {
		const f = fixture();
		f.sourceReturns();
		f.state.generation = 2;
		await f.advance(SETTLE_MS);
		f.sourceReturns();
		f.state.streaming = false;
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual([]);
	});

	test("a return within the floor waits for it", async () => {
		const f = fixture();
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(1);
		// The floor runs from the first refresh, one settle period before now.
		await f.advance(REFRESH_FLOOR_MS - SETTLE_MS - 1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(1);
		await f.advance(1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(2);
	});

	test("at most the session cap of refreshes per stream session", async () => {
		const f = fixture();
		for (let i = 0; i < SESSION_REFRESH_CAP + 2; i++) {
			f.sourceReturns();
			await f.advance(REFRESH_FLOOR_MS);
		}
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(
			SESSION_REFRESH_CAP,
		);
		// A new session has its own.
		f.state.generation = 2;
		f.sourceReturns();
		await f.advance(REFRESH_FLOOR_MS);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(
			SESSION_REFRESH_CAP + 1,
		);
	});

	test("a busy engine is asked again, a bounded number of times", async () => {
		const f = fixture();
		f.state.results = Array(BUSY_RETRIES + 1).fill("busy");
		f.sourceReturns();
		await f.advance(SETTLE_MS * (BUSY_RETRIES + 2));
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(
			BUSY_RETRIES + 1,
		);
		expect(f.calls).not.toContain("restart:1");
		expect(f.restarting()).toBe(0);
	});

	test("a refused or reverted change falls back to one supervised restart", async () => {
		for (const result of ["rejected", "reverted"] as const) {
			const f = fixture();
			f.state.results = [result];
			f.sourceReturns();
			await f.advance(SETTLE_MS);
			expect(f.calls).toEqual(["begin", "refresh:hdmi", "restart:1", "end"]);
		}
	});

	test("no restart from saved settings that would launch another stream", async () => {
		const f = fixture();
		f.state.results = ["rejected"];
		f.state.savedIsRunning = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("a change whose rollback failed starts the stream once it is released", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		// The engine still releases the session: no Start that would be busy.
		await f.advance(MOMENT_MS * 4);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		expect(f.restarting()).toBe(1);
		f.session("idle");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
	});

	test("a release that never comes starts nothing", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS + MOMENT_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.logs.some((l) => l.event === "release not confirmed")).toBe(true);
	});

	test("a busy Start is asked again; a cancelled one is final", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.startResults = ["busy", "cancelled"];
		f.sourceReturns();
		await f.advance(SETTLE_MS * 4);
		expect(f.calls).toEqual([
			"begin",
			"refresh:hdmi",
			"start:true",
			"start:true",
			"end",
		]);
	});

	test("a failed Start opens the reconnect window", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.startResults = ["failed"];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual([
			"begin",
			"refresh:hdmi",
			"start:true",
			"reconnect",
			"end",
		]);
	});

	test("no Start after a failed rollback when the saved settings differ, and the ended stream's restoration is spent", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		// The rollback ended the stream and nothing starts it again: a backend
		// restart on the same boot must not bring it back either.
		expect(f.state.spent).toBe(1);
	});

	test("a failed rollback still reconciling keeps its restoration while it does, and spends it once it settles idle, however late", async () => {
		// A local deadline or a lost reply: the streaming flag stays set while
		// the session asks the engine, and the answer may take long.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS * 3);
		// The banner does not wait for the outcome.
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.restarting()).toBe(0);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		await f.advance(0);
		expect(f.state.spent).toBe(1);
		expect(f.logs.some((l) => l.event === "restoration spent")).toBe(true);
	});

	test("a failed rollback still reconciling keeps its restoration once the engine's late answer says the change took", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS * 2);
		f.session("streaming");
		await f.advance(0);
		// Streaming alone may be a read from before the change: not yet.
		expect(f.observers()).toBe(1);
		f.lateAnswer("applied");
		expect(f.logs.some((l) => l.event === "restoration kept")).toBe(true);
		expect(f.observers()).toBe(0);
		// A loss that ends it later is not the rollback's end.
		f.session("idle");
		await f.advance(0);
		expect(f.state.spent).toBe(0);
	});

	test("a failed rollback whose generation is cleared while it ends still spends its restoration", async () => {
		// Cleanup clears the generation before the sender has exited, while
		// the session still reports the streaming flag: no successor.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + MOMENT_MS);
		f.state.generation = undefined;
		await f.advance(MOMENT_MS * 4);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		await f.advance(0);
		expect(f.state.spent).toBe(1);
	});

	test("a failed rollback whose session another stream took over keeps its restoration out of the way", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + MOMENT_MS);
		f.state.generation = 2;
		f.session("streaming");
		await f.advance(0);
		expect(
			f.logs.some(
				(l) => l.event === "restoration kept" && l.meta.why === "replaced",
			),
		).toBe(true);
		expect(f.state.spent).toBe(0);
	});

	test("a release past the Start's wait starts nothing, and spends the restoration once it settles idle", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS + MOMENT_MS);
		expect(f.logs.some((l) => l.event === "release not confirmed")).toBe(true);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(1);
	});

	for (const phase of ["applied", "reverted"] as const)
		test(`a failed rollback keeps its restoration on the engine's late ${phase}, not on program frames`, async () => {
			// A local deadline or a lost reply, and the stream still runs.
			const f = fixture();
			f.state.results = ["rollback_failed"];
			f.state.savedIsRunning = false;
			f.state.rollbackEnds = false;
			f.state.released = false;
			f.sourceReturns();
			await f.advance(SETTLE_MS);
			expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
			// Frames carry no attempt: they may be queued from before the change.
			f.levels(LEVEL_MIN_FRAMES * 2);
			expect(f.observers()).toBe(1);
			f.lateAnswer(phase);
			expect(
				f.logs.some(
					(l) => l.event === "restoration kept" && l.meta.why === "live",
				),
			).toBe(true);
			expect(f.observers()).toBe(0);
			// A loss that ends it later is not the rollback's end.
			f.session("idle");
			await f.advance(RELEASE_WAIT_MS + MOMENT_MS);
			expect(f.state.spent).toBe(0);
		});

	test("a failed rollback whose stream reads live and delivers frames, with no late answer, spends its restoration at Idle", async () => {
		// The read after a lost reply may reuse a sample from before the change,
		// and frames carry no attempt.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS * 2);
		// Unavailable frames, and frames while the session does not read live, are no proof.
		f.levels(LEVEL_MIN_FRAMES, null);
		f.state.live = false;
		f.levels(LEVEL_MIN_FRAMES);
		f.state.live = undefined;
		f.levels(LEVEL_MIN_FRAMES);
		expect(f.observers()).toBe(1);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		expect(f.state.spent).toBe(1);
		expect(f.observers()).toBe(0);
	});

	test("a failed rollback the engine reported starts again while the session reconciles", async () => {
		// The streaming flag stays set while the session reconciles its release.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + MOMENT_MS * 2);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		f.session("idle");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
	});

	test("a failed rollback the engine reported spends its restoration once released when the saved settings differ", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + MOMENT_MS * 2);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		await f.advance(0);
		expect(f.state.spent).toBe(1);
	});

	test("a failed rollback the engine's late answer says took starts nothing", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.rollbackEnds = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		f.lateAnswer("applied");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(0);
		expect(f.timers()).toBe(0);
	});

	test("queued frames, then the engine's late failed rollback, then Idle: spent", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		f.levels(LEVEL_MIN_FRAMES);
		f.lateAnswer("rollback_failed");
		expect(f.logs.some((l) => l.event === "restoration kept")).toBe(false);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		expect(f.state.spent).toBe(1);
		expect(f.observers()).toBe(0);
	});

	for (const result of ["rejected", "reverted", "applied"] as const)
		test(`a ${result} verdict before the session commits Idle keeps the restoration`, async () => {
			// The session acts on the verdict before the refresh hears its answer.
			const f = fixture();
			const answer = Promise.withResolvers<RefreshResult>();
			f.state.results = [answer.promise];
			f.state.savedIsRunning = false;
			f.state.duringRefresh = (observe) => {
				queueMicrotask(() => {
					observe.onVerdict({ result });
					f.session("idle");
					answer.resolve(result);
				});
			};
			f.sourceReturns();
			await f.advance(SETTLE_MS);
			expect(await answer.promise).toBe(result);
			await f.advance(0);
			expect(f.state.spent).toBe(0);
			expect(f.observers()).toBe(0);
		});

	test("a failed rollback's verdict before Idle still spends the restoration at Idle", async () => {
		const f = fixture();
		const answer = Promise.withResolvers<RefreshResult>();
		f.state.results = [answer.promise];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.state.duringRefresh = (observe) => {
			queueMicrotask(() => {
				observe.onVerdict({ result: "rollback_failed" });
				f.session("idle");
				answer.resolve("rollback_failed");
			});
		};
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		await f.advance(0);
		expect(f.state.spent).toBe(1);
	});

	test("a failed rollback whose stream ends late spends its restoration when the saved settings differ", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + MOMENT_MS * 2);
		expect(f.state.spent).toBe(0);
		f.session("idle");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(1);
	});

	test("a save after the ended stream's Start went out, then a failed Start, spends its restoration", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.startResults = ["failed"];
		f.state.afterStart = () => {
			f.state.intent = "saved-usb-mic";
		};
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
		expect(f.state.spent).toBe(1);
	});

	test("an operator Stop while the refresh is outstanding is not overtaken", async () => {
		const f = fixture();
		let answer: (result: RefreshResult) => void = () => {};
		f.state.results = [
			new Promise<RefreshResult>((resolve) => {
				answer = resolve;
			}),
		];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		f.state.stops++;
		answer("rollback_failed");
		await f.advance(SETTLE_MS * 4);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("a mute during a refused refresh keeps the saved audio off air", async () => {
		const f = fixture();
		f.state.results = ["rejected"];
		f.state.duringRefresh = () => {
			f.state.savedIsRunning = false;
		};
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("the flag is down while the refresh waits on another change", async () => {
		const f = fixture();
		f.state.results = ["busy"];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.restarting()).toBe(0);
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual([
			"begin",
			"refresh:hdmi",
			"end",
			"begin",
			"refresh:hdmi",
			"end",
		]);
	});

	test("a busy refresh is not asked again once the target or the signal changed", async () => {
		const changes: [string, (f: ReturnType<typeof fixture>) => void][] = [
			[
				"pipeline or audio changed",
				(f) => {
					f.state.target = "hdmi-other";
				},
			],
			["source lost", (f) => f.refresh.captureError("no_signal")],
			[
				"stopped",
				(f) => {
					f.state.stops++;
				},
			],
		];
		for (const [why, change] of changes) {
			const f = fixture();
			f.state.results = ["busy"];
			f.sourceReturns();
			await f.advance(SETTLE_MS);
			change(f);
			await f.advance(SETTLE_MS);
			expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
			expect(f.logs.find((l) => l.event === "not asked again")?.meta.why).toBe(
				why,
			);
		}
	});

	test("a return late in the floor still gets its settle time", async () => {
		const f = fixture();
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		await f.advance(REFRESH_FLOOR_MS - 100);
		f.sourceReturns();
		// The floor ends 100 ms from now, the return's settle time later.
		await f.advance(SETTLE_MS - 1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(1);
		await f.advance(1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(2);
	});

	test("a return seen while a refresh runs is kept for after it", async () => {
		const f = fixture();
		let answer: (result: RefreshResult) => void = () => {};
		f.state.results = [
			new Promise<RefreshResult>((resolve) => {
				answer = resolve;
			}),
		];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		f.sourceReturns();
		await f.advance(SETTLE_MS * 2);
		answer("applied");
		await f.advance(0);
		// The floor runs from the first refresh, two settle periods before now.
		await f.advance(REFRESH_FLOOR_MS - SETTLE_MS * 2 - 1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(1);
		await f.advance(1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(2);
	});

	test("a save or a live mute after the refresh went out cancels the Start", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.duringRefresh = () => {
			f.state.intent = "muted";
		};
		f.sourceReturns();
		await f.advance(SETTLE_MS * 4);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(
			f.logs.some((l) => l.event === "launch changed since the refresh"),
		).toBe(true);
	});

	test("a save during the release wait cancels the Start", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + MOMENT_MS * 2);
		f.state.intent = "saved-b";
		f.session("idle");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("a busy Start is not asked again once the launch changed", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.startResults = ["busy"];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		f.state.intent = "saved-b";
		await f.advance(SETTLE_MS * 4);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
	});

	test("no restart once the launch changed during a refused refresh", async () => {
		const f = fixture();
		f.state.results = ["rejected"];
		f.state.duringRefresh = () => {
			f.state.intent = "saved-b";
		};
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});

	test("a save or a live mute during the Start's admission keeps it off air", async () => {
		for (const intent of ["saved-usb-mic", "muted"]) {
			const f = fixture();
			f.state.results = ["rollback_failed"];
			f.state.duringStart = () => {
				f.state.intent = intent;
			};
			f.sourceReturns();
			await f.advance(SETTLE_MS * 4);
			expect(f.calls).toEqual([
				"begin",
				"refresh:hdmi",
				"start:true",
				"refused at admission",
				"end",
			]);
			// The stream stays off: a later heal must not bring the old one back.
			expect(f.state.spent).toBe(1);
		}
	});

	test("a save before the ended stream's Start spends its restoration; a Start that runs keeps it", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		f.state.intent = "saved-usb-mic";
		f.session("idle");
		await f.advance(0);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(1);

		const g = fixture();
		g.state.results = ["rollback_failed"];
		g.sourceReturns();
		await g.advance(SETTLE_MS);
		expect(g.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
		expect(g.state.spent).toBe(0);
	});

	test("the restart's own Start keeps the launch check", async () => {
		const f = fixture();
		f.state.results = ["rejected"];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "restart:1", "end"]);
		expect(f.state.restartCurrent?.()).toBe(true);
		// A save or a live mute while that restart stops, waits or is admitted.
		f.state.intent = "saved-usb-mic";
		expect(f.state.restartCurrent?.()).toBe(false);
		f.state.intent = "saved-a";
		expect(f.state.restartCurrent?.()).toBe(true);
		f.state.intent = "muted";
		expect(f.state.restartCurrent?.()).toBe(false);
	});

	test("the reconnect window after a failed Start keeps the launch check", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.startResults = ["failed"];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toContain("reconnect");
		expect(f.state.reconnectWanted?.()).toBe(true);
		f.state.intent = "saved-usb-mic";
		expect(f.state.reconnectWanted?.()).toBe(false);
		f.state.intent = "saved-a";
		f.state.stops++;
		expect(f.state.reconnectWanted?.()).toBe(false);
	});

	test("the floor runs from the change the engine took, not a busy one", async () => {
		const f = fixture();
		f.state.results = ["busy", "applied"];
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		// Asked again one settle period later, and taken.
		await f.advance(SETTLE_MS);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(2);
		f.sourceReturns();
		await f.advance(REFRESH_FLOOR_MS - 1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(2);
		await f.advance(1);
		expect(f.calls.filter((c) => c.startsWith("refresh"))).toHaveLength(3);
	});
});

describe("which audio a refresh is for", () => {
	const isHdmi = (key: string | undefined) => key === "hdmi-card";
	const options = {
		embedded: false,
		resolvedAuto: undefined,
		isHdmi,
		auto: "auto",
		none: "No audio",
	};

	test("the pick on air, or what Auto resolved to", () => {
		expect(hdmiAudioOnAir({ asrc: "hdmi-card" }, options)).toBe(true);
		expect(hdmiAudioOnAir({ asrc: "usb-mic" }, options)).toBe(false);
		expect(
			hdmiAudioOnAir(
				{ asrc: "auto" },
				{ ...options, resolvedAuto: "hdmi-card" },
			),
		).toBe(true);
		expect(hdmiAudioOnAir(undefined, options)).toBe(false);
	});

	test("never once silenced live", () => {
		expect(
			hdmiAudioOnAir({ asrc: "hdmi-card", audio_silenced: true }, options),
		).toBe(false);
	});

	test("a mix counts its legs; an embedded input ignores the pick", () => {
		expect(
			hdmiAudioOnAir(
				{
					asrc: "usb-mic",
					audio_inputs: [{ id: "usb-mic" }, { id: "hdmi-card" }],
				},
				options,
			),
		).toBe(true);
		expect(
			hdmiAudioOnAir({ asrc: "hdmi-card" }, { ...options, embedded: true }),
		).toBe(false);
		expect(
			hdmiAudioOnAir(
				{ asrc: "hdmi-card", audio_inputs: [{ id: "hdmi-card" }] },
				{ ...options, embedded: true },
			),
		).toBe(true);
	});

	test("an explicit No audio launch carries none, whatever mix was saved", () => {
		expect(
			hdmiAudioOnAir(
				{ asrc: "No audio", audio_inputs: [{ id: "hdmi-card" }] },
				options,
			),
		).toBe(false);
		expect(
			hdmiAudioOnAir(
				{ asrc: "auto", audio_inputs: [{ id: "hdmi-card" }] },
				options,
			),
		).toBe(true);
	});

	test("a Start sends the running audio only when the saved audio matches", () => {
		const running = { asrc: "hdmi-card", acodec: "opus", audio_inputs: null };
		expect(
			savedAudioIsRunning(running, {
				asrc: "hdmi-card",
				acodec: "opus",
				audio_inputs: [],
			}),
		).toBe(true);
		// A different microphone saved for the next Start.
		expect(
			savedAudioIsRunning(running, { asrc: "usb-mic", acodec: "opus" }),
		).toBe(false);
		expect(
			savedAudioIsRunning(
				{ ...running, audio_silenced: true },
				{ asrc: "hdmi-card", acodec: "opus" },
			),
		).toBe(false);
		expect(savedAudioIsRunning(undefined, { asrc: "hdmi-card" })).toBe(false);
	});
});

describe("a failed rollback's restoration follows the session's outcome", () => {
	/** The session, its engine and the armed-stream marker, on the same boot. */
	const session = async (origin: "engine" | "local" | "refused") => {
		let saved: string | undefined;
		const io = {
			markerPath: "memory",
			readBootId: () => "same",
			readMarker: () => saved,
			writeMarker: (_path: string, text: string) => {
				saved = text;
			},
			removeMarker: () => {
				saved = undefined;
			},
		};
		const engine = {
			state: "idle" as "idle" | "streaming" | "unknown",
			/** The passive release watch finds the session still there. */
			unproven: false,
		};
		const released = Promise.withResolvers<void>();
		let s: ReturnType<typeof createStreamSessionOrchestrator> | undefined;
		const now = () => {
			if (s === undefined) throw new Error("no session yet");
			return s;
		};
		/** The release watch still finds this process's own session. */
		const controls = { owned: false };
		/** Restoration as a backend exit would find it at each streaming flag drop, and a microtask later. */
		const drops: string[] = [];
		const f = fixture({
			captureStopIntent: captureOperatorStopIntent,
			onOperatorStop: onOperatorStopIntent,
			released: () =>
				!f.state.streaming &&
				now().snapshot().state === "idle" &&
				now().streamLiveness() === "idle",
			sessionLive: () => now().snapshot().state === "streaming",
			holdRestoration: () => holdArmedStreamMarker(io),
		});
		s = createStreamSessionOrchestrator({
			createAttemptId: () => crypto.randomUUID(),
			setStreamingStatus: (streaming) => {
				f.state.streaming = streaming;
				if (streaming) return;
				drops.push(restoration());
				queueMicrotask(() => drops.push(restoration()));
			},
			queryRuntime: async () => {
				if (engine.state === "unknown") throw new Error("no answer");
				return engine.state;
			},
			streamAuthority: () => true,
			ownedSessionRemains: () => controls.owned,
			stopRuntime: async (_generation, _cause, request) => {
				if (!request?.observeOnly)
					throw new Error("expected a passive release");
				if (engine.unproven) throw new Error("release_unproven");
				await released.promise;
			},
			onStreamStopped: (cause) => noteStreamStopped(cause, io),
			holdRestoration: () => holdArmedStreamMarker(io),
			setLifecycleState: (state) => f.publish(state),
			changeRuntimeConfig: async () => {
				// The engine's own verdict, or a reply lost on the way.
				if (origin === "local") throw new Error("control socket closed");
				if (origin === "refused")
					return { phase: "rejected", reason: "not_streaming" };
				return { phase: "rollback_failed", reason: "teardown_timeout" };
			},
		});
		expect(
			(await s.start({ origin: "ui", launch: async () => {} })).result,
		).toBe("started");
		writeArmedStreamMarker(
			{
				armedAt: 10,
				bootId: "same",
				config: { pipeline: "hdmi", asrc: "HDMI", srtla_addr: "192.0.2.1" },
			},
			io,
		);
		f.state.generation = s.snapshot().generation;
		// USB was saved while HDMI ran: no Start from the saved settings.
		f.state.savedIsRunning = false;
		// The session, not the fixture, says when the stream ended.
		f.state.rollbackEnds = false;
		const change =
			Promise.withResolvers<Awaited<ReturnType<typeof s.changeConfig>>>();
		f.state.duringRefresh = (observe) => {
			change.resolve(
				now().changeConfig({ pipeline: "hdmi" }, undefined, observe),
			);
		};
		f.state.results = [change.promise.then((answer) => answer.result)];
		/** What a backend restart on this boot would do with the marker. */
		const restoration = () =>
			decideStreamRestoration({
				marker: readArmedStreamMarker(io),
				currentBootId: "same",
				runtimeState: "idle",
				lifecycleState: "idle",
				elapsedMs: 0,
			}).action;
		/** The rollback has failed and the session still reconciles. */
		const failRollback = async () => {
			engine.state = "unknown";
			f.sourceReturns();
			await f.advance(SETTLE_MS);
			expect((await change.promise).result).toBe("rollback_failed");
			await f.advance(MOMENT_MS * 2);
			expect(now().snapshot().state).toBe("reconciling");
			expect(f.state.streaming).toBe(true);
			expect(f.calls.slice(0, 2)).toEqual(["begin", "refresh:hdmi"]);
		};
		return {
			f,
			s,
			engine,
			released,
			restoration,
			failRollback,
			controls,
			drops,
			answer: () => change.promise,
			/** The engine's own phase for the change, after its local verdict. */
			lateAnswer: async (phase: "applied" | "reverted" | "rollback_failed") => {
				const answer = await change.promise;
				if (!("attemptId" in answer)) throw new Error("no attempt");
				now().noteConfigChangePhase({ attemptId: answer.attemptId, phase });
			},
		};
	};

	for (const origin of ["engine", "local"] as const) {
		test(`settles idle long after the release wait: spent (${origin} verdict)`, async () => {
			const t = await session(origin);
			await t.failRollback();
			await t.f.advance(RELEASE_WAIT_MS * 2);
			expect(t.restoration()).toBe("restore");
			t.engine.state = "idle";
			t.released.resolve();
			if (origin === "local") await t.s.reconcile();
			else
				t.s.noteEngineStatus({
					type: "status",
					state: "idle",
					streaming: false,
					vacant: true,
				});
			for (let n = 0; n < 4; n++) await t.f.advance(MOMENT_MS);
			expect(t.s.snapshot().state).toBe("idle");
			expect(t.restoration()).toBe("blocked");
		});

		test(`a missing generation while it ends is no successor (${origin} verdict)`, async () => {
			const t = await session(origin);
			await t.failRollback();
			// Cleanup clears the generation before the sender has exited.
			t.f.state.generation = undefined;
			await t.f.advance(MOMENT_MS * 2);
			t.engine.state = "idle";
			t.released.resolve();
			if (origin === "local") await t.s.reconcile();
			for (let n = 0; n < 4; n++) await t.f.advance(MOMENT_MS);
			expect(t.s.snapshot().state).toBe("idle");
			expect(t.restoration()).toBe("blocked");
		});
	}

	test("settles live after a lost reply: kept for whatever ends it later", async () => {
		const t = await session("local");
		t.engine.unproven = true;
		await t.failRollback();
		await t.f.advance(RELEASE_WAIT_MS);
		t.engine.state = "streaming";
		await t.s.reconcile();
		await t.f.advance(MOMENT_MS * 2);
		expect(t.s.snapshot().state).toBe("streaming");
		// Program frames carry no attempt: they confirm nothing.
		t.f.levels(LEVEL_MIN_FRAMES);
		expect(t.f.logs.some((l) => l.event === "restoration kept")).toBe(false);
		await t.lateAnswer("applied");
		expect(t.f.logs.some((l) => l.event === "restoration kept")).toBe(true);
		expect(t.restoration()).toBe("restore");
	});

	test("nothing polls while the session reconciles", async () => {
		const t = await session("local");
		await t.failRollback();
		expect(t.f.timers()).toBe(0);
		expect(t.f.observers()).toBe(1);
	});

	for (const origin of ["engine", "local"] as const)
		test(`spent with the Idle commit, before any timer runs (${origin} verdict)`, async () => {
			const t = await session(origin);
			await t.failRollback();
			await t.f.advance(RELEASE_WAIT_MS * 2);
			expect(t.restoration()).toBe("restore");
			t.engine.state = "idle";
			t.released.resolve();
			if (origin === "local") await t.s.reconcile();
			for (let n = 0; n < 6; n++) await t.f.advance(1);
			expect(t.s.snapshot().state).toBe("idle");
			expect(t.s.streamLiveness()).toBe("idle");
			expect(t.f.state.streaming).toBe(false);
			// A backend exit right after the commit finds nothing to restore.
			expect(t.restoration()).toBe("blocked");
			expect(t.f.observers()).toBe(0);
		});

	for (const liveMs of [50, 500])
		test(`confirmed live again for ${liveMs} ms, then an independent engine loss: kept`, async () => {
			const t = await session("local");
			t.engine.unproven = true;
			await t.failRollback();
			await t.f.advance(RELEASE_WAIT_MS * 2);
			t.engine.state = "streaming";
			await t.s.reconcile();
			expect(t.s.snapshot().state).toBe("streaming");
			expect(t.s.snapshot().generation).toBe(t.f.state.generation);
			await t.lateAnswer("applied");
			expect(t.f.observers()).toBe(0);
			await t.f.advance(liveMs);
			expect(t.restoration()).toBe("restore");
			// The recovered stream is lost on its own: its restoration stands.
			await t.s.retireLostSession();
			t.f.state.generation = undefined;
			t.engine.unproven = false;
			t.engine.state = "idle";
			t.released.resolve();
			await t.s.reconcile();
			for (let n = 0; n < 6; n++) await t.f.advance(MOMENT_MS);
			expect(t.s.snapshot().state).toBe("idle");
			expect(t.restoration()).toBe("restore");
		});

	test("confirmed live with no local generation after retirement: kept, and the observer ends", async () => {
		const t = await session("local");
		t.engine.unproven = true;
		await t.failRollback();
		await t.s.retireLostSession();
		t.f.state.generation = undefined;
		t.engine.state = "streaming";
		await t.s.reconcile();
		expect(t.s.snapshot().state).toBe("streaming");
		expect(t.f.state.generation).toBeUndefined();
		await t.lateAnswer("applied");
		// Only this process launches here: a live session it adopts after
		// retiring its own is that same stream, so the restoration stays.
		expect(
			t.f.logs.some(
				(l) => l.event === "restoration kept" && l.meta.why === "live",
			),
		).toBe(true);
		expect(t.f.observers()).toBe(0);
		expect(t.restoration()).toBe("restore");
		// A later loss of it is not the rollback's end.
		await t.s.retireLostSession();
		t.engine.unproven = false;
		t.engine.state = "idle";
		t.released.resolve();
		await t.s.reconcile();
		for (let n = 0; n < 6; n++) await t.f.advance(MOMENT_MS);
		expect(t.s.snapshot().state).toBe("idle");
		expect(t.restoration()).toBe("restore");
	});

	test("queued frames, then the engine's late failed rollback, then Idle: spent", async () => {
		const t = await session("local");
		t.engine.unproven = true;
		t.engine.state = "streaming";
		t.f.sourceReturns();
		await t.f.advance(SETTLE_MS);
		expect((await t.answer()).result).toBe("rollback_failed");
		await t.f.advance(MOMENT_MS);
		expect(t.s.snapshot().state).toBe("streaming");
		// Frames queued from before the change, then the engine's own answer.
		t.f.levels(LEVEL_MIN_FRAMES);
		await t.lateAnswer("rollback_failed");
		expect(t.f.logs.some((l) => l.event === "restoration kept")).toBe(false);
		await t.s.retireLostSession();
		t.engine.unproven = false;
		t.engine.state = "idle";
		t.released.resolve();
		await t.s.reconcile();
		for (let n = 0; n < 6; n++) await t.f.advance(MOMENT_MS);
		expect(t.s.snapshot().state).toBe("idle");
		expect(t.restoration()).toBe("blocked");
		expect(t.f.observers()).toBe(0);
	});

	test("a refusal that the session follows with Idle keeps the restoration", async () => {
		const t = await session("refused");
		// The stream was lost on its own while the change was refused.
		t.engine.state = "idle";
		t.released.resolve();
		t.f.sourceReturns();
		await t.f.advance(SETTLE_MS);
		expect((await t.answer()).result).toBe("rejected");
		for (let n = 0; n < 6; n++) await t.f.advance(MOMENT_MS);
		expect(t.s.snapshot().state).toBe("idle");
		expect(t.restoration()).toBe("restore");
		expect(t.f.observers()).toBe(0);
	});

	test("read live from a sample older than the change, then Idle with no new level frame: spent", async () => {
		const t = await session("local");
		// The read after the lost reply finds the stream as sampled before the change.
		t.engine.state = "streaming";
		t.f.sourceReturns();
		await t.f.advance(SETTLE_MS);
		expect((await t.answer()).result).toBe("rollback_failed");
		await t.f.advance(MOMENT_MS);
		expect(t.s.snapshot().state).toBe("streaming");
		expect(t.restoration()).toBe("restore");
		// The rollback had ended it: the engine releases the session.
		await t.s.retireLostSession();
		t.engine.state = "idle";
		t.released.resolve();
		await t.s.reconcile();
		for (let n = 0; n < 6; n++) await t.f.advance(MOMENT_MS);
		expect(t.s.snapshot().state).toBe("idle");
		expect(t.restoration()).toBe("blocked");
		expect(t.f.observers()).toBe(0);
	});

	test("Idle committed while the lost reply's read still runs: spent at the flag drop", async () => {
		const t = await session("local");
		t.controls.owned = true;
		t.engine.state = "idle";
		t.f.sourceReturns();
		await t.f.advance(SETTLE_MS);
		for (let n = 0; n < 6; n++) await t.f.advance(0);
		t.controls.owned = false;
		t.released.resolve();
		for (let n = 0; n < 8; n++) await t.f.advance(0);
		expect(t.s.snapshot().state).toBe("idle");
		expect((await t.answer()).result).toBe("rollback_failed");
		expect(t.drops).toEqual(["blocked", "blocked"]);
		expect(t.f.observers()).toBe(0);
	});

	test("a save while the Start waits for the release: spent at the flag drop, no Start", async () => {
		const t = await session("engine");
		t.f.state.savedIsRunning = true;
		await t.failRollback();
		t.f.state.intent = "saved-usb";
		t.engine.state = "idle";
		t.released.resolve();
		for (let n = 0; n < 8; n++) await t.f.advance(0);
		expect(t.s.snapshot().state).toBe("idle");
		expect(t.drops).toEqual(["blocked", "blocked"]);
		expect(t.f.calls.some((call) => call.startsWith("start:"))).toBe(false);
		expect(t.f.restarting()).toBe(0);
	});

	test("an operator Stop joining the failed release: banner down at once, nothing left listening", async () => {
		const t = await session("engine");
		t.f.state.savedIsRunning = true;
		await t.failRollback();
		expect(t.f.restarting()).toBe(1);
		const stopped = t.s.stop("operator");
		t.released.reject(new Error("release_unproven"));
		await stopped;
		await t.f.advance(MOMENT_MS * 2);
		expect(t.restoration()).toBe("blocked");
		expect(t.f.restarting()).toBe(0);
		expect(t.f.observers()).toBe(0);
		expect(t.f.timers()).toBe(0);
	});
});
