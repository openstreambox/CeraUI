import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { projectCommandResult } from "../modules/remote-control/command-result-dto.ts";
import { routeCommand } from "../modules/remote-control/command-router.ts";
import type { Command, Result } from "../modules/remote-control/protocol.ts";
import {
	captureOperatorStopIntent,
	noteOperatorStopIntent,
} from "../modules/streaming/operator-stop-intent.ts";
import {
	startMayWaitForNetworkInput,
	startWaitsForNetworkInput,
} from "../modules/streaming/start-without-input.ts";
import { autostartWaitsForInput } from "../modules/streaming/streamloop/autostart.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import * as websocket from "../modules/ui/websocket-server.ts";

const engineFailed = {
	result: "failed",
	failure: { phase: "start-rpc", class: "engine_internal" },
} as const;

describe("a Start that failed in the engine with nothing publishing", () => {
	afterEach(() => {
		mock.restore();
	});

	test("is taken by the window, and no start notice is taken back", async () => {
		// The Start that may wait held its own notice, and the Start at boot
		// raises none: one that stands when the wait opens is another Start's.
		notificationBroadcast("stream_start_failed", "error", "Other.", 0, true);
		const sent = spyOn(websocket, "broadcastMsg");
		try {
			const input = await startWaitsForNetworkInput(engineFailed, {
				waitForNetworkInput: async () => "rtmp",
			});
			expect(input).toBe("rtmp");
			expect(
				sent.mock.calls.filter(([type]) => type === "notification"),
			).toEqual([]);
			expect(notificationExists("stream_start_failed")).toBeDefined();
		} finally {
			notificationRemove("stream_start_failed");
		}
	});

	test("says who asked: a person by default, the box for its Start at boot", async () => {
		const asked: unknown[] = [];
		const waitForNetworkInput = async (_current: unknown, by: unknown) => {
			asked.push(by);
			return "rtmp" as const;
		};
		await startWaitsForNetworkInput(engineFailed, { waitForNetworkInput });
		await startWaitsForNetworkInput(
			engineFailed,
			{ waitForNetworkInput },
			undefined,
			"boot",
		);
		expect(asked).toEqual(["operator", "boot"]);
	});

	test("stands when the input is not known to be empty, or the check fails", async () => {
		expect(
			await startWaitsForNetworkInput(engineFailed, {
				waitForNetworkInput: async () => undefined,
			}),
		).toBeUndefined();
		expect(
			await startWaitsForNetworkInput(engineFailed, {
				waitForNetworkInput: async () => {
					throw new Error("journal unreadable");
				},
			}),
		).toBeUndefined();
	});

	test("any other result never asks about the input", async () => {
		const waited = mock(async () => "rtmp" as const);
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
				}),
			).toBeUndefined();
		expect(waited).not.toHaveBeenCalled();
	});

	test("a Start the operator stopped since it began never asks about the input", async () => {
		const waited = mock(async () => "rtmp" as const);
		// Taken before the Start, as the Start button and autostart do.
		const current = captureOperatorStopIntent();
		noteOperatorStopIntent();
		expect(
			await startWaitsForNetworkInput(
				engineFailed,
				{ waitForNetworkInput: waited },
				current,
			),
		).toBeUndefined();
		expect(waited).not.toHaveBeenCalled();
	});

	test("without a Stop the Start's own fence goes on to the window", async () => {
		const handed: unknown[] = [];
		const current = captureOperatorStopIntent();
		expect(
			await startWaitsForNetworkInput(
				engineFailed,
				{
					waitForNetworkInput: async (fence) => {
						handed.push(fence);
						return "srt";
					},
				},
				current,
			),
		).toBe("srt");
		expect(handed).toEqual([current]);
	});
});

