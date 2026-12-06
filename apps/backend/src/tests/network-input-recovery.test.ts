import { describe, expect, test } from "bun:test";

import type { IngestPublisher } from "../modules/network/ingest-publisher.ts";
import {
	createNetworkInputRecovery,
	RETURN_GRACE_MS,
	STALL_CONFIRM_MS,
} from "../modules/streaming/network-input-recovery.ts";
import type {
	InputReturnResult,
	NetworkInputKind,
	StreamReconnectStatus,
} from "../modules/streaming/stream-reconnect.ts";

/** A clock, a stream, a gateway and a window, all set by the test. */
function fixture() {
	const state = {
		now: 100_000,
		input: "rtmp" as NetworkInputKind | undefined,
		streaming: true,
		generation: 1 as number | undefined,
		frames: true as boolean | null,
		window: null as StreamReconnectStatus | null,
		publisher: {
			present: true,
			session: 1,
			protocol: "rtmp",
			since: 50_000,
		} as IngestPublisher,
		restartResult: "restarting" as "restarting" | "held" | "not_current",
		inputReturnedResult: "attempt" as InputReturnResult,
	};
	const calls: string[] = [];
	let polls = 0;
	let forgets = 0;
	const recovery = createNetworkInputRecovery({
		now: () => state.now,
		networkInput: () => state.input,
		isStreaming: () => state.streaming,
		generation: () => state.generation,
		framesAdvancing: () => (state.streaming ? state.frames : null),
		windowStatus: () => state.window,
		watch: {
			poll: async () => {
				polls++;
			},
			publisher: () => state.publisher,
			forget: () => {
				forgets++;
			},
		},
		restart: (generation) => {
			calls.push(`restart:${generation}`);
			return state.restartResult;
		},
		inputReturned: () => {
			calls.push("input-returned");
			return state.inputReturnedResult;
		},
		log: () => {},
	});
	/** Ticks once per second for `ms`. */
	const run = async (ms: number) => {
		for (let t = 0; t < ms; t += 1_000) {
			await recovery.tick();
			state.now += 1_000;
		}
		await recovery.tick();
	};
	return {
		state,
		calls,
		recovery,
		run,
		polls: () => polls,
		forgets: () => forgets,
		/** The camera drops off, and comes back `after` ms later. */
		cut: async (after: number) => {
			state.frames = false;
			state.publisher = { ...state.publisher, present: false };
			await run(after);
			state.publisher = {
				present: true,
				session: state.publisher.session + 1,
				protocol: "rtmp",
				since: state.now,
			};
		},
	};
}

