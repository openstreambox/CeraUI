import { describe, expect, test } from "bun:test";

import {
	BUSY_RETRIES,
	createCaptureReturnRefresh,
	LEVEL_MIN_FRAMES,
	REFRESH_FLOOR_MS,
	type RefreshResult,
	SESSION_REFRESH_CAP,
	SETTLE_MS,
} from "../modules/streaming/capture-return-refresh.ts";

/** A clock with timers, a stream and an engine, all set by the test. */
function fixture() {
	const state = {
		now: 100_000,
		streaming: true,
		generation: 1 as number | undefined,
		target: "hdmi" as string | undefined,
		results: [] as RefreshResult[],
		savedIsRunning: true,
		restartResult: "restarting" as "restarting" | "held" | "not_current",
		stopped: false,
		startResult: "started",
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
			return state.results.shift() ?? "applied";
		},
		savedIsRunning: () => state.savedIsRunning,
		restart: (generation) => {
			calls.push(`restart:${generation}`);
			return state.restartResult;
		},
		captureStopIntent: () => () => !state.stopped,
		startAgain: async (stillWanted) => {
			calls.push(`start:${stillWanted()}`);
			return state.startResult;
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

	test("a change whose rollback failed starts the stream again", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.state.streaming = true;
		f.sourceReturns();
		await f.advance(SETTLE_MS);
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "start:true", "end"]);
	});

	test("an operator Stop during the refresh is not overtaken", async () => {
		const f = fixture();
		f.state.results = ["rollback_failed"];
		f.sourceReturns();
		await f.advance(SETTLE_MS - 1);
		f.state.stopped = true;
		await f.advance(1);
		// The intent is captured when the refresh starts, after the Stop.
		expect(f.calls).toEqual(["begin", "refresh:hdmi", "end"]);
	});
});
