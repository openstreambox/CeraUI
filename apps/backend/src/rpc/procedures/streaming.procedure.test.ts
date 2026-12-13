import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";

import { call } from "@orpc/server";

import { getConfig } from "../../modules/config.ts";
import * as events from "../../modules/events/emit.ts";
import { noteOperatorStopIntent } from "../../modules/streaming/operator-stop-intent.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../../modules/streaming/start-failure-taxonomy.ts";
import { getStreamLifecycleState } from "../../modules/streaming/stream-lifecycle-status.ts";
import { noteStreamSessionEngineStatus } from "../../modules/streaming/stream-session-orchestrator.ts";
import { updateStatus } from "../../modules/streaming/streaming.ts";
import * as notifications from "../../modules/ui/notifications.ts";
import type { AppWebSocket, RPCContext } from "../types.ts";
import {
	setStreamingProcedureDepsForTest,
	streamingStartProcedure,
	streamingStopProcedure,
} from "./streaming.procedure.ts";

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

// The launch performs two effects we count separately to prove the guard stops a
// double: srtla_send spawn (start-stream.ts spawnStreamingLoop) and the engine
// IPC start (start-stream.ts getStreamingBackend().start). The mocked `start`
// stands in for that launch and parks on a gate so a second call overlaps it.
const spawnSpy = mock(() => {});
const engineStartSpy = mock(() => {});
let releaseStart: () => void = () => {};

const startSpy = mock(async () => {
	spawnSpy();
	engineStartSpy();
	await new Promise<void>((resolve) => {
		releaseStart = resolve;
	});
	return { success: true as const };
});

