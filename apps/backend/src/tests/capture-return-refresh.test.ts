import { describe, expect, test } from "bun:test";

import {
	BUSY_RETRIES,
	createCaptureReturnRefresh,
	hdmiAudioOnAir,
	LEVEL_MIN_FRAMES,
	REFRESH_FLOOR_MS,
	RELEASE_POLL_MS,
	RELEASE_WAIT_MS,
	type RefreshResult,
	SESSION_REFRESH_CAP,
	SETTLE_MS,
	savedAudioIsRunning,
} from "../modules/streaming/capture-return-refresh.ts";

/** A clock with timers, a stream and an engine, all set by the test. */
function fixture() {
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
		duringRefresh: () => {},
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
		refresh: async (pipeline) => {
			calls.push(`refresh:${pipeline}`);
			state.duringRefresh();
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
	return {
		state,
		refresh,
		calls,
		logs,
		advance,
		sourceReturns,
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
		await f.advance(RELEASE_POLL_MS * 4);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		expect(f.restarting()).toBe(1);
		f.state.released = true;
		f.state.streaming = false;
		await f.advance(RELEASE_POLL_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
	});

	test("a release that never comes starts nothing", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS + RELEASE_POLL_MS);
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

	test("a failed rollback whose stream never ends keeps its restoration when the saved settings differ", async () => {
		// A local deadline or a lost reply also reads as a failed rollback, and
		// the stream may still run: its restoration stays until it ends.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_WAIT_MS + RELEASE_POLL_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(0);
		expect(f.logs.some((l) => l.event === "release not confirmed")).toBe(true);
	});

	test("a failed rollback whose stream is still reported live keeps its restoration", async () => {
		// A local deadline or a lost reply, and the read of the engine finds
		// the stream still live.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.rollbackEnds = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(0);
		expect(
			f.logs.some(
				(l) => l.event === "stream still live after the failed rollback",
			),
		).toBe(true);
		// A loss that ends it later is not the rollback's end.
		f.state.streaming = false;
		await f.advance(RELEASE_WAIT_MS + RELEASE_POLL_MS);
		expect(f.state.spent).toBe(0);
	});

	test("a failed rollback the engine reported starts again while the session reconciles", async () => {
		// The streaming flag stays set while the session reconciles its release.
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.rollbackEnds = false;
		f.state.live = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_POLL_MS * 2);
		expect(f.calls).toEqual(["begin", "refresh:hdmi"]);
		f.state.streaming = false;
		f.state.released = true;
		await f.advance(RELEASE_POLL_MS);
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
		await f.advance(SETTLE_MS + RELEASE_POLL_MS * 2);
		expect(f.state.spent).toBe(0);
		f.state.streaming = false;
		f.state.released = true;
		await f.advance(RELEASE_POLL_MS);
		expect(f.state.spent).toBe(1);
	});

	test("a failed rollback whose stream is still reported live starts nothing", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.rollbackEnds = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
		expect(f.state.spent).toBe(0);
	});

	test("a failed rollback whose stream ends late spends its restoration when the saved settings differ", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.savedIsRunning = false;
		f.state.released = false;
		f.sourceReturns();
		await f.advance(SETTLE_MS + RELEASE_POLL_MS * 2);
		expect(f.state.spent).toBe(0);
		f.state.released = true;
		f.state.streaming = false;
		await f.advance(RELEASE_POLL_MS);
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
		await f.advance(SETTLE_MS + RELEASE_POLL_MS * 2);
		f.state.intent = "saved-b";
		f.state.released = true;
		f.state.streaming = false;
		await f.advance(RELEASE_POLL_MS);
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
		f.state.released = true;
		await f.advance(RELEASE_POLL_MS);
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
