import { describe, expect, test } from "bun:test";

import {
	createIngestPublisherWatch,
	type IngestPublisher,
} from "../modules/network/ingest-publisher.ts";
import {
	createNetworkInputRecovery,
	GONE_CONFIRM_MS,
	LINGER_MS,
	READ_PROOF_MS,
	RESTART_FLOOR_MS,
	RETURN_GRACE_MS,
	STALL_CONFIRM_MS,
	savedLaunchesRunning,
} from "../modules/streaming/network-input-recovery.ts";
import {
	createStreamReconnect,
	EDGE_SPACING_MS,
	type InputReturnResult,
	type NetworkInputKind,
} from "../modules/streaming/stream-reconnect.ts";

type Asked = "restarting" | "held" | "not_current";

/** A clock, a stream, a gateway and a window, all set by the test. */
function fixture() {
	const state = {
		/** Monotonic ms. */
		now: 100_000,
		/** What the wall clock reads beyond the monotonic one. */
		wallOffset: 1_700_000_000_000,
		running: "rtmp" as NetworkInputKind | undefined,
		leg: "network" as string | undefined,
		streaming: true,
		generation: 1 as number | undefined,
		frames: true as boolean | null,
		automatic: true,
		savedIsRunning: true,
		windowInput: undefined as NetworkInputKind | undefined,
		publisher: { present: undefined } as IngestPublisher,
		restartResult: "restarting" as Asked,
		stopResult: "restarting" as Asked,
		inputReturnedResult: "attempt" as InputReturnResult,
		/** Runs while the journal is being read. */
		duringPoll: undefined as (() => void) | undefined,
	};
	const wall = () => state.now + state.wallOffset;
	const calls: string[] = [];
	let polls = 0;
	let forgets = 0;
	let changes = 0;
	const recovery = createNetworkInputRecovery({
		now: () => state.now,
		wall,
		runningInput: () => state.running,
		onAirLeg: () => state.leg,
		isStreaming: () => state.streaming,
		generation: () => state.generation,
		framesAdvancing: () => (state.streaming ? state.frames : null),
		automatic: () => state.automatic,
		savedIsRunning: () => state.savedIsRunning,
		windowInput: () => state.windowInput,
		watch: {
			poll: async () => {
				polls++;
				state.duringPoll?.();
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
		stop: (generation) => {
			calls.push(`stop:${generation}`);
			return state.stopResult;
		},
		inputReturned: () => {
			calls.push("input-returned");
			return state.inputReturnedResult;
		},
		windowChanged: () => {
			changes++;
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
	const here = (): IngestPublisher => ({
		present: true,
		protocol: "rtmp",
		since: wall(),
	});
	return {
		state,
		calls,
		recovery,
		run,
		wall,
		here,
		polls: () => polls,
		forgets: () => forgets,
		changes: () => changes,
		/** A session that has been reading its camera for a while. */
		healthy: async () => {
			state.publisher = { present: true, protocol: "rtmp", since: wall() };
			await run(READ_PROOF_MS + 5_000);
		},
		/** The stream is down. */
		down: () => {
			state.streaming = false;
			state.generation = undefined;
		},
	};
}

describe("the camera leaves a running stream", () => {
	test("the stream is stopped into the window once the log says nothing publishes", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(GONE_CONFIRM_MS);
		expect(f.calls).toEqual(["stop:1"]);
		// One stop for this stream session, however long it takes to end.
		await f.run(20_000);
		expect(f.calls).toEqual(["stop:1"]);
	});

	test("not before the frames have stood still for the confirm", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.recovery.tick();
		expect(f.calls).toEqual([]);
	});

	test("unknown is not gone: a log that lost lines stops nothing", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: undefined, lossy: true };
		await f.run(60_000);
		expect(f.calls).toEqual([]);
		f.state.publisher = { present: undefined };
		await f.run(60_000);
		expect(f.calls).toEqual([]);
	});

	test("with the automatic window off nothing is stopped or restarted", async () => {
		const f = fixture();
		f.state.automatic = false;
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(20_000);
		f.state.publisher = f.here();
		await f.run(20_000);
		expect(f.calls).toEqual([]);
		// The watch still reads, so the end state can name the input.
		expect(f.polls()).toBeGreaterThan(0);
		f.state.publisher = { present: false };
		expect(f.recovery.publisherAway()).toBe("empty");
	});

	test("held by another restart: asks again on a later tick", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		f.state.stopResult = "held";
		await f.run(3_000);
		const held = f.calls.length;
		expect(held).toBeGreaterThan(1);
		f.state.stopResult = "restarting";
		await f.run(5_000);
		expect(f.calls.length).toBe(held + 1);
	});

	test.each([
		["the test pattern", "synthetic"],
		["a capture input", "capture"],
		["a status that does not say", undefined],
	])("never judged while the leg on air is %s", async (_name, leg) => {
		const f = fixture();
		await f.healthy();
		f.state.leg = leg;
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(30_000);
		expect(f.calls).toEqual([]);
		expect(f.polls()).toBe(0);
	});

	test("a stream launched from another source is never touched, whatever is saved now", async () => {
		const f = fixture();
		f.state.running = undefined;
		await f.run(5_000);
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(30_000);
		expect(f.calls).toEqual([]);
		expect(f.polls()).toBe(0);
	});

	test("settings saved for another stream: this one is not stopped to launch that", async () => {
		const f = fixture();
		await f.healthy();
		f.state.savedIsRunning = false;
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(30_000);
		expect(f.calls).toEqual([]);
		// Saved back to what runs: the stop follows.
		f.state.savedIsRunning = true;
		await f.run(1_000);
		expect(f.calls).toEqual(["stop:1"]);
	});

	test("frames that advance again while the log is read leave the stream alone", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		// The verdict changes during the journal read of every tick.
		f.state.duringPoll = () => {
			f.state.frames = true;
		};
		for (let i = 0; i < 5; i++) {
			f.state.frames = false;
			await f.recovery.tick();
			f.state.now += 1_000;
		}
		expect(f.calls).toEqual([]);
	});
});

