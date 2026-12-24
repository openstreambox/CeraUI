import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { call } from "@orpc/server";
import * as config from "../modules/config.ts";
import {
	ingestLivenessForTest,
	resetActiveEncodeLiveness,
} from "../modules/streaming/active-passthrough.ts";
import {
	broadcastHealthIfChanged,
	collectLivenessSources,
	deriveFramesAdvancing,
	deriveStreamHealth,
	deriveVideoMissing,
	FRAMES_FRESHNESS_MS,
	HEALTH_EVENT_TYPE,
	INCOMING_VIDEO_GRACE_MS,
	type LivenessSources,
	reportNetworkCameraAway,
	resetHealthBroadcastState,
	setHealthClockForTest,
	setHealthMonotonicClockForTest,
	setLivenessSourcesForTest,
} from "../modules/streaming/health.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as engine from "../modules/streaming/streaming-engine.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { streamHealthProcedure } from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const HEALTHY: LivenessSources = {
	isStreaming: true,
	processAlive: true,
	framesAdvancing: true,
	frameCount: 1500,
	reconnecting: false,
	reconnectCount: 0,
	linkCount: 3,
	activeLinks: 3,
};

const FRAME_STALL: LivenessSources = {
	...HEALTHY,
	framesAdvancing: false,
	frameCount: 1500,
};

const ONE_LINK_DOWN: LivenessSources = {
	...HEALTHY,
	activeLinks: 2,
};

const DEAD: LivenessSources = {
	isStreaming: true,
	processAlive: false,
	framesAdvancing: false,
	frameCount: 0,
	reconnecting: true,
	reconnectCount: 4,
	linkCount: 3,
	activeLinks: 0,
};

const IDLE: LivenessSources = {
	isStreaming: false,
	processAlive: null,
	framesAdvancing: null,
	frameCount: null,
	reconnecting: null,
	reconnectCount: 0,
	linkCount: 0,
	activeLinks: 0,
};

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

function captureClient(sink: string[]): AppWebSocket {
	return {
		data: { isAuthenticated: true, lastActive: Date.now() },
		send: (message: string) => sink.push(message),
	} as unknown as AppWebSocket;
}

afterEach(() => {
	setLivenessSourcesForTest(null);
	resetHealthBroadcastState();
});

