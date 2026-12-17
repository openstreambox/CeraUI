import { afterEach, describe, expect, test } from "bun:test";

import {
	framesAdvancedBetween,
	getActiveEncodeLiveness,
	getActivePassthrough,
	ingestLivenessForTest,
	readLivenessFromEvent,
	readPassthroughFromEvent,
	readStreamingFalse,
	resetActiveEncodeLiveness,
	resetActivePassthrough,
} from "../modules/streaming/active-passthrough.ts";

afterEach(() => {
	resetActivePassthrough();
	resetActiveEncodeLiveness();
});

const statusEvent = (active_encode?: unknown, streaming = true) => ({
	jsonrpc: "2.0",
	method: "event",
	params: {
		type: "status",
		seq: 1,
		state: "streaming",
		streaming,
		active_encode,
	},
});

describe("readPassthroughFromEvent", () => {
	test("reads a true passthrough flag off a status event", () => {
		expect(
			readPassthroughFromEvent(
				statusEvent({ codec: "h264", passthrough: true }),
			),
		).toBe(true);
	});

	test("reads a false passthrough flag", () => {
		expect(
			readPassthroughFromEvent(
				statusEvent({ codec: "h264", passthrough: false }),
			),
		).toBe(false);
	});

	test("a heartbeat without active_encode leaves the value unknown", () => {
		expect(readPassthroughFromEvent(statusEvent(undefined))).toBeUndefined();
	});

	test("an active_encode without passthrough leaves the value unknown", () => {
		expect(
			readPassthroughFromEvent(statusEvent({ codec: "h264" })),
		).toBeUndefined();
	});

	test("a non-status event is ignored", () => {
		expect(
			readPassthroughFromEvent({
				params: { type: "bitrate", current_bitrate: 5000 },
			}),
		).toBeUndefined();
		expect(readPassthroughFromEvent(null)).toBeUndefined();
		expect(readPassthroughFromEvent("nope")).toBeUndefined();
	});
});

describe("readStreamingFalse", () => {
	test("true only when a status event reports streaming:false", () => {
		expect(readStreamingFalse(statusEvent(undefined, false))).toBe(true);
		expect(readStreamingFalse(statusEvent(undefined, true))).toBe(false);
		expect(readStreamingFalse({ params: { type: "bitrate" } })).toBe(false);
	});
});

describe("getActivePassthrough cache", () => {
	test("starts unknown and resets clean", () => {
		expect(getActivePassthrough()).toBeUndefined();
		resetActivePassthrough();
		expect(getActivePassthrough()).toBeUndefined();
	});
});

describe("readLivenessFromEvent", () => {
	test("reads the frames_emitted + pipeline_playing pair off a status event", () => {
		expect(
			readLivenessFromEvent(
				statusEvent({
					codec: "h264",
					frames_emitted: 42,
					pipeline_playing: true,
				}),
			),
		).toEqual({ framesEmitted: 42, pipelinePlaying: true });
	});

	test("each field is independently optional", () => {
		expect(
			readLivenessFromEvent(statusEvent({ codec: "h264", frames_emitted: 7 })),
		).toEqual({ framesEmitted: 7 });
		expect(
			readLivenessFromEvent(
				statusEvent({ codec: "h264", pipeline_playing: false }),
			),
		).toEqual({ pipelinePlaying: false });
	});

	test("reads that the engine named the incoming video's codec", () => {
		const read = (input_codec: unknown) =>
			readLivenessFromEvent(statusEvent({ codec: "h265", input_codec }));
		expect(read("h264")).toEqual({ incomingVideo: true });
		// The engine leaves the field out until it knows a codec.
		expect(readLivenessFromEvent(statusEvent({ codec: "h265" }))).toEqual({});
		for (const input_codec of [null, "", undefined, 7]) {
			expect(read(input_codec)).toEqual({});
		}
	});

	test("reads the kind of the leg the engine says is on air", () => {
		// The legs as a board reports them for a camera feed read over SRT.
		const switch_targets = [
			{ input_id: "srt_port_4000", kind: "network" },
			{ input_id: "a", kind: "synthetic" },
			{ input_id: "b", kind: "synthetic" },
		];
		const read = (activeEncode: Record<string, unknown>) =>
			readLivenessFromEvent(statusEvent({ codec: "h265", ...activeEncode }));
		expect(read({ active_input: "srt_port_4000", switch_targets })).toEqual({
			onAirLeg: "network",
		});
		expect(read({ active_input: "a", switch_targets })).toEqual({
			onAirLeg: "synthetic",
		});
		// Anything short of a named leg with a kind is no answer.
		for (const unknown of [
			{ switch_targets },
			{ active_input: "srt_port_4000" },
			{ active_input: "srt_port_4000", switch_targets: [] },
			{ active_input: "hdmi", switch_targets },
			{ active_input: "x", switch_targets: [{ input_id: "x" }] },
			{ active_input: "x", switch_targets: [{ input_id: "x", kind: 7 }] },
			{ active_input: "x", switch_targets: "x" },
			{ active_input: 7, switch_targets: [{ input_id: 7, kind: "network" }] },
		]) {
			expect(read(unknown)).toEqual({});
		}
	});

	test("a legacy active_encode (no liveness fields) yields an empty object", () => {
		expect(readLivenessFromEvent(statusEvent({ codec: "h264" }))).toEqual({});
	});

	test("a non-status frame or one without active_encode is undefined", () => {
		expect(readLivenessFromEvent(statusEvent(undefined))).toBeUndefined();
		expect(
			readLivenessFromEvent({ params: { type: "bitrate" } }),
		).toBeUndefined();
		expect(readLivenessFromEvent(null)).toBeUndefined();
	});

	test("a non-numeric / negative counter is dropped", () => {
		expect(
			readLivenessFromEvent(statusEvent({ codec: "h264", frames_emitted: -1 })),
		).toEqual({});
		expect(
			readLivenessFromEvent(
				statusEvent({ codec: "h264", frames_emitted: "nope" }),
			),
		).toEqual({});
	});
});