describe("the camera is back under a stalled stream", () => {
	/** A drop so short the stream is still up when the camera publishes again. */
	const shortDrop = async (f: ReturnType<typeof fixture>) => {
		f.state.publisher = f.here();
		f.state.frames = false;
	};

	test("one restart, after the stall is confirmed and the grace has passed", async () => {
		const f = fixture();
		await f.healthy();
		await shortDrop(f);
		await f.run(Math.max(STALL_CONFIRM_MS, RETURN_GRACE_MS.rtmp) - 1_000);
		expect(f.calls).toEqual([]);
		await f.run(1_000);
		expect(f.calls).toEqual(["restart:1"]);
		await f.run(60_000);
		expect(f.calls).toEqual(["restart:1"]);
	});

	test("SRT: a stream that is about to show frames again is not restarted", async () => {
		const f = fixture();
		f.state.running = "srt";
		await f.healthy();
		// The engine reads the camera again by itself. It missed the first
		// keyframe, and its next status, the one that shows the frames
		// advancing, comes more than four seconds after the camera.
		await shortDrop(f);
		await f.run(4_000);
		f.state.frames = true;
		await f.run(60_000);
		expect(f.calls).toEqual([]);
	});

	test("SRT: a stream that stays still gets its restart after the longer grace", async () => {
		const f = fixture();
		f.state.running = "srt";
		await f.healthy();
		await shortDrop(f);
		await f.run(RETURN_GRACE_MS.srt - 1_000);
		expect(f.calls).toEqual([]);
		await f.run(1_000);
		expect(f.calls).toEqual(["restart:1"]);
	});

	test("settings saved for another stream: no restart into that one", async () => {
		const f = fixture();
		await f.healthy();
		f.state.savedIsRunning = false;
		await shortDrop(f);
		await f.run(60_000);
		expect(f.calls).toEqual([]);
	});

	test("a second return within the floor waits for it", async () => {
		const f = fixture();
		await f.healthy();
		await shortDrop(f);
		await f.run(5_000);
		expect(f.calls).toEqual(["restart:1"]);
		const first = f.state.now;
		// The restart did not bring the frames back; the camera flaps.
		f.state.publisher = f.here();
		await f.run(10_000);
		expect(f.calls).toEqual(["restart:1"]);
		await f.run(RESTART_FLOOR_MS);
		expect(f.calls).toEqual(["restart:1", "restart:1"]);
		expect(f.state.now - first).toBeGreaterThanOrEqual(RESTART_FLOOR_MS);
	});

	test("held by another restart: asks again on a later tick", async () => {
		const f = fixture();
		await f.healthy();
		await shortDrop(f);
		f.state.restartResult = "held";
		await f.run(6_000);
		const held = f.calls.length;
		expect(held).toBeGreaterThan(1);
		f.state.restartResult = "restarting";
		await f.run(5_000);
		expect(f.calls.length).toBe(held + 1);
	});

	test("the publisher the session started with is not a return", async () => {
		const f = fixture();
		// Publishing since before this session, whose frames never came.
		f.state.publisher = {
			present: true,
			protocol: "rtmp",
			since: f.wall() - 60_000,
		};
		f.state.frames = false;
		await f.run(30_000);
		expect(f.calls).toEqual([]);
	});

	test("a publisher the stream was reading is not a return", async () => {
		const f = fixture();
		// It began during the session, and the frames advanced for a minute
		// after: whatever stalls the stream now, the camera did not come back.
		await f.run(5_000);
		f.state.publisher = f.here();
		await f.run(60_000);
		f.state.frames = false;
		await f.run(60_000);
		expect(f.calls).toEqual([]);
	});

	test("a clock step after the session was seen changes nothing", async () => {
		const f = fixture();
		await f.healthy();
		await shortDrop(f);
		await f.recovery.tick();
		// The wall clock is set back an hour; the log line keeps its old time.
		f.state.wallOffset -= 3_600_000;
		f.state.now += 1_000;
		await f.run(5_000);
		expect(f.calls).toEqual(["restart:1"]);
	});

	test("an old publisher stays old when the clock jumps ahead", async () => {
		const f = fixture();
		await f.run(5_000);
		f.state.publisher = f.here();
		await f.run(60_000);
		f.state.wallOffset += 3_600_000;
		f.state.frames = false;
		await f.run(30_000);
		expect(f.calls).toEqual([]);
	});

	test("a publisher the log shows but does not date is left alone", async () => {
		const f = fixture();
		await f.healthy();
		f.state.publisher = { present: true };
		f.state.frames = false;
		await f.run(30_000);
		expect(f.calls).toEqual([]);
	});
});

