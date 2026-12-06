import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { projectCommandResult } from "../modules/remote-control/command-result-dto.ts";
import { routeCommand } from "../modules/remote-control/command-router.ts";
import type { Command, Result } from "../modules/remote-control/protocol.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import { startWaitsForNetworkInput } from "../modules/streaming/start-without-input.ts";
import { autostartWaitsForInput } from "../modules/streaming/streamloop/autostart.ts";
import * as websocket from "../modules/ui/websocket-server.ts";

const engineFailed = {
	result: "failed",
	failure: { phase: "start-rpc", class: "engine_internal" },
} as const;

describe("a Start that failed in the engine with nothing publishing", () => {
	afterEach(() => {
		mock.restore();
	});

	test("is taken by the window, and its failure notice is removed by name", async () => {
		const sent = spyOn(websocket, "broadcastMsg");
		// The real removal: the frame every page gets.
		const input = await startWaitsForNetworkInput(engineFailed, {
			waitForNetworkInput: async () => "rtmp",
		});
		expect(input).toBe("rtmp");
		const removals = sent.mock.calls.filter(
			([type]) => type === "notification",
		);
		expect(removals).toHaveLength(1);
		expect(removals[0]?.[1]).toEqual({
			remove: [{ id: "stream_start_failed", revision: expect.any(Number) }],
		});
	});

	test("stands when the input is not known to be empty, or the check fails", async () => {
		const removed = mock((_name: string) => {});
		expect(
			await startWaitsForNetworkInput(engineFailed, {
				waitForNetworkInput: async () => undefined,
				removeNotice: removed,
			}),
		).toBeUndefined();
		expect(
			await startWaitsForNetworkInput(engineFailed, {
				waitForNetworkInput: async () => {
					throw new Error("journal unreadable");
				},
				removeNotice: removed,
			}),
		).toBeUndefined();
		expect(removed).not.toHaveBeenCalled();
	});

	test("any other result never asks about the input", async () => {
		const waited = mock(async () => "rtmp" as const);
		const removed = mock((_name: string) => {});
		for (const ended of [
			{ result: "started" },
			{ result: "busy" },
			{ result: "cancelled" },
			{ result: "failed" },
			{
				result: "failed",
				failure: { phase: "start-rpc", class: "start_invalid" },
			},
			{
				result: "failed",
				failure: { phase: "connect", class: "engine_internal" },
			},
		])
			expect(
				await startWaitsForNetworkInput(ended, {
					waitForNetworkInput: waited,
					removeNotice: removed,
				}),
			).toBeUndefined();
		expect(waited).not.toHaveBeenCalled();
		expect(removed).not.toHaveBeenCalled();
	});
});

describe("the Start at boot, before the camera", () => {
	test("follows the same rule: it waits, and is not a failed autostart", async () => {
		const asked: unknown[] = [];
		const waits = (async (ended: unknown) => {
			asked.push(ended);
			return "srt" as const;
		}) as typeof startWaitsForNetworkInput;
		expect(await autostartWaitsForInput(engineFailed, waits)).toBe("srt");
		expect(asked).toEqual([engineFailed]);
	});

	test("a result that stands is left to the usual handling", async () => {
		const waits = (async () => undefined) as typeof startWaitsForNetworkInput;
		expect(await autostartWaitsForInput(engineFailed, waits)).toBeUndefined();
	});

	test("with the real rule, a started stream asks nothing", async () => {
		expect(await autostartWaitsForInput({ result: "started" })).toBeUndefined();
	});
});

describe("a remote Start that waits for the camera", () => {
	let cids = 0;
	const command = (): Command => ({
		v: 1,
		kind: "command",
		type: "streaming.start",
		cid: `start-without-input-${++cids}`,
		role: "owner",
	});
	const route = async (answer: unknown): Promise<Result | undefined> => {
		const frames: Result[] = [];
		await routeCommand(command(), {
			sendResult: (frame: Result) => {
				frames.push(frame);
				return true;
			},
			dispatch: { "streaming.start": async () => answer },
		});
		return frames[0];
	};

	test("is taken, and the receipt names the input it waits on", async () => {
		const result = await route({
			result: "waiting_for_input",
			attemptId: "att_1",
			input: "rtmp",
			success: true,
			is_streaming: false,
		});
		expect(result?.payload).toEqual({
			ok: true,
			applied: { waiting_for_input: "rtmp" },
		});
	});

	test("an ordinary Start's receipt carries nothing, as before", async () => {
		const result = await route({
			result: "started",
			success: true,
			is_streaming: true,
			applied: { pipeline: "rtmp", srtla_addr: "192.0.2.10" },
		});
		expect(result?.payload).toEqual({ ok: true, applied: null });
	});

	test("the receipt lets nothing else through", () => {
		expect(
			projectCommandResult("streaming.start", {
				ok: true,
				applied: { waiting_for_input: "hdmi", srtla_addr: "192.0.2.10" },
			}),
		).toEqual({ ok: true, applied: null });
		expect(
			projectCommandResult("streaming.start", {
				ok: true,
				applied: { waiting_for_input: "srt", srtla_addr: "192.0.2.10" },
			}),
		).toEqual({ ok: true, applied: { waiting_for_input: "srt" } });
		expect(
			projectCommandResult("streaming.stop", {
				ok: true,
				applied: { waiting_for_input: "srt" },
			}),
		).toEqual({ ok: true, applied: null });
	});
});

describe("a Stop while the gateway's log is read for the failed Start", () => {
	afterEach(async () => {
		const wiring = await import(
			"../modules/streaming/stream-reconnect-wiring.ts"
		);
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		mock.restore();
	});

	/** A device whose saved pipeline reads the RTMP input, with nothing on it. */
	const emptyInput = async () => {
		const recovery = await import(
			"../modules/streaming/network-input-recovery.ts"
		);
		const wiring = await import(
			"../modules/streaming/stream-reconnect-wiring.ts"
		);
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue("rtmp");
		spyOn(recovery, "networkInputPublisherAway").mockReturnValue("empty");
		let release: (input: "rtmp" | undefined) => void = () => {};
		const reading = spyOn(
			recovery,
			"emptyNetworkInputAfterStart",
		).mockImplementation(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		wiring.resetStreamReconnectForTest();
		const waiting = wiring.reconnectAfterStartWithoutInput();
		for (let i = 0; i < 50 && reading.mock.calls.length === 0; i++)
			await Promise.resolve();
		expect(reading).toHaveBeenCalledTimes(1);
		return { wiring, waiting, release: (input: "rtmp") => release(input) };
	};

	test("without a Stop the window opens and waits for the camera", async () => {
		const { wiring, waiting, release } = await emptyInput();
		release("rtmp");
		expect(await waiting).toBe("rtmp");
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});
	});

	test("after a Stop no window opens", async () => {
		const { wiring, waiting, release } = await emptyInput();
		// The operator stops while the journal is being read.
		noteOperatorStopIntent();
		release("rtmp");
		expect(await waiting).toBeUndefined();
		expect(wiring.getStreamReconnectStatus()).toBeNull();
	});
});
