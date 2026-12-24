import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import type { StartFailureClass } from "@ceraui/rpc/schemas";

// The Start at boot on a box whose only links are modems, or whose receiver
// answers later than the box is up. The backend looks for a link right after
// its own start; a modem has its address much later. The two late times are
// from board boots, counted from the backend's start to the first modem's
// address. A modem in router mode or a travel router hands out an address
// before it is online itself: the link is there and the receiver does not
// answer yet.
//
// These drive the real autoStartStream and the real reconnect window. Only the
// clock, the links, the session owner and the device's words are stood in for.

import { getConfig } from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import { triggerNetworkInterfacesChange } from "../modules/network/network-interfaces.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { typedStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import { reconnectSettings } from "../modules/streaming/stream-reconnect.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import * as notifications from "../modules/ui/notifications.ts";

/** The last of the five link checks, one second apart. */
const LAST_CHECK_MS = 4_000;
const NEVER = Number.POSITIVE_INFINITY;

type Times = {
	/** The first link has its address from here on. */
	readonly linkAtMs?: number;
	/** The receiver answers from here on. */
	readonly receiverAtMs?: number;
	/** How a Start ends while the receiver does not answer. */
	readonly failure?: StartFailureClass;
};

/** Lets what a timer started (lazy imports, the launch) settle. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
}

function bootedBox({
	linkAtMs = 0,
	receiverAtMs = 0,
	failure = "receiver_unreachable",
}: Times) {
	let now = 0;
	let live = false;
	/** When a Start with a link ran. */
	const starts: number[] = [];
	const told: { name: string; key?: string; params?: unknown }[] = [];
	const broadcast = notifications.notificationBroadcast;
	const emit = spyOn(events, "emitEvent").mockImplementation(() => {});
	const spies = [
		emit,
		spyOn(srtla, "genSrtlaIpList").mockImplementation(() =>
			now >= linkAtMs ? ["192.0.2.1"] : [],
		),
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(orchestrator, "startStreamSession").mockImplementation(
			async (request) => {
				const attemptId = "boot-autostart";
				// The window probes without a link now and then; the launch finds
				// none and ends there.
				if (now < linkAtMs)
					return {
						result: "failed",
						attemptId,
						failure: typedStartFailure(
							attemptId,
							"params",
							"start_invalid",
							"no_available_network_connections",
						),
					};
				starts.push(now);
				if (now < receiverAtMs)
					return {
						result: "failed",
						attemptId,
						failure: typedStartFailure(attemptId, "start-rpc", failure),
					};
				live = true;
				return {
					result: "started",
					attemptId,
					origin: request.origin,
				} as never;
			},
		),
		spyOn(notifications, "notificationBroadcast").mockImplementation(
			(...args) => {
				told.push({ name: args[0], key: args[7], params: args[8] });
				return broadcast(...args);
			},
		),
	];
	wiring.resetStreamReconnectForTest();
	return {
		starts,
		told,
		/** What the device log keeps of the Start at boot's ending. */
		endings: () =>
			emit.mock.calls.filter(([code]) => code === "stream_autostart_failed"),
		boot: async () => {
			void autoStartStream();
			await settle();
		},
		/** Time passes; the network watch reports the link when it comes up. */
		until: async (ms: number) => {
			while (now < ms) {
				now += 100;
				if (now === linkAtMs) triggerNetworkInterfacesChange();
				jest.advanceTimersByTime(100);
				await settle();
			}
		},
		/** One step of the clock without letting anything it started settle. */
		step: (ms: number) => {
			now += ms;
			jest.advanceTimersByTime(ms);
		},
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

describe("the Start at boot before its first link or its receiver", () => {
	const windowMs = () => reconnectSettings(getConfig()).maxMs;
	let box: ReturnType<typeof bootedBox> | undefined;

	beforeEach(async () => {
		// Loads the window's modules while the timers are still real.
		await wiring.streamReconnect();
		jest.useFakeTimers();
		jest.setSystemTime(1_000_000);
	});

	afterEach(() => {
		// A Stop ends any window a case left open, with its timers.
		noteOperatorStopIntent();
		wiring.resetStreamReconnectForTest();
		box?.restore();
		box = undefined;
		for (const name of [
			"stream_autostart_failed",
			"connection_restart_failed",
			"connection_restarted",
		])
			notifications.notificationRemove(name);
		jest.useRealTimers();
	});

	test("a link that is up within the five checks starts the stream at that check", async () => {
		box = bootedBox({ linkAtMs: 3_000 });
		await box.boot();
		await box.until(10_000);
		expect(box.starts).toEqual([3_000]);
		expect(wiring.getStreamReconnectStatus()).toBeNull();
	});

	test.each([8_800, 42_200])(
		"a first modem link %i ms after the backend's start starts the stream",
		async (linkAtMs) => {
			box = bootedBox({ linkAtMs });
			await box.boot();
			await box.until(linkAtMs - 100);
			// The page says that the box still tries, and Stop is offered there.
			expect(wiring.getStreamReconnectStatus()).toMatchObject({
				state: "reconnecting",
				first_start: true,
			});
			expect(box.starts).toEqual([]);

			await box.until(linkAtMs + 5_000);
			expect(box.starts).toHaveLength(1);
			expect(box.starts[0]).toBeGreaterThanOrEqual(linkAtMs);
			// Nothing failed: no notice and no ending in the device log.
			expect(box.endings()).toEqual([]);
			expect(box.told).toEqual([
				{
					name: "connection_restarted",
					key: "notifications.streamStarted",
					params: undefined,
				},
			]);
			expect(wiring.getStreamReconnectStatus()).toBeNull();
		},
	);

	test("a receiver that answers 20 s after the link gets the stream", async () => {
		box = bootedBox({ receiverAtMs: 20_000 });
		await box.boot();
		expect(box.starts).toEqual([0]);
		await box.until(20_000 + 30_000);
		expect(box.starts.at(-1)).toBeGreaterThanOrEqual(20_000);
		expect(box.endings()).toEqual([]);
		expect(box.told.map(({ name }) => name)).toEqual(["connection_restarted"]);
	});

	test("an operator Stop while it waits for a link ends it: nothing starts and nothing is told", async () => {
		box = bootedBox({ linkAtMs: 20_000 });
		await box.boot();
		await box.until(10_000);
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "reconnecting",
		});
		noteOperatorStopIntent();
		expect(wiring.getStreamReconnectStatus()).toBeNull();
		await box.until(20_000 + windowMs() + 5_000);
		expect(box.starts).toEqual([]);
		expect(box.told).toEqual([]);
		expect(box.endings()).toEqual([]);
	});

	test("an operator Stop at any turn of the last check does the same", async () => {
		for (let turns = 0; turns < 60; turns += 1) {
			box = bootedBox({ linkAtMs: LAST_CHECK_MS + 2_000 });
			await box.boot();
			await box.until(LAST_CHECK_MS - 100);
			box.step(100);
			for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
			noteOperatorStopIntent();
			await box.until(LAST_CHECK_MS + 10_000);
			expect([turns, box.starts, box.told, box.endings()]).toEqual([
				turns,
				[],
				[],
				[],
			]);
			expect([turns, wiring.getStreamReconnectStatus()]).toEqual([turns, null]);
			box.restore();
		}
	});

	test.each([
		["no link comes", { linkAtMs: NEVER }, LAST_CHECK_MS, "no_link"],
		["the receiver never answers", { receiverAtMs: NEVER }, 0, "start_failed"],
	] as const)(
		"%s: the end is told once, as this Start's",
		async (_, times, failedAtMs, missing) => {
			box = bootedBox(times);
			await box.boot();
			await box.until(failedAtMs + windowMs() - 1_000);
			expect(box.endings()).toEqual([]);
			expect(box.told).toEqual([]);

			await box.until(failedAtMs + windowMs() + 60_000);
			expect(box.endings()).toEqual([
				["stream_autostart_failed", { reason: `wait_ended_${missing}` }],
			]);
			expect(box.told).toEqual([
				{
					name: "stream_autostart_failed",
					key: "notifications.streamAutostartFailed",
					params: { wait: missing },
				},
			]);
			// Nothing retries by itself any more.
			const tries = box.starts.length;
			await box.until(failedAtMs + windowMs() + 180_000);
			expect(box.starts).toHaveLength(tries);
		},
	);

	test("a cause on the box itself is told at once: no link and no receiver can fix it", async () => {
		box = bootedBox({ receiverAtMs: NEVER, failure: "start_invalid" });
		await box.boot();
		await box.until(60_000);
		expect(box.starts).toEqual([0]);
		expect(box.endings()).toEqual([
			["stream_autostart_failed", { reason: "start_invalid" }],
		]);
		expect(wiring.getStreamReconnectStatus()).toBeNull();
	});

	describe("with automatic reconnect switched off", () => {
		beforeEach(() => {
			getConfig().auto_reconnect = false;
		});
		afterEach(() => {
			delete getConfig().auto_reconnect;
		});

		test.each([
			["the five checks are all", { linkAtMs: 8_800 }, [], LAST_CHECK_MS],
			["one failed Start is all", { receiverAtMs: 20_000 }, [0], 0],
		] as const)(
			"%s, and the end is told then",
			async (_, times, starts, atMs) => {
				box = bootedBox(times);
				await box.boot();
				await box.until(atMs);
				expect(box.endings()).toHaveLength(1);
				expect(box.told.map(({ name }) => name)).toEqual([
					"stream_autostart_failed",
				]);
				await box.until(60_000);
				expect(box.starts).toEqual([...starts]);
				expect(wiring.getStreamReconnectStatus()).toBeNull();
			},
		);
	});
});