describe("reading the gateway's log", () => {
	test("only while it could act, a while after, and then no more", async () => {
		const f = fixture();
		await f.healthy();
		expect(f.polls()).toBe(0);
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(2_000);
		const stalled = f.polls();
		expect(stalled).toBeGreaterThan(0);
		// The engine ends; no window has opened yet. The watch keeps its answer
		// for the window that may open.
		f.down();
		await f.run(10_000);
		expect(f.polls()).toBeGreaterThan(stalled);
		expect(f.forgets()).toBe(0);
		expect(f.recovery.publisherAway()).toBe("empty");
		await f.run(LINGER_MS);
		expect(f.forgets()).toBe(1);
		expect(f.recovery.publisherAway()).toBeUndefined();
		const after = f.polls();
		await f.run(30_000);
		expect(f.polls()).toBe(after);
	});

	test("a stream that recovers ends the reading at once", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: undefined };
		await f.run(2_000);
		f.state.frames = true;
		await f.run(1_000);
		expect(f.forgets()).toBe(1);
	});

	test("no stalled stream and no window: nothing is read", async () => {
		const f = fixture();
		await f.run(5_000);
		f.down();
		await f.run(30_000);
		expect(f.polls()).toBe(0);
		expect(f.calls).toEqual([]);
	});
});