describe("a stalled stream on the network input", () => {
	test("restarts once the camera is back, within seconds", async () => {
		const f = fixture();
		await f.run(5_000); // a healthy session: its generation is known
		await f.cut(10_000);
		const back = f.state.now;
		await f.run(RETURN_GRACE_MS + 1_000);
		expect(f.calls).toEqual(["restart:1"]);
		// One restart for this return, however long the stall goes on.
		await f.run(30_000);
		expect(f.calls).toEqual(["restart:1"]);
		expect(f.state.now - back).toBeGreaterThan(RETURN_GRACE_MS);
	});

	test("waits the grace after the return before restarting", async () => {
		const f = fixture();
		await f.run(5_000);
		await f.cut(10_000);
		await f.run(RETURN_GRACE_MS - 1_000);
		expect(f.calls).toEqual([]);
	});

	test("a camera back before the stall is confirmed still gets its restart", async () => {
		const f = fixture();
		await f.run(5_000);
		await f.cut(1_000);
		await f.run(Math.max(STALL_CONFIRM_MS, RETURN_GRACE_MS) + 1_000);
		expect(f.calls).toEqual(["restart:1"]);
	});

	test("each return of the camera gets one restart", async () => {
		const f = fixture();
		await f.run(5_000);
		await f.cut(10_000);
		await f.run(5_000);
		// The restart did not bring the frames back; the camera drops again.
		await f.cut(10_000);
		await f.run(5_000);
		expect(f.calls).toEqual(["restart:1", "restart:1"]);
	});

	test("held by another restart: asks again on a later tick", async () => {
		const f = fixture();
		await f.run(5_000);
		await f.cut(10_000);
		f.state.restartResult = "held";
		await f.run(RETURN_GRACE_MS);
		const held = f.calls.length;
		expect(held).toBeGreaterThan(0);
		f.state.restartResult = "restarting";
		await f.run(1_000);
		expect(f.calls.at(-1)).toBe("restart:1");
		const after = f.calls.length;
		await f.run(5_000);
		expect(f.calls.length).toBe(after);
	});

	test("the publisher the session started with is not a return", async () => {
		const f = fixture();
		// Frames stall with the original publisher still there (receiver side).
		await f.run(2_000);
		f.state.frames = false;
		await f.run(30_000);
		expect(f.calls).toEqual([]);
	});

	test("a new session counts its own start", async () => {
		const f = fixture();
		f.state.publisher = { ...f.state.publisher, since: f.state.now + 500 };
		// The camera came up just before the operator started this session.
		f.state.generation = 2;
		f.state.now += 1_000;
		await f.run(1_000);
		f.state.frames = false;
		await f.run(10_000);
		expect(f.calls).toEqual([]);
	});

	test("frames that advance again leave the stream alone", async () => {
		const f = fixture();
		await f.run(5_000);
		await f.cut(10_000);
		f.state.frames = true;
		await f.run(10_000);
		expect(f.calls).toEqual([]);
	});

	test("never touches a stream from another source", async () => {
		const f = fixture();
		f.state.input = undefined;
		await f.run(5_000);
		await f.cut(10_000);
		await f.run(10_000);
		expect(f.calls).toEqual([]);
		expect(f.polls()).toBe(0);
	});

	test("reads the gateway only while it could act, and forgets after", async () => {
		const f = fixture();
		await f.run(10_000);
		expect(f.polls()).toBe(0);
		await f.cut(3_000);
		expect(f.polls()).toBeGreaterThan(0);
		f.state.frames = true;
		await f.run(1_000);
		expect(f.forgets()).toBe(1);
	});
});

describe("the stream is down and the reconnect window holds it", () => {
	const down = (f: ReturnType<typeof fixture>) => {
		f.state.streaming = false;
		f.state.generation = undefined;
		f.state.publisher = { ...f.state.publisher, present: false };
	};

	test("a returning camera hands the window an attempt, once", async () => {
		const f = fixture();
		await f.run(2_000);
		down(f);
		f.state.window = {
			state: "reconnecting",
			remaining_ms: 60_000,
			token: "t",
		};
		await f.run(5_000);
		expect(f.calls).toEqual([]);
		f.state.publisher = {
			present: true,
			session: 2,
			protocol: "rtmp",
			since: f.state.now,
		};
		await f.run(5_000);
		expect(f.calls).toEqual(["input-returned"]);
	});

	test("after the window ran out for the empty input, the camera's return reopens it", async () => {
		const f = fixture();
		await f.run(2_000);
		down(f);
		f.state.window = {
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "t",
		};
		await f.run(300_000);
		expect(f.calls).toEqual([]);
		f.state.publisher = {
			present: true,
			session: 2,
			protocol: "rtmp",
			since: f.state.now,
		};
		await f.run(1_000);
		expect(f.calls).toEqual(["input-returned"]);
	});

	test("no window: nothing to bring back", async () => {
		const f = fixture();
		await f.run(2_000);
		down(f);
		await f.run(5_000);
		f.state.publisher = { ...f.state.publisher, present: true, session: 2 };
		await f.run(5_000);
		expect(f.calls).toEqual([]);
	});
});

describe("missingInput", () => {
	test("names the network input only when the watch knows it is empty", () => {
		const f = fixture();
		f.state.publisher = { present: false, session: 1 };
		expect(f.recovery.missingInput()).toBe("rtmp");
		f.state.publisher = { present: undefined, session: 1 };
		expect(f.recovery.missingInput()).toBeUndefined();
		f.state.publisher = { present: true, session: 1 };
		expect(f.recovery.missingInput()).toBeUndefined();
		f.state.publisher = { present: false, session: 1 };
		f.state.input = undefined;
		expect(f.recovery.missingInput()).toBeUndefined();
	});
});