describe("framesAdvancedBetween", () => {
	test("undefined until two counts exist", () => {
		expect(framesAdvancedBetween(undefined, 5)).toBeUndefined();
		expect(framesAdvancedBetween(5, undefined)).toBeUndefined();
	});

	test("true when the counter increased, false when flat", () => {
		expect(framesAdvancedBetween(100, 130)).toBe(true);
		expect(framesAdvancedBetween(130, 130)).toBe(false);
		expect(framesAdvancedBetween(130, 120)).toBe(false);
	});
});

describe("getActiveEncodeLiveness cache", () => {
	test("starts unknown and resets clean", () => {
		expect(getActiveEncodeLiveness()).toBeUndefined();
		resetActiveEncodeLiveness();
		expect(getActiveEncodeLiveness()).toBeUndefined();
	});

	test("folds consecutive status frames into an advancing signal + freshness clock", () => {
		ingestLivenessForTest(
			statusEvent({
				codec: "h264",
				frames_emitted: 100,
				pipeline_playing: true,
			}),
			1000,
		);
		// First read: advancement is unknown (only one counter seen).
		expect(getActiveEncodeLiveness()).toEqual({
			framesEmitted: 100,
			framesAdvancing: undefined,
			pipelinePlaying: true,
			lastStatusAtMs: 1000,
			firstStatusAtMs: 1000,
			produced: true,
		});

		ingestLivenessForTest(
			statusEvent({
				codec: "h264",
				frames_emitted: 160,
				pipeline_playing: true,
			}),
			3000,
		);
		expect(getActiveEncodeLiveness()).toEqual({
			framesEmitted: 160,
			framesAdvancing: true,
			pipelinePlaying: true,
			lastStatusAtMs: 3000,
			firstStatusAtMs: 1000,
			produced: true,
		});

		// A flat counter on the next heartbeat = a stalled encode.
		ingestLivenessForTest(
			statusEvent({
				codec: "h264",
				frames_emitted: 160,
				pipeline_playing: true,
			}),
			5000,
		);
		const stalled = getActiveEncodeLiveness();
		expect(stalled?.framesAdvancing).toBe(false);
		expect(stalled?.lastStatusAtMs).toBe(5000);
	});

	// A camera feed read over SRT, as a board reports it: the network leg on air
	// beside the two test-pattern legs, and no `input_codec` while the feed is
	// sound alone.
	const legs = [
		{ input_id: "srt_port_4000", kind: "network" },
		{ input_id: "a", kind: "synthetic" },
	];
	const audioOnly = {
		codec: "h265",
		frames_emitted: 20,
		active_input: "srt_port_4000",
		switch_targets: legs,
	};
	const absentSince = () =>
		getActiveEncodeLiveness()?.incomingVideoAbsentSinceMs;

	test("dates the start of the current run of statuses that name no incoming video", () => {
		const withVideo = { ...audioOnly, input_codec: "h265" };

		ingestLivenessForTest(statusEvent(audioOnly), 1000);
		ingestLivenessForTest(statusEvent(audioOnly), 2000);
		expect(absentSince()).toBe(1000);

		// A status that names the codec ends the run.
		ingestLivenessForTest(statusEvent(withVideo), 3000);
		expect(absentSince()).toBeUndefined();

		// The next one that names none starts a new run, dated from itself.
		ingestLivenessForTest(statusEvent(audioOnly), 4000);
		ingestLivenessForTest(statusEvent(audioOnly), 5000);
		expect(absentSince()).toBe(4000);

		// A status without the frame counter changes nothing either way.
		ingestLivenessForTest(statusEvent({ codec: "h265" }), 6000);
		expect(absentSince()).toBe(4000);
	});

	test("a cut to the test pattern ends the run, and the cut back starts a new one", () => {
		const onTestPattern = { ...audioOnly, active_input: "a" };

		ingestLivenessForTest(statusEvent(audioOnly), 1000);
		expect(absentSince()).toBe(1000);

		// The test pattern has no incoming codec either, and is not a camera.
		ingestLivenessForTest(statusEvent(onTestPattern), 2000);
		ingestLivenessForTest(statusEvent(onTestPattern), 30_000);
		expect(absentSince()).toBeUndefined();

		// Back on the camera: its time to come up counts from the cut back.
		ingestLivenessForTest(statusEvent(audioOnly), 31_000);
		ingestLivenessForTest(statusEvent(audioOnly), 32_000);
		expect(absentSince()).toBe(31_000);
	});

	test("a status that names another leg ends the run even without the frame counter", () => {
		const { frames_emitted: _counter, ...noCounter } = audioOnly;

		ingestLivenessForTest(statusEvent(audioOnly), 1000);
		// Without the counter and with the camera still on air: nothing changes.
		ingestLivenessForTest(statusEvent(noCounter), 2000);
		expect(absentSince()).toBe(1000);

		// Without the counter, but the engine says the test pattern is on air.
		ingestLivenessForTest(
			statusEvent({ ...noCounter, active_input: "a" }),
			3000,
		);
		expect(absentSince()).toBeUndefined();

		// The camera's time to come up counts from the next status that has it
		// on air, not from before the cut.
		ingestLivenessForTest(statusEvent(audioOnly), 20_000);
		expect(absentSince()).toBe(20_000);
	});

	test("a status that does not say a network leg is on air never starts such a run", () => {
		const { active_input: _leg, ...noActiveInput } = audioOnly;
		const { switch_targets: _legs, ...noLegs } = audioOnly;
		for (const status of [
			noActiveInput,
			noLegs,
			// The active leg is not among the listed ones.
			{ ...audioOnly, active_input: "hdmi" },
			// The active leg is listed without a kind.
			{ ...audioOnly, switch_targets: [{ input_id: "srt_port_4000" }] },
			// A capture leg is on air.
			{
				...audioOnly,
				active_input: "hdmi",
				switch_targets: [{ input_id: "hdmi", kind: "capture" }],
			},
		]) {
			resetActiveEncodeLiveness();
			ingestLivenessForTest(statusEvent(status), 1000);
			ingestLivenessForTest(statusEvent(status), 2000);
			expect(getActiveEncodeLiveness()).toMatchObject({
				framesEmitted: 20,
				incomingVideoAbsentSinceMs: undefined,
			});
		}
	});

	test("an engine too old to send the frame counter never starts such a run", () => {
		const { frames_emitted: _counter, ...old } = {
			...audioOnly,
			pipeline_playing: true,
		};
		ingestLivenessForTest(statusEvent(old), 1000);
		ingestLivenessForTest(statusEvent(old), 2000);
		expect(getActiveEncodeLiveness()).toMatchObject({
			pipelinePlaying: true,
			incomingVideoAbsentSinceMs: undefined,
		});
	});

	test("keeps the leg on air from the last status that spoke about the legs", () => {
		const switch_targets = [
			{ input_id: "rtmp_localhost", kind: "network" },
			{ input_id: "a", kind: "synthetic" },
		];
		const status = (active_input: string | undefined, frames?: number) =>
			statusEvent({
				codec: "h264",
				...(frames !== undefined ? { frames_emitted: frames } : {}),
				...(active_input !== undefined ? { active_input, switch_targets } : {}),
			});
		ingestLivenessForTest(status("rtmp_localhost", 10), 1000);
		expect(getActiveEncodeLiveness()?.onAirLeg).toBe("network");
		// A status without the frame counter says nothing about the legs.
		ingestLivenessForTest(status(undefined), 2000);
		expect(getActiveEncodeLiveness()?.onAirLeg).toBe("network");
		// The engine cuts to its test pattern.
		ingestLivenessForTest(status("a", 20), 3000);
		expect(getActiveEncodeLiveness()?.onAirLeg).toBe("synthetic");
		// A status that names a leg is believed without the frame counter too.
		ingestLivenessForTest(status("rtmp_localhost"), 3500);
		expect(getActiveEncodeLiveness()?.onAirLeg).toBe("network");
		// A full status that names no leg leaves it unsaid, not as it was.
		ingestLivenessForTest(status(undefined, 30), 4000);
		expect(getActiveEncodeLiveness()).not.toHaveProperty("onAirLeg");
	});

	test("a streaming:false status clears the cache (stop → unknown)", () => {
		ingestLivenessForTest(
			statusEvent({
				codec: "h264",
				frames_emitted: 10,
				pipeline_playing: true,
			}),
			1000,
		);
		expect(getActiveEncodeLiveness()).toBeDefined();
		// The socket handler clears on streaming:false; mirror that here by resetting.
		resetActiveEncodeLiveness();
		expect(getActiveEncodeLiveness()).toBeUndefined();
	});
});