describe("the reconnect window waits", () => {
	const waiting = async (f: ReturnType<typeof fixture>) => {
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(GONE_CONFIRM_MS);
		f.down();
		f.state.windowInput = "rtmp";
	};

	test("a returning camera hands the window an attempt, once", async () => {
		const f = fixture();
		await waiting(f);
		await f.run(40_000);
		expect(f.calls).toEqual(["stop:1"]);
		f.state.publisher = f.here();
		await f.run(5_000);
		expect(f.calls).toEqual(["stop:1", "input-returned"]);
	});

	test("a camera back before the stream was seen down counts", async () => {
		const f = fixture();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(GONE_CONFIRM_MS);
		// Back while the stop still runs.
		f.state.publisher = f.here();
		f.state.now += 2_000;
		f.down();
		f.state.windowInput = "rtmp";
		await f.run(2_000);
		expect(f.calls).toEqual(["stop:1", "input-returned"]);
	});

	test("the same publisher, read again from the log, is not a second return", async () => {
		const f = fixture();
		await waiting(f);
		const back = f.here();
		f.state.publisher = back;
		await f.run(2_000);
		// The watch forgot and learned the same publisher again from the tail.
		f.state.publisher = { present: undefined };
		await f.run(1_000);
		f.state.publisher = back;
		await f.run(5_000);
		expect(f.calls.filter((call) => call === "input-returned")).toHaveLength(1);
	});

	test("a publisher that was there all along is not a return", async () => {
		const f = fixture();
		await f.healthy();
		// The links dropped; the camera kept publishing.
		f.down();
		f.state.windowInput = "rtmp";
		await f.run(30_000);
		expect(f.calls).toEqual([]);
		expect(f.polls()).toBeGreaterThan(0);
	});

	test("a publisher the log shows but does not date is left alone", async () => {
		const f = fixture();
		await waiting(f);
		f.state.publisher = { present: true };
		await f.run(5_000);
		expect(f.calls).toEqual(["stop:1"]);
	});

	test("the window is told when the answer it shows changes", async () => {
		const f = fixture();
		await f.healthy();
		f.down();
		f.state.windowInput = "rtmp";
		f.state.publisher = { present: undefined };
		await f.run(3_000);
		const before = f.changes();
		f.state.publisher = { present: false };
		await f.run(1_000);
		expect(f.changes()).toBe(before + 1);
		await f.run(5_000);
		expect(f.changes()).toBe(before + 1);
		f.state.publisher = { present: undefined, lossy: true };
		await f.run(1_000);
		expect(f.changes()).toBe(before + 2);
	});

	test("it reads for as long as the window names a network input", async () => {
		const f = fixture();
		await waiting(f);
		await f.run(LINGER_MS + 30_000);
		const polls = f.polls();
		await f.run(5_000);
		expect(f.polls()).toBeGreaterThan(polls);
		// The window ended, or no longer waits for the camera.
		f.state.windowInput = undefined;
		await f.run(5_000);
		const after = f.polls();
		await f.run(5_000);
		expect(f.polls()).toBe(after);
	});
});

