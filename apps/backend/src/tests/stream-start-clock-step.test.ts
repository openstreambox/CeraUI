import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";

// The device has no battery clock: it boots with an old time, and the first
// time synchronization over a new link sets the clock forward by however long
// it was off. That is the same moment a Start at boot runs, and a wait for a
// link ends. Neither may take the jump for time that has passed.

import { streamReconnectStatusSchema } from "@ceraui/rpc/schemas";
import * as config from "../modules/config.ts";
import * as restart from "../modules/streaming/connection-restart.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as notifications from "../modules/ui/notifications.ts";
import * as sockets from "../modules/ui/websocket-server.ts";

const POWERED_OFF_MS = 30 * 24 * 60 * 60_000;
const WINDOW_S = 60;

/** The first time synchronization of this boot. */
const synchronizeClock = () => jest.setSystemTime(Date.now() + POWERED_OFF_MS);

/** Lets what a timer started (lazy imports, the launch) settle. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 40; turn++) await Promise.resolve();
}

async function pass(ms: number): Promise<void> {
	for (let done = 0; done < ms; done += 1_000) {
		jest.advanceTimersByTime(Math.min(1_000, ms - done));
		await settle();
	}
}

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(1_000_000);
});

afterEach(() => {
	jest.useRealTimers();
});

describe("a Start while the clock is set", () => {
	/** A box whose first launch fails in a way that is worth another try. */
	function boot(during: {
		readonly firstLaunch?: () => void;
		readonly wait?: () => void;
	}) {
		let launches = 0;
		const started = createStreamSessionOrchestrator({
			createAttemptId: () => "attempt-1",
			setStreamingStatus: () => {},
			stopRuntime: async () => {},
			queryRuntime: async () => "idle",
		}).start({
			origin: "autostart",
			launch: async ({ attemptId }) => {
				launches += 1;
				if (launches === 1) {
					during.firstLaunch?.();
					throw new StreamStartFailure({
						attemptId,
						phase: "connect",
						class: "engine_unavailable",
						retriable: true,
					});
				}
				// An engine takes its time to bring the stream up.
				await new Promise((resolve) => setTimeout(resolve, 3_000));
			},
		});
		return { started, launches: () => launches };
	}

	test("the failed first attempt is followed by the second", async () => {
		const box = boot({ firstLaunch: synchronizeClock });
		await settle();
		await pass(30_000);

		expect((await box.started).result).toBe("started");
		expect(box.launches()).toBe(2);
	});

	test("the second attempt keeps its time when the clock is set before it", async () => {
		const box = boot({});
		await settle();
		expect(box.launches()).toBe(1);
		synchronizeClock();
		await pass(30_000);

		expect((await box.started).result).toBe("started");
		expect(box.launches()).toBe(2);
	});
});

describe("a wait for a link while the clock is set", () => {
	let linkIps: string[];
	let launches: number;
	let spies: Array<{ mockRestore: () => void }>;

	beforeEach(() => {
		linkIps = [];
		launches = 0;
		spies = [
			spyOn(config, "getConfig").mockReturnValue({
				auto_reconnect: true,
				auto_reconnect_max_s: WINDOW_S,
				pipeline: "hdmi-pipeline",
			} as never),
			spyOn(srtla, "genSrtlaIpList").mockImplementation(() => linkIps),
			spyOn(streaming, "getIsStreaming").mockReturnValue(false),
			spyOn(restart, "restartStart").mockImplementation((async () => {
				launches += 1;
				return { result: "started" };
			}) as never),
			spyOn(sockets, "broadcastMsg").mockImplementation(() => {}),
		];
		wiring.resetStreamReconnectForTest();
	});

	afterEach(() => {
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		notifications.notificationRemove("connection_restart_failed");
		for (const spy of spies) spy.mockRestore();
	});

	test("goes on, and the link that comes up is used", async () => {
		await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});

		synchronizeClock();
		await pass(1_000);
		linkIps = ["192.0.2.1"];
		await pass(35_000);

		expect(wiring.getStreamReconnectStatus()?.state).not.toBe("expired");
		expect(launches).toBe(1);
	});

	test("tells the page whole milliseconds", async () => {
		// The monotonic clock moves by a fraction between two reads.
		const clock = performance.now.bind(performance);
		let moved = 0;
		spies.push(
			spyOn(performance, "now").mockImplementation(() => {
				moved += 0.1234;
				return clock() + moved;
			}),
		);
		await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);

		expect(
			streamReconnectStatusSchema.safeParse(wiring.getStreamReconnectStatus()),
		).toMatchObject({ success: true, data: { state: "reconnecting" } });
	});
});