describe("deriveStreamHealth — tri-state derivation", () => {
	test("standby reports degraded capture even with advancing frames and all links healthy", () => {
		const health = deriveStreamHealth({ ...HEALTHY, captureState: "standby" });
		expect(health).toMatchObject({
			state: "degraded",
			reason: { component: "capture" },
		});
		expect(
			deriveStreamHealth({ ...HEALTHY, captureState: "normal" }).state,
		).toBe("healthy");
	});
	test("a stopped network input does not report lost cameras", () => {
		const health = deriveStreamHealth({
			...HEALTHY,
			captureState: "standby",
			networkInput: true,
		});
		expect(health).toMatchObject({
			state: "degraded",
			reason: { component: "capture" },
		});
		expect(health.reason?.detail).not.toMatch(/camera/i);
	});
	test("healthy when process alive, frames advancing, all links active", () => {
		const h = deriveStreamHealth(HEALTHY);
		expect(h.state).toBe("healthy");
		expect(h.process.alive).toBe(true);
		expect(h.frames.advancing).toBe(true);
		expect(h.bond).toEqual({ linkCount: 3, activeLinks: 3 });
	});

	test("unknown while a new session warms up, without taking the links reason", () => {
		const warming = { ...HEALTHY, framesAdvancing: null, frameCount: 0 };
		const h = deriveStreamHealth(warming);
		expect(h).toMatchObject({
			state: "unknown",
			frames: { advancing: null, count: 0 },
		});
		expect(h).not.toHaveProperty("reason");
		expect(deriveStreamHealth({ ...warming, activeLinks: 0 })).toMatchObject({
			state: "degraded",
			reason: {
				component: "links",
				detail: "All 3 links down \u2014 no data can be sent",
			},
		});
	});

	test("degraded when frames stall but process is alive", () => {
		const h = deriveStreamHealth(FRAME_STALL);
		expect(h.state).toBe("degraded");
		expect(h.process.alive).toBe(true);
		expect(h.frames.advancing).toBe(false);
	});

	test("stalled frames name the cable only when nothing says the output is backed up", () => {
		expect(deriveStreamHealth(FRAME_STALL).reason).toEqual({
			component: "frames",
			detail: "No frames advancing",
		});
		// The engine spools its output while the relay server or receiver
		// takes nothing, and its encoder stalls behind it: the source is fine.
		const blocked = deriveStreamHealth({
			...FRAME_STALL,
			bondActivityUnknown: true,
			egressBlocked: true,
		});
		expect(blocked.state).toBe("degraded");
		expect(blocked.reason).toEqual({
			component: "receiver",
			detail: "Nothing is reaching the relay server or receiver",
		});
		// Frames that still advance are not stalled behind the output.
		expect(deriveStreamHealth({ ...HEALTHY, egressBlocked: true }).state).toBe(
			"healthy",
		);
		// A lost source still wins over a backed-up output.
		expect(
			deriveStreamHealth({
				...FRAME_STALL,
				captureState: "standby",
				egressBlocked: true,
			}).reason?.component,
		).toBe("capture");
	});

	test("only a current store-and-forward report of this session reaches the live sources", () => {
		const now = 1_000_000;
		setHealthMonotonicClockForTest(() => now);
		let buffering: unknown = { active: true, spooled_bytes: 32_100 };
		let at: unknown = now - 2_000;
		const live = spyOn(streaming, "getIsStreaming").mockReturnValue(true);
		const backend = spyOn(engine, "getStreamingBackend").mockReturnValue({
			getTelemetry: () => ({ buffering, buffering_at: at }),
		} as unknown as ReturnType<typeof engine.getStreamingBackend>);
		try {
			expect(collectLivenessSources().egressBlocked).toBe(true);
			// Older than the frame freshness window: it explains nothing now.
			at = now - FRAMES_FRESHNESS_MS - 1;
			expect(collectLivenessSources().egressBlocked).toBeUndefined();
			// Undated (a report the session boundary did not date).
			at = undefined;
			expect(collectLivenessSources().egressBlocked).toBeUndefined();
			// Dated after now: never trusted (the report cannot be from the future).
			at = now + 1_000;
			expect(collectLivenessSources().egressBlocked).toBeUndefined();
			at = now;
			buffering = { active: false };
			expect(collectLivenessSources().egressBlocked).toBeUndefined();
			// An engine without the feature reports nothing.
			buffering = undefined;
			expect(collectLivenessSources().egressBlocked).toBeUndefined();
		} finally {
			backend.mockRestore();
			live.mockRestore();
			setHealthMonotonicClockForTest(null);
		}
	});

	test("degraded when one bond link is down", () => {
		const h = deriveStreamHealth(ONE_LINK_DOWN);
		expect(h.state).toBe("degraded");
		expect(h.bond.activeLinks).toBeLessThan(h.bond.linkCount);
	});

	test("degraded when alive but zero links are configured", () => {
		const h = deriveStreamHealth({
			...HEALTHY,
			linkCount: 0,
			activeLinks: 0,
		});
		expect(h.state).toBe("degraded");
	});

	test("dead when the process is gone, regardless of stale link counts", () => {
		const h = deriveStreamHealth(DEAD);
		expect(h.state).toBe("dead");
		expect(h.process.alive).toBe(false);
		expect(h.srt).toEqual({ reconnecting: true, reconnectCount: 4 });
	});
});

describe("deriveStreamHealth — idle posture (idle != dead, Todo 19)", () => {
	test("not streaming renders idle with unknown (null) liveness, not dead", () => {
		const h = deriveStreamHealth(IDLE);
		expect(h.state).toBe("idle");
		expect(h.process.alive).toBeNull();
		expect(h.frames.advancing).toBeNull();
		expect(h.frames.count).toBeNull();
		expect(h.srt.reconnecting).toBeNull();
		expect(h.reason).toBeUndefined();
	});

	test("idle nullifies liveness even if the sources carry stale booleans", () => {
		// A collector that leaves concrete values while not streaming must still
		// render the honest idle posture — the state gate wins.
		const h = deriveStreamHealth({
			...IDLE,
			processAlive: false,
			framesAdvancing: false,
			frameCount: 0,
			reconnecting: false,
		});
		expect(h.state).toBe("idle");
		expect(h.process.alive).toBeNull();
		expect(h.frames.advancing).toBeNull();
		expect(h.srt.reconnecting).toBeNull();
	});

	test("idle carries the (truthful) bond counts through", () => {
		const h = deriveStreamHealth({ ...IDLE, linkCount: 2, activeLinks: 0 });
		expect(h.state).toBe("idle");
		expect(h.bond).toEqual({ linkCount: 2, activeLinks: 0 });
	});
});