describe("savedLaunchesRunning", () => {
	const running = {
		pipeline: "rtmp",
		source: "rtmp",
		srtla_addr: "192.0.2.10",
		srtla_port: 5000,
		srt_latency: 2000,
		max_br: 6000,
	};
	const saved = {
		pipeline: "rtmp",
		source: "rtmp",
		srtla_addr: "192.0.2.10",
		srtla_port: 5000,
		srt_latency: 2000,
		max_br: 6000,
	};

	test("the settings the stream was launched with", () => {
		expect(savedLaunchesRunning(running, saved)).toBe(true);
	});

	test("the bitrate changes live and is not a difference", () => {
		expect(savedLaunchesRunning(running, { ...saved, max_br: 2500 })).toBe(
			true,
		);
	});

	test("another input, receiver or delay saved for the next start", () => {
		expect(savedLaunchesRunning(running, { ...saved, pipeline: "hdmi" })).toBe(
			false,
		);
		expect(
			savedLaunchesRunning(running, { ...saved, srtla_addr: "192.0.2.20" }),
		).toBe(false);
		expect(savedLaunchesRunning(running, { ...saved, srt_latency: 4000 })).toBe(
			false,
		);
	});

	test("a format the launch left automatic and a save now sets", () => {
		expect(
			savedLaunchesRunning(running, { ...saved, resolution: "720p" }),
		).toBe(false);
	});

	test("nothing recorded for the stream: nothing to differ from", () => {
		expect(savedLaunchesRunning(undefined, saved)).toBe(true);
	});
});

describe("publisherAway", () => {
	test("says empty or unsure only while the watch reads", async () => {
		const f = fixture();
		f.state.publisher = { present: false };
		expect(f.recovery.publisherAway()).toBeUndefined();
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: false };
		await f.run(1_000);
		expect(f.recovery.publisherAway()).toBe("empty");
		f.state.publisher = { present: undefined, lossy: true };
		expect(f.recovery.publisherAway()).toBe("unsure");
		f.state.publisher = { present: undefined };
		expect(f.recovery.publisherAway()).toBeUndefined();
		f.state.publisher = { present: true, since: 1 };
		expect(f.recovery.publisherAway()).toBeUndefined();
	});

	test("likely away only when an unsure log last showed the input empty", async () => {
		const f = fixture();
		f.state.publisher = { present: undefined, lossy: true, last: false };
		expect(f.recovery.publisherLikelyAway()).toBe(false);
		await f.healthy();
		f.state.frames = false;
		f.state.publisher = { present: undefined, lossy: true, last: false };
		await f.run(1_000);
		expect(f.recovery.publisherLikelyAway()).toBe(true);
		f.state.publisher = { present: undefined, lossy: true, last: true };
		expect(f.recovery.publisherLikelyAway()).toBe(false);
		f.state.publisher = { present: undefined, lossy: true };
		expect(f.recovery.publisherLikelyAway()).toBe(false);
		f.state.publisher = { present: undefined };
		expect(f.recovery.publisherLikelyAway()).toBe(false);
		f.state.publisher = { present: false };
		expect(f.recovery.publisherLikelyAway()).toBe(false);
	});
});

describe("emptyNow", () => {
	test("reads once and keeps the answer for the window it may open", async () => {
		const f = fixture();
		f.down();
		f.state.publisher = { present: false };
		expect(await f.recovery.emptyNow("rtmp")).toBe(true);
		expect(f.polls()).toBe(1);
		expect(f.recovery.publisherAway()).toBe("empty");
		// A tick before the window opened does not throw the answer away.
		await f.run(2_000);
		expect(f.forgets()).toBe(0);
		f.state.publisher = { present: undefined, lossy: true };
		expect(await f.recovery.emptyNow("rtmp")).toBe(false);
		f.state.publisher = { present: true, since: f.wall() };
		expect(await f.recovery.emptyNow("rtmp")).toBe(false);
	});
});