describe("a Start's failure notice, before it is known whether the Start waits", () => {
	test("is held for the one failure that can turn into a wait, with the window on", () => {
		const on = () => true;
		expect(
			startMayWaitForNetworkInput(
				{ phase: "start-rpc", class: "engine_internal" },
				on,
			),
		).toBe(true);
		for (const failure of [
			{ phase: "start-rpc", class: "start_invalid" },
			{ phase: "connect", class: "engine_internal" },
			{ phase: "start-rpc", class: "receiver_unreachable" },
		])
			expect(startMayWaitForNetworkInput(failure, on)).toBe(false);
	});

	test("is raised as before with the reconnect window switched off: no wait opens then", () => {
		expect(
			startMayWaitForNetworkInput(
				{ phase: "start-rpc", class: "engine_internal" },
				() => false,
			),
		).toBe(false);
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

	test("says that the box asked, so a wait that runs out is told as its ending", async () => {
		const asked: unknown[] = [];
		const waits = (async (_ended, _deps, _current, by) => {
			asked.push(by);
			return "rtmp" as const;
		}) as typeof startWaitsForNetworkInput;
		expect(await autostartWaitsForInput(engineFailed, waits)).toBe("rtmp");
		expect(asked).toEqual(["boot"]);
	});

	test("a result that stands is left to the usual handling", async () => {
		const waits = (async () => undefined) as typeof startWaitsForNetworkInput;
		expect(await autostartWaitsForInput(engineFailed, waits)).toBeUndefined();
	});

	test("with the real rule, a started stream asks nothing", async () => {
		expect(await autostartWaitsForInput({ result: "started" })).toBeUndefined();
	});

	test("a boot Start cancelled by an operator Stop asks nothing", async () => {
		// What Start admission answers when the operator stopped during boot.
		const wiring = await import(
			"../modules/streaming/stream-reconnect-wiring.ts"
		);
		const window = spyOn(wiring, "reconnectAfterStartWithoutInput");
		try {
			expect(
				await autostartWaitsForInput({ result: "cancelled" }),
			).toBeUndefined();
			expect(window).not.toHaveBeenCalled();
		} finally {
			window.mockRestore();
		}
	});

	test("after an operator Stop since boot, a Start that failed in the engine opens no wait", async () => {
		const asked: unknown[] = [];
		const waits = (async (ended: unknown) => {
			asked.push(ended);
			return "srt" as const;
		}) as typeof startWaitsForNetworkInput;
		// The intent autostart carries from before the control server bound.
		const boot = captureOperatorStopIntent();
		noteOperatorStopIntent();
		expect(
			await autostartWaitsForInput(engineFailed, waits, boot),
		).toBeUndefined();
		expect(asked).toEqual([]);
	});

	test("the boot intent goes on to the rule", async () => {
		const handed: unknown[] = [];
		const waits = (async (
			_ended: unknown,
			_deps: unknown,
			current?: () => boolean,
		) => {
			handed.push(current);
			return "rtmp" as const;
		}) as typeof startWaitsForNetworkInput;
		const boot = captureOperatorStopIntent();
		expect(await autostartWaitsForInput(engineFailed, waits, boot)).toBe(
			"rtmp",
		);
		expect(handed).toEqual([boot]);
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

	test("a Stop that came before the wait was asked opens no window either", async () => {
		const recovery = await import(
			"../modules/streaming/network-input-recovery.ts"
		);
		const wiring = await import(
			"../modules/streaming/stream-reconnect-wiring.ts"
		);
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue("rtmp");
		spyOn(recovery, "networkInputPublisherAway").mockReturnValue("empty");
		const reading = spyOn(
			recovery,
			"emptyNetworkInputAfterStart",
		).mockResolvedValue("rtmp");
		wiring.resetStreamReconnectForTest();
		// The Start's own fence, taken before it began; the Stop lands after
		// the Start ended and before anything listens for it here.
		const current = captureOperatorStopIntent();
		noteOperatorStopIntent();
		expect(
			await wiring.reconnectAfterStartWithoutInput(current),
		).toBeUndefined();
		expect(wiring.getStreamReconnectStatus()).toBeNull();
		expect(reading).not.toHaveBeenCalled();
	});

	test("the same Start without that Stop opens the window", async () => {
		const recovery = await import(
			"../modules/streaming/network-input-recovery.ts"
		);
		const wiring = await import(
			"../modules/streaming/stream-reconnect-wiring.ts"
		);
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue("rtmp");
		spyOn(recovery, "networkInputPublisherAway").mockReturnValue("empty");
		spyOn(recovery, "emptyNetworkInputAfterStart").mockResolvedValue("rtmp");
		wiring.resetStreamReconnectForTest();
		const current = captureOperatorStopIntent();
		expect(await wiring.reconnectAfterStartWithoutInput(current)).toBe("rtmp");
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});
		// The window is open: a Stop now ends it, and a camera that arrives
		// after that starts nothing.
		noteOperatorStopIntent();
		expect(wiring.getStreamReconnectStatus()).toBeNull();
		expect(wiring.noteInputReturnedForReconnect()).toBe("ignored");
		expect(current()).toBe(false);
	});
});