describe("deriveStreamHealth — tri-state srt.reconnecting (fixtures only)", () => {
	// The honesty contract: the LIVE value is always `null`; these fixtures
	// exercise all three RENDERING states so the HUD + a future producer are
	// covered — no live true/false assertion exists anywhere.
	test("false renders as a concrete stable value", () => {
		expect(deriveStreamHealth(HEALTHY).srt.reconnecting).toBe(false);
	});

	test("true renders as a concrete reconnecting value", () => {
		const h = deriveStreamHealth({ ...HEALTHY, reconnecting: true });
		expect(h.srt.reconnecting).toBe(true);
		// reconnecting is display-only — it never flips the state away from healthy.
		expect(h.state).toBe("healthy");
	});

	test("null renders as unknown while streaming", () => {
		const h = deriveStreamHealth({ ...HEALTHY, reconnecting: null });
		expect(h.srt.reconnecting).toBeNull();
		expect(h.state).toBe("healthy");
	});
});

describe("deriveFramesAdvancing — real frame counter, never process liveness", () => {
	test("stale telemetry is never advancing (degraded)", () => {
		expect(deriveFramesAdvancing(false, true, true)).toBe(false);
	});

	test("fresh + counter advanced + pipeline playing => advancing", () => {
		expect(deriveFramesAdvancing(true, true, true)).toBe(true);
	});

	test("fresh + counter flat (stalled) => not advancing, even if playing", () => {
		expect(deriveFramesAdvancing(true, false, true)).toBe(false);
	});

	test("fresh + advanced but pipeline NOT playing => not advancing", () => {
		expect(deriveFramesAdvancing(true, true, false)).toBe(false);
	});

	test("first read (counter unknown): falls back to the real pipeline state", () => {
		expect(deriveFramesAdvancing(true, undefined, true)).toBe(true);
		expect(deriveFramesAdvancing(true, undefined, false)).toBe(false);
		expect(deriveFramesAdvancing(true, undefined, undefined)).toBe(false);
	});
});