describe("streaming.start — in-flight re-entry guard (S5)", () => {
	const savedMockMode = process.env.MOCK_MODE;
	const savedNodeEnv = process.env.NODE_ENV;
	let priorPipeline: string | undefined;

	beforeAll(() => {
		// Force the real (non-mock) launch path: shouldUseMocks() needs
		// isDevelopment(), which we disable so the handler reaches startStream.
		delete process.env.MOCK_MODE;
		process.env.NODE_ENV = "test";
	});

	afterAll(() => {
		if (savedMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMockMode;
		if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = savedNodeEnv;
	});

	beforeEach(() => {
		updateStatus(false);
		// No persisted pipeline → the offered-set gate is skipped so start reaches
		// the launch path.
		priorPipeline = getConfig().pipeline;
		getConfig().pipeline = undefined;
		spawnSpy.mockClear();
		engineStartSpy.mockClear();
		startSpy.mockClear();
		releaseStart = () => {};
		setStreamingProcedureDepsForTest({ startStream: startSpy });
	});

	afterEach(async () => {
		getConfig().pipeline = priorPipeline;
		releaseStart();
		await new Promise((resolve) => setTimeout(resolve, 0));
		noteStreamSessionEngineStatus({
			type: "status",
			seq: 1,
			state: "idle",
			streaming: false,
		});
		await call(streamingStopProcedure, undefined, { context: makeContext() });
		setStreamingProcedureDepsForTest(null);
	});

	test("two overlapping starts spawn srtla_send once and start the engine once; the second returns busy", async () => {
		const context = makeContext();

		// First start: left in-flight (the mocked launch parks on its gate).
		const first = call(streamingStartProcedure, {}, { context });

		// Drain the microtask queue so the first call reaches the parked await and
		// has set the in-flight flag before the second call arrives.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const second = await call(streamingStartProcedure, {}, { context });
		expect(second.success).toBe(false);
		expect(second.error).toBe("START_IN_PROGRESS");

		// The guard let the launch run exactly once: one spawn, one engine start.
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(engineStartSpy).toHaveBeenCalledTimes(1);
		expect(startSpy).toHaveBeenCalledTimes(1);

		releaseStart();
		const firstResult = await first;
		expect(firstResult.success).toBe(true);

		// Still exactly one spawn + one engine start after the first resolves.
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(engineStartSpy).toHaveBeenCalledTimes(1);
	});

	test("the guard releases after a start completes so a later start runs again", async () => {
		const context = makeContext();

		const first = call(streamingStartProcedure, {}, { context });
		await new Promise((resolve) => setTimeout(resolve, 0));
		releaseStart();
		await first;
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		noteStreamSessionEngineStatus({
			type: "status",
			seq: 1,
			state: "idle",
			streaming: false,
		});
		expect(
			await call(streamingStopProcedure, undefined, { context }),
		).toMatchObject({ result: "stopped" });

		const second = call(streamingStartProcedure, {}, { context });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(startSpy).toHaveBeenCalledTimes(2);
		expect(spawnSpy).toHaveBeenCalledTimes(2);
		expect(engineStartSpy).toHaveBeenCalledTimes(2);
		releaseStart();
		await second;
	});
});

describe("streaming.start with nothing publishing to the network input", () => {
	const savedMockMode = process.env.MOCK_MODE;
	const savedNodeEnv = process.env.NODE_ENV;
	let priorPipeline: string | undefined;
	const waited = mock(
		async (): Promise<"rtmp" | "srt" | undefined> => undefined,
	);
	/** What happened, in order: the input was asked about, a notice went out. */
	let order: string[] = [];
	let raised: ReturnType<
		typeof spyOn<typeof notifications, "notificationBroadcast">
	>;
	let recorded: ReturnType<typeof spyOn<typeof events, "emitEvent">>;
	/** The reconnect window is switched on: this failure may become a wait. */
	const mayWait = (failure: { phase: string; class: string }) =>
		failure.phase === "start-rpc" && failure.class === "engine_internal";

	/** A launch the engine refuses the way it does when its input is empty. */
	const refusedBy = (
		phase: "start-rpc" | "connect",
		cls: "engine_internal" | "start_invalid",
	) =>
		mock(
			async (
				_ws: unknown,
				_input: unknown,
				_generation: unknown,
				attemptId: string,
			) => {
				throw new StreamStartFailure(
					typedStartFailure(attemptId, phase, cls, -32603),
				);
			},
		) as never;

	beforeAll(() => {
		delete process.env.MOCK_MODE;
		process.env.NODE_ENV = "test";
	});

	afterAll(() => {
		if (savedMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMockMode;
		if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = savedNodeEnv;
	});

	beforeEach(() => {
		updateStatus(false);
		priorPipeline = getConfig().pipeline;
		getConfig().pipeline = undefined;
		order = [];
		waited.mockReset();
		waited.mockImplementation(async () => {
			order.push("asked");
			return undefined;
		});
		const broadcast = notifications.notificationBroadcast;
		raised = spyOn(notifications, "notificationBroadcast").mockImplementation(
			(...args) => {
				order.push(`notice:${args[0]}`);
				return broadcast(...args);
			},
		);
		recorded = spyOn(events, "emitEvent").mockImplementation(() => {});
	});

	/** The engine reports idle, so the failed launch's cleanup can finish. */
	const settle = async () => {
		noteStreamSessionEngineStatus({
			type: "status",
			seq: 1,
			state: "idle",
			streaming: false,
		});
		await call(streamingStopProcedure, undefined, { context: makeContext() });
	};

	afterEach(async () => {
		getConfig().pipeline = priorPipeline;
		await settle();
		setStreamingProcedureDepsForTest(null);
		raised.mockRestore();
		recorded.mockRestore();
	});

	const startFailedEvents = () =>
		recorded.mock.calls.filter(([code]) => code === "stream_start_failed");

	test("the Start is taken and waits for the camera; no failure notice goes out, not even for a moment", async () => {
		waited.mockImplementation(async () => {
			order.push("asked");
			return "rtmp";
		});
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: mayWait,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		expect(result).toMatchObject({
			result: "waiting_for_input",
			input: "rtmp",
			success: true,
			is_streaming: false,
		});
		expect(result).not.toHaveProperty("error");
		expect(order).toEqual(["asked"]);
		// The device log keeps the failed start, as before.
		expect(startFailedEvents()).toHaveLength(1);
	});

	test("the failure stands when the input is not known to be empty, and its notice follows the check", async () => {
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: mayWait,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		expect(result).toMatchObject({ result: "failed", success: false });
		expect(order).toEqual(["asked", "notice:stream_start_failed"]);
		expect(startFailedEvents()).toHaveLength(1);
	});

	test("with the reconnect window switched off the notice goes out as before, at once", async () => {
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: () => false,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		expect(result).toMatchObject({ result: "failed", success: false });
		// Raised by the start itself, and once. Nothing is asked after it.
		expect(order).toEqual(["notice:stream_start_failed"]);
		expect(startFailedEvents()).toHaveLength(1);
	});

	test("a reconnect window switched on after the notice went out adds no wait to it", async () => {
		// The window was off when the Start failed, and would open by now.
		waited.mockImplementation(async () => {
			order.push("asked");
			return "rtmp";
		});
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: () => false,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		expect(result).toMatchObject({ result: "failed", success: false });
		expect(order).toEqual(["notice:stream_start_failed"]);
		expect(waited).not.toHaveBeenCalled();
	});

	test("a Stop while the input is looked at keeps the held notice from every page", async () => {
		waited.mockImplementation(async () => {
			order.push("asked");
			noteOperatorStopIntent();
			return undefined;
		});
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: mayWait,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		// The caller still learns how its Start ended.
		expect(result).toMatchObject({ result: "failed", success: false });
		expect(order).toEqual(["asked"]);
		expect(startFailedEvents()).toHaveLength(1);
	});

	test("a stream that runs by the time the input was looked at gets no failure notice", async () => {
		waited.mockImplementation(async () => {
			order.push("asked");
			updateStatus(true);
			return undefined;
		});
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: mayWait,
		});

		try {
			const result = await call(
				streamingStartProcedure,
				{},
				{ context: makeContext() },
			);
			expect(result).toMatchObject({ result: "failed", success: false });
			expect(order).toEqual(["asked"]);
		} finally {
			updateStatus(false);
		}
	});

	test("a later Start still on its way keeps the earlier Start's held notice from every page", async () => {
		const refused = refusedBy("start-rpc", "engine_internal") as (
			...args: unknown[]
		) => Promise<never>;
		let releaseLater!: () => void;
		const laterHeld = new Promise<void>((resolve) => {
			releaseLater = resolve;
		});
		let launches = 0;
		let later: Promise<unknown> | undefined;
		waited.mockImplementation(async () => {
			order.push("asked");
			if (later !== undefined) return undefined;
			// While the first Start's input is looked at, the engine reports
			// idle, so the failed launch is cleaned up. Somebody presses Start
			// again, and that launch is still running.
			noteStreamSessionEngineStatus({
				type: "status",
				seq: 1,
				state: "idle",
				streaming: false,
			});
			for (let i = 0; i < 50 && getStreamLifecycleState() !== "idle"; i += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
			later = call(streamingStartProcedure, {}, { context: makeContext() });
			for (let i = 0; i < 50 && launches < 2; i += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
			return undefined;
		});
		setStreamingProcedureDepsForTest({
			startStream: (async (...args: unknown[]) => {
				launches += 1;
				if (launches > 1) await laterHeld;
				return refused(...args);
			}) as never,
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: mayWait,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		try {
			expect(launches).toBe(2);
			expect(getStreamLifecycleState()).toBe("starting");
			// The first caller learns how its Start ended; no page is told.
			expect(result).toMatchObject({ result: "failed", success: false });
			expect(order).toEqual(["asked"]);
		} finally {
			// Also when a line above failed: a launch left open would run
			// into the next case.
			releaseLater();
			await later;
		}

		// The later Start fails too, and tells its own ending once.
		expect(await later).toMatchObject({ result: "failed", success: false });
		expect(order).toEqual(["asked", "asked", "notice:stream_start_failed"]);
		expect(startFailedEvents()).toHaveLength(2);
	});

	test("the failure stands when the check itself fails", async () => {
		waited.mockImplementation(async () => {
			throw new Error("journal unreadable");
		});
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: waited,
			mayWaitForNetworkInput: mayWait,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		expect(result).toMatchObject({ result: "failed", success: false });
		expect(order).toEqual(["notice:stream_start_failed"]);
	});

	test("the wait gets this Start's own intent, which a later Stop ends", async () => {
		const fences: Array<(() => boolean) | undefined> = [];
		setStreamingProcedureDepsForTest({
			startStream: refusedBy("start-rpc", "engine_internal"),
			waitForNetworkInput: async (current) => {
				fences.push(current);
				return "rtmp";
			},
			mayWaitForNetworkInput: mayWait,
		});

		const result = await call(
			streamingStartProcedure,
			{},
			{ context: makeContext() },
		);

		expect(result).toMatchObject({ result: "waiting_for_input" });
		expect(fences).toHaveLength(1);
		expect(fences[0]?.()).toBe(true);
		noteOperatorStopIntent();
		expect(fences[0]?.()).toBe(false);
	});

	test("another kind of failed Start never asks about the input", async () => {
		waited.mockImplementation(async () => "rtmp");
		for (const [phase, cls] of [
			["start-rpc", "start_invalid"],
			["connect", "engine_internal"],
		] as const) {
			order = [];
			setStreamingProcedureDepsForTest({
				startStream: refusedBy(phase, cls),
				waitForNetworkInput: waited,
				mayWaitForNetworkInput: mayWait,
			});
			const result = await call(
				streamingStartProcedure,
				{},
				{ context: makeContext() },
			);
			expect(result).toMatchObject({ result: "failed", success: false });
			// Its notice is its own: raised by the start, never held.
			expect(order.filter((step) => step.startsWith("notice:"))).toEqual([
				"notice:stream_start_failed",
			]);
			await settle();
		}
		expect(waited).not.toHaveBeenCalled();
	});
});