describe("the watch, the recovery and the window together", () => {
	const PUBLISHING =
		"2026/12/06 15:17:50 INF [path publish/live] stream is available and online, 2 tracks (H264, MPEG-4 Audio)";

	/** The real watch on a journal the test controls, under the real window. */
	function together() {
		let now = 0;
		let unreadable = false;
		let cursors = 0;
		let lines: string[] = [];
		const launches: number[] = [];
		const timers: { at: number; live: boolean; run: () => void }[] = [];
		const noop = () => {};
		const watch = createIngestPublisherWatch({
			read: async () => {
				if (unreadable) throw new Error("journal unavailable");
				const out = lines.map((message) => ({
					at: 1_000 + now,
					cursor: `c${++cursors}`,
					stdout: true,
					message,
				}));
				lines = [];
				return out;
			},
		});
		const recovery = createNetworkInputRecovery({
			now: () => now,
			wall: () => now,
			runningInput: () => undefined,
			onAirLeg: () => undefined,
			isStreaming: () => false,
			generation: () => undefined,
			framesAdvancing: () => null,
			automatic: () => true,
			savedIsRunning: () => true,
			windowInput: () => undefined,
			watch,
			restart: () => "held",
			stop: () => "held",
			inputReturned: () => "ignored",
			windowChanged: noop,
			log: noop,
		});
		const reconnect = createStreamReconnect({
			now: () => now,
			schedule: (run, ms) => {
				const timer = { at: now + ms, live: true, run };
				timers.push(timer);
				return () => {
					timer.live = false;
				};
			},
			settings: () => ({ enabled: true, maxMs: 120_000 }),
			token: () => "tok",
			linkSources: () => ["192.0.2.2"],
			networkInput: () => "rtmp",
			publisherAway: recovery.publisherAway,
			inputLikelyEmpty: recovery.publisherLikelyAway,
			onLinkChange: () => noop,
			onOperatorStop: () => noop,
			isStreaming: () => false,
			beginRestart: () => noop,
			start: async () => {
				launches.push(now);
				return { result: "failed" };
			},
			publish: noop,
			announceReconnected: noop,
			announceExpired: noop,
			clearExpired: noop,
			disarmRestoration: noop,
			rearmRestoration: noop,
			holdRestoration: () => noop,
			log: noop,
		});
		return {
			launches,
			recovery,
			reconnect,
			log: (...messages: string[]) => {
				lines.push(...messages);
			},
			setUnreadable: (on: boolean) => {
				unreadable = on;
			},
			advance: async (ms: number) => {
				const until = now + ms;
				for (;;) {
					const due = timers
						.filter((timer) => timer.live && timer.at <= until)
						.sort((a, b) => a.at - b.at)[0];
					if (due === undefined) break;
					now = due.at;
					due.live = false;
					due.run();
					await Bun.sleep(0);
				}
				now = until;
			},
		};
	}

	test("a journal that turns unreadable cancels a publisher's return that waits for its attempt", async () => {
		const f = together();
		f.log(PUBLISHING);
		await f.recovery.emptyNow("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(500);
		// Within the spacing of the window's opening: the return waits.
		expect(f.reconnect.inputReturned()).toBe("pending");
		f.setUnreadable(true);
		await f.recovery.emptyNow("rtmp");
		expect(f.recovery.publisherAway()).toBe("unsure");
		await f.advance(EDGE_SPACING_MS);
		expect(f.launches).toEqual([]);
		// Readable again and the publisher is in it: that is evidence.
		f.setUnreadable(false);
		f.log(PUBLISHING);
		await f.recovery.emptyNow("rtmp");
		expect(f.recovery.publisherAway()).toBeUndefined();
		expect(f.reconnect.inputReturned()).not.toBe("ignored");
		await f.advance(EDGE_SPACING_MS);
		expect(f.launches.length).toBe(1);
	});

	test("with the journal readable the same return gets its attempt after the spacing", async () => {
		const f = together();
		f.log(PUBLISHING);
		await f.recovery.emptyNow("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(500);
		expect(f.reconnect.inputReturned()).toBe("pending");
		await f.advance(EDGE_SPACING_MS);
		expect(f.launches.length).toBe(1);
	});
});