describe("a camera feed that arrives as sound alone", () => {
	const START = 1_000_000;
	const GRACE = INCOMING_VIDEO_GRACE_MS;
	const absentSince = (ms: number | undefined) => ({
		incomingVideoAbsentSinceMs: ms,
	});

	test("is missing video once the engine has reported none for the grace period", () => {
		const live = absentSince(START);
		expect(deriveVideoMissing(live, START + GRACE - 1)).toBe(false);
		expect(deriveVideoMissing(live, START + GRACE)).toBe(true);
	});

	test("is not missing video while the engine names some", () => {
		expect(deriveVideoMissing(absentSince(undefined), START + 10 * GRACE)).toBe(
			false,
		);
	});

	test("counts again from the moment video stops being named", () => {
		const lost = START + 60_000;
		expect(deriveVideoMissing(absentSince(lost), lost + GRACE - 1)).toBe(false);
		expect(deriveVideoMissing(absentSince(lost), lost + GRACE)).toBe(true);
	});

	test("is never judged for an engine that reports nothing", () => {
		expect(deriveVideoMissing(undefined, START + 10 * GRACE)).toBe(false);
	});

	test("is degraded and says so, though every other signal is healthy", () => {
		const health = deriveStreamHealth({ ...HEALTHY, videoMissing: true });
		expect(health.state).toBe("degraded");
		expect(health.reason).toEqual({
			component: "frames",
			detail: "The camera feed has sound but no video",
		});
	});

	test("does not turn a dead or idle stream into a degraded one", () => {
		expect(deriveStreamHealth({ ...DEAD, videoMissing: true }).state).toBe(
			"dead",
		);
		expect(deriveStreamHealth({ ...IDLE, videoMissing: true }).state).toBe(
			"idle",
		);
	});

	describe("on the live path", () => {
		let now = START;
		let saved = "rtmp";
		let frames = 0;
		/** The incoming codec the engine names, or `null` while it names none. */
		type Incoming = string | null;
		/**
		 * What the status says is on air. `camera` and `test-pattern` are the legs
		 * a board lists for a camera feed read over SRT; `capture` is an HDMI
		 * session. The rest are statuses that do not answer the question.
		 */
		type OnAir =
			| "camera"
			| "test-pattern"
			| "capture"
			| "no-active-input"
			| "no-legs"
			| "leg-not-listed"
			| "leg-without-kind";
		const NETWORK_LEGS = [
			{ input_id: "srt_port_4000", kind: "network" },
			{ input_id: "a", kind: "synthetic" },
			{ input_id: "b", kind: "synthetic" },
		];
		const ON_AIR: Record<OnAir, Record<string, unknown>> = {
			camera: { active_input: "srt_port_4000", switch_targets: NETWORK_LEGS },
			"test-pattern": { active_input: "a", switch_targets: NETWORK_LEGS },
			capture: {
				active_input: "hdmi",
				switch_targets: [{ input_id: "hdmi", kind: "capture" }],
			},
			"no-active-input": { switch_targets: NETWORK_LEGS },
			"no-legs": { active_input: "srt_port_4000" },
			"leg-not-listed": { active_input: "rtmp", switch_targets: NETWORK_LEGS },
			"leg-without-kind": {
				active_input: "srt_port_4000",
				switch_targets: [{ input_id: "srt_port_4000" }],
			},
		};
		type Engine = "current" | "before-frame-counter";
		const status = (
			frames_emitted: number,
			incoming: Incoming,
			onAir: OnAir,
			engine: Engine,
		) => ({
			jsonrpc: "2.0",
			method: "event",
			params: {
				type: "status",
				seq: 1,
				state: "streaming",
				streaming: true,
				active_encode: {
					codec: "h265",
					pipeline_playing: true,
					...ON_AIR[onAir],
					...(engine === "current" ? { frames_emitted } : {}),
					// The engine leaves the field out until it knows a codec.
					...(incoming === null ? {} : { input_codec: incoming }),
				},
			},
		});
		/**
		 * One status a second up to `untilMs`; the counter rises unless `stalled`.
		 * A page is watching and asks for the health after each one, unless
		 * `unwatched`.
		 */
		function runUntil(
			untilMs: number,
			incoming: Incoming,
			{
				onAir = "camera" as OnAir,
				stalled = false,
				engine = "current" as Engine,
				unwatched = false,
			} = {},
		): void {
			while (now < untilMs) {
				now += 1000;
				if (!stalled) frames += 20;
				ingestLivenessForTest(status(frames, incoming, onAir, engine), now);
				if (!unwatched) collectLivenessSources();
			}
		}
		/** A stream running since `START`, before the engine's first status. */
		function withLiveStream(run: () => void) {
			now = START;
			frames = 0;
			saved = "rtmp";
			resetActiveEncodeLiveness();
			setHealthClockForTest(() => now);
			const spies = [
				spyOn(streaming, "getIsStreaming").mockReturnValue(true),
				spyOn(config, "getConfig").mockImplementation(
					() => ({ pipeline: saved }) as ReturnType<typeof config.getConfig>,
				),
				spyOn(engine, "getStreamingBackend").mockReturnValue({
					getTelemetry: () => null,
				} as unknown as ReturnType<typeof engine.getStreamingBackend>),
			];
			try {
				run();
			} finally {
				for (const spy of spies) spy.mockRestore();
				setHealthClockForTest(null);
				resetActiveEncodeLiveness();
			}
		}

		test("sound alone stops counting as advancing frames after the grace period", () => {
			withLiveStream(() => {
				// The first status, one second in, dates the run.
				runUntil(START + GRACE, null);
				expect(collectLivenessSources()).toMatchObject({
					framesAdvancing: true,
				});
				expect(collectLivenessSources().videoMissing).toBeUndefined();

				runUntil(START + GRACE + 1000, null);
				expect(collectLivenessSources()).toMatchObject({
					framesAdvancing: false,
					videoMissing: true,
				});
			});
		});

		test("a page that first looks late in the session sees it at once", () => {
			withLiveStream(() => {
				runUntil(START + 5 * GRACE, null, { unwatched: true });
				expect(collectLivenessSources().videoMissing).toBe(true);
			});
		});

		test("a camera that is away is said at once, while the frames still count as advancing", () => {
			withLiveStream(() => {
				runUntil(START + 5_000, "h265");
				expect(collectLivenessSources().framesAdvancing).toBe(true);
				reportNetworkCameraAway(true);
				try {
					const health = deriveStreamHealth(collectLivenessSources());
					expect(health).toMatchObject({
						state: "degraded",
						frames: { advancing: false },
						reason: { component: "camera" },
					});
				} finally {
					reportNetworkCameraAway(false);
				}
				expect(collectLivenessSources().cameraAway).toBeUndefined();
				expect(collectLivenessSources().framesAdvancing).toBe(true);
			});
		});

		test("a feed with video stays healthy", () => {
			withLiveStream(() => {
				runUntil(START + 2 * GRACE, "h265");
				const sources = collectLivenessSources();
				expect(sources.framesAdvancing).toBe(true);
				expect(sources.videoMissing).toBeUndefined();
			});
		});

		test("video that stops while the sound goes on is reported", () => {
			withLiveStream(() => {
				runUntil(START + 60_000, "h265");
				// The first status that names no codec dates the loss.
				const lost = now + 1000;
				runUntil(lost + GRACE - 1000, null);
				expect(collectLivenessSources().videoMissing).toBeUndefined();
				runUntil(lost + GRACE, null);
				expect(collectLivenessSources().videoMissing).toBe(true);

				runUntil(now + 1000, "h265");
				expect(collectLivenessSources().videoMissing).toBeUndefined();
			});
		});

		test("an engine too old to send the frame counter is not judged", () => {
			withLiveStream(() => {
				runUntil(START + 5 * GRACE, null, { engine: "before-frame-counter" });
				const sources = collectLivenessSources();
				expect(sources.framesAdvancing).toBe(true);
				expect(sources.videoMissing).toBeUndefined();
			});
		});

		test("a feed that brings nothing at all keeps the stalled-frames reason", () => {
			withLiveStream(() => {
				runUntil(START + 5 * GRACE, null, { stalled: true });
				const sources = collectLivenessSources();
				expect(sources.framesAdvancing).toBe(false);
				expect(sources.videoMissing).toBeUndefined();
				expect(deriveStreamHealth(sources).reason?.detail).not.toBe(
					"The camera feed has sound but no video",
				);
			});
		});

		test("a capture source is not judged by the incoming codec", () => {
			withLiveStream(() => {
				runUntil(START + 5 * GRACE, null, { onAir: "capture" });
				const sources = collectLivenessSources();
				expect(sources.framesAdvancing).toBe(true);
				expect(sources.videoMissing).toBeUndefined();
			});
		});

		test.each([
			"no-active-input",
			"no-legs",
			"leg-not-listed",
			"leg-without-kind",
		] as const)(
			"a status that does not say which leg is on air is not judged (%s)",
			(onAir) => {
				withLiveStream(() => {
					runUntil(START + 5 * GRACE, null, { onAir });
					const sources = collectLivenessSources();
					expect(sources.framesAdvancing).toBe(true);
					expect(sources.videoMissing).toBeUndefined();
				});
			},
		);

		test("the test pattern on air is never a camera feed without video", () => {
			withLiveStream(() => {
				// Cut away from a camera that has delivered no video yet.
				runUntil(START + 2000, null);
				runUntil(START + 10 * GRACE, null, { onAir: "test-pattern" });
				const sources = collectLivenessSources();
				expect(sources.framesAdvancing).toBe(true);
				expect(sources.videoMissing).toBeUndefined();
			});
		});

		test("a cut back to the camera gives it the grace period again", () => {
			withLiveStream(() => {
				runUntil(START + 60_000, "h265");
				runUntil(now + 60_000, null, { onAir: "test-pattern" });

				// The first status back on the camera dates its time to come up.
				const back = now + 1000;
				runUntil(back, null);
				expect(collectLivenessSources().videoMissing).toBeUndefined();
				runUntil(back + GRACE - 1000, null);
				expect(collectLivenessSources().videoMissing).toBeUndefined();

				// A camera that takes a few seconds is never reported.
				runUntil(now + 1000, "h265");
				expect(collectLivenessSources().videoMissing).toBeUndefined();
				runUntil(now + 5 * GRACE, "h265");
				expect(collectLivenessSources().videoMissing).toBeUndefined();
			});
		});

		test("a camera that stays without video after the cut back is reported after the grace period", () => {
			withLiveStream(() => {
				runUntil(START + 60_000, null, { onAir: "test-pattern" });
				const back = now + 1000;
				runUntil(back + GRACE - 1000, null);
				expect(collectLivenessSources().videoMissing).toBeUndefined();
				runUntil(back + GRACE, null);
				expect(collectLivenessSources().videoMissing).toBe(true);
			});
		});

		test("a switch from a capture source to the camera feed gets the grace period", () => {
			withLiveStream(() => {
				runUntil(START + 60_000, null, { onAir: "capture" });
				const switched = now + 1000;
				runUntil(switched + GRACE - 1000, null);
				expect(collectLivenessSources().videoMissing).toBeUndefined();
				runUntil(switched + GRACE, null);
				expect(collectLivenessSources().videoMissing).toBe(true);
			});
		});

		test("the source saved for the next start plays no part", () => {
			withLiveStream(() => {
				runUntil(START + GRACE + 1000, null);
				expect(collectLivenessSources().videoMissing).toBe(true);
				saved = "hdmi";
				expect(collectLivenessSources().videoMissing).toBe(true);
			});
			withLiveStream(() => {
				saved = "rtmp";
				runUntil(START + 5 * GRACE, null, { onAir: "capture" });
				expect(collectLivenessSources().videoMissing).toBeUndefined();
			});
		});
	});
});

describe("deriveStreamHealth — reason (Task 16)", () => {
	test("healthy carries no reason", () => {
		expect(deriveStreamHealth(HEALTHY).reason).toBeUndefined();
	});

	test("a down bond link reports the links component with a count detail", () => {
		expect(deriveStreamHealth(ONE_LINK_DOWN).reason).toEqual({
			component: "links",
			detail: "1 of 3 links down",
		});
	});

	test("a frame stall reports the frames component", () => {
		expect(deriveStreamHealth(FRAME_STALL).reason).toEqual({
			component: "frames",
			detail: "No frames advancing",
		});
	});

	test("zero configured links reports the links component", () => {
		expect(
			deriveStreamHealth({ ...HEALTHY, linkCount: 0, activeLinks: 0 }).reason,
		).toEqual({ component: "links", detail: "No bonded links configured" });
	});

	test("a dead process reports the process component", () => {
		expect(deriveStreamHealth(DEAD).reason).toEqual({
			component: "process",
			detail: "Streaming process not running",
		});
	});

	test("a partial down link (some still active) is singular-pluralized correctly", () => {
		expect(
			deriveStreamHealth({ ...HEALTHY, linkCount: 2, activeLinks: 1 }).reason,
		).toEqual({ component: "links", detail: "1 of 2 links down" });
	});

	test("ALL links down reports a distinct all-down reason (not the partial-drop count)", () => {
		expect(
			deriveStreamHealth({ ...HEALTHY, linkCount: 3, activeLinks: 0 }).reason,
		).toEqual({
			component: "links",
			detail: "All 3 links down \u2014 no data can be sent",
		});
	});

	test("a single link fully down is singular-pluralized in the all-down reason", () => {
		expect(
			deriveStreamHealth({ ...HEALTHY, linkCount: 1, activeLinks: 0 }).reason,
		).toEqual({
			component: "links",
			detail: "All 1 link down \u2014 no data can be sent",
		});
	});
});

describe("deriveStreamHealth — a network camera that is away", () => {
	test("is named before the stalled frames it causes", () => {
		const health = deriveStreamHealth({ ...FRAME_STALL, cameraAway: true });
		expect(health.state).toBe("degraded");
		expect(health.reason?.component).toBe("camera");
	});

	test("is not named before a dead engine or its standby, nor while idle", () => {
		const dead = deriveStreamHealth({ ...DEAD, cameraAway: true });
		expect(dead.state).toBe("dead");
		expect(dead.reason?.component).toBe("process");
		expect(
			deriveStreamHealth({
				...HEALTHY,
				cameraAway: true,
				captureState: "standby",
			}).reason?.component,
		).toBe("capture");
		expect(deriveStreamHealth({ ...IDLE, cameraAway: true }).state).toBe(
			"idle",
		);
	});
});

describe("streamHealth RPC procedure", () => {
	test("reports healthy from injected liveness sources", async () => {
		setLivenessSourcesForTest(() => HEALTHY);
		const result = await call(streamHealthProcedure, undefined, {
			context: makeContext(),
		});
		expect(result.state).toBe("healthy");
		expect(result.frames.count).toBe(1500);
		expect(result.bond.activeLinks).toBe(result.bond.linkCount);
	});

	test("reports degraded on frame stall", async () => {
		setLivenessSourcesForTest(() => FRAME_STALL);
		const result = await call(streamHealthProcedure, undefined, {
			context: makeContext(),
		});
		expect(result.state).toBe("degraded");
	});

	test("reports dead when the process is gone", async () => {
		setLivenessSourcesForTest(() => DEAD);
		const result = await call(streamHealthProcedure, undefined, {
			context: makeContext(),
		});
		expect(result.state).toBe("dead");
		expect(result.srt.reconnectCount).toBe(4);
	});
});

describe("broadcastHealthIfChanged — transition-only broadcast", () => {
	function healthPayloads(raw: string[]) {
		return raw
			.map((line) => JSON.parse(line))
			.filter(
				(obj): obj is { health: { state: string } } =>
					!!obj && typeof obj === "object" && HEALTH_EVENT_TYPE in obj,
			)
			.map((obj) => obj.health);
	}

	test("emits a health event on each state transition, suppressing duplicates", () => {
		const sink: string[] = [];
		const client = captureClient(sink);
		addClient(client);
		try {
			let source: LivenessSources = HEALTHY;
			setLivenessSourcesForTest(() => source);

			broadcastHealthIfChanged();
			broadcastHealthIfChanged();

			source = FRAME_STALL;
			broadcastHealthIfChanged();

			source = DEAD;
			broadcastHealthIfChanged();

			const states = healthPayloads(sink).map((h) => h.state);
			expect(states).toEqual(["healthy", "degraded", "dead"]);
		} finally {
			removeClient(client);
		}
	});

	test("returns the current health even when no broadcast fires", () => {
		setLivenessSourcesForTest(() => HEALTHY);
		const first = broadcastHealthIfChanged();
		expect(first.state).toBe("healthy");
		const second = broadcastHealthIfChanged();
		expect(second.state).toBe("healthy");
	});

	test("publishes lost bond evidence without recovery, then publishes a fresh recovery", () => {
		const sink: string[] = [];
		const client = captureClient(sink);
		const up = { ...HEALTHY, linkCount: 2, activeLinks: 2 };
		const down = { ...up, activeLinks: 0 };
		const unknown = {
			...down,
			bondActivityUnknown: true,
		} satisfies LivenessSources;
		let source = down;
		setLivenessSourcesForTest(() => source);
		addClient(client);
		try {
			for (const frame of [down, unknown, unknown, up, unknown, up]) {
				source = frame;
				broadcastHealthIfChanged();
			}
			const frames = healthPayloads(sink);
			expect(frames.map((frame) => frame.state)).toEqual([
				"degraded",
				"unknown",
				"healthy",
				"unknown",
				"healthy",
			]);
			expect(frames[0]).toMatchObject({
				bond: { linkCount: 2, activeLinks: 0 },
				reason: { component: "links" },
			});
			expect(frames[1]).toMatchObject({
				bond: { linkCount: 2, activity_unknown: true },
			});
			expect(frames[1]).not.toHaveProperty("reason");
			expect(frames[2]).toMatchObject({
				bond: { linkCount: 2, activeLinks: 2 },
			});
			expect(frames[3]).toMatchObject({ bond: { activity_unknown: true } });
			expect(frames[4]).not.toHaveProperty("bond.activity_unknown");
		} finally {
			removeClient(client);
		}
	});

	test("publishes changed bond detail even when a frame stall keeps health degraded", () => {
		const sink: string[] = [];
		const client = captureClient(sink);
		let source = FRAME_STALL;
		setLivenessSourcesForTest(() => source);
		addClient(client);
		try {
			broadcastHealthIfChanged();
			source = { ...FRAME_STALL, activeLinks: 0, bondActivityUnknown: true };
			broadcastHealthIfChanged();
			broadcastHealthIfChanged();
			expect(healthPayloads(sink)).toMatchObject([
				{
					state: "degraded",
					reason: { component: "frames" },
					bond: { linkCount: 3, activeLinks: 3 },
				},
				{
					state: "degraded",
					reason: { component: "frames" },
					bond: { linkCount: 3, activity_unknown: true },
				},
			]);
		} finally {
			removeClient(client);
		}
	});
});
